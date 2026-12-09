import json
from copy import deepcopy
from typing import get_args

import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker
from pydantic import ValidationError
from rag_service.contracts import RagEvent, RagRequest
from rag_service.main import create_app
from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC, ROOT, EmbeddingModel, model_definition

from scripts.export_contracts import schema_for

FIXTURE = json.loads((ROOT / "tests/fixtures/wire.json").read_text("utf-8"))
INVALID = json.loads((ROOT / "tests/fixtures/invalid-wire.json").read_text("utf-8"))


@pytest.mark.parametrize("item", INVALID)
def test_shared_semantic_invalid_fixtures(item):
    if item["kind"] == "request":
        base, model = FIXTURE["request"], RagRequest
    else:
        base = next(event for event in FIXTURE["events"] if event["type"] == item["kind"])
        model = RagEvent
    with pytest.raises(ValidationError):
        model.model_validate({**base, **item["patch"]})


def test_model_registry():
    assert set(get_args(EmbeddingModel)) == {m["id"] for m in RESEARCH_SPEC["models"]}
    assert [m["dimensions"] for m in RESEARCH_SPEC["models"]] == [1536, 1024, 1536, 3072]
    assert model_definition("sarashina3-embedding")["query_task_type"] == "RETRIEVAL_QUERY"
    assert model_definition("BAAI/bge-m3")["collection"] == "property-chunks-bge-m3"
    with pytest.raises(ValueError):
        model_definition("unknown")


@pytest.mark.parametrize("name,model", [("rag-request", RagRequest), ("rag-event", RagEvent)])
def test_generated_schemas_are_current(name, model):
    assert (ROOT / f"packages/contracts/schemas/{name}.schema.json").read_text(
        "utf-8"
    ) == schema_for(model)


def test_wire_fixture_in_both_validators():
    for _name, model, values in [
        ("rag-request", RagRequest, [FIXTURE["request"]]),
        ("rag-event", RagEvent, FIXTURE["events"]),
    ]:
        schema = json.loads(schema_for(model))
        Draft202012Validator.check_schema(schema)
        validator = Draft202012Validator(schema, format_checker=FormatChecker())
        for value in values:
            model.model_validate_json(json.dumps(value))
            validator.validate(value)


def test_rewrite_failure_must_use_original_query():
    event = deepcopy(FIXTURE["events"][3])
    event.update(rewrite_status="failed", rewrite_error_code="TIMEOUT")
    assert RagEvent.model_validate(event).root.rewritten_query == event["original_query"]
    event["rewritten_query"] = "invented property"
    with pytest.raises(ValidationError):
        RagEvent.model_validate(event)


def test_history_requires_complete_five_pairs():
    request = deepcopy(FIXTURE["request"])
    request["history"] = [{"role": "user", "content": "質問"}]
    with pytest.raises(ValidationError):
        RagRequest.model_validate(request)
    request["history"] = [
        {"role": "user", "content": "質問"},
        {"role": "assistant", "content": "回答"},
    ] * 5
    RagRequest.model_validate(request)
    request["history"] *= 2
    with pytest.raises(ValidationError):
        RagRequest.model_validate(request)


@pytest.mark.parametrize(
    "updates",
    [
        {"embedding_model": "wrong"},
        {"query": " "},
        {"api_key": "secret"},
    ],
)
def test_invalid_requests(updates):
    with pytest.raises(ValidationError):
        RagRequest.model_validate({**FIXTURE["request"], **updates})


def test_zero_retrieval_is_valid_and_rank_order_is_preserved():
    event = deepcopy(FIXTURE["events"][4])
    RagEvent.model_validate(event)
    chunk = {
        "chunk_id": "opaque-id",
        "rank": 2,
        "distance": 0.2,
        "source_text": "根拠",
        "context": None,
        "property_name": None,
        "evidence_sha256": "a" * 64,
    }
    event["chunks"] = [chunk]
    with pytest.raises(ValidationError):
        RagEvent.model_validate(event)


def test_liveness_is_not_external_readiness():
    client = TestClient(create_app(Settings(_env_file=None)))
    assert client.get("/health/live").json() == {"status": "alive"}
    assert client.get("/health/ready").status_code == 503
    assert client.get("/docs").status_code == 404
    assert client.post("/v1/rag").status_code == 503


def test_service_auth_has_no_bypass():
    client = TestClient(create_app(Settings(_env_file=None, rag_service_token="x" * 32)))
    assert client.get("/health/ready").status_code == 401
    assert client.get("/health/ready", headers={"Authorization": "Bearer wrong"}).status_code == 401
    response = client.get("/health/ready", headers={"Authorization": "Bearer " + "x" * 32})
    assert response.status_code == 503
    assert response.json()["code"] == "SERVICE_NOT_CONFIGURED"


def test_settings_defaults_validation_and_secret_redaction():
    assert Settings(_env_file=ROOT / ".env.example").rag_max_concurrent_requests == 1
    settings = Settings(_env_file=None, openai_api_key="secret-key")
    assert settings.answer_model == "gpt-6-luna"
    assert settings.reasoning_effort == "medium"
    assert settings.rag_max_concurrent_requests == 1
    assert settings.rag_max_wait_seconds == 60
    assert "secret-key" not in repr(settings)
    assert "CHROMA_API_KEY" in settings.missing_cloud_configuration()
    with pytest.raises(ValidationError):
        Settings(_env_file=None, fastapi_host="0.0.0.0")
    with pytest.raises(ValidationError):
        Settings(_env_file=None, rag_max_wait_seconds=-1)
