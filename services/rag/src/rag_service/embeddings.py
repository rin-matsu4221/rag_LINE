"""Sarashina hosted query-embedding provider."""

import asyncio
import math

import httpx

from rag_service.cloud import CloudError
from rag_service.settings import Settings
from rag_service.spec import model_definition


class SarashinaHttpError(CloudError):
    def __init__(self, status: int):
        super().__init__("SARASHINA_EMBEDDING_FAILED")
        self.status = status


class SarashinaEmbedder:
    """Official API; one unprefixed query with an explicit retrieval task type."""

    def __init__(self, settings: Settings, client: httpx.AsyncClient | None = None):
        self.settings = settings
        self.client = client

    async def embed(self, model_id: str, query: str) -> list[float]:
        definition = model_definition(model_id)
        if definition["provider"] != "sarashina":
            raise CloudError("NOT_A_SARASHINA_EMBEDDING_MODEL")
        key = self.settings.sarashina_api_key.get_secret_value()
        if not key.strip():
            raise CloudError("SARASHINA_NOT_CONFIGURED")
        if self.client is None:
            self.client = httpx.AsyncClient(follow_redirects=False)
        try:
            async with asyncio.timeout(self.settings.sarashina_timeout_seconds):
                response = await self.client.post(
                    self.settings.sarashina_embedding_url,
                    headers={"Authorization": f"Bearer {key}"},
                    json={
                        "model": model_id,
                        "input": query,
                        "task_type": definition["query_task_type"],
                    },
                    timeout=self.settings.sarashina_timeout_seconds,
                    follow_redirects=False,
                )
                response.raise_for_status()
                result = response.json()
                if result.get("model") != model_id:
                    raise CloudError("SARASHINA_MODEL_MISMATCH")
                data = result["data"]
                if len(data) != 1 or data[0]["index"] != 0:
                    raise CloudError("SARASHINA_INVALID_RESPONSE")
                vector = data[0]["embedding"]
                if (
                    not isinstance(vector, list)
                    or len(vector) != definition["dimensions"]
                    or not all(
                        type(value) in (int, float) and math.isfinite(value) for value in vector
                    )
                    or not any(vector)
                ):
                    raise CloudError("EMBEDDING_DIMENSION_MISMATCH")
                # The API returns unnormalised vectors. Chroma uses cosine distance.
                return vector
        except asyncio.CancelledError:
            raise
        except (TimeoutError, httpx.TimeoutException):
            raise CloudError("SARASHINA_TIMEOUT") from None
        except httpx.HTTPStatusError as error:
            raise SarashinaHttpError(error.response.status_code) from None
        except httpx.RequestError:
            raise CloudError("SARASHINA_CONNECTION_FAILED") from None
        except CloudError:
            raise
        except Exception:
            raise CloudError("SARASHINA_EMBEDDING_FAILED") from None

    async def close(self):
        if self.client is not None:
            await self.client.aclose()
