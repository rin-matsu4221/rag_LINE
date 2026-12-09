import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import type pg from "pg";
import { TestDatabase } from "./database";
import { fingerprint, parseConfig, sha256 } from "../src/config";
import { acceptQuestion, createConversation, enqueue, id } from "../src/research";
import { claimJob } from "../src/jobs";
import { WORK_CHANNEL, STAGES, WakeSignal } from "../src/operations";
import { notificationClient, WorkNotifications, workSignals } from "../src/work-notifications";
import { dueDelay, fallbackDelay, nextCheck } from "../src/worker-schedule";

test("DB notifications follow commit, contain only stages, and do not fire for lease renewals", async () => {
  const db = await TestDatabase.create();
  const hints: string[] = [];
  const unlisten = await db.engine.listen(WORK_CHANNEL, hint => hints.push(hint));
  const c = parseConfig({ EXPERIMENT_TIME_RESTRICTION_ENABLED: "false" });
  try {
    const uid = id(), line = `U${uid.replaceAll("-", "")}`;
    await db.query("INSERT INTO users(id,participant_code) VALUES($1,$2)", [uid, uid]);
    await db.query("INSERT INTO line_links(line_user_id,user_id) VALUES($1,$2)", [line, uid]);
    const cid = (await db.transaction(tx => createConversation(tx, uid, c, new Date()))).conversationId!;
    await assert.rejects(db.transaction(async tx => {
      await enqueue(tx, line, [{ type: "text", text: "PRIVATE_DO_NOT_NOTIFY" }], "notice");
      throw new Error("ROLLBACK");
    }));
    assert.deepEqual(hints, []);
    await db.transaction(tx => acceptQuestion(tx, uid, cid, "PRIVATE_QUESTION", c, new Date()));
    assert.deepEqual([...new Set(hints)].sort(), ["generation", "maintenance"]);
    hints.length = 0;
    const claimed = await claimJob(db, c, id(), new Date()); assert.ok(claimed);
    assert.ok(hints.includes("maintenance")); hints.length = 0;
    await db.query("UPDATE jobs SET lease_until=$1,heartbeat_at=$1 WHERE id=$2", [new Date(), claimed.id]);
    assert.deepEqual(hints, []);
    await db.transaction(tx => enqueue(tx, line, [{ type: "text", text: "PRIVATE_RESPONSE" }], "notice"));
    assert.deepEqual(hints, ["delivery"]);
    assert.ok(hints.every(hint => STAGES.includes(hint as typeof STAGES[number])));
    hints.length = 0;
    await db.query("INSERT INTO attempt_log_packets(attempt_id,payload,payload_hash,event_count) VALUES($1,'[]',$2,0)", [claimed.attemptId, sha256("[]")]);
    assert.deepEqual(hints, ["logs"]); hints.length = 0;
    const retryAt = new Date(Date.now() + 30000), checkedAt = new Date(+retryAt - 30000);
    await db.query("UPDATE attempt_log_packets SET next_attempt_at=$1", [retryAt]);
    assert.deepEqual(hints, ["logs"]);
    assert.equal(await nextCheck(db, c, "logs", true, checkedAt), 30000); hints.length = 0;
    await db.query("UPDATE delivery_control SET blocked_until=$1,reason='synthetic'", [retryAt]);
    assert.deepEqual([...new Set(hints)].sort(), ["delivery", "generation"]); hints.length = 0;
    await db.query("UPDATE gate SET guard_until=NULL,attempt_id=NULL");
    assert.deepEqual(hints, ["generation"]);
  } finally { await unlisten(); await db.close(); }
});

