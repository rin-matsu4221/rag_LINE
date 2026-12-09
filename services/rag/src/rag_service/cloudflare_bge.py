"""Workers AI REST embedding. No local GPU, redirects, retries or provider fallback."""

import asyncio

import httpx

from rag_service.bge_compatibility import (
    API_MODEL,
    DIMENSIONS,
    MODEL_ID,
    CompatibilityProofCache,
    unit_vector,
)
from rag_service.cloud import CloudError
from rag_service.settings import Settings


class CloudflareBgeEmbedder:
    def __init__(self, settings: Settings, client: httpx.AsyncClient | None = None):
        self.settings = settings
        self.client = client
        self.proof_cache = CompatibilityProofCache()

    async def embed(self, model_id: str, query: str, *, collection_id: str, corpus_count: int):
        if model_id != MODEL_ID:
            raise CloudError("NOT_A_CLOUDFLARE_BGE_MODEL")
        self.proof_cache.load(
            self.settings.bge_cloudflare_compatibility_report,
            self.settings.cloudflare_account_id,
            collection_id,
            corpus_count,
        )
        return (await self.embed_for_verification([query]))[0]

    async def embed_for_verification(self, texts: list[str], *, refuse_truncation: bool = False) -> list[list[float]]:
        """Explicit migration tool only bypasses the proof gate. Same wire path as queries."""
        account_id = self.settings.cloudflare_account_id
        token = self.settings.cloudflare_api_token.get_secret_value()
        if not account_id or not token.strip():
            raise CloudError("CLOUDFLARE_AI_NOT_CONFIGURED")
        if not 1 <= len(texts) <= 12 or any(not isinstance(t, str) or not t.strip() for t in texts):
            raise CloudError("INVALID_EMBEDDING_INPUT")
        if self.client is None:
            self.client = httpx.AsyncClient(follow_redirects=False)
        try:
            async with asyncio.timeout(self.settings.cloudflare_ai_timeout_seconds):
                response = await self.client.post(
                    f"https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/{API_MODEL}",
                    headers={"Authorization": f"Bearer {token}"},
                    json={"text": texts, **({"truncate_inputs": False} if refuse_truncation else {})},
                    timeout=self.settings.cloudflare_ai_timeout_seconds,
                    follow_redirects=False,
                )
                if response.status_code == 429:
                    raise CloudError("CLOUDFLARE_AI_RATE_LIMITED")
                response.raise_for_status()
                body = response.json()
                if body.get("success") is not True:
                    raise CloudError("CLOUDFLARE_AI_EMBEDDING_FAILED")
                result = body["result"]
                vectors = result["data"]
                if (
                    not isinstance(vectors, list)
                    or len(vectors) != len(texts)
                    or ("shape" in result and result["shape"] != [len(texts), DIMENSIONS])
                ):
                    raise CloudError("CLOUDFLARE_AI_INVALID_RESPONSE")
                return [unit_vector(v) for v in vectors]
        except asyncio.CancelledError:
            raise
        except (TimeoutError, httpx.TimeoutException):
            raise CloudError("CLOUDFLARE_AI_TIMEOUT") from None
        except CloudError:
            raise
        except Exception:
            raise CloudError("CLOUDFLARE_AI_EMBEDDING_FAILED") from None

    async def close(self):
        if self.client is not None:
            await self.client.aclose()
