import assert from "node:assert/strict";
import test from "node:test";
import { restorePineconeChunks } from "../apps/web/src/lib/pinecone-reader";
import history from "../packages/contracts/vector-history.json";

test("Pinecone citation fetch preserves exact text, IDs and requested rank", async () => {
  const original = globalThis.fetch;
  const doc = (id: string) => ({ _id: id, original_metadata_json: JSON.stringify({ source_text: "本文\n", property_name: "物件A" }) });
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /^https:\/\/.+\.pinecone\.io\/namespaces\/.+\/documents\/fetch$/);
    assert.equal(init?.redirect, "error");
    assert.deepEqual(JSON.parse(String(init?.body)).ids, ["a", "b"]);
    return Response.json({ documents: { b: doc("b"), a: doc("a") } });
  };
  try {
    const rows = await restorePineconeChunks({ PINECONE_API_KEY: "test" }, "text-embedding-3-small", ["a", "b"]);
    assert.deepEqual(rows.map(r => r.chunk_id), ["a", "b"]);
    assert.equal(rows[0].source_text, "本文\n");
  } finally { globalThis.fetch = original; }
});

test("Pinecone citation restoration rejects missing IDs and duplicate input", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ documents: {} });
  try {
    await assert.rejects(restorePineconeChunks({ PINECONE_API_KEY: "test" }, "text-embedding-3-small", ["a"]), /CITATION_UNAVAILABLE/);
    await assert.rejects(restorePineconeChunks({ PINECONE_API_KEY: "test" }, "text-embedding-3-small", ["a", "a"]), /INVALID_CHUNK_IDS/);
  } finally { globalThis.fetch = original; }
});

test("saved corpus identities restore the old namespace and unknown identities fail closed",async()=>{
  const original=globalThis.fetch;
  const old=(history.bindings as Record<string,{namespace:string}>)[history.legacy];
  globalThis.fetch=async(url)=>{
    assert.ok(String(url).includes(`/namespaces/${old.namespace}/documents/fetch`));
    return Response.json({documents:{old:{_id:"old",original_metadata_json:JSON.stringify({source_text:"旧資料"})}}});
  };
  try {
    assert.equal((await restorePineconeChunks({PINECONE_API_KEY:"test"},"text-embedding-3-small",["old"],history.legacy))[0].source_text,"旧資料");
    await assert.rejects(restorePineconeChunks({PINECONE_API_KEY:"test"},"text-embedding-3-small",["old"],"f".repeat(64)),/UNKNOWN_SAVED_CORPUS/);
  }finally{globalThis.fetch=original;}
});
