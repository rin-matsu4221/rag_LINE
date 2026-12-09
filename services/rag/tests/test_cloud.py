import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx2
import pytest
from openai import AsyncOpenAI
from rag_service.cloud import CATALOG_PAGE_SIZE, ChromaReader, CloudError, LlmCompleted, LlmDelta, OpenAIAdapter
from rag_service.diagnostics import ProbeOutput
from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC


def response(text='{"ok":true}', status="completed"):
    return {
        "id": "resp_test",
        "object": "response",
        "created_at": 1,
        "model": "gpt-6-luna",
        "status": status,
        "parallel_tool_calls": False,
        "tool_choice": "auto",
        "tools": [],
        "output": [
            {
                "id": "msg_test",
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "content": [{"type": "output_text", "text": text, "annotations": []}],
            }
        ],
        "usage": {
            "input_tokens": 5,
            "output_tokens": 2,
            "total_tokens": 7,
            "input_tokens_details": {"cached_tokens": 0},
            "output_tokens_details": {"reasoning_tokens": 0},
        },
    }


def adapter(handler):
    client = AsyncOpenAI(
        api_key="test-only",
        max_retries=0,
        http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handler)),
    )
    return OpenAIAdapter(Settings(_env_file=None), client)


async def test_real_sdk_structured_serialization_and_parse():
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx2.Response(200, json=response())

    api = adapter(handler)
    try:
        assert (await api.structured("instructions", "input", ProbeOutput)).ok is True
        body = seen[0]
        assert body["model"] == "gpt-6-luna"
        assert body["reasoning"] == {"effort": "medium"}
        assert body["store"] is False
        assert body["text"]["format"]["type"] == "json_schema"
        assert body["text"]["format"]["strict"] is True
        assert "temperature" not in body and "top_p" not in body
    finally:
        await api.close()


@pytest.mark.parametrize("result", [response("not json"), response(status="incomplete")])
async def test_invalid_structured_output_is_never_success(result):
    api = adapter(lambda _: httpx2.Response(200, json=result))
    try:
        with pytest.raises(CloudError):
            await api.structured("instructions", "input", ProbeOutput)
    finally:
        await api.close()


async def test_real_sdk_stream_events_and_usage():
    events = [
        {
            "type": "response.output_text.delta",
            "delta": "接続確認",
            "item_id": "msg_test",
            "output_index": 0,
            "content_index": 0,
            "sequence_number": 0,
            "logprobs": [],
        },
        {"type": "response.completed", "response": response("接続確認"), "sequence_number": 1},
    ]
    content = "".join("data: " + json.dumps(event) + "\n\n" for event in events)
    api = adapter(
        lambda _: httpx2.Response(
            200, headers={"content-type": "text/event-stream"}, content=content.encode()
        )
    )
    try:
        result = [event async for event in api.stream_text("instruction", "input")]
        assert result == [LlmDelta("接続確認"), LlmCompleted("gpt-6-luna", 5, 2)]
    finally:
        await api.close()


async def test_stream_eof_without_completion_and_api_error():
    api = adapter(
        lambda _: httpx2.Response(200, headers={"content-type": "text/event-stream"}, content=b"")
    )
    try:
        with pytest.raises(CloudError, match="OPENAI_STREAM_INTERRUPTED"):
            _ = [event async for event in api.stream_text("i", "q")]
    finally:
        await api.close()
    api = adapter(lambda _: httpx2.Response(500, json={"error": {"message": "secret-content"}}))
    try:
        with pytest.raises(CloudError) as error:
            await api.structured("i", "q", ProbeOutput)
        assert "secret-content" not in str(error.value)
    finally:
        await api.close()


async def test_embedding_dimensions_and_local_model_rejection():
    api = adapter(
        lambda _: httpx2.Response(
            200,
            json={
                "data": [{"index": 0, "embedding": [0.1], "object": "embedding"}],
                "model": "text-embedding-3-small",
                "object": "list",
                "usage": {"prompt_tokens": 1, "total_tokens": 1},
            },
        )
    )
    try:
        with pytest.raises(CloudError, match="EMBEDDING_DIMENSION_MISMATCH"):
            await api.embed("text-embedding-3-small", "q")
        with pytest.raises(CloudError, match="NOT_AN_OPENAI"):
            await api.embed("BAAI/bge-m3", "q")
    finally:
        await api.close()


def fake_reader(space="cosine"):
    async def get_collection(name, embedding_function):
        assert embedding_function is None
        model = next(
            m
            for m in RESEARCH_SPEC["models"] + RESEARCH_SPEC["legacy_models"]
            if m["collection"] == name
        )
        return SimpleNamespace(
            configuration={"hnsw": {"space": space}},
            get=AsyncMock(
                return_value={
                    "ids": ["id1"],
                    "documents": ["retrieval"],
                    "metadatas": [{"source_text": "evidence", "property_name": "property"}],
                    "embeddings": [[0.1] * model["dimensions"]],
                }
            ),
            count=AsyncMock(return_value=10),
            query=AsyncMock(return_value={"ids": [[]]}),
        )

    client = SimpleNamespace(get_collection=AsyncMock(side_effect=get_collection))
    return ChromaReader(Settings(_env_file=None), client), client


async def test_read_only_inspection_checks_all_four_collections():
    reader, client = fake_reader()
    result = await reader.inspect()
    assert len(result) == 4 and client.get_collection.call_count == 4
    assert "evidence" not in json.dumps(result)
    assert [s["dimensions"] for s in result] == [1536, 1024, 1536, 3072]