test("long idle waits preserve short retry deadlines and queue timeouts", async () => {
  const db = await TestDatabase.create();
  const c = parseConfig({ EXPERIMENT_TIME_RESTRICTION_ENABLED: "false" }), now = new Date();
  try {
    for (const stage of STAGES) assert.equal(await nextCheck(db, c, stage, true, now), stage === "generation" ? 30000 : 60000);
    const retryAt = new Date(+now + 2000);
    await db.transaction(tx => enqueue(tx, `U${"a".repeat(32)}`, [{ type: "text", text: "synthetic" }], "registration"));
    await db.query("UPDATE outbox SET state='unknown',next_attempt_at=$1", [retryAt]);
    assert.equal(await nextCheck(db, c, "delivery", true, now), 2000);
    await db.query("UPDATE outbox SET state='sending',lease_until=$1", [retryAt]);
    assert.equal(await nextCheck(db, c, "maintenance", true, now), 2000);
    assert.equal(await nextCheck(db, c, "maintenance", true, retryAt), 250);
    // Past, ineligible rows must not create a busy retry loop.
    assert.equal(await nextCheck(db, c, "maintenance", true, new Date(+retryAt + 1)), 60000);
    assert.equal(fallbackDelay("generation", false, 60), 5000);
    assert.equal(fallbackDelay("delivery", false, 60), 5000);
    assert.equal(fallbackDelay("generation", true, 10), 5000);
    assert.equal(dueDelay(60000, new Date(+now - 1), now), 60000);
    const uid = id(), line = `U${uid.replaceAll("-", "")}`;
    await db.query("INSERT INTO users(id,participant_code) VALUES($1,$2)", [uid, uid]);
    await db.query("INSERT INTO line_links(line_user_id,user_id) VALUES($1,$2)", [line, uid]);
    const cid = (await db.transaction(tx => createConversation(tx, uid, c, now))).conversationId!;
    await db.transaction(tx => acceptQuestion(tx, uid, cid, "synthetic", c, now));
    await db.query("UPDATE outbox SET state='accepted'");
    assert.equal(await nextCheck(db, c, "maintenance", true, new Date(+now + 50000)), 10000);
  } finally { await db.close(); }
});

test("wake hints arriving during DB work are not lost before entering a long wait", { timeout: 500 }, async () => {
  const signal = new WakeSignal(), observed = signal.snapshot();
  signal.wake(); await signal.wait(60000, observed);
  const pending = signal.wait(60000); signal.wake(); await pending;
});

class FakeClient extends EventEmitter {
  queries: string[] = [];
  async connect() {}
  async query(sql: string) { this.queries.push(sql); }
  async end() { this.emit("end"); }
}

test("notification reconnect rescans work and shutdown cancels retry without leaking content", { timeout: 4000 }, async () => {
  const signals = workSignals(), clients: FakeClient[] = [], statuses: boolean[] = [], events = new EventEmitter();
  const listener = new WorkNotifications(() => {
    const client = new FakeClient(); clients.push(client); return client as unknown as pg.Client;
  }, signals, connected => { statuses.push(connected); events.emit(connected ? "ready" : "disconnected"); });
  try {
    const ready = once(events, "ready"); listener.start(); await ready;
    assert.equal(listener.connected, true);
    const before = signals.generation.snapshot(), other = signals.logs.snapshot();
    clients[0].emit("notification", { channel: WORK_CHANNEL, payload: "generation" });
    assert.equal(signals.generation.snapshot(), before + 1); assert.equal(signals.logs.snapshot(), other);
    clients[0].emit("notification", { channel: "other", payload: "generation" });
    clients[0].emit("notification", { channel: WORK_CHANNEL, payload: "PRIVATE_UNKNOWN" });
    assert.equal(signals.generation.snapshot(), before + 1);
    const again = once(events, "ready");
    clients[0].emit("error", new Error("PRIVATE_CONNECTION_ERROR")); await again;
    assert.equal(clients.length, 2); assert.deepEqual(statuses.slice(0, 3), [true, false, true]);
    assert.equal(signals.logs.snapshot(), other + 2);
    assert.deepEqual(clients[1].queries, [`LISTEN ${WORK_CHANNEL}`]);
    clients[1].emit("end");
    await listener.close(); assert.equal(listener.connected, false);
  } finally { await listener.close(); }
});

test("LISTEN derives only the direct endpoint of the confirmed Neon database", async () => {
  const databaseUrl = "postgresql://synthetic:synthetic@ep-example-pooler.us-east-2.aws.neon.tech/synthetic";
  const c = { ...parseConfig({}), databaseUrl, databaseFingerprint: fingerprint(databaseUrl) };
  const client = notificationClient(c);
  assert.equal(client.connectionParameters.host, "ep-example.us-east-2.aws.neon.tech");
  await client.end();
  assert.throws(() => notificationClient({ ...c, databaseFingerprint: "invalid" }), /NOTIFICATION_DATABASE_MISMATCH/);
});
