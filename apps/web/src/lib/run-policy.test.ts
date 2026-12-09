import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isRagEvent, type RagEvent } from "@research/contracts";
import fixture from "../../../../tests/fixtures/wire.json";
import evidenceCases from "../../../../tests/fixtures/evidence.json";
import { citedRanks, evidenceContent, evidenceHash, RunProtocol } from "./run-policy";
function events(): RagEvent[] { return fixture.events.map((value) => { if (!isRagEvent(value))
    throw new Error("INVALID_FIXTURE"); return structuredClone(value); }); }
function protocol() { return new RunProtocol(fixture.request.query, fixture.request.embedding_model, "medium", "rag-answer-v1"); }
describe("run persistence protocol", () => {
    it("completes a clarification and rejects invented evidence or altered clarification text", () => {
        const question = "どの物件についてですか？";
        const metrics = events().find((event) => event.type === "metrics");
        if (!metrics)
            throw new Error();
        const common = { version: 1 as const, execution_id: fixture.request.execution_id, sequence: 0 };
        const prefix: RagEvent[] = [
            { ...common, type: "started", wait_ms: 0 },
            { ...common, type: "rewrite", original_query: "近くのスーパー", rewritten_query: "近くのスーパー", rewrite_status: "unchanged", rewrite_error_code: null, rewrite_ms: 1, clarification_question: question },
        ];
        const retrieval: RagEvent = { ...common, type: "retrieval", collection: "property-chunks-openai-small", property_names: [], chunks: [] };
        const run = new RunProtocol("近くのスーパー", "text-embedding-3-small", "medium", "rag-answer-v6");
        const trace: RagEvent[] = [...prefix, retrieval, { ...common, type: "delta", text: question }, { ...metrics, prompt_version: "rag-answer-v6" }, { ...common, type: "completed", cited_ranks: [] }];
        for (const event of trace)
            run.accept(event);
        assert.equal(run.terminal, true);
        assert.equal(run.clarificationQuestion, question);
        const incorrect = new RunProtocol("近くのスーパー", "text-embedding-3-small", "medium", "rag-answer-v6");
        for (const event of prefix)
            incorrect.accept(event);
        assert.throws(() => incorrect.accept({ ...retrieval, property_names: ["勝手に選んだ物件"] }), new RegExp("INVALID_RETRIEVAL"));
        incorrect.accept(retrieval);
        incorrect.accept({ ...common, type: "delta", text: "勝手な回答" });
        incorrect.accept({ ...metrics, prompt_version: "rag-answer-v6" });
        assert.throws(() => incorrect.accept({ ...common, type: "completed", cited_ranks: [] }), new RegExp("INVALID_COMPLETION"));
    });
    for (const item of evidenceCases)
        it(`matches shared Python evidence for ${item.property_name}`, () => {
            for (const version of ["rag-answer-v5", "rag-answer-v6"]) {
                assert.equal(evidenceContent(item.source_text, item.property_name, version), item.labeled_content);
                assert.equal(evidenceHash(item.source_text, item.property_name, version), item.labeled_hash);
                assert.notEqual(evidenceHash(item.source_text, "別物件", version), item.labeled_hash);
                assert.notEqual(evidenceHash(`${item.source_text}変更`, item.property_name, version), item.labeled_hash);
            }
            for (const version of ["rag-answer-v1", "rag-answer-v2", "rag-answer-v3", "rag-answer-v4"]) {
                assert.equal(evidenceContent(item.source_text, item.property_name, version), item.source_text);
                assert.equal(evidenceHash(item.source_text, item.property_name, version), item.legacy_hash);
            }
        });
    it("validates the property label in v5 retrieval events", () => {
        for (const changed of [false, true]) {
            const run = new RunProtocol(fixture.request.query, fixture.request.embedding_model, "medium", "rag-answer-v5");
            for (const event of events()) {
                if (event.type === "metrics")
                    event.prompt_version = "rag-answer-v5";
                if (event.type === "retrieval") {
                    event.chunks = [{ chunk_id: "labeled", rank: 1, distance: 0.1, source_text: "根拠", property_name: changed ? "別物件" : "物件A",
                            context: null, evidence_sha256: evidenceHash("根拠", "物件A", "rag-answer-v5") }];
                    if (changed) {
                        assert.throws(() => run.accept(event), new RegExp("INVALID_RETRIEVAL"));
                        break;
                    }
                }
                run.accept(event);
            }
            if (!changed)
                assert.equal(run.terminal, true);
        }
    });
    it("accepts the shared complete wire trace", () => { const run = protocol(); for (const event of events())
        run.accept(event); assert.equal(run.terminal, true); });
    it("rejects generation before evidence and premature completion", () => {
        const delta = events().find((event) => event.type === "delta");
        const completed = events().find((event) => event.type === "completed");
        if (!delta || !completed)
            throw new Error();
        assert.throws(() => protocol().accept(delta), new RegExp("INVALID_DELTA"));
        assert.throws(() => protocol().accept(completed), new RegExp("INVALID_COMPLETION"));
    });
    it("rejects changed source content and a wrong collection", () => {
        for (const wrong of ["content", "collection"]) {
            const run = protocol();
            const trace = events();
            for (const event of trace) {
                if (event.type !== "retrieval") {
                    run.accept(event);
                    continue;
                }
                if (wrong === "collection")
                    event.collection = "wrong";
                else
                    event.chunks = [{ chunk_id: "a", rank: 1, distance: 0.1, source_text: "changed", property_name: null, context: null, evidence_sha256: "0".repeat(64) }];
                assert.throws(() => run.accept(event), new RegExp("INVALID_RETRIEVAL"));
                break;
            }
        }
    });
    it("does not accept duplicate lifecycle events or data after completion", () => {
        const run = protocol();
        const trace = events();
        for (const event of trace)
            run.accept(event);
        const first = trace[0];
        if (!first)
            throw new Error();
        assert.throws(() => run.accept(first), new RegExp("EVENT_AFTER_TERMINAL"));
    });
    it("matches UTF-8 evidence and valid citation ranks", () => {
        assert.equal(evidenceHash("根拠").length, 64);
        assert.deepEqual(citedRanks("説明[2] [1] [2]", 2), [1, 2]);
        assert.throws(() => citedRanks("説明[9]", 2));
    });
});
