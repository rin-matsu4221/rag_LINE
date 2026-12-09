import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fixture from "../../../tests/fixtures/wire.json";
import invalid from "../../../tests/fixtures/invalid-wire.json";
import { isRagEvent, isRagRequest, modelDefinition, researchSpec } from "./index";
import { RagSseDecoder } from "./sse";
const id = fixture.request.execution_id;
const encoder = new TextEncoder();
const encode = (value: {
    type: string;
    [key: string]: unknown;
}) => encoder.encode(`event: ${value.type}\r\ndata: ${JSON.stringify(value)}\r\n\r\n`);
function eventAt(index: number) {
    const event = fixture.events[index];
    if (!event)
        throw new Error("MISSING_FIXTURE_EVENT");
    return event;
}
describe("研究仕様", () => {
    it("4モデルと次元数・既存Collectionの対応を固定する", () => {
        assert.deepEqual(researchSpec.models.map(({ dimensions }) => dimensions), [1536, 1024, 1536, 3072]);
        assert.deepEqual(researchSpec.models.map(({ collection }) => collection), [
            "property-chunks-sarashina3-embedding", "property-chunks-bge-m3", "property-chunks-openai-small", "property-chunks-openai-large",
        ]);
        assert.equal(modelDefinition("sarashina3-embedding").query_prefix, "");
        assert.deepEqual(researchSpec.retrieval, { metric: "cosine", top_k: 5, hybrid: false, reranking: false });
        assert.throws(() => modelDefinition("unknown"));
    });
    it("ruriは新規生成に使わず、過去引用の復元だけに解決する", () => {
        assert.equal(isRagRequest({ ...fixture.request, embedding_model: "cl-nagoya/ruri-v3-310m" }), false);
        assert.throws(() => modelDefinition("cl-nagoya/ruri-v3-310m"), new RegExp("UNKNOWN_EMBEDDING_MODEL"));
        assert.equal(modelDefinition("cl-nagoya/ruri-v3-310m", { allowLegacy: true }).collection, "property-chunks-ruri");
    });
});
describe("Python生成の通信スキーマ", () => {
    it("同じfixtureを受理する", () => {
        assert.equal(isRagRequest(fixture.request), true);
        for (const event of fixture.events)
            assert.equal(isRagEvent(event), true);
    });
    it("未知モデル・空質問・長すぎる履歴・追加フィールドを拒否する", () => {
        assert.equal(isRagRequest({ ...fixture.request, embedding_model: "unknown" }), false);
        assert.equal(isRagRequest({ ...fixture.request, query: " " }), false);
        assert.equal(isRagRequest({ ...fixture.request, history: Array(12).fill({ role: "user", content: "x" }) }), false);
        assert.equal(isRagRequest({ ...fixture.request, api_key: "must not pass" }), false);
    });
    it("不明イベント・負の時間・不正UUID・空deltaを拒否する", () => {
        assert.equal(isRagEvent({ ...fixture.events[0], type: "unknown" }), false);
        assert.equal(isRagEvent({ ...fixture.events[2], wait_ms: -1 }), false);
        assert.equal(isRagEvent({ ...fixture.events[0], execution_id: "bad" }), false);
        assert.equal(isRagEvent({ ...fixture.events[5], text: "" }), false);
    });
    it("Pythonと同じ相関制約違反を拒否する", () => {
        for (const item of invalid) {
            if (item.kind === "request")
                assert.equal(isRagRequest({ ...fixture.request, ...item.patch }), false);
            else {
                const base = fixture.events.find((event) => event.type === item.kind);
                assert.equal(isRagEvent({ ...base, ...item.patch }), false);
            }
        }
    });
    it("原文と0ミリ秒を持つ書き換え省略イベントを受理する", () => {
        const rewrite = fixture.events.find(event => event.type === "rewrite")!;
        const skipped = { ...rewrite, rewritten_query: rewrite.original_query, rewrite_status: "skipped", rewrite_ms: 0, rewrite_error_code: null, clarification_question: null };
        assert.equal(isRagEvent(skipped), true);
        assert.equal(isRagEvent({ ...skipped, rewritten_query: "変更された質問" }), false);
        assert.equal(isRagEvent({ ...skipped, rewrite_ms: 1 }), false);
        assert.equal(isRagEvent({ ...skipped, clarification_question: "確認しますか？" }), false);
    });
});
describe("SSE", () => {
    it("日本語とCRLFを1バイトずつ分割しても欠落なく復元する", () => {
        const decoder = new RagSseDecoder(id);
        const result = [];
        decoder.push(encoder.encode(": keepalive\r\n\r\n"));
        for (const event of fixture.events) {
            for (const byte of encode(event))
                result.push(...decoder.push(Uint8Array.of(byte)));
        }
        decoder.finish();
        assert.deepEqual(result, fixture.events);
        assert.equal(result.filter((event) => event.type === "delta").length, 1);
    });
    it("終端イベントのない切断を正常完了にしない", () => {
        const decoder = new RagSseDecoder(id);
        decoder.push(encode(eventAt(0)));
        assert.throws(() => decoder.finish(), new RegExp("SSE_INTERRUPTED"));
    });
    it("実行ID混在・順序飛び・終端後の文字を拒否する", () => {
        assert.throws(() => new RagSseDecoder("other").push(encode(eventAt(0))));
        assert.throws(() => new RagSseDecoder(id).push(encode(eventAt(1))));
        const decoder = new RagSseDecoder(id);
        for (const event of fixture.events)
            decoder.push(encode(event));
        assert.throws(() => decoder.push(encode({ ...eventAt(5), sequence: 8 })));
    });
    it("サイズ上限を超えた未完了frameを拒否する", () => {
        assert.throws(() => new RagSseDecoder(id, 10).push(encoder.encode("data: xxxxxxxxxx")));
    });
});
