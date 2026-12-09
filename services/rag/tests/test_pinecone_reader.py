import asyncio
import hashlib
import json

import httpx
import pytest
from rag_service.cloud import CloudError
from rag_service.pinecone_reader import PineconeReader
from rag_service.settings import Settings
from rag_service.spec import ROOT

MODEL = "text-embedding-3-small"


def document(record_id):
    return {
        "_id": record_id,
        "chroma_document": "embedding input",
        "original_metadata_json": json.dumps({"source_text": "本文\n", "property_name": "物件A"}),
    }


async def test_cosine_conversion_and_filter_preserve_contract(monkeypatch):
    reader = PineconeReader(Settings(_env_file=None))
    seen = []

    async def post(model, operation, body):
        seen.append(body)
        return {"matches": [{**document("id1"), "_score": 0.8}]}

    monkeypatch.setattr(reader, "post", post)
    result = await reader.query(MODEL, [0.1] * 1536, ["物件A"])
    assert result["distances"][0] == pytest.approx([0.2])
    assert result["metadatas"][0][0]["source_text"] == "本文\n"
    assert seen[0]["filter"] == {"property_name": {"$in": ["物件A"]}}
    assert seen[0]["top_k"] == 5
    await reader.query(MODEL, [0.1] * 1536, [])
    assert "filter" not in seen[1]
    await reader.query(MODEL, [0.1] * 1536, ["物件A"], top_k=15)
    assert seen[2]["top_k"] == 15
    with pytest.raises(CloudError, match="DIMENSION"):
        await reader.query(MODEL, [0.1], [])


@pytest.mark.parametrize("http,model,indices,error", [
    (200, "bge-reranker-v2-m3", [1, 0], None),
    (200, "bge-reranker-v2-m3", [1, 1], "RERANK_INVALID_RESPONSE"),
    (200, "other", [1, 0], "RERANK_INVALID_RESPONSE"),
    (429, "bge-reranker-v2-m3", [], "RERANK_RATE_LIMITED"),
])
async def test_rerank_requests_order_once_and_checks_response(http, model, indices, error):
    reader = PineconeReader(Settings(_env_file=None, pinecone_api_key="test"))
    calls = []

    def reply(request):
        calls.append(request)
        assert str(request.url) == "https://api.pinecone.io/rerank"
        body = json.loads(request.content)
        assert body["top_n"] == 2 and body["return_documents"] is False
        assert body["documents"] == [{"text": "資料1"}, {"text": "資料2"}]
        return httpx.Response(http, json={"model": model, "data": [{"index": i} for i in indices]})

    reader._client = httpx.AsyncClient(transport=httpx.MockTransport(reply))
    try:
        if error:
            with pytest.raises(CloudError, match=error):
                await reader.rerank("質問", ["資料1", "資料2"])
        else:
            assert await reader.rerank("質問", ["資料1", "資料2"]) == [1, 0]
        assert len(calls) == 1
    finally:
        await reader.close()


async def test_fetch_preserves_requested_rank_and_rejects_missing(monkeypatch):
    reader = PineconeReader(Settings(_env_file=None))

    async def post(*_):
        return {"documents": {"b": document("b"), "a": document("a")}}

    monkeypatch.setattr(reader, "post", post)
    assert [r["chunk_id"] for r in await reader.get_chunks(MODEL, ["a", "b"])] == ["a", "b"]
    with pytest.raises(CloudError, match="MISSING"):
        await reader.get_chunks(MODEL, ["a", "c"])
    with pytest.raises(CloudError, match="INVALID_CHUNK_IDS"):
        await reader.get_chunks(MODEL, ["a", "a"])


async def test_incomplete_catalog_is_never_cached(monkeypatch):
    reader = PineconeReader(Settings(_env_file=None))

    async def post(*_):
        return {"documents": {"a": {"property_name": "物件A"}}}

    monkeypatch.setattr(reader, "post", post)
    with pytest.raises(CloudError, match="CORPUS_CHANGED"):
        await reader.property_names(MODEL)
    assert reader._catalogs == {}


async def test_concurrent_requests_share_the_same_verified_catalog(monkeypatch):
    reader = PineconeReader(Settings(_env_file=None))
    model = reader.binding["models"][MODEL]
    model.update(count=1, ids_sha256=hashlib.sha256(b'["a"]').hexdigest())
    calls = 0

    async def post(*_):
        nonlocal calls
        calls += 1
        await asyncio.sleep(0)
        return {"documents": {"a": {"property_name": "物件A"}}}

    monkeypatch.setattr(reader, "post", post)
    lineage, names = await asyncio.gather(
        reader.collection_fingerprint(MODEL), reader.property_names(MODEL)
    )
    assert lineage == (model["source_collection_id"], 1)
    assert names == ["物件A"]
    assert calls == 1


async def test_saved_corpus_selects_old_namespace_and_rejects_unknown(monkeypatch):
    history = json.loads((ROOT / "packages/contracts/vector-history.json").read_text("utf-8"))
    old = history["bindings"][history["legacy"]]

    async def post(self, model, operation, body):
        assert self.binding["namespace"] == old["namespace"]
        return {"documents": {"old": document("old")}}

    monkeypatch.setattr(PineconeReader, "post", post)
    reader = PineconeReader(Settings(_env_file=None))
    assert (await reader.get_chunks_for_corpus(MODEL, ["old"], history["legacy"]))[0][
        "chunk_id"
    ] == "old"
    with pytest.raises(CloudError, match="UNKNOWN_SAVED_CORPUS"):
        await reader.get_chunks_for_corpus(MODEL, ["old"], "f" * 64)
