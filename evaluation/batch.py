"""Resumable, metric-level retry against a scoped Next.js API. No DB credentials."""

import argparse
import asyncio
import math
import os
from importlib.metadata import version
from urllib.parse import urlparse

import httpx
from rag_service.cloud import CloudError
from rag_service.evidence import evidence_content, evidence_hash
from rag_service.pinecone_reader import vector_reader
from rag_service.settings import Settings
from rag_service.spec import model_definition

from evaluation.judge import ResponsesJudge

METRICS = ("faithfulness", "answer_relevancy", "contextual_relevancy")


def result(status, score=None, reason=None, **diagnostics):
    return {"status": status, "score": score, "reason": reason, "diagnostics": diagnostics}


async def restore_evidence(reader, run):
    if (
        model_definition(run["embedding_model"], allow_legacy=True)["collection"]
        != run["collection"]
    ):
        raise CloudError("SAVED_COLLECTION_MISMATCH")
    saved = run["chunks"]
    if [c["rank"] for c in saved] != list(range(1, len(saved) + 1)) or len(saved) > 5:
        raise CloudError("SAVED_RANKS_INVALID")
    ids = [c["chunk_id"] for c in saved]
    if hasattr(reader, "get_chunks_for_corpus"):
        chunks = await reader.get_chunks_for_corpus(run["embedding_model"], ids, run.get("corpus_binding"))
    else:
        chunks = await reader.get_chunks(run["embedding_model"], ids)
    context = []
    for chunk, item in zip(chunks, saved, strict=True):
        metadata = chunk.get("metadata") or {}
        text, name = metadata.get("source_text"), metadata.get("property_name")
        name = name if isinstance(name, str) else None
        prompt_version = run.get("prompt_version", "rag-answer-v4")
        if (
            not isinstance(text, str)
            or evidence_hash(text, name, prompt_version, metadata.get("images", [])) != item["evidence_sha256"]
        ):
            raise CloudError("EVIDENCE_CHANGED")
        context.append(evidence_content(text, name, prompt_version, metadata.get("images", [])))
    return context


async def score_metric(name, metric, case):
    try:
        await metric.a_measure(case, _show_indicator=False)
        raw = metric.score
        diagnostic = {
            "raw_score": raw,
            "claims_count": len(getattr(metric, "claims", [])),
            "verdict_count": len(getattr(metric, "verdicts", [])),
        }
        reason = (metric.reason or "")[:8000]
        # DeepEval 4.2.8's score_qag_verdicts returns 1 for no verdicts.
        # Retain that raw result but do not call zero factual claims fully faithful.
        if name == "faithfulness" and not getattr(metric, "claims", None):
            return result("not_applicable", reason=reason, **diagnostic)
        if not isinstance(raw, (int, float)) or not math.isfinite(raw) or not 0 <= raw <= 1:
            raise CloudError("INVALID_METRIC_SCORE")
        return result("completed", float(raw), reason, **diagnostic)
    except Exception:
        return result("failed", reason="METRIC_API_FAILED", error_code="METRIC_API_FAILED")


async def evaluate_run(run, reader, judge, metric_classes=None):
    from deepeval.metrics import (
        AnswerRelevancyMetric,
        ContextualRelevancyMetric,
        FaithfulnessMetric,
    )
    from deepeval.test_case import LLMTestCase

    constructors = metric_classes or dict(
        zip(
            METRICS,
            [FaithfulnessMetric, AnswerRelevancyMetric, ContextualRelevancyMetric],
            strict=True,
        )
    )
    existing = run.get("evaluation") or {}
    fields = {
        "faithfulness": "faithfulnessStatus",
        "answer_relevancy": "answerRelevancyStatus",
        "contextual_relevancy": "contextualRelevancyStatus",
    }
    needed = [
        name
        for name in METRICS
        if existing.get(fields[name]) not in {"completed", "not_applicable"}
    ]
    if not needed:
        return {}
    try:
        context = await restore_evidence(reader, run)
    except Exception:
        return {
            name: result(
                "failed", reason="EVIDENCE_RESTORE_FAILED", error_code="EVIDENCE_RESTORE_FAILED"
            )
            for name in needed
        }
    case = LLMTestCase(
        input=run["rewritten_query"], actual_output=run["actual_output"], retrieval_context=context
    )
    output = {}
    for name in needed:
        if name == "contextual_relevancy" and not context:
            output[name] = result("not_applicable", reason="NO_RETRIEVAL_CONTEXT", context_count=0)
            continue
        metric = constructors[name](
            model=judge, include_reason=True, strict_mode=False, async_mode=True, eval_mode="llm"
        )
        output[name] = await score_metric(name, metric, case)
    return output


