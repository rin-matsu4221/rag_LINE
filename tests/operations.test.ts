import assert from "node:assert/strict";
import test from "node:test";
import { TestDatabase } from "./database";
import { parseConfig, ragRetrievalOptions } from "../src/config";
import { acceptQuestion, createConversation, id, one, retryQuestion } from "../src/research";
import { claimJob, failJob } from "../src/jobs";
import { runJobOnce } from "../src/worker";
import { RagNotStarted } from "../src/rag-client";
import { lineSender, runSendOnce } from "../src/delivery";
import { enqueue } from "../src/research";
import { checkDeliveryQuota } from "../src/delivery-limits";
import { IdleBackoff, WakeSignal, healthReporter } from "../src/operations";
import { fetchLiff, liffTarget, withDeadline } from "../apps/web/src/lib/liff-client";
import { sanitizeHealth, workerReady } from "../scripts/daemon-health.mjs";
import { PostgresDatabase } from "../src/db";

const config = () => parseConfig({ EXPERIMENT_TIME_RESTRICTION_ENABLED: "false", LINE_CHANNEL_ACCESS_TOKEN: "synthetic-only" });

test("reranking requires development Pinecone and keeps shared queries by default", () => {
  const pinecone = { VECTOR_BACKEND: "pinecone", RAG_RERANK_ENABLED: "true" };
  assert.deepEqual(ragRetrievalOptions(config()), {});
  assert.deepEqual(ragRetrievalOptions({ ...parseConfig(pinecone), mode: "experiment" }), {});
  assert.deepEqual(ragRetrievalOptions(parseConfig({ ...pinecone, VECTOR_BACKEND: "chroma" })), {});
  assert.deepEqual(ragRetrievalOptions(parseConfig(pinecone)), { retrieval_mode: "rerank_shared" });
  assert.deepEqual(ragRetrievalOptions(parseConfig({ ...pinecone, RAG_RERANK_SPLIT_ENABLED: "true" })), { retrieval_mode: "rerank_scoped" });
});

async function participant(db: TestDatabase, c = config()) {
  const uid = id(), line = `U${uid.replaceAll("-", "")}`;
  await db.query("INSERT INTO users(id,participant_code) VALUES($1,$2)", [uid, uid]);
  await db.query("INSERT INTO line_links(line_user_id,user_id) VALUES($1,$2)", [line, uid]);
  const cid = (await db.transaction(tx => createConversation(tx, uid, c, new Date()))).conversationId!;
  return { uid, cid, line, c };
}

test("two participants can generate while a third waits; releasing one preserves the other lease", async () => {
  const db = await TestDatabase.create();
  try {
    const c = { ...config(), concurrency: 2 };
    const jobs = [];
    for (let n = 0; n < 3; n++) {
      const { uid, cid } = await participant(db, c);
      assert.equal((await db.transaction(tx => acceptQuestion(tx, uid, cid, "test", c, new Date()))).code, "accepted");
      jobs.push((await one(db, "SELECT j.id FROM jobs j JOIN questions q ON q.id=j.question_id WHERE q.user_id=$1", [uid])).id);
    }
    const [a,b] = await Promise.all(jobs.slice(0,2).map(j => claimJob(db,c,id(),new Date(),j)));
    assert.ok(a && b);
    assert.notEqual(a.slot,b.slot);
    assert.equal(await claimJob(db,c,id(),new Date(),jobs[2]), null);
    await failJob(db,b,"KNOWN_STOPPED",new Date(),true);
    assert.ok(await claimJob(db,c,id(),new Date(),jobs[2]));
    assert.equal((await one(db,"SELECT state FROM jobs WHERE id=$1",[a.id])).state,"running");
  } finally { await db.close(); }
});

