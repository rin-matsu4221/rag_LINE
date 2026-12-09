"""Offline development-only DeepEval runner. No DB client or result-upload endpoint."""

import argparse
import asyncio
import hashlib
import json
import logging
import os
import time
from datetime import UTC, datetime
from importlib.metadata import version
from pathlib import Path

from rag_service.settings import Settings

from evaluation.batch import METRICS, restore_evidence, score_metric
from evaluation.judge import ResponsesJudge

logging.disable(logging.CRITICAL)


def digest(value):
    return hashlib.sha256(
        json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def load_snapshot(path):
    raw = path.read_bytes()
    data = json.loads(raw)
    if (
        data.get("dataset") != "rag-line-development-evaluation-v1"
        or data.get("mode") != "development"
    ):
        raise ValueError("DEVELOPMENT_SNAPSHOT_REQUIRED")
    cases = data.get("cases", [])
    if not cases or len(cases) > 50 or len({c["case_id"] for c in cases}) != len(cases):
        raise ValueError("INVALID_DEVELOPMENT_CASES")
    if any(
        c.get("collection_mode") != "development"
        or not c.get("actual_output", "").strip()
        or not c.get("rewritten_query", "").strip()
        for c in cases
    ):
        raise ValueError("INVALID_DEVELOPMENT_CASE")
    return data, hashlib.sha256(raw).hexdigest()


class FrozenReader:
    def __init__(self, sources):
        self.sources = sources

    async def get_chunks(self, model, ids):
        return [{"metadata": self.sources[chunk_id]} for chunk_id in ids]


def atomic_save(path, report):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def resume_report(path, input_hash, settings):
    if path.exists():
        report = json.loads(path.read_text("utf-8"))
        if report.get("input_sha256") != input_hash or report.get("settings_hash") != digest(
            settings
        ):
            raise ValueError("EVALUATION_RESUME_CONFLICT")
        return report
    return {
        "dataset": "rag-line-development-evaluation-results-v1",
        "mode": "development",
        "started_at": datetime.now(UTC).isoformat(),
        "input_sha256": input_hash,
        "settings": settings,
        "settings_hash": digest(settings),
        "cases": {},
        "api_requests": 0,
        "research_rows_written": False,
    }


class TrackedJudge(ResponsesJudge):
    def __init__(self, settings, report):
        self.report = report
        super().__init__(settings)

    def count_request(self):
        if self.report["api_requests"] >= self.report["settings"]["request_budget"]:
            raise ValueError("EVALUATION_REQUEST_BUDGET_EXHAUSTED")
        self.report["api_requests"] += 1

    def generate(self, prompt, schema=None):
        self.count_request()
        return super().generate(prompt, schema)

    async def a_generate(self, prompt, schema=None):
        self.count_request()
        return await super().a_generate(prompt, schema)


def summarize(report):
    metrics = {}
    for name in METRICS:
        values = [c["metrics"][name] for c in report["cases"].values() if name in c["metrics"]]
        scores = [v["score"] for v in values if v["status"] == "completed"]
        metrics[name] = {
            "completed": len(scores),
            "failed": sum(v["status"] == "failed" for v in values),
            "not_applicable": sum(v["status"] == "not_applicable" for v in values),
            "mean": sum(scores) / len(scores) if scores else None,
        }
    return metrics


async def main(input_path, output_path):
    from deepeval.metrics import (
        AnswerRelevancyMetric,
        ContextualRelevancyMetric,
        FaithfulnessMetric,
    )
    from deepeval.test_case import LLMTestCase

    if version("deepeval") != "4.2.8":
        raise ValueError("DEEPEVAL_VERSION_MISMATCH")
    snapshot, input_hash = load_snapshot(input_path)
    models = {(c["response_model"], c["reasoning_effort"]) for c in snapshot["cases"]}
    if len(models) != 1:
        raise ValueError("MIXED_JUDGE_CONDITIONS_REQUIRE_EXPLICIT_DESIGN")
    model, effort = next(iter(models))
    settings = {
        "config_version": "development-deepeval-v1",
        "deepeval_version": "4.2.8",
        "judge_model": model,
        "reasoning_effort": effort,
        "metrics": list(METRICS),
        "input_policy": "rewritten-query-single-turn",
        "strict_mode": False,
        "async_mode": True,
        "include_reason": True,
        "persist_reason": False,
        "eval_mode": "llm",
        "provider_store": False,
        "max_output_tokens": 8192,
        "provider_retries": 0,
        "request_budget": 200,
        "maximum_metric_attempts": 2,
        "metric_timeout_seconds": 240,
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    report = resume_report(output_path, input_hash, settings)
    reader = FrozenReader(snapshot["sources"])
    # Verify all sources before the first paid request; never judge altered evidence.
    contexts = {c["case_id"]: await restore_evidence(reader, c) for c in snapshot["cases"]}
    judge = TrackedJudge(
        Settings().model_copy(update={"answer_model": model, "reasoning_effort": effort}), report
    )
    constructors = dict(
        zip(
            METRICS,
            (FaithfulnessMetric, AnswerRelevancyMetric, ContextualRelevancyMetric),
            strict=True,
        )
    )
    consecutive_failures = 0
    try:
        for _pass in range(2):
            for case in snapshot["cases"]:
                entry = report["cases"].setdefault(
                    case["case_id"],
                    {
                        "sequence": case["sequence"],
                        "conversation": case["conversation"],
                        "embedding_model": case["embedding_model"],
                        "prompt_version": case["prompt_version"],
                        "metrics": {},
                    },
                )
                context = contexts[case["case_id"]]
                test_case = LLMTestCase(
                    input=case["rewritten_query"],
                    actual_output=case["actual_output"],
                    retrieval_context=context,
                )
                for name in METRICS:
                    old = entry["metrics"].get(name, {})
                    if (
                        old.get("status") in {"completed", "not_applicable"}
                        or old.get("attempts", 0) >= 2
                    ):
                        continue
                    before, started = report["api_requests"], time.monotonic()
                    if name == "contextual_relevancy" and not context:
                        value = {"status": "not_applicable", "score": None}
                    else:
                        metric = constructors[name](
                            model=judge,
                            include_reason=True,
                            strict_mode=False,
                            async_mode=True,
                            eval_mode="llm",
                        )
                        try:
                            async with asyncio.timeout(240):
                                value = await score_metric(name, metric, test_case)
                        except TimeoutError:
                            value = {"status": "failed", "score": None}
                    # Existing policy: do not persist judge reasons or intermediate claims.
                    entry["metrics"][name] = {
                        "status": value["status"],
                        "score": value["score"],
                        "attempts": old.get("attempts", 0) + 1,
                        "duration_ms": round((time.monotonic() - started) * 1000),
                        "api_requests": old.get("api_requests", 0)
                        + report["api_requests"]
                        - before,
                        "evaluated_at": datetime.now(UTC).isoformat(),
                    }
                    report["summary"] = summarize(report)
                    atomic_save(output_path, report)
                    print(
                        json.dumps(
                            {"case": case["case_id"], "metric": name, **entry["metrics"][name]},
                            ensure_ascii=False,
                        ),
                        flush=True,
                    )
                    consecutive_failures = (
                        consecutive_failures + 1 if value["status"] == "failed" else 0
                    )
                    if consecutive_failures >= 3:
                        raise ValueError("REPEATED_JUDGE_FAILURES_STOPPED")
        report["finished_at"] = datetime.now(UTC).isoformat()
        report["summary"] = summarize(report)
        report["status"] = (
            "completed"
            if all(
                v["failed"] == 0 and v["completed"] + v["not_applicable"] == len(snapshot["cases"])
                for v in report["summary"].values()
            )
            else "partial"
        )
        atomic_save(output_path, report)
        print(
            json.dumps(
                {
                    "result": report["status"],
                    "cases": len(report["cases"]),
                    "api_requests": report["api_requests"],
                    "summary": report["summary"],
                    "research_rows_written": False,
                }
            ),
            flush=True,
        )
        return 0 if report["status"] == "completed" else 2
    finally:
        await judge.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="開発テスト保存データの独立DeepEval採点。研究DBへは書き込まない。"
    )
    parser.add_argument(
        "--input", type=Path, default=Path("artifacts/deepeval-development-2026-11-09/input.json")
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("artifacts/deepeval-development-2026-11-09/results.json"),
    )
    args = parser.parse_args()
    try:
        raise SystemExit(asyncio.run(main(args.input, args.output)))
    except Exception as error:
        print(
            json.dumps(
                {
                    "result": "DEVELOPMENT_EVALUATION_STOPPED",
                    "error_type": type(error).__name__,
                    "details_suppressed": True,
                }
            ),
            flush=True,
        )
        raise SystemExit(1) from None
