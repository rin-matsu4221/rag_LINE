"""Read-only Documents API adapter. Keep the application's existing result contract."""

import asyncio
import hashlib
import json
import math

import httpx

from rag_service.cloud import CloudError
from rag_service.spec import ROOT, model_definition

MANIFEST = ROOT / "packages/contracts/vector-store.json"
FIELDS = ["chroma_document", "original_metadata_json"]


class PineconeReader:
    def __init__(self, settings):
        self.settings = settings
        self.binding = json.loads(MANIFEST.read_text("utf-8"))
        self._catalogs = {}
        self._catalog_locks = {}
        self._client = None

    async def close(self):
        if self._client is not None:
            await self._client.aclose()

    def model(self, model_id):
        definition = model_definition(model_id, allow_legacy=True)
        model = self.binding["models"][model_id]
        if model["dimensions"] != definition["dimensions"]:
            raise CloudError("PINECONE_DIMENSION_MISMATCH")
        host = model["host"]
        if not host.endswith(".pinecone.io") or not all(c.isalnum() or c in ".-" for c in host):
            raise CloudError("PINECONE_INVALID_HOST")
        return model

    async def post(self, model_id, operation, body):
        model = self.model(model_id)
        key = self.settings.pinecone_api_key.get_secret_value()
        if not key:
            raise CloudError("PINECONE_NOT_CONFIGURED")
        url = (
            f"https://{model['host']}/namespaces/{self.binding['namespace']}/documents/{operation}"
        )
        try:
            if self._client is None:
                self._client = httpx.AsyncClient(timeout=self.settings.chroma_timeout_seconds)
            response = await self._client.post(
                url,
                json=body,
                headers={
                    "Api-Key": key,
                    "X-Pinecone-Api-Version": self.binding["api_version"],
                },
            )
            if response.status_code != 200:
                raise CloudError("PINECONE_READ_FAILED")
            return response.json()
        except CloudError:
            raise
        except Exception:
            raise CloudError("PINECONE_READ_FAILED") from None

    @staticmethod
    def unpack(doc):
        metadata = json.loads(doc["original_metadata_json"])
        if not isinstance(metadata, dict) or not isinstance(metadata.get("source_text"), str):
            raise CloudError("PINECONE_INVALID_METADATA")
        return {"chunk_id": doc["_id"], "document": doc["chroma_document"], "metadata": metadata}

    async def get_chunks(self, model_id, chunk_ids):
        if not chunk_ids:
            return []
        if len(chunk_ids) > 5 or len(set(chunk_ids)) != len(chunk_ids):
            raise CloudError("INVALID_CHUNK_IDS")
        result = await self.post(model_id, "fetch", {"ids": chunk_ids, "include_fields": FIELDS})
        docs = result["documents"]
        if set(docs) != set(chunk_ids):
            raise CloudError("PINECONE_CHUNK_MISSING")
        return [self.unpack(docs[record_id]) for record_id in chunk_ids]

    async def get_chunks_for_corpus(self, model_id, chunk_ids, corpus_binding):
        digest = hashlib.sha256(MANIFEST.read_bytes()).hexdigest()
        if corpus_binding == digest:
            return await self.get_chunks(model_id, chunk_ids)
        history = json.loads((ROOT / "packages/contracts/vector-history.json").read_text("utf-8"))
        selected = history["bindings"].get(corpus_binding or history.get("legacy"))
        if selected is None:
            raise CloudError("UNKNOWN_SAVED_CORPUS")
        reader = PineconeReader(self.settings)
        reader.binding = selected
        try:
            return await reader.get_chunks(model_id, chunk_ids)
        finally:
            await reader.close()

    async def property_names(self, model_id):
        if model_id in self._catalogs:
            return self._catalogs[model_id]
        lock = self._catalog_locks.setdefault(model_id, asyncio.Lock())
        async with lock:
            return await self._load_property_names(model_id)

    async def _load_property_names(self, model_id):
        if model_id not in self._catalogs:
            token = None
            names, ids = set(), []
            while True:
                body = {
                    "filter": {"property_name": {"$exists": True}},
                    "limit": 100,
                    "include_fields": ["property_name"],
                }
                if token:
                    body["pagination_token"] = token
                result = await self.post(model_id, "fetch", body)
                for record_id, doc in result["documents"].items():
                    ids.append(record_id)
                    if isinstance(doc.get("property_name"), str) and doc["property_name"].strip():
                        names.add(doc["property_name"])
                next_token = (result.get("pagination") or {}).get("next")
                if not next_token:
                    break
                if token == next_token or len(ids) > self.model(model_id)["count"]:
                    raise CloudError("PINECONE_CATALOG_INCOMPLETE")
                token = next_token
            model = self.model(model_id)
            encoded = json.dumps(sorted(ids), ensure_ascii=False, separators=(",", ":"))
            if (
                len(ids) != model["count"]
                or hashlib.sha256(encoded.encode()).hexdigest() != model["ids_sha256"]
            ):
                raise CloudError("PINECONE_CORPUS_CHANGED")
            self._catalogs[model_id] = sorted(names)
        return self._catalogs[model_id]

    async def collection_fingerprint(self, model_id):
        await self.property_names(model_id)
        model = self.model(model_id)
        # This is the verified source lineage, used to retain the original BGE proof.
        return model["source_collection_id"], model["count"]

    async def inspect(self):
        from rag_service.spec import RESEARCH_SPEC

        summaries = []
        for model in RESEARCH_SPEC["models"]:
            await self.property_names(model["id"])
            summaries.append(
                {
                    "collection": model["collection"],
                    "dimensions": model["dimensions"],
                    "metric": "cosine",
                    "backend": "pinecone",
                }
            )
        return summaries

    async def rerank(self, query, documents):
        key = self.settings.pinecone_api_key.get_secret_value()
        if not key:
            raise CloudError("PINECONE_NOT_CONFIGURED")
        documents = [{"text": text} for text in documents]
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=self.settings.chroma_timeout_seconds)
        response = await self._client.post(
            "https://api.pinecone.io/rerank",
            headers={"Api-Key": key, "X-Pinecone-Api-Version": "2026-07"},
            json={"model": "bge-reranker-v2-m3", "query": query, "documents": documents,
                  "top_n": len(documents), "return_documents": False, "parameters": {"truncate": "END"}},
        )
        if response.status_code == 429:
            raise CloudError("RERANK_RATE_LIMITED")
        if response.status_code != 200:
            raise CloudError("RERANK_FAILED")
        try:
            payload = response.json()
            if payload.get("model") != "bge-reranker-v2-m3":
                raise ValueError()
            indices = [row["index"] for row in payload["data"]]
            if any(type(i) is not int for i in indices) or sorted(indices) != list(range(len(documents))):
                raise ValueError()
            return indices
        except (AttributeError, KeyError, TypeError, ValueError):
            raise CloudError("RERANK_INVALID_RESPONSE") from None

    async def query(self, model_id, vector, property_names, *, top_k=5):
        model = self.model(model_id)
        if len(vector) != model["dimensions"] or not all(math.isfinite(v) for v in vector):
            raise CloudError("EMBEDDING_DIMENSION_MISMATCH")
        body = {
            "top_k": min(top_k, model["count"]),
            "score_by": [{"type": "dense_vector", "fields": ["embedding"], "values": vector}],
            "include_fields": FIELDS,
        }
        if property_names:
            body["filter"] = {"property_name": {"$in": property_names}}
        result = await self.post(model_id, "search", body)
        rows, distances = [], []
        for match in result["matches"]:
            score = match["_score"]
            if (
                not isinstance(score, (int, float))
                or not math.isfinite(score)
                or not -1.0001 <= score <= 1.0001
            ):
                raise CloudError("PINECONE_INVALID_COSINE_SCORE")
            rows.append(self.unpack(match))
            distances.append(max(0.0, min(2.0, 1.0 - score)))
        return {
            "ids": [[r["chunk_id"] for r in rows]],
            "documents": [[r["document"] for r in rows]],
            "metadatas": [[r["metadata"] for r in rows]],
            "distances": [distances],
        }


def vector_reader(settings):
    if settings.vector_backend == "pinecone":
        return PineconeReader(settings)
    from rag_service.cloud import ChromaReader

    return ChromaReader(settings)
