import hashlib
import json

import pytest

from evaluation.batch import restore_evidence
from evaluation.development import (
    FrozenReader,
    atomic_save,
    load_snapshot,
    resume_report,
    summarize,
)


def test_development_snapshot_rejects_formal_and_duplicate_cases(tmp_path):
    path = tmp_path / "input.json"
    data = {"dataset": "rag-line-development-evaluation-v1", "mode": "experiment", "cases": []}
    path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="DEVELOPMENT_SNAPSHOT_REQUIRED"):
        load_snapshot(path)
    data.update(mode="development", cases=[{"case_id": "same"}, {"case_id": "same"}])
    path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="INVALID_DEVELOPMENT_CASES"):
        load_snapshot(path)


async def test_frozen_evidence_checks_original_hash_without_external_reader():
    reader = FrozenReader({"source-1": {"source_text": "根拠"}})
    run = {
        "embedding_model": "text-embedding-3-small",
        "collection": "property-chunks-openai-small",
        "chunks": [
            {
                "chunk_id": "source-1",
                "rank": 1,
                "evidence_sha256": hashlib.sha256("根拠".encode()).hexdigest(),
            }
        ],
    }
    assert await restore_evidence(reader, run) == ["根拠"]
    reader.sources["source-1"]["source_text"] = "変更"
    with pytest.raises(Exception, match="EVIDENCE_CHANGED"):
        await restore_evidence(reader, run)


def test_resume_binds_results_to_both_input_and_settings(tmp_path):
    path = tmp_path / "result.json"
    original = resume_report(path, "input-sha", {"version": 1})
    atomic_save(path, original)
    assert resume_report(path, "input-sha", {"version": 1}) == original
    with pytest.raises(ValueError, match="EVALUATION_RESUME_CONFLICT"):
        resume_report(path, "changed", {"version": 1})
    with pytest.raises(ValueError, match="EVALUATION_RESUME_CONFLICT"):
        resume_report(path, "input-sha", {"version": 2})


def test_summary_does_not_turn_failure_or_not_applicable_into_zero():
    result = summarize(
        {
            "cases": {
                str(i): {"metrics": {"faithfulness": value}}
                for i, value in enumerate(
                    [
                        {"status": "completed", "score": 0},
                        {"status": "failed", "score": None},
                        {"status": "not_applicable", "score": None},
                    ]
                )
            }
        }
    )
    assert result["faithfulness"] == {"completed": 1, "failed": 1, "not_applicable": 1, "mean": 0}
