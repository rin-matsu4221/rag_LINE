import asyncio
import hashlib
import json
from contextlib import aclosing
from uuid import uuid4

import pytest
from rag_service.cloud import CloudError, LlmCompleted, LlmDelta
from rag_service.contracts import RagEvent, RagRequest
from rag_service.limiter import BusyError, FairLimiter
from rag_service.pipeline import (
    PROPERTY_NAMES,
    Pipeline,
    PropertySearchQueries,
    RewriteOutput,
    ScopedRewriteOutput,
    pipeline_sse,
    property_filter,
)
from rag_service.settings import Settings
from rag_service.spec import QUESTION_EXAMPLES_BY_MODE, RESEARCH_SPEC


class Llm:
    def __init__(self, rewrite_failure=False, text="根拠に基づく回答[1]", delay=0):
        self.rewrite_failure, self.text, self.delay = rewrite_failure, text, delay
        self.queries = []
        self.structured_calls = 0
        self.generation_calls = 0

    async def structured(self, instructions, payload, schema):
        self.structured_calls += 1
        if self.rewrite_failure:
            raise CloudError("TEST_REWRITE_FAILURE")
        return RewriteOutput(rewritten_query=json.loads(payload)["query"])

    async def embed(self, model, query):
        self.queries.append(query)
        return [0.0] * (1536 if model.endswith("small") else 3072)

    async def stream_text(self, instructions, payload):
        self.generation_calls += 1
        self.input = json.loads(payload)
        await asyncio.sleep(self.delay)
        yield LlmDelta(self.text)
        yield LlmCompleted("gpt-6-luna", 10, 5)

    async def close(self):
        pass


class Chroma:
    def __init__(self, empty=False, fail=False):
        self.empty, self.fail = empty, fail

    async def property_names(self, model):
        return ["物件A", "物件AB", "物件B"]

    async def query(self, model, vector, names):
        self.names, self.model = names, model
        if self.fail:
            raise CloudError("TEST_CHROMA_FAILURE")
        if self.empty:
            return {key: [[]] for key in ["ids", "metadatas", "distances"]}
        return {
            "ids": [["saved-id"]],
            "metadatas": [[{"source_text": "原文\n根拠", "property_name": "物件A"}]],
            "distances": [[0.2]],
        }


def config(**changes):
    return Settings(_env_file=None, **{"prompt_version":"rag-answer-v7", **changes})


def request(**changes):
    return RagRequest(
        version=1,
        execution_id=uuid4(),
        client_request_id=uuid4(),
        embedding_model=changes.pop("embedding_model", "text-embedding-3-small"),
        query=changes.pop("query", "物件Aについて"),
        history=changes.pop("history", []),
        **changes,
    )


async def collect(pipeline, body=None):
    events = [event async for event in pipeline.events(body or request())]
    for i, event in enumerate(events):
        RagEvent.model_validate(
            {"version": 1, "execution_id": str(uuid4()), "sequence": i, **event}
        )
    return events


async def test_pipeline_records_exact_evidence_and_metrics():
    llm, chroma = Llm(), Chroma()
    events = await collect(Pipeline(config(), llm=llm, chroma=chroma))
    assert events[-1] == {"type": "completed", "cited_ranks": [1]}
    retrieval = next(e for e in events if e["type"] == "retrieval")
    assert (
        retrieval["chunks"][0]["evidence_sha256"]
        == hashlib.sha256(
            '{"property_name":"物件A","source_text":"原文\\n根拠"}'.encode()
        ).hexdigest()
    )
    assert llm.input["evidence"] == [
        {"rank": 1, "property_name": "物件A", "source_text": "原文\n根拠", "images": []}
    ]
    assert chroma.names == ["物件A"]
    metrics = next(e for e in events if e["type"] == "metrics")
    assert metrics["response_model"] == "gpt-6-luna"
    assert metrics["reasoning_effort"] == "medium"
    assert "embedding_info" not in metrics
    assert metrics["input_tokens"] == 10 and metrics["output_tokens"] == 5
    assert all(value >= 0 for value in metrics["timings"].values())
    assert llm.structured_calls == 1 and llm.generation_calls == 1


