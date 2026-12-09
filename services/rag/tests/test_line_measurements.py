import asyncio
from datetime import datetime

from rag_service.cloud import LlmCompleted
from rag_service.pipeline import Pipeline

from services.rag.tests.test_pipeline import Chroma, Llm, collect, config


async def test_line_measurements_use_rag_start_not_limiter_wait_or_progress():
    pipeline = Pipeline(config(), llm=Llm(delay=0.02), chroma=Chroma())
    # A real limiter delay; server TTFT must not include it.
    async with pipeline.limiter.slot():
        task = asyncio.create_task(collect(pipeline))
        await asyncio.sleep(0.04)
    events = await task
    metrics = next(e for e in events if e["type"] == "metrics")
    line = metrics["line_measurements"]
    assert metrics["timings"]["wait_ms"] >= 30
    assert line["server_ttft_ms"] >= 15
    assert 0 <= line["server_ttft_ms"] <= line["rag_processing_ms"]
    assert metrics["timings"]["server_total_ms"] >= (
        metrics["timings"]["wait_ms"] + line["rag_processing_ms"]
    )
    assert (
        datetime.fromisoformat(line["rag_started_at"])
        <= datetime.fromisoformat(line["answer_first_generated_at"])
        <= datetime.fromisoformat(line["answer_generation_completed_at"])
    )
    assert events[0]["type"] == "progress"


async def test_failed_generation_does_not_fabricate_normal_completion_metrics():
    class EmptyLlm(Llm):
        async def stream_text(self, instructions, payload):
            yield LlmCompleted("gpt-6-luna", None, None)

    events = await collect(Pipeline(config(), llm=EmptyLlm(), chroma=Chroma()))
    assert events[-1]["type"] == "error"
    assert not any(e["type"] == "metrics" for e in events)
