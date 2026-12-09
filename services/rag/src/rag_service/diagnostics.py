"""Operations-only checks, completely separate from experiment runs and demo chat."""

import asyncio
import json
import logging
from collections.abc import AsyncIterator
from contextlib import aclosing
from time import monotonic
from typing import Literal
from uuid import UUID

from rag_service.cloud import CloudError, LlmDelta, OpenAIAdapter
from rag_service.contracts import Contract, EventBase, RagEvent
from rag_service.pinecone_reader import vector_reader
from rag_service.settings import Settings

logger = logging.getLogger(__name__)


class DiagnosticRequest(Contract):
    version: Literal[1]
    execution_id: UUID
    mode: Literal["transport", "openai", "chroma"]


class ProbeOutput(Contract):
    ok: bool


async def check_events(settings: Settings, request: DiagnosticRequest) -> AsyncIterator[dict]:
    yield {"type": "progress", "stage": "generation"}
    if request.mode == "transport":
        for text in ["通信確認です。", "RAG回答ではありません。"]:
            await asyncio.sleep(settings.diagnostics_chunk_delay_seconds)
            yield {"type": "delta", "text": text}
    elif request.mode == "chroma":
        summaries = await vector_reader(settings).inspect()
        # No source text, IDs, vectors, or secret connection details in the output.
        yield {
            "type": "delta",
            "text": f"{settings.vector_backend}: {len(summaries)} collections checked.",
        }
    else:
        adapter = OpenAIAdapter(settings)
        try:
            parsed = await adapter.structured(
                "Return ok=true for this connection check.", "Connection check only.", ProbeOutput
            )
            if not parsed.ok:
                raise CloudError("OPENAI_PROBE_FAILED")
            async with aclosing(
                adapter.stream_text(
                    "Say 接続確認 in Japanese. No other content.", "Connection check only."
                )
            ) as stream:
                async for event in stream:
                    if isinstance(event, LlmDelta):
                        yield {"type": "delta", "text": event.text}
        finally:
            await adapter.close()
    yield {"type": "completed", "cited_ranks": []}


async def diagnostic_sse(settings: Settings, request: DiagnosticRequest):
    sequence = 0
    started = monotonic()
    task = None
    async with aclosing(check_events(settings, request)) as source:
        try:
            while True:
                if task is None:
                    task = asyncio.create_task(anext(source))
                remaining = settings.rag_total_timeout_seconds - (monotonic() - started)
                if remaining <= 0:
                    raise TimeoutError
                done, _ = await asyncio.wait(
                    {task}, timeout=min(settings.sse_heartbeat_seconds, remaining)
                )
                if done:
                    try:
                        payload = task.result()
                    except StopAsyncIteration:
                        break
                    task = None
                else:
                    payload = {"type": "heartbeat"}
                event = {
                    **EventBase(
                        version=1, execution_id=request.execution_id, sequence=sequence
                    ).model_dump(mode="json"),
                    **payload,
                }
                RagEvent.model_validate(event)
                sequence += 1
                encoded = json.dumps(event, ensure_ascii=False)
                yield f"event: {event['type']}\ndata: {encoded}\n\n"
        except asyncio.CancelledError:
            logger.info("diagnostic_cancelled execution_id=%s", request.execution_id)
            raise
        except Exception as error:
            code = "UPSTREAM_TIMEOUT" if isinstance(error, TimeoutError) else "SERVICE_UNAVAILABLE"
            logger.warning(
                "diagnostic_failed execution_id=%s mode=%s code=%s",
                request.execution_id,
                request.mode,
                str(error) if isinstance(error, CloudError) else code,
            )
            event = {
                "version": 1,
                "execution_id": str(request.execution_id),
                "sequence": sequence,
                "type": "error",
                "code": code,
                "stage": "transport",
                "retryable": True,
            }
            yield f"event: error\ndata: {json.dumps(event)}\n\n"
        finally:
            if task is not None:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
