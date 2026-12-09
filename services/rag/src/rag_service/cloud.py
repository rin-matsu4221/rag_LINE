"""Read-only Chroma and Responses API adapters. No collection mutation API."""

import asyncio
import math
from collections.abc import AsyncIterator
from dataclasses import dataclass
from functools import wraps
from typing import TypeVar

from pydantic import BaseModel

from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC, model_definition

T = TypeVar("T", bound=BaseModel)
CATALOG_PAGE_SIZE = 300  # Chroma Cloud caps get results per request.


class CloudError(RuntimeError):
    """Only a public-safe code; upstream messages may contain credentials or text."""


@dataclass(frozen=True)
class LlmDelta:
    text: str


@dataclass(frozen=True)
class LlmCompleted:
    model: str
    input_tokens: int | None
    output_tokens: int | None


class OpenAIAdapter:
    def __init__(self, settings: Settings, client=None):
        self.settings = settings
        if client is None:
            from openai import AsyncOpenAI

            if not settings.openai_api_key.get_secret_value():
                raise CloudError("OPENAI_NOT_CONFIGURED")
            client = AsyncOpenAI(
                api_key=settings.openai_api_key.get_secret_value(),
                timeout=settings.openai_timeout_seconds,
                max_retries=0,
            )
        self.client = client

    def response_options(self) -> dict:
        return {
            "model": self.settings.answer_model,
            "reasoning": {"effort": self.settings.reasoning_effort},
            "store": False,
        }

    async def structured(self, instructions: str, input_text: str, schema: type[T]) -> T:
        try:
            response = await self.client.responses.parse(
                **self.response_options(),
                instructions=instructions,
                input=input_text,
                text_format=schema,
                max_output_tokens=4096,
            )
            if response.status != "completed" or not isinstance(response.output_parsed, schema):
                raise CloudError("OPENAI_INVALID_STRUCTURED_OUTPUT")
            return response.output_parsed
        except asyncio.CancelledError:
            raise
        except CloudError:
            raise
        except Exception:
            raise CloudError("OPENAI_STRUCTURED_FAILED") from None

    async def stream_text(
        self,
        instructions: str,
        input_text: str,
    ) -> AsyncIterator[LlmDelta | LlmCompleted]:
        try:
            stream = await self.client.responses.create(
                **self.response_options(),
                instructions=instructions,
                input=input_text,
                stream=True,
                max_output_tokens=4096,
            )
            completed = False
            text_seen = False
            async with stream:
                async for event in stream:
                    if completed:
                        raise CloudError("OPENAI_INVALID_COMPLETION")
                    if event.type == "response.output_text.delta" and event.delta:
                        text_seen = True
                        yield LlmDelta(event.delta)
                    elif event.type == "response.completed":
                        if event.response.status != "completed" or completed or not text_seen:
                            raise CloudError("OPENAI_INVALID_COMPLETION")
                        completed = True
                        usage = event.response.usage
                        yield LlmCompleted(
                            event.response.model,
                            usage.input_tokens if usage else None,
                            usage.output_tokens if usage else None,
                        )
                    elif event.type in {"response.failed", "response.incomplete", "error"}:
                        raise CloudError("OPENAI_GENERATION_FAILED")
            if not completed:
                raise CloudError("OPENAI_STREAM_INTERRUPTED")
        except asyncio.CancelledError:
            raise
        except CloudError:
            raise
        except Exception:
            raise CloudError("OPENAI_GENERATION_FAILED") from None

    async def embed(self, model_id: str, query: str) -> list[float]:
        model = model_definition(model_id)
        if model["provider"] != "openai":
            raise CloudError("NOT_AN_OPENAI_EMBEDDING_MODEL")
        try:
            result = await self.client.embeddings.create(model=model_id, input=query)
            vector = result.data[0].embedding
            if len(vector) != model["dimensions"] or not all(math.isfinite(v) for v in vector):
                raise CloudError("EMBEDDING_DIMENSION_MISMATCH")
            return vector
        except asyncio.CancelledError:
            raise
        except CloudError:
            raise
        except Exception:
            raise CloudError("EMBEDDING_FAILED") from None

    async def close(self):
        await self.client.close()


def bounded_chroma(operation):
    @wraps(operation)
    async def call(self, *args, **kwargs):
        try:
            async with asyncio.timeout(self.settings.chroma_timeout_seconds):
                return await operation(self, *args, **kwargs)
        except TimeoutError:
            raise CloudError("CHROMA_TIMEOUT") from None

    return call


