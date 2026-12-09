import asyncio
import json
from uuid import uuid4

from fastapi.testclient import TestClient
from rag_service.contracts import RagEvent
from rag_service.diagnostics import DiagnosticRequest, diagnostic_sse
from rag_service.main import create_app
from rag_service.settings import Settings


def config(**kwargs):
    return Settings(
        _env_file=None,
        diagnostics_enabled=True,
        rag_service_token="x" * 32,
        diagnostics_chunk_delay_seconds=0,
        **kwargs,
    )


def payloads(text):
    return [json.loads(line[6:]) for line in text.splitlines() if line.startswith("data: ")]


def test_transport_endpoint_auth_and_real_asgi_stream():
    client = TestClient(create_app(config()))
    body = {"version": 1, "execution_id": str(uuid4()), "mode": "transport"}
    assert client.post("/v1/diagnostics/stream", json=body).status_code == 401
    response = client.post(
        "/v1/diagnostics/stream", json=body, headers={"Authorization": "Bearer " + "x" * 32}
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    events = payloads(response.text)
    for i, event in enumerate(events):
        RagEvent.model_validate(event)
        assert event["sequence"] == i and event["execution_id"] == body["execution_id"]
    assert events[-1]["type"] == "completed"
    assert "RAG回答ではありません" in response.text


def test_disabled_and_arbitrary_prompt_rejected():
    client = TestClient(create_app(Settings(_env_file=None, rag_service_token="x" * 32)))
    body = {"version": 1, "execution_id": str(uuid4()), "mode": "transport"}
    headers = {"Authorization": "Bearer " + "x" * 32}
    assert client.post("/v1/diagnostics/stream", json=body, headers=headers).status_code == 404
    client = TestClient(create_app(config()))
    assert (
        client.post(
            "/v1/diagnostics/stream", json={**body, "query": "not allowed"}, headers=headers
        ).status_code
        == 422
    )


async def test_heartbeat_and_timeout_cancel_pending_work(monkeypatch):
    cleaned = asyncio.Event()

    async def slow(*_):
        try:
            yield {"type": "progress", "stage": "generation"}
            await asyncio.sleep(10)
        finally:
            cleaned.set()

    monkeypatch.setattr("rag_service.diagnostics.check_events", slow)
    request = DiagnosticRequest(version=1, execution_id=uuid4(), mode="transport")
    result = "".join(
        [
            part
            async for part in diagnostic_sse(
                config(sse_heartbeat_seconds=0.005, rag_total_timeout_seconds=0.02), request
            )
        ]
    )
    events = payloads(result)
    assert any(e["type"] == "heartbeat" for e in events)
    assert events[-1]["type"] == "error" and events[-1]["code"] == "UPSTREAM_TIMEOUT"
    assert not any(e["type"] == "completed" for e in events)
    assert cleaned.is_set()


async def test_disconnect_closes_async_source(monkeypatch):
    cleaned = asyncio.Event()

    async def slow(*_):
        try:
            yield {"type": "progress", "stage": "generation"}
            await asyncio.sleep(10)
        finally:
            cleaned.set()

    monkeypatch.setattr("rag_service.diagnostics.check_events", slow)
    request = DiagnosticRequest(version=1, execution_id=uuid4(), mode="transport")
    stream = diagnostic_sse(config(sse_heartbeat_seconds=0.005), request)
    await anext(stream)
    await anext(stream)  # heartbeat while anext(source) is pending
    await stream.aclose()
    assert cleaned.is_set()


async def test_missing_openai_key_emits_failure_not_completion():
    request = DiagnosticRequest(version=1, execution_id=uuid4(), mode="openai")
    result = "".join([part async for part in diagnostic_sse(config(), request)])
    assert payloads(result)[-1]["type"] == "error"
    assert not any(e["type"] == "completed" for e in payloads(result))