test("unknown execution keeps its fence but refuses doomed retries and unrelated questions", async () => {
  const db = await TestDatabase.create();
  try {
    const { uid, cid, c } = await participant(db);
    const q = await db.transaction(tx => acceptQuestion(tx, uid, cid, "synthetic", c, new Date()));
    await runJobOnce(db, c, id(), async () => { throw new Error("outcome unknown"); });
    const before = await one(db, "SELECT count(*)::integer AS n FROM jobs");
    const retry = await db.transaction(tx => retryQuestion(tx, uid, q.questionId!, c, new Date()));
    assert.equal(retry.code, "recovering"); assert.ok(retry.message?.quickReply);
    assert.equal((await db.transaction(tx => acceptQuestion(tx, uid, cid, "next", c, new Date()))).code, "recovering");
    assert.equal((await one(db, "SELECT count(*)::integer AS n FROM jobs")).n, before.n);
    await db.query("UPDATE gate SET guard_until=$1", [new Date(Date.now() - 1)]);
    assert.equal((await db.transaction(tx => retryQuestion(tx, uid, q.questionId!, c, new Date()))).code, "accepted");
  } finally { await db.close(); }
});
test("an execution known never to have started releases the fence", async () => {
  const db = await TestDatabase.create();
  try {
    const { uid, cid, c } = await participant(db);
    const q = await db.transaction(tx => acceptQuestion(tx, uid, cid, "synthetic", c, new Date()));
    await runJobOnce(db, c, id(), async () => { throw new RagNotStarted(); });
    assert.equal((await one(db, "SELECT guard_until FROM gate")).guard_until, null);
    assert.equal((await db.transaction(tx => retryQuestion(tx, uid, q.questionId!, c, new Date()))).code, "accepted");
    const job = await claimJob(db, c, id(), new Date()); assert.ok(job);
    await failJob(db, job, "KNOWN_STOPPED", new Date(), true);
    assert.equal((await one(db, "SELECT guard_until FROM gate")).guard_until, null);
  } finally { await db.close(); }
});
test("concurrent admissions have a bounded queue without allocating rejected questions", async () => {
  const db = await TestDatabase.create();
  try {
    const c = { ...config(), queueCapacity: 2 };
    const users = await Promise.all(Array.from({ length: 6 }, () => participant(db, c)));
    const results = await Promise.all(users.map(u => db.transaction(tx => acceptQuestion(tx, u.uid, u.cid, "synthetic", c, new Date()))));
    assert.equal(results.filter(r => r.code === "accepted").length, 2);
    assert.equal(results.filter(r => r.code === "overloaded").length, 4);
    assert.equal((await one(db, "SELECT count(*)::integer AS n FROM questions")).n, 2);
  } finally { await db.close(); }
});
test("known frequency limits retry with the identical key; unknown 4xx do not", async () => {
  const db = await TestDatabase.create();
  try {
    const c = config(), line = `U${"a".repeat(32)}`;
    await db.transaction(tx => enqueue(tx, line, [{ type: "text", text: "synthetic" }], "registration"));
    const keys: string[] = [];
    const sender = lineSender(c, async (_url, options) => {
      keys.push(new Headers(options?.headers).get("X-Line-Retry-Key")!);
      return keys.length === 1 ? Response.json({ message: "The API rate limit has been exceeded. Try again later." }, { status: 429 }) : new Response(null, { status: 409, headers: { "x-line-accepted-request-id": "mock" } });
    });
    await runSendOnce(db, c, sender);
    const row = await one(db, "SELECT state,next_attempt_at FROM outbox"); assert.equal(row.state, "unknown");
    assert.ok(+new Date(row.next_attempt_at) - Date.now() > 25000);
    await db.query("UPDATE outbox SET next_attempt_at=$1", [new Date(0)]);
    await runSendOnce(db, c, sender); assert.equal(keys[0], keys[1]);
    assert.equal((await one(db, "SELECT state FROM outbox")).state, "accepted");
    assert.equal((await lineSender(c, async () => Response.json({ message: "unrecognized" }, { status: 429 }))({}, id())).status, "failed");
    assert.equal((await lineSender(c, async () => new Response(null, { status: 400 }))({}, id())).status, "failed");
  } finally { await db.close(); }
});
test("quota exhaustion prevents new paid generation; restored quota resumes admission", async () => {
  const db = await TestDatabase.create();
  try {
    const { uid, cid, c } = await participant(db);
    const fetcher = (used: number) => async (url: string | URL | Request) => Response.json(String(url).endsWith("consumption") ? { totalUsage: used } : { type: "limited", value: 10 });
    assert.equal(await checkDeliveryQuota(db, c, fetcher(10)), true);
    assert.equal((await db.transaction(tx => acceptQuestion(tx, uid, cid, "synthetic", c, new Date()))).code, "delivery_unavailable");
    assert.equal(await checkDeliveryQuota(db, c, fetcher(9)), true);
    assert.equal((await db.transaction(tx => acceptQuestion(tx, uid, cid, "synthetic", c, new Date()))).code, "accepted");
    await db.query("UPDATE delivery_control SET quota_limit=1000,quota_used=1,quota_checked_at=now(),reason=NULL,blocked_until=NULL");
    let calls = 0;
    const counted = async (url: string | URL | Request) => { calls++; return fetcher(1)(url); };
    assert.equal(await checkDeliveryQuota(db, c, counted), true);
    assert.equal(calls, 0);
    await db.query("UPDATE delivery_control SET quota_checked_at=now()-interval '2 minutes'");
    assert.equal(await checkDeliveryQuota(db, c, counted), true);
    assert.equal(calls, 2);
    const fail = await lineSender(c, async () => Response.json({ message: "You have reached your monthly limit." }, { status: 429 }))({}, id());
    assert.equal(fail.code, "LINE_MONTHLY_QUOTA");
  } finally { await db.close(); }
});
test("idle polling backs off, wakes immediately and reports only operational metadata", async () => {
  const idle = new IdleBackoff(); assert.deepEqual([idle.next(false), idle.next(false), idle.next(false), idle.next(false)], [500, 1000, 2000, 2000]);
  assert.equal(idle.next(true), 0); assert.equal(idle.next(false), 500);
  const wake = new WakeSignal(), pending = wake.wait(10000); wake.wake(); await pending;
  const messages: unknown[] = [], report = healthReporter(m => messages.push(m));
  report("delivery", false); report("delivery", false); report("delivery", true);
  const last = messages[2] as { failures: number; totalFailures: number };
  assert.equal(last.failures, 0); assert.equal(last.totalFailures, 2);
  assert.ok(!JSON.stringify(messages).includes("token"));
});
test("LIFF handles malformed pending URLs and ends a stalled initialization", async () => {
  assert.equal(liffTarget("?liff.state=%3Fanswer%3Dabc"), "answer");
  assert.equal(liffTarget("?conversation=abc"), "conversation");
  assert.equal(liffTarget("?view=points"), "points");
  assert.equal(liffTarget("?liff.state=%3Fview%3Dpoints"), "points");
  assert.equal(liffTarget("?liff.state=http%3A%2F%2F%5B"), "");
  await assert.rejects(withDeadline(() => new Promise(() => {}), 5), /接続に時間/);
  assert.equal(await withDeadline(async () => 7, 100), 7);
  const original = globalThis.fetch;
  try {
    let aborted = false;
    globalThis.fetch = (async (_url, options) => { options?.signal?.addEventListener("abort", () => { aborted = true; }); return new Promise(() => {}); }) as typeof fetch;
    await assert.rejects(fetchLiff("https://synthetic.invalid", {}, 5), /接続に時間/); assert.equal(aborted, true);
  } finally { globalThis.fetch = original; }
});

