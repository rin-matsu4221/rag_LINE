import asyncio
import json
from unittest.mock import AsyncMock

import httpx
import pytest
from pydantic import ValidationError
from rag_service.cloud import CloudError
from rag_service.embeddings import SarashinaEmbedder, SarashinaHttpError
from rag_service.pipeline import Pipeline
from rag_service.settings import Settings
from rag_service.spec import model_definition
from test_pipeline import Chroma, Llm, collect, config, request


def result(vector=None, **changes):
    return {
        "model": "sarashina3-embedding",
        "data": [{"index": 0, "embedding": [0.5] * 1536 if vector is None else vector}],
        **changes,
    }


async def test_official_request_uses_raw_query_task_type_and_dedicated_key():
    seen = []

    def handler(req):
        seen.append(req)
        return httpx.Response(200, json=result())

    settings = config(sarashina_api_key="sarashina-test-key", openai_api_key="other-key")
    provider = SarashinaEmbedder(
        settings, httpx.AsyncClient(transport=httpx.MockTransport(handler))
    )
    try:
        assert await provider.embed("sarashina3-embedding", "物件Aのスーパー") == [0.5] * 1536
        assert str(seen[0].url) == "https://api.sarashina.ai/v1/embeddings"
        assert seen[0].headers["authorization"] == "Bearer sarashina-test-key"
        assert json.loads(seen[0].content) == {
            "model": "sarashina3-embedding",
            "input": "物件Aのスーパー",
            "task_type": "RETRIEVAL_QUERY",
        }
    finally:
        await provider.close()


@pytest.mark.parametrize(
    "body",
    [
        result([0.1]),
        result([0] * 1536),
        result([True] * 1536),
        result(["secret-text"] * 1536),
        result(data=[]),
        result(model="different-model"),
        {"error": "secret-upstream-text"},
    ],
)
async def test_malformed_response_is_rejected_without_exposing_payload(body):
    client = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json=body))
    )
    provider = SarashinaEmbedder(config(sarashina_api_key="secret-key"), client)
    try:
        with pytest.raises(CloudError) as caught:
            await provider.embed("sarashina3-embedding", "q")
        assert "secret" not in str(caught.value)
    finally:
        await provider.close()


@pytest.mark.parametrize("status", [302, 401, 429, 500])
async def test_http_failures_do_not_retry_redirect_or_expose_upstream_errors(status):
    calls = []

    def handler(req):
        calls.append(req)
        return httpx.Response(
            status,
            headers={"location": "https://other.invalid"},
            json={"error": "secret-upstream-text"},
        )

    provider = SarashinaEmbedder(
        config(sarashina_api_key="secret-key"),
        httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )
    try:
        with pytest.raises(SarashinaHttpError, match="^SARASHINA_EMBEDDING_FAILED$") as caught:
            await provider.embed("sarashina3-embedding", "q")
        assert caught.value.status == status
        assert len(calls) == 1
    finally:
        await provider.close()


async def test_timeout_and_cancellation_release_request():
    released = asyncio.Event()

    async def handler(_):
        try:
            await asyncio.sleep(10)
        finally:
            released.set()

    provider = SarashinaEmbedder(
        config(sarashina_api_key="test", sarashina_timeout_seconds=0.01),
        httpx.AsyncClient(transport=httpx.MockTransport(handler)),
    )
    try:
        with pytest.raises(CloudError, match="SARASHINA_TIMEOUT"):
            await provider.embed("sarashina3-embedding", "q")
        assert released.is_set()
        provider.settings.sarashina_timeout_seconds = 10
        task = asyncio.create_task(provider.embed("sarashina3-embedding", "q"))
        await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        await provider.close()


async def test_missing_key_fails_without_network():
    provider = SarashinaEmbedder(config())
    with pytest.raises(CloudError, match="SARASHINA_NOT_CONFIGURED"):
        await provider.embed("sarashina3-embedding", "q")
    assert provider.client is None
    assert "SARASHINA_API_KEY" in Settings(_env_file=None).missing_cloud_configuration()


async def test_pipeline_routes_sarashina_without_local_gpu_or_openai_embedding():
    provider = AsyncMock()
    provider.embed.return_value = [0.5] * 1536
    bge = AsyncMock()
    bge.embed.side_effect = AssertionError("GPU must not be called")
    llm, chroma = Llm(), Chroma()
    pipeline = Pipeline(config(), llm=llm, chroma=chroma, bge=bge, sarashina=provider)
    events = await collect(pipeline, request(embedding_model="sarashina3-embedding"))
    provider.embed.assert_awaited_once_with("sarashina3-embedding", "物件Aについて")
    bge.embed.assert_not_awaited()
    assert not llm.queries
    assert events[-1]["type"] == "completed"
    assert next(e for e in events if e["type"] == "retrieval")["collection"] == (
        "property-chunks-sarashina3-embedding"
    )
    assert "embedding_info" not in next(e for e in events if e["type"] == "metrics")
    await pipeline.close()
    provider.close.assert_awaited_once()


def test_ruri_is_history_only_and_not_a_generation_request():
    with pytest.raises(ValidationError):
        request(embedding_model="cl-nagoya/ruri-v3-310m")
    with pytest.raises(ValueError):
        model_definition("cl-nagoya/ruri-v3-310m")
    assert model_definition("cl-nagoya/ruri-v3-310m", allow_legacy=True)["collection"] == (
        "property-chunks-ruri"
    )