async def test_property_catalog_obeys_cloud_limit_and_reads_every_page():
    reader, client = fake_reader()
    collection = await client.get_collection(name="property-chunks-openai-large", embedding_function=None)
    calls = []

    async def get_page(*, limit, offset, include):
        assert limit <= 300 and include == ["metadatas"]
        calls.append(offset)
        count = min(limit, max(0, 601 - offset))
        return {"ids": [str(offset + i) for i in range(count)], "metadatas": [{"property_name": f"property-{offset // 300}"}] * count}

    collection.get = get_page
    client.get_collection.side_effect = None
    client.get_collection.return_value = collection
    assert await reader.property_names("text-embedding-3-large") == ["property-0", "property-1", "property-2"]
    assert calls == [0, CATALOG_PAGE_SIZE, CATALOG_PAGE_SIZE * 2]
    assert await reader.property_names("text-embedding-3-large") == ["property-0", "property-1", "property-2"]
    assert len(calls) == 3
    collection.count.return_value = 602

    async def expanded_page(*, limit, offset, include):
        result = await get_page(limit=limit, offset=offset, include=include)
        if offset == 600:
            result["ids"].append("additional-chunk")
            result["metadatas"].append({"property_name": "new-building"})
        return result

    collection.get = expanded_page
    assert await reader.property_names("text-embedding-3-large") == ["new-building", "property-0", "property-1", "property-2"]


async def test_property_catalog_does_not_cache_a_failed_later_page():
    reader, client = fake_reader()
    collection = await client.get_collection(name="property-chunks-openai-large", embedding_function=None)
    fail = True

    async def get_page(*, limit, offset, include):
        if offset and fail:
            raise CloudError("SYNTHETIC_PAGE_FAILURE")
        count = 300 if offset == 0 else 1
        return {"ids": [str(offset + i) for i in range(count)], "metadatas": [{"property_name": "first" if offset == 0 else "last"}] * count}

    collection.get = get_page
    client.get_collection.side_effect = None
    client.get_collection.return_value = collection
    with pytest.raises(CloudError, match="SYNTHETIC_PAGE_FAILURE"):
        await reader.property_names("text-embedding-3-large")
    assert "text-embedding-3-large" not in reader._property_cache
    fail = False
    assert await reader.property_names("text-embedding-3-large") == ["first", "last"]


async def test_non_cosine_and_missing_chunks_fail_closed():
    reader, _ = fake_reader("l2")
    with pytest.raises(CloudError, match="CHROMA_REQUIRES_COSINE"):
        await reader.inspect()
    reader, _ = fake_reader()
    with pytest.raises(CloudError, match="CHROMA_CHUNK_MISSING"):
        await reader.get_chunks("BAAI/bge-m3", ["missing"])


async def test_historical_ruri_citations_remain_readable_but_cannot_be_queried():
    reader, client = fake_reader()
    chunks = await reader.get_chunks("cl-nagoya/ruri-v3-310m", ["id1"])
    assert chunks[0]["metadata"]["source_text"] == "evidence"
    assert client.get_collection.call_args.kwargs["name"] == "property-chunks-ruri"
    with pytest.raises(ValueError, match="UNKNOWN_EMBEDDING_MODEL"):
        await reader.query("cl-nagoya/ruri-v3-310m", [0.1] * 768, [])


async def test_query_uses_explicit_vectors_and_top_five_and_optional_filter():
    reader, client = fake_reader()
    collection = await client.get_collection(
        name="property-chunks-sarashina3-embedding", embedding_function=None
    )
    client.get_collection.side_effect = None
    client.get_collection.return_value = collection
    client.get_collection.reset_mock()
    await reader.query("sarashina3-embedding", [0.1] * 1536, [])
    assert collection.query.call_args.kwargs["n_results"] == 5
    assert "query_texts" not in collection.query.call_args.kwargs
    assert "where" not in collection.query.call_args.kwargs
    collection.count.return_value = 3
    await reader.query("sarashina3-embedding", [0.1] * 1536, ["known"])
    assert collection.query.call_args.kwargs["n_results"] == 3
    assert collection.query.call_args.kwargs["where"] == {"property_name": {"$in": ["known"]}}
    assert client.get_collection.await_count == 1
    assert collection.count.await_count == 2
    assert collection.query.await_count == 2


async def test_chroma_timeout_cancels_sdk_await():
    cancelled = asyncio.Event()

    async def slow(**_):
        try:
            await asyncio.sleep(10)
        finally:
            cancelled.set()

    reader = ChromaReader(
        Settings(_env_file=None, chroma_timeout_seconds=0.01),
        SimpleNamespace(get_collection=AsyncMock(side_effect=slow)),
    )
    with pytest.raises(CloudError, match="CHROMA_TIMEOUT"):
        await reader.inspect()
    assert cancelled.is_set()


async def test_async_cloud_factory_has_tls_and_token_and_explicit_tenant(monkeypatch):
    _, client = fake_reader()
    factory = AsyncMock(return_value=client)
    monkeypatch.setattr("chromadb.AsyncHttpClient", factory)
    settings = Settings(
        _env_file=None,
        chroma_api_key="test-only",
        chroma_tenant="tenant",
        chroma_database="database",
    )
    assert len(await ChromaReader(settings).inspect()) == 4
    options = factory.call_args.kwargs
    assert options["host"] == "api.trychroma.com" and options["ssl"] is True
    assert options["headers"] == {"X-Chroma-Token": "test-only"}
    assert options["tenant"] == "tenant" and options["database"] == "database"
    assert options["settings"].chroma_server_ssl_verify is True
    assert options["settings"].anonymized_telemetry is False