@pytest.mark.parametrize("mode", ["kumagawa", "takajo", "both"])
async def test_selected_scope_restricts_search_and_balances_comparison(mode):
    class ScopedReader(Chroma):
        async def query(self, model, vector, names):
            assert len(names) == 1
            name = names[0]
            return {
                "ids": [[f"{name}-{i}" for i in range(5)]],
                "documents": [["資料"] * 5],
                "metadatas": [[{"source_text": "資料", "property_name": name} for _ in range(5)]],
                "distances": [[i / 10 + (0.5 if name == PROPERTY_NAMES["takajo"] else 0) for i in range(5)]],
            }

    events = await collect(Pipeline(config(), llm=Llm(), chroma=ScopedReader()), request(property_mode=mode))
    retrieval = next(e for e in events if e["type"] == "retrieval")
    expected = set(PROPERTY_NAMES.values()) if mode == "both" else {PROPERTY_NAMES[mode]}
    assert {item["property_name"] for item in retrieval["chunks"]} == expected
    assert len(retrieval["chunks"]) == 5
    assert events[-1]["type"] == "completed"


@pytest.mark.parametrize("scenario", ["scoped", "shared", "single", "timeout", "quota", "invalid", "few", "embedding_failure", "formal", "menu"])
async def test_rerank_budget_and_property_routing(scenario):
    class Reader:
        def __init__(self):
            self.calls = []
            self.reranks = []

        async def query(self, model, vector, names, *, top_k=5):
            name = names[0]
            self.calls.append((name, top_k))
            count = min(top_k, 1) if scenario == "few" else top_k
            return {
                "ids": [[f"{name}-{i}" for i in range(count)]],
                "documents": [[f"{name}資料{i}" for i in range(count)]],
                "metadatas": [[{"source_text": f"資料{i}", "property_name": name,
                    "source_url": f"https://example.com/{i}", "images": [{"id": f"figure-{i}", "sha256": "a" * 64, "display_sha256": "b" * 64}]} for i in range(count)]],
                "distances": [[i / 10 for i in range(count)]],
            }

        async def rerank(self, query, documents):
            self.reranks.append((query, documents))
            if scenario == "timeout":
                await asyncio.sleep(2)
            if scenario == "quota":
                raise CloudError("RERANK_RATE_LIMITED")
            if scenario == "invalid":
                raise CloudError("RERANK_INVALID_RESPONSE")
            return list(reversed(range(len(documents))))

    class ScopeLlm(Llm):
        async def structured(self, instructions, payload, schema):
            self.structured_calls += 1
            data = {"rewritten_query": json.loads(payload)["query"]}
            if schema is ScopedRewriteOutput:
                data["property_queries"] = PropertySearchQueries(kumagawa="久万川の流し", takajo="鷹匠の流し")
            return schema(**data)

        async def embed(self, model, query):
            if scenario == "embedding_failure" and query == "鷹匠の流し":
                raise CloudError("TEST_EMBEDDING_FAILED")
            return await super().embed(model, query)

    llm, reader = ScopeLlm(), Reader()
    query = "両物件の流しを比較して。"
    if scenario == "single":
        query = "久万川のBタイプの間取りを見せて。"
    if scenario == "menu":
        query = "各物件のプランごとの間取りについて教えて。"
    body = request(query=query, property_mode="both", retrieval_mode="rerank_shared" if scenario == "shared" else "rerank_scoped")
    result = await collect(Pipeline(config(vector_backend="pinecone", app_mode="experiment" if scenario == "formal" else "development"), llm=llm, chroma=reader), body)
    assert result[-1]["type"] == "completed"
    evidence = next(event for event in result if event["type"] == "retrieval")["chunks"]
    metrics = next(event for event in result if event["type"] == "metrics")
    assert [chunk["rank"] for chunk in evidence] == list(range(1, len(evidence) + 1))
    assert all(chunk["source_url"] and chunk["images"] for chunk in evidence)
    if scenario == "formal":
        assert "rerank" not in metrics and not reader.reranks
        assert [limit for _, limit in reader.calls] == [5, 5]
        return
    meta = metrics["rerank"]
    if scenario == "single":
        assert reader.calls == [(PROPERTY_NAMES["kumagawa"], 15)]
        assert meta["strategy"] == "single" and len(llm.queries) == 1
    else:
        assert {chunk["property_name"] for chunk in evidence} == set(PROPERTY_NAMES.values())
        assert [limit for _, limit in reader.calls] == [8, 8]
        assert sorted(meta["candidates_by_property"].values()) == ([1, 1] if scenario == "few" else [7, 8])
    if scenario == "few":
        assert not reader.reranks and meta["status"] == "skipped"
    else:
        assert len(reader.reranks) == 1 and len(reader.reranks[0][1]) == 15
    if scenario in {"timeout", "quota", "invalid"}:
        assert meta["status"] == "fallback"
        assert meta["reason"] == {"timeout": "timeout", "quota": "rate_limited", "invalid": "invalid_response"}[scenario]
        assert all(chunk["chunk_id"].endswith("-0") for chunk in evidence[:2])
    if scenario == "embedding_failure":
        assert meta["strategy"] == "shared" and meta["scope_fallback"] == "embedding_failed"
        assert query in llm.queries
    if scenario == "scoped":
        assert meta["strategy"] == "scoped" and set(llm.queries) == {"久万川の流し", "鷹匠の流し"}
    if scenario == "menu":
        assert len(llm.queries) == 2 and llm.structured_calls == 0


