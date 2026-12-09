"""Compare retrieval on fixed public-property questions without writing Neon or LINE."""

import argparse
import asyncio
import json
from contextlib import aclosing
from statistics import median
from time import monotonic
from uuid import uuid4

from rag_service.cloud import LlmCompleted, LlmDelta, OpenAIAdapter
from rag_service.contracts import RagRequest
from rag_service.pipeline import Pipeline
from rag_service.settings import Settings
from rag_service.spec import RESEARCH_SPEC

CASES = [
    (
        "kumagawa-plan",
        "kumagawa",
        "久万川のBタイプは洋室がそれぞれ何畳ですか。間取り図も見たいです。",
        ["6eaf23b8ae06d3985ad5fe38"],
    ),
    (
        "takajo-plan",
        "takajo",
        "鷹匠のBタイプの洋室とリビング・ダイニングの広さを、間取り図と一緒に教えてください。",
        ["e69d82af45f353b43228c683"],
    ),
    (
        "parking-map",
        "both",
        "久万川で、車とバイクを停める場所がどこか図で見せて。",
        ["b0de6d3fc0c0d441db5fe367"],
    ),
    (
        "parking-cost",
        "both",
        "鷹匠の駐車場は平面と機械式がそれぞれ何台で、月額はいくらからいくらですか。",
        ["333ac02e8e635c512b5c77af"],
    ),
    (
        "coop",
        "kumagawa",
        "久万川からコープよしだまで歩くと何分ですか。",
        ["c9a4293a9b2732a15b000363"],
    ),
    (
        "waste-comparison",
        "both",
        "久万川と鷹匠で毎日捨てられるごみの種類を比較してください。",
        [
            "7d0fdca14873bc09cdff312b",
            "9b4020662a81e976237f7649|19028cc65f18be263d37f4da|6af6a642752a102271cce342",
        ],
    ),
    (
        "sink-comparison",
        "both",
        "久万川も鷹匠もバルコニーに流しはありますか。付いていないタイプがあれば教えてください。",
        ["bd8d8923e585fe2e4088c12b", "7291511331b25b7eecde63c4"],
    ),
    (
        "transit-comparison",
        "both",
        "久万川からJR高知駅まで、鷹匠から高知城前電停まで、それぞれ徒歩何分ですか。",
        [
            "0d9f30a1dd629156f711f25a|676685bc78e13f997d421a6d|85cf906b99df1fa5d0b36d34|36304a6df27d23bc308e97d1|0a61b38682faeea8a120d6db",
            "5b2fa55108b25dd6fd6d1509|12274104dd0dab35b0e1fdad",
        ],
    ),
]


class RetrievalProbe(OpenAIAdapter):
    async def stream_text(self, instructions, payload):
        yield LlmDelta("検索検証")
        yield LlmCompleted(self.settings.answer_model, None, None)


async def compare(pipeline, model):
    modes = ("baseline", "rerank_shared", "rerank_scoped")
    observations = {mode: [] for mode in modes}
    for i, (case, property_mode, query, expected) in enumerate(CASES):
        # Rotate treatment order to reduce the effect of connection warm-up.
        for mode in modes[i % 3 :] + modes[: i % 3]:
            request = RagRequest(
                version=1,
                execution_id=uuid4(),
                client_request_id=uuid4(),
                embedding_model=model,
                query=query,
                history=[],
                property_mode=property_mode,
                retrieval_mode=None if mode == "baseline" else mode,
            )
            started = monotonic()
            observation = None
            async with aclosing(pipeline.events(request)) as events:
                async for event in events:
                    if event["type"] == "progress" and event["stage"] == "property_filter":
                        started = monotonic()
                    if event["type"] == "retrieval":
                        elapsed = round((monotonic() - started) * 1000, 1)
                        ids = {chunk["chunk_id"].rsplit("-", 1)[-1] for chunk in event["chunks"]}
                        found = sum(bool(ids.intersection(group.split("|"))) for group in expected)
                        observation = (found == len(expected), found, elapsed)
                    if event["type"] == "metrics" and observation is not None:
                        observations[mode].append(observation)
                        print(
                            json.dumps(
                                {
                                    "model": model,
                                    "mode": mode,
                                    "case": case,
                                    "found": observation[1],
                                    "expected": len(expected),
                                    "elapsed_ms": observation[2],
                                    "rerank": event.get("rerank"),
                                }
                            ),
                            flush=True,
                        )
                        break
                    if event["type"] == "error":
                        print(
                            json.dumps(
                                {
                                    "model": model,
                                    "mode": mode,
                                    "case": case,
                                    "error": event["code"],
                                    "stage": event["stage"],
                                }
                            ),
                            flush=True,
                        )
                        break
    for mode, rows in observations.items():
        print(
            json.dumps(
                {
                    "model": model,
                    "mode": mode,
                    "valid_cases": len(rows),
                    "complete": sum(row[0] for row in rows),
                    "requirements_hit": sum(row[1] for row in rows),
                    "median_ms": median(row[2] for row in rows) if rows else None,
                }
            ),
            flush=True,
        )
    return all(len(rows) == len(CASES) for rows in observations.values())


async def main(models):
    settings = Settings()
    if settings.vector_backend != "pinecone" or settings.app_mode != "development":
        raise SystemExit("A development Pinecone configuration is required")
    pipeline = Pipeline(settings, llm=RetrievalProbe(settings))
    try:
        if not pipeline.chroma.binding["namespace"].startswith("web-rebuild-20261202-v1-"):
            raise SystemExit("The ground truth is for the 2026-12-02 corpus")
        # Two parallel question streams, as on the currently published bot.
        for i in range(0, len(models), 2):
            if not all(
                await asyncio.gather(*(compare(pipeline, model) for model in models[i : i + 2]))
            ):
                raise SystemExit(1)
    finally:
        await pipeline.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    available = [model["id"] for model in RESEARCH_SPEC["models"]]
    parser.add_argument("--model", action="append", choices=available)
    asyncio.run(main(parser.parse_args().model or available))