async def main(limit: int | None = None):
    settings = Settings()
    token = os.getenv("EVALUATION_API_TOKEN", "")
    base = os.getenv("EVALUATION_API_URL", "http://127.0.0.1:3100").rstrip("/")
    if base not in {"http://127.0.0.1:3100", "http://localhost:3100"}:
        raise CloudError("LINE_EVALUATION_REQUIRES_SEPARATE_LOOPBACK_3100")
    parsed = urlparse(base)
    if (
        parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.path not in {"", "/"}
    ):
        raise CloudError("INVALID_EVALUATION_API_URL")
    if parsed.scheme != "https" and not (
        parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
    ):
        raise CloudError("EVALUATION_REQUIRES_HTTPS_OR_LOOPBACK")
    if len(token) < 32 or version("deepeval") != "4.2.8":
        raise CloudError("EVALUATION_NOT_CONFIGURED")
    config = os.getenv("EVALUATION_CONFIG_VERSION", "deepeval-v2")
    reader, cursor, processed = vector_reader(settings), None, 0
    async with httpx.AsyncClient(
        headers={"Authorization": f"Bearer {token}"}, timeout=60, follow_redirects=False
    ) as client:
        while True:
            params = {"config_version": config}
            if cursor:
                params["after"] = cursor
            response = await client.get(f"{base}/api/admin/evaluations", params=params)
            if response.status_code != 200:
                raise CloudError("EVALUATION_EXPORT_FAILED")
            page = response.json()
            if page.get("dataset") != "rag-line-research-v1":
                raise CloudError("WRONG_EVALUATION_DATASET")
            for run in page["runs"]:
                override = os.getenv("DEEPEVAL_MODEL", "")
                if override and override != run["response_model"]:
                    raise CloudError("JUDGE_MUST_MATCH_GENERATION")
                judge = ResponsesJudge(
                    settings.model_copy(
                        update={
                            "answer_model": run["response_model"],
                            "reasoning_effort": run["reasoning_effort"],
                        }
                    )
                )
                try:
                    metrics = await evaluate_run(run, reader, judge)
                finally:
                    await judge.close()
                if metrics:
                    saved = await client.post(
                        f"{base}/api/admin/evaluations",
                        json={
                            "run_id": run["id"],
                            "config_version": config,
                            "evaluation_model": run["response_model"],
                            "reasoning_effort": run["reasoning_effort"],
                            "deepeval_version": "4.2.8",
                            "metrics": metrics,
                        },
                    )
                    if saved.status_code != 200:
                        raise CloudError("EVALUATION_SAVE_FAILED")
                processed += 1
                print(f"evaluation_processed run_id={run['id']}")
                if limit is not None and processed >= limit:
                    return
            cursor = page["nextCursor"]
            if not cursor:
                break
    print(f"evaluation_finished processed={processed}")


if __name__ == "__main__":
    # Settings reads the RAG .env; expose only evaluation options to this process.
    from dotenv import load_dotenv
    from rag_service.spec import ROOT

    load_dotenv(ROOT / "services/rag/.env", override=False)
    parser = argparse.ArgumentParser(description="実験終了後の保存根拠によるDeepEval採点")
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    if args.limit is not None and args.limit < 1:
        parser.error("--limit must be positive")
    try:
        asyncio.run(main(args.limit))
    except Exception as error:
        print(str(error) if isinstance(error, CloudError) else "EVALUATION_FAILED")
        raise SystemExit(1) from None