@pytest.mark.parametrize("model", [item["id"] for item in RESEARCH_SPEC["models"]])
async def test_skipping_rewrite_keeps_search_evidence_and_images(model):
    query = "久万川のプランごとの間取りについて教えて。"

    class Embedder(Llm):
        async def embed(self, model, query, **kwargs):
            return await super().embed(model, query)

    class Reader(Chroma):
        async def collection_fingerprint(self, model):
            return "collection", 5

        async def query(self, model, vector, names):
            assert names == [PROPERTY_NAMES["kumagawa"]]
            return {
                "ids": [[f"plan-{i}" for i in range(5)]],
                "metadatas": [[{
                    "source_text": f"間取りプラン{i}",
                    "property_name": names[0],
                    "images": [{"id": f"figure-{i}", "sha256": "a" * 64, "display_sha256": "b" * 64}],
                } for i in range(5)]],
                "distances": [[0.1 * i for i in range(5)]],
            }

    comparison = []
    for skip in (False, True):
        llm = Embedder()
        pipeline = Pipeline(config(rewrite_skip_question_examples=skip), llm=llm, chroma=Reader(), sarashina=llm, bge=llm)
        result = await collect(pipeline, request(query=query, property_mode="kumagawa", embedding_model=model))
        rewrite = next(event for event in result if event["type"] == "rewrite")
        assert rewrite["rewrite_status"] == ("skipped" if skip else "unchanged")
        assert rewrite["rewritten_query"] == query
        assert llm.queries == [query]
        assert llm.generation_calls == 1
        assert llm.structured_calls == (0 if skip else 1)
        if skip:
            assert rewrite["rewrite_ms"] == 0
        comparison.append([event for event in result if event["type"] in {"retrieval", "completed"}])
    assert comparison[0] == comparison[1]


@pytest.mark.parametrize("mode,query", [
    (mode, query) for mode, queries in QUESTION_EXAMPLES_BY_MODE.items() for query in sorted(queries)
])
async def test_all_exact_menu_questions_skip_rewrite(mode, query):
    llm = Llm()
    result = await collect(Pipeline(config(), llm=llm, chroma=Chroma(empty=True)), request(query=query, property_mode=mode))
    rewrite = next(event for event in result if event["type"] == "rewrite")
    assert rewrite["rewrite_status"] == "skipped"
    assert llm.structured_calls == 0


@pytest.mark.parametrize("mode,query,expect_clarification", [
    (None, "各物件のプランごとの間取りについて教えて。", False),
    ("kumagawa", "各物件のプランごとの間取りについて教えて。", False),
    ("kumagawa", "久万川のプランごとの間取りについて教えて", False),
    ("kumagawa", "Bタイプは？", False),
    ("kumagawa", "そこは？", False),
    ("kumagawa", "鷹匠のプランごとの間取りについて教えて。", True),
])
async def test_nonmatching_queries_follow_the_existing_path(mode, query, expect_clarification):
    llm = Llm()
    result = await collect(Pipeline(config(), llm=llm, chroma=Chroma(empty=True)), request(query=query, property_mode=mode))
    rewrite = next(event for event in result if event["type"] == "rewrite")
    assert rewrite["rewrite_status"] == "unchanged"
    assert llm.structured_calls == (0 if expect_clarification else 1)
    assert bool(rewrite["clarification_question"]) == expect_clarification


