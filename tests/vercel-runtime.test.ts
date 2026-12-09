import assert from "node:assert/strict";
import test from "node:test";
import { TestDatabase } from "./database";
import { parseConfig } from "../src/config";
import { acceptQuestion, createConversation, enqueue, id, one } from "../src/research";
import { claimJob } from "../src/jobs";
import { runSendOnce } from "../src/delivery";
import { requireVercelBackend } from "../src/runtime-control";
import { executeWork } from "../src/on-demand-work";

test("removed hosting settings cannot silently select another runtime", () => {
  assert.doesNotThrow(() => parseConfig({ DISPATCH_BACKEND: "vercel" }));
  assert.throws(() => parseConfig({ DISPATCH_BACKEND: "oracle" }), /VERCEL_DISPATCH_REQUIRED/);
  assert.throws(() => parseConfig({ NATIVE_RUNTIME: "1" }), /UNSUPPORTED_NATIVE_RUNTIME/);
  assert.throws(() => parseConfig({ NATIVE_WORKER_URL: "http://worker:8090" }), /UNSUPPORTED_NATIVE_RUNTIME/);
});

test("Vercel remains compatible with migration 008 and respects admission and runtime guards", async () => {
  const db = await TestDatabase.create();
  try {
    const c = parseConfig({ EXPERIMENT_TIME_RESTRICTION_ENABLED: "false" });
    await requireVercelBackend(db);
    const uid = id(), line = `U${uid.replaceAll("-", "")}`;
    await db.query("INSERT INTO users(id,participant_code) VALUES($1,$2)", [uid, uid]);
    await db.query("INSERT INTO line_links(line_user_id,user_id) VALUES($1,$2)", [line, uid]);
    const cid = (await db.transaction(tx => createConversation(tx, uid, c, new Date()))).conversationId!;
    const q = await db.transaction(tx => acceptQuestion(tx, uid, cid, "test", c, new Date()));
    assert.ok(q.questionId);
    await db.transaction(tx => enqueue(tx, line, [{ type: "text", text: "test" }], "registration"));
    await db.query("UPDATE runtime_control SET accepting_questions=false");
    await assert.rejects(db.query("INSERT INTO jobs(id,question_id,queued_at,state,attempt_no) VALUES($1,$2,now(),'queued',99)", [id(), q.questionId]), /INTAKE_PAUSED/);
    await db.query("UPDATE runtime_control SET backend='paused'");
    await assert.rejects(requireVercelBackend(db), /EXECUTION_BACKEND_INACTIVE/);
    const work = await one(db, "SELECT id FROM work_dispatches WHERE stage='generation'");
    await assert.rejects(executeWork(db, c, work.id, { transport: async () => { throw Error("must not generate"); } }), /EXECUTION_BACKEND_INACTIVE/);
    await assert.rejects(db.query("INSERT INTO webhook_events(id,received_at,kind,outcome) VALUES('inactive-runtime',now(),'message','pending')"), /EXECUTION_BACKEND_INACTIVE/);
    await assert.rejects(claimJob(db, c, id(), new Date()), /EXECUTION_BACKEND_INACTIVE/);
    await assert.rejects(runSendOnce(db, c, async () => { throw Error("must not send"); }), /EXECUTION_BACKEND_INACTIVE/);
    assert.equal((await one(db, "SELECT state FROM jobs")).state, "queued");
    assert.equal((await one(db, "SELECT count(*)::integer AS n FROM attempts")).n, 0);
    await db.query("UPDATE runtime_control SET backend='vercel',accepting_questions=true");
    await requireVercelBackend(db);
    assert.ok(await claimJob(db, c, id(), new Date()));
    assert.equal((await one(db, "SELECT count(*)::integer AS n FROM attempts")).n, 1);
  } finally { await db.close(); }
});
