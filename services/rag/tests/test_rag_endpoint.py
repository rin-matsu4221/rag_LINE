import json

from fastapi.testclient import TestClient
from rag_service.main import create_app
from rag_service.pipeline import Pipeline

from services.rag.tests.test_pipeline import Chroma, Llm, config, request


def test_authenticated_rag_endpoint_streams_valid_correlated_events():
    settings = config(rag_service_token="endpoint-test-token-long-enough-32")
    pipeline = Pipeline(settings, llm=Llm(), chroma=Chroma())
    body = request().model_dump(mode="json")
    with TestClient(create_app(settings, pipeline)) as client:
        assert client.post("/v1/rag", json=body).status_code == 401
        response = client.post(
            "/v1/rag",
            json=body,
            headers={"Authorization": "Bearer endpoint-test-token-long-enough-32"},
        )
    assert response.status_code == 200
    events = [
        json.loads(line.removeprefix("data: "))
        for line in response.text.splitlines()
        if line.startswith("data: ")
    ]
    assert events[-1]["type"] == "completed"
    assert [event["sequence"] for event in events] == list(range(len(events)))
    assert all(event["execution_id"] == body["execution_id"] for event in events)
