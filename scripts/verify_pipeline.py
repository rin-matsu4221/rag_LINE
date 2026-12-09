"""Small live smoke test of each provider; no formal conversations or DB writes."""

import argparse
import asyncio
import json
from uuid import uuid4

from rag_service.contracts import RagRequest
from rag_service.pipeline import Pipeline
from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC


async def main(providers, require_catalog=False):
    pipeline = Pipeline(Settings())
    summaries = []
    try:
        for model in RESEARCH_SPEC["models"]:
            if providers != "all" and model["provider"] != providers:
                continue
            names = await pipeline.chroma.property_names(model["id"]) if require_catalog else []
            if require_catalog and not names:
                raise RuntimeError("LIVE_PROPERTY_CATALOG_EMPTY")
            request = RagRequest(
                version=1,
                execution_id=uuid4(),
                client_request_id=uuid4(),
                embedding_model=model["id"],
                query=(f"{names[0]}について、" if names else "") + "資料で確認できる設備を1つだけ教えてください。",
                history=[],
            )
            terminal, chunks, metrics, scoped = None, 0, None, False
            async for event in pipeline.events(request):
                if event["type"] == "retrieval":
                    chunks = len(event["chunks"])
                    scoped = bool(names) and event["property_names"] == [names[0]] and bool(chunks) and all(c["property_name"] == names[0] for c in event["chunks"])
                if event["type"] == "metrics":
                    metrics = event
                if event["type"] in {"completed", "error"}:
                    terminal = event
            if not terminal or terminal["type"] != "completed":
                raise RuntimeError("LIVE_RAG_PROVIDER_FAILED")
            if require_catalog and not scoped:
                raise RuntimeError("LIVE_PROPERTY_SCOPE_MISMATCH")
            summaries.append(
                {
                    "embedding_model": model["id"],
                    "chunks": chunks,
                    "cited_ranks": terminal["cited_ranks"],
                    "response_model": metrics["response_model"],
                    "reasoning_effort": metrics["reasoning_effort"],
                    "catalog_verified": bool(names),
                    "property_scope_verified": scoped,
                }
            )
        print(json.dumps({"live_pipeline_checks": summaries}))
    finally:
        await pipeline.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="実API・読取専用Chromaによる最小RAG検証")
    parser.add_argument("--providers", choices=["all", "local", "openai"], default="all")
    parser.add_argument("--require-catalog", action="store_true")
    arguments = parser.parse_args()
    try:
        asyncio.run(main(arguments.providers, arguments.require_catalog))
    except Exception:
        print("LIVE_PIPELINE_CHECK_FAILED: upstream details and source text suppressed.")
        raise SystemExit(1) from None