test("private readiness detects stalled loops and strips unapproved data", () => {
  const stages = new Map(); const now = Date.now();
  assert.equal(workerReady(stages, now), false);
  for (const stage of ["generation", "delivery", "logs", "maintenance"]) {
    const safe = sanitizeHealth({ type: "worker_health", stage, ok: true, busy: false, at: now, failures: 0, totalFailures: 0, taskFailures: 0, lastSuccessAt: now, token: "never forward" });
    assert.ok(safe); assert.ok(!("token" in safe)); stages.set(stage, safe);
  }
  assert.equal(workerReady(stages, now), true);
  stages.get("generation").taskFailures = 3; assert.equal(workerReady(stages, now), false); stages.get("generation").taskFailures = 0;
  stages.get("delivery").failures = 3; assert.equal(workerReady(stages, now), false);
  stages.get("delivery").failures = 0; assert.equal(workerReady(stages, now + 61000), true);
  assert.equal(workerReady(stages, now + 91000), false);
  assert.equal(sanitizeHealth({ type: "worker_health", stage: "arbitrary-secret" }), null);
});

test("runtime rejects a database whose required migration or columns are absent", async () => {
  const c = { databaseLabel: "synthetic", databaseFingerprint: "synthetic", mode: "development" };
  let version = 4, missing = false;
  const target = { config: c, query: async (sql: string) => {
    if (sql.includes("installation")) return { rows: [{ label: "synthetic", fingerprint: "synthetic" }] };
    if (missing && sql.includes("acceptance_to_line_api_ms")) throw new Error("column missing");
    if (sql.includes("max(version)")) return { rows: [{ version }] };
    return { rows: [] };
  } };
  await assert.rejects(PostgresDatabase.prototype.verify.call(target as unknown as PostgresDatabase), /LINE_SCHEMA_MIGRATION_REQUIRED/);
  version = 18; missing = true;
  await assert.rejects(PostgresDatabase.prototype.verify.call(target as unknown as PostgresDatabase), /LINE_SCHEMA_MIGRATION_REQUIRED/);
  missing = false; await PostgresDatabase.prototype.verify.call(target as unknown as PostgresDatabase);
});
