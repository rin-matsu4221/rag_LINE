import hashlib
import json
from types import SimpleNamespace

import pytest

pytest.importorskip("deepeval")

from rag_service.settings import Settings
from rag_service.spec import ROOT

from evaluation.batch import evaluate_run, restore_evidence, score_metric
from evaluation.judge import ResponsesJudge


class EmptyClaimsJudge:
    # Actual DeepEval standard metric, mocked LLM responses, no external judge.
    def get_model_name(self):
        return "mock-only"


async def test_actual_deepeval_zero_claims_raw_score_is_not_official_perfect_score():
    from deepeval.metrics import FaithfulnessMetric
    from deepeval.models import DeepEvalBaseLLM
    from deepeval.test_case import LLMTestCase

    class Judge(DeepEvalBaseLLM):
        def load_model(self):
            return self

        def get_model_name(self):
            return "mock-only"

        def generate(self, prompt, schema=None):
            fields = schema.model_fields
            return schema.model_validate(
                {key: "no claims" if key == "reason" else [] for key in fields}
            )

        async def a_generate(self, prompt, schema=None):
            return self.generate(prompt, schema)

    metric = FaithfulnessMetric(
        model=Judge(), include_reason=True, strict_mode=False, eval_mode="llm"
    )
    value = await score_metric(
        "faithfulness",
        metric,
        LLMTestCase(
            input="質問", actual_output="資料から確認できません", retrieval_context=["根拠"]
        ),
    )
    assert value["status"] == "not_applicable" and value["score"] is None
    assert value["diagnostics"]["raw_score"] == 1
    assert value["diagnostics"]["claims_count"] == 0


async def test_successful_zero_is_distinct_from_api_failure():
    class Metric:
        score, reason, claims, verdicts = 0, "zero", ["claim"], []

        async def a_measure(self, *args, **kwargs):
            pass

    value = await score_metric("faithfulness", Metric(), None)
    assert value["score"] == 0 and value["status"] == "completed"

    class Failure(Metric):
        async def a_measure(self, *args, **kwargs):
            raise RuntimeError("private upstream details")

    failed = await score_metric("faithfulness", Failure(), None)
    assert failed["score"] is None and failed["status"] == "failed"
    assert "private" not in str(failed)


async def test_saved_evidence_is_exact_and_modified_source_is_rejected():
    class Reader:
        async def get_chunks(self, model, ids):
            assert ids == ["saved-id"]
            return [{"metadata": {"source_text": "根拠"}}]

    run = {
        "embedding_model": "text-embedding-3-small",
        "collection": "property-chunks-openai-small",
        "chunks": [
            {
                "chunk_id": "saved-id",
                "rank": 1,
                "evidence_sha256": hashlib.sha256("根拠".encode()).hexdigest(),
            }
        ],
    }
    assert await restore_evidence(Reader(), run) == ["根拠"]
    run["chunks"][0]["evidence_sha256"] = "0" * 64
    with pytest.raises(Exception, match="EVIDENCE_CHANGED"):
        await restore_evidence(Reader(), run)


async def test_labeled_evidence_restores_the_property_and_detects_label_changes():
    case = json.loads((ROOT / "tests/fixtures/evidence.json").read_text("utf-8"))[0]
    metadata = {"source_text": case["source_text"], "property_name": case["property_name"]}

    class Reader:
        async def get_chunks(self, model, ids):
            return [{"metadata": metadata}]

    run = {
        "embedding_model": "text-embedding-3-small",
        "collection": "property-chunks-openai-small",
        "prompt_version": "rag-answer-v5",
        "chunks": [{"chunk_id": "saved-id", "rank": 1, "evidence_sha256": case["labeled_hash"]}],
    }
    assert await restore_evidence(Reader(), run) == [case["labeled_content"]]
    metadata["property_name"] = "別物件"
    with pytest.raises(Exception, match="EVIDENCE_CHANGED"):
        await restore_evidence(Reader(), run)


async def test_completed_metrics_are_skipped_and_zero_context_is_null():
    class Reader:
        async def get_chunks(self, model, ids):
            return []

    run = {
        "embedding_model": "text-embedding-3-small",
        "collection": "property-chunks-openai-small",
        "chunks": [],
        "rewritten_query": "保存された質問",
        "actual_output": "保存された回答",
        "evaluation": {"faithfulnessStatus": "completed", "answerRelevancyStatus": "completed"},
    }
    value = await evaluate_run(run, Reader(), None)
    assert list(value) == ["contextual_relevancy"]
    assert value["contextual_relevancy"]["status"] == "not_applicable"
    assert value["contextual_relevancy"]["score"] is None


async def test_responses_judge_sync_and_async_use_schema_and_common_settings():
    from pydantic import BaseModel

    class Parsed(BaseModel):
        ok: bool

    calls = []

    def parse(**kwargs):
        calls.append(kwargs)
        return SimpleNamespace(status="completed", output_parsed=Parsed(ok=True))

    async def a_parse(**kwargs):
        return parse(**kwargs)

    sync = SimpleNamespace(responses=SimpleNamespace(parse=parse))
    asynchronous = SimpleNamespace(responses=SimpleNamespace(parse=a_parse))
    judge = ResponsesJudge(Settings(_env_file=None), sync, asynchronous)
    assert judge.generate("standard prompt", schema=Parsed).ok
    assert (await judge.a_generate("standard prompt", schema=Parsed)).ok
    for call in calls:
        assert call["model"] == "gpt-6-luna" and call["reasoning"] == {"effort": "medium"}
        assert (
            call["text_format"] is Parsed
            and call["input"] == "standard prompt"
            and not call["store"]
        )
        assert "temperature" not in call and "top_p" not in call