async def test_catalog_and_embedding_overlap_before_filtered_search():
    embed_started = asyncio.Event()

    class Catalog(Chroma):
        async def property_names(self, model):
            await asyncio.wait_for(embed_started.wait(), timeout=2)
            return await super().property_names(model)

    class Embedder(Llm):
        async def embed(self, model, query):
            embed_started.set()
            return await super().embed(model, query)

    catalog = Catalog()
    events = await collect(Pipeline(config(), llm=Embedder(), chroma=catalog))
    assert events[-1]["type"] == "completed"
    assert catalog.names == ["物件A"]


async def test_catalog_failure_never_silently_searches_without_property_filter():
    class BrokenCatalog(Chroma):
        async def property_names(self, model):
            raise CloudError("CHROMA_TIMEOUT")

        async def query(self, model, vector, names):
            raise AssertionError("Search must not run with changed conditions")

    llm = Llm()
    events = await collect(Pipeline(config(), llm=llm, chroma=BrokenCatalog()))
    assert events[-1] == {"type": "error", "code": "PROPERTY_CATALOG_UNAVAILABLE", "stage": "property_filter", "retryable": True}
    assert llm.generation_calls == 0 and not llm.queries


@pytest.mark.parametrize("model", ["sarashina3-embedding", "BAAI/bge-m3", "text-embedding-3-small"])
async def test_clarification_reuses_rewrite_without_search_embedding_or_second_llm(model):
    question = "どの物件について、近くのスーパーをお調べしますか？"

    class ClarifyingLlm(Llm):
        async def structured(self, instructions, payload, schema):
            self.structured_calls += 1
            return RewriteOutput(
                rewritten_query=json.loads(payload)["query"], clarification_question=question
            )

    class Unused:
        def __getattr__(self, name):
            raise AssertionError(f"Unnecessary call: {name}")

    llm = ClarifyingLlm()
    events = await collect(
        Pipeline(config(), llm=llm, chroma=Unused(), bge=Unused()),
        request(embedding_model=model),
    )
    assert llm.structured_calls == 1 and llm.generation_calls == 0 and llm.queries == []
    assert next(event for event in events if event["type"] == "delta")["text"] == question
    assert events[-1] == {"type": "completed", "cited_ranks": []}
    metrics = next(event for event in events if event["type"] == "metrics")
    assert "embedding_info" not in metrics
    assert metrics["input_tokens"] is None and metrics["output_tokens"] is None
    for stage in ["property_filter_ms", "embedding_ms", "search_ms", "generation_ms"]:
        assert metrics["timings"][stage] is None


async def test_invalid_clarification_keeps_the_existing_rewrite_failure_fallback():
    class InvalidLlm(Llm):
        async def structured(self, instructions, payload, schema):
            return RewriteOutput(
                rewritten_query="勝手に選んだ物件", clarification_question="どの物件？"
            )

    llm = InvalidLlm()
    events = await collect(Pipeline(config(), llm=llm, chroma=Chroma()))
    rewrite = next(event for event in events if event["type"] == "rewrite")
    assert rewrite["rewrite_status"] == "failed" and rewrite["clarification_question"] is None
    assert llm.queries == [rewrite["original_query"]]
    assert events[-1]["type"] == "completed"


async def test_property_labels_stay_with_their_own_chunks_even_when_text_matches():
    class Properties(Chroma):
        async def query(self, model, vector, names):
            return {
                "ids": [["first", "second"]],
                "metadatas": [
                    [
                        {"source_text": "スーパーまで徒歩7分", "property_name": "物件A"},
                        {"source_text": "スーパーまで徒歩7分", "property_name": "物件B"},
                    ]
                ],
                "distances": [[0.1, 0.2]],
            }

    llm = Llm()
    events = await collect(Pipeline(config(), llm=llm, chroma=Properties()))
    assert llm.input["evidence"] == [
        {"rank": 1, "property_name": "物件A", "source_text": "スーパーまで徒歩7分", "images": []},
        {"rank": 2, "property_name": "物件B", "source_text": "スーパーまで徒歩7分", "images": []},
    ]
    chunks = next(event for event in events if event["type"] == "retrieval")["chunks"]
    assert chunks[0]["evidence_sha256"] != chunks[1]["evidence_sha256"]