class ChromaReader:
    def __init__(self, settings: Settings, client=None):
        self.settings = settings
        self._client = client
        self._property_cache: dict[str, tuple[int, list[str]]] = {}
        self._collections = {}


    async def _get_client(self):
        if self._client is None:
            from chromadb import AsyncHttpClient
            from chromadb.config import Settings as ChromaSettings

            if not all(
                [
                    self.settings.chroma_api_key.get_secret_value(),
                    self.settings.chroma_tenant,
                    self.settings.chroma_database,
                ]
            ):
                raise CloudError("CHROMA_NOT_CONFIGURED")
            self._client = await AsyncHttpClient(
                host="api.trychroma.com",
                port=443,
                ssl=True,
                tenant=self.settings.chroma_tenant,
                database=self.settings.chroma_database,
                headers={"X-Chroma-Token": self.settings.chroma_api_key.get_secret_value()},
                settings=ChromaSettings(
                    anonymized_telemetry=False,
                    chroma_server_ssl_verify=True,
                ),
            )
        return self._client

    async def _collection(self, model_id: str, *, allow_legacy: bool = False):
        model = model_definition(model_id, allow_legacy=allow_legacy)
        if model_id in self._collections:
            return self._collections[model_id]
        client = await self._get_client()
        collection = await client.get_collection(name=model["collection"], embedding_function=None)
        configuration = collection.configuration
        index = configuration.get("hnsw") or configuration.get("spann") or {}
        if index.get("space") != "cosine":
            raise CloudError("CHROMA_REQUIRES_COSINE")
        self._collections[model_id] = collection
        return collection

    @bounded_chroma
    async def collection_fingerprint(self, model_id: str) -> tuple[str, int]:
        collection = await self._collection(model_id)
        return str(collection.id), await collection.count()

    @bounded_chroma
    async def inspect(self) -> list[dict]:
        """Read one record per collection. Return shape summaries, never text/embeddings."""
        try:
            summaries = []
            for model in RESEARCH_SPEC["models"]:
                collection = await self._collection(model["id"])
                sample = await collection.get(
                    limit=1, include=["documents", "metadatas", "embeddings"]
                )
                if not sample["ids"]:
                    raise CloudError("CHROMA_EMPTY_COLLECTION")
                vector = sample["embeddings"][0]
                metadata = sample["metadatas"][0] or {}
                document = sample["documents"][0]
                if len(vector) != model["dimensions"]:
                    raise CloudError("CHROMA_DIMENSION_MISMATCH")
                if (
                    not isinstance(metadata.get("source_text"), str)
                    or not metadata["source_text"].strip()
                ):
                    raise CloudError("CHROMA_SOURCE_TEXT_MISSING")
                if (
                    not isinstance(metadata.get("property_name"), str)
                    or not metadata["property_name"].strip()
                ):
                    raise CloudError("CHROMA_PROPERTY_NAME_MISSING")
                if not isinstance(document, str) or not document.strip():
                    raise CloudError("CHROMA_RETRIEVAL_TEXT_MISSING")
                summaries.append(
                    {
                        "collection": model["collection"],
                        "dimensions": len(vector),
                        "metric": "cosine",
                        "sample_checked": 1,
                    }
                )
            return summaries
        except CloudError:
            raise
        except Exception:
            raise CloudError("CHROMA_READ_FAILED") from None

    @bounded_chroma
    async def get_chunks(self, model_id: str, chunk_ids: list[str]) -> list[dict]:
        """Restore exact IDs in requested rank order; missing evidence is an error."""
        if not chunk_ids:
            return []
        if len(chunk_ids) > 5 or len(set(chunk_ids)) != len(chunk_ids):
            raise CloudError("INVALID_CHUNK_IDS")
        try:
            collection = await self._collection(model_id, allow_legacy=True)
            result = await collection.get(ids=chunk_ids, include=["documents", "metadatas"])
            by_id = {
                chunk_id: {
                    "chunk_id": chunk_id,
                    "document": result["documents"][i],
                    "metadata": result["metadatas"][i],
                }
                for i, chunk_id in enumerate(result["ids"])
            }
            if set(by_id) != set(chunk_ids):
                raise CloudError("CHROMA_CHUNK_MISSING")
            return [by_id[chunk_id] for chunk_id in chunk_ids]
        except CloudError:
            raise
        except Exception:
            raise CloudError("CHROMA_READ_FAILED") from None

    @bounded_chroma
    async def property_names(self, model_id: str) -> list[str]:
        collection = await self._collection(model_id)
        count = await collection.count()
        cached = self._property_cache.get(model_id)
        if cached and count == cached[0]:
            return cached[1]
        names = set()
        # Metadata only. Never cache a truncated catalogue as a successful lookup.
        for offset in range(0, 100000, CATALOG_PAGE_SIZE):
            result = await collection.get(limit=CATALOG_PAGE_SIZE, offset=offset, include=["metadatas"])
            for item in result.get("metadatas") or []:
                name = (item or {}).get("property_name")
                if isinstance(name, str) and name.strip():
                    names.add(name)
            if len(result["ids"]) < CATALOG_PAGE_SIZE:
                break
        else:
            raise CloudError("CHROMA_PROPERTY_CATALOG_INCOMPLETE")
        catalogue = sorted(names)
        self._property_cache[model_id] = (count, catalogue)
        return catalogue

    @bounded_chroma
    async def query(self, model_id: str, vector: list[float], property_names: list[str]) -> dict:
        model = model_definition(model_id)
        if len(vector) != model["dimensions"] or not all(math.isfinite(v) for v in vector):
            raise CloudError("EMBEDDING_DIMENSION_MISMATCH")
        try:
            collection = await self._collection(model_id)
            count = await collection.count()
            if count == 0:
                return {"ids": [[]], "documents": [[]], "metadatas": [[]], "distances": [[]]}
            options = {}
            if property_names:
                options["where"] = {"property_name": {"$in": property_names}}
            return await collection.query(
                query_embeddings=[vector],
                n_results=min(5, count),
                include=["documents", "metadatas", "distances"],
                **options,
            )
        except CloudError:
            raise
        except Exception:
            raise CloudError("CHROMA_QUERY_FAILED") from None