async def test_rewrite_failure_continues_with_exact_original_query():
    llm = Llm(rewrite_failure=True)
    events = await collect(Pipeline(config(), llm=llm, chroma=Chroma()))
    rewrite = next(e for e in events if e["type"] == "rewrite")
    assert rewrite["rewrite_status"] == "failed"
    assert rewrite["rewritten_query"] == rewrite["original_query"] == llm.queries[0]
    assert events[-1]["type"] == "completed"


async def test_missing_property_label_is_not_invented_from_the_question():
    class Unlabeled(Chroma):
        async def query(self, model, vector, names):
            result = await super().query(model, vector, names)
            result["metadatas"][0][0].pop("property_name")
            return result

    llm = Llm()
    events = await collect(Pipeline(config(), llm=llm, chroma=Unlabeled()))
    assert llm.input["evidence"][0]["property_name"] is None
    assert events[-1]["type"] == "completed"


async def test_zero_retrieval_is_normal_generation_without_citations():
    llm = Llm(text="資料から確認できません。")
    events = await collect(Pipeline(config(), llm=llm, chroma=Chroma(empty=True)))
    assert llm.input["evidence"] == []
    assert events[-1] == {"type": "completed", "cited_ranks": []}


@pytest.mark.parametrize(
    "llm,chroma,code",
    [
        (Llm(text="架空の引用[9]"), Chroma(), "GENERATION_FAILED"),
        (Llm(), Chroma(fail=True), "CHROMA_FAILED"),
    ],
)
async def test_pipeline_failures_are_terminal_and_never_completed(llm, chroma, code):
    events = await collect(Pipeline(config(), llm=llm, chroma=chroma))
    assert events[-1]["type"] == "error"
    assert events[-1]["code"] == code
    assert not any(e["type"] == "completed" for e in events)


def test_property_filter_never_guesses_and_handles_overlapping_names():
    known = ["物件A", "物件AB", "物件B"]
    assert property_filter("物件ABの設備", known) == ["物件AB"]
    assert property_filter("物件Aと物件Bを比較", known) == ["物件A", "物件B"]
    assert property_filter("その物件は？", known) == []
    assert property_filter("物件Zの設備", known) == []
    assert property_filter("物件Aではなく物件B", known) == []


async def test_fifo_limiter_timeout_and_cancel_do_not_leak_permits():
    limiter = FairLimiter(1, 0.05)
    order = []

    async def work(i):
        async with limiter.slot():
            order.append(i)
            await asyncio.sleep(0)

    async with limiter.slot():
        tasks = [asyncio.create_task(work(i)) for i in range(3)]
        await asyncio.sleep(0)
        tasks[1].cancel()
        await asyncio.gather(tasks[1], return_exceptions=True)
    await asyncio.gather(tasks[0], tasks[2])
    assert order == [0, 2]
    async with limiter.slot():
        with pytest.raises(BusyError):
            async with limiter.slot():
                pass
    assert limiter.active == 0 and not limiter.waiters


async def test_sse_heartbeat_and_total_timeout_release_slot():
    pipeline = Pipeline(
        config(rag_total_timeout_seconds=0.06, sse_heartbeat_seconds=0.01),
        llm=Llm(delay=1),
        chroma=Chroma(),
    )
    frames = [frame async for frame in pipeline_sse(pipeline, request())]
    assert any("event: heartbeat" in frame for frame in frames)
    assert "UPSTREAM_TIMEOUT" in frames[-1]
    assert pipeline.limiter.active == 0


async def test_disconnected_stream_releases_common_limiter():
    pipeline = Pipeline(config(), llm=Llm(), chroma=Chroma())
    async with aclosing(pipeline_sse(pipeline, request())) as source:
        await anext(source)
        await anext(source)
    assert pipeline.limiter.active == 0
