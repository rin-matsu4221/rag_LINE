import assert from "node:assert/strict";
import test from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type RagEvent, type RagRequest, modelDefinition } from "@research/contracts";
import { TestDatabase } from "./database";
import { parseConfig, AppError, fingerprint, requireDatabase, type Config } from "../src/config";
import { issueInvitation, linkParticipant, linkedActor, revokeParticipant, verifyIdToken, verifyWebhook } from "../src/auth";
import { receiveWebhook } from "../src/webhook";
import { lineReply } from "../src/line-reply";
import { acceptQuestion, createConversation, endConversation, history, id, one, retryQuestion, saveEvaluation } from "../src/research";
import { runJobOnce } from "../src/worker";
import { claimJob, checkpoint, completeJob, expireQueuedJobs, heartbeat, recover } from "../src/jobs";
import { claimDelivery, finishDelivery, lineSender, resumeSavedAnswer, runSendOnce, scheduleInactivity } from "../src/delivery";
import { answerUnits, questionExamples, splitAnswer } from "../src/messages";
import { evidenceHash } from "../apps/web/src/lib/run-policy";
import { answerSourceLinks, answerView, conversationView } from "../src/participant-view";
import { exportEvaluation, saveRagEvaluation } from "../src/evaluation";
import { handleLiff, handleAdmin } from "../src/http";
import { ragTransport, type RagTransport } from "../src/rag-client";
import { expectedRuntime } from "../src/runtime-contract";
import { runDemo } from "../src/demo";

test("LINE answer removes Markdown decoration and keeps citation numbers and actions", () => {
  const [unit] = answerUnits(
    "## 間取り\n- **ビ・ウェル和泉町 弐番館**：3LDK＋小屋裏収納。[1][2]\n- **ビ・ウェル鷹匠 ザ・レジデンス**：確認できません。\n価格は-100万円、品番はA_B_Cです。",
    "conversation-id",
  );
  assert.equal(unit[0].text, "間取り\nビ・ウェル和泉町 弐番館：3LDK＋小屋裏収納。[1][2]\nビ・ウェル鷹匠 ザ・レジデンス：確認できません。\n価格は-100万円、品番はA_B_Cです。");
  assert.deepEqual(unit[0].quickReply?.items.map(item => item.action.label), ["相談を終えて評価する"]);
});

const line = (n: number) => `U${n.toString(16).padStart(32, "0")}`;
// Synthetic formal records only inside a credential-free embedded test database.
const cfg = (changes: Partial<Config> = {}) => ({ ...parseConfig({ EXPERIMENT_TIME_RESTRICTION_ENABLED: "false", LINE_CHANNEL_SECRET: "test-secret", LINE_BOT_USER_ID: line(999), LIFF_ID: "123-test", LINE_LOGIN_CHANNEL_ID: "123", RAG_SERVICE_TOKEN: "r".repeat(32), ADMIN_API_TOKEN: "a".repeat(32), EVALUATION_API_TOKEN: "e".repeat(32), PUBLIC_ORIGIN: "https://line.example" }), mode: "experiment", ...changes });
const count = async (db: TestDatabase, table: string) => Number((await one(db, `SELECT count(*)::integer AS n FROM ${table}`))!.n);
async function participant(db: TestDatabase, n = 1) {
  const token = await issueInvitation(db, `U${String(n).padStart(3, "0")}`, new Date());
  await linkParticipant(db, line(n), token, new Date());
  return linkedActor(db, line(n));
}
async function start(db: TestDatabase, c: Config, uid: string) {
  return db.transaction(async tx => {
    const result=await createConversation(tx,uid,c,new Date());
    if (result.conversationId && result.code==="start") await tx.query("UPDATE conversations SET property_mode='both' WHERE id=$1",[result.conversationId]);
    return result;
  });
}
async function ask(db: TestDatabase, c: Config, uid: string, cid: string, content = "設備を教えて") { return db.transaction(tx => acceptQuestion(tx, uid, cid, content, c, new Date())); }
function event(n = 1, text = "質問です", timestamp = Date.now()) { return { webhookEventId: `event-${n}`, type: "message", timestamp, source: { type: "user", userId: line(1) }, message: { type: "text", text } }; }
async function webhook(db: TestDatabase, c: Config, events: unknown[]) {
  const raw = Buffer.from(JSON.stringify({ destination: c.botUserId, events }));
  return receiveWebhook(db, c, raw, createHmac("sha256", c.lineSecret).update(raw).digest("base64"), new Date());
}
function events(request: RagRequest, c: Config, text = "設備があります。[1]"): RagEvent[] {
  const values = [
    { type: "progress", stage: "waiting" }, { type: "heartbeat" }, { type: "started", wait_ms: 0, runtime_config: expectedRuntime(c) },
    { type: "rewrite", original_query: request.query, rewritten_query: request.query, rewrite_status: "unchanged", rewrite_error_code: null, rewrite_ms: 0 },
    { type: "retrieval", collection: modelDefinition(request.embedding_model).collection, property_names: [], chunks: [{ rank: 1, chunk_id: "chunk-1", distance: .2, source_text: "設備があります。", property_name: "物件A", context: null, evidence_sha256: evidenceHash("設備があります。", "物件A", c.promptVersion) }] },
    { type: "delta", text },
    { type: "metrics", timings: { wait_ms: 0, rewrite_ms: 0, property_filter_ms: 0, embedding_ms: 0, search_ms: 0, generation_ms: 0, server_total_ms: 0, other_ms: 0 }, input_tokens: 0, output_tokens: null, response_model: c.answerModel, reasoning_effort: c.effort, prompt_version: c.promptVersion,
      line_measurements: { rag_started_at: new Date().toISOString(), answer_first_generated_at: new Date().toISOString(), answer_generation_completed_at: new Date().toISOString(), server_ttft_ms: 0, rag_processing_ms: 0 } },
    { type: "completed", cited_ranks: text.includes("[1]") ? [1] : [] },
  ];
  return values.map((v, sequence) => ({ version: 1, execution_id: request.execution_id, sequence, ...v } as RagEvent));
}
function fakeRag(c: Config, text?: string): RagTransport { return async (r, consume) => { for (const e of events(r, c, text)) await consume(e); }; }
async function generate(db: TestDatabase, c: Config, text?: string) { assert.equal(await runJobOnce(db, c, id(), fakeRag(c, text)), true); }
async function flush(db: TestDatabase, c: Config) {
  for (let i = 0; i < 30; i++) if (!(await runSendOnce(db, c, async () => ({ status: "accepted", httpStatus: 200 })))) return;
  throw new Error("OUTBOX_NOT_DRAINED");
}
async function setup(db: TestDatabase, c: Config = cfg()) {
  const uid = await participant(db), cid = (await start(db, c, uid)).conversationId!;
  const q = await ask(db, c, uid, cid);
  return { uid, cid, qid: q.questionId!, c };
}

test("LINE research integration on isolated PostgreSQL", async t => {
  const db = await TestDatabase.create();
  async function clean() {
    await db.engine.exec("TRUNCATE rag_line.users,rag_line.webhook_events,rag_line.audit,rag_line.auth_limits,rag_line.evaluation_configs CASCADE; UPDATE rag_line.gate SET attempt_id=NULL,guard_until=NULL;");
  }
  try {
    await t.test("first LINE question after a development corpus change starts a separate conversation", async () => {
      const oldConfig = cfg({ mode: "development", corpusBinding: "old-corpus" });
      const current = { ...oldConfig, corpusBinding: "new-corpus" };
      const { uid, cid, qid } = await setup(db, oldConfig);
      await generate(db, oldConfig);
      await flush(db, oldConfig);
      const before = await one(db, "SELECT snapshot FROM conversations WHERE id=$1", [cid]);

      await webhook(db, current, [event(1, "各物件にはどんな間取りがありますか？")]);
      const old = await one(db, "SELECT status,snapshot FROM conversations WHERE id=$1", [cid]);
      const active = await one(db, "SELECT id,snapshot FROM conversations WHERE user_id=$1 AND status='active'", [uid]);
      assert.equal(old!.status, "ended");
      assert.deepEqual(old!.snapshot, before!.snapshot);
      assert.equal((await one(db, "SELECT state FROM questions WHERE id=$1", [qid]))!.state, "delivered");
      assert.equal(active!.snapshot.corpusBinding, "new-corpus");
      assert.equal((await history(db, active!.id)).length, 0);
      assert.deepEqual(await one(db, "SELECT sequence,state FROM questions WHERE conversation_id=$1", [active!.id]),
        { sequence: 1, state: "queued" });
      await generate(db, current);
      await flush(db, current);
      assert.equal((await one(db, "SELECT state FROM questions WHERE conversation_id=$1", [active!.id]))!.state, "delivered");
      await clean();

      const formal = cfg({ corpusBinding: "old-corpus" });
      const formalUser = await participant(db);
      const formalId = (await start(db, formal, formalUser)).conversationId!;
      await webhook(db, { ...formal, corpusBinding: "new-corpus" }, [event()]);
      assert.equal((await one(db, "SELECT outcome FROM webhook_events"))!.outcome, "settings_changed");
      assert.equal((await one(db, "SELECT status FROM conversations WHERE id=$1", [formalId]))!.status, "active");
      assert.equal(await count(db, "questions"), 0);
      await clean();
    });
    await t.test("raw signature and channel; unmodified bytes only; 1:1 only", async () => {
      const c = cfg(); assert.throws(() => verifyWebhook(Buffer.from("{}"), "wrong", c.lineSecret));
      const raw = Buffer.from('{ "a": 1 }'), sig = createHmac("sha256", c.lineSecret).update(raw).digest("base64");
      verifyWebhook(raw, sig, c.lineSecret); assert.throws(() => verifyWebhook(Buffer.from('{"a":1}'), sig, c.lineSecret));
      await webhook(db, c, [{ ...event(), source: { type: "group", groupId: "x", userId: line(1) } }]);
      assert.equal(await count(db, "questions"), 0); assert.equal(await count(db, "outbox"), 0);
      const wrong = Buffer.from(JSON.stringify({ destination: line(998), events: [] }));
      await assert.rejects(receiveWebhook(db, c, wrong, createHmac("sha256", c.lineSecret).update(wrong).digest("base64"), new Date()));
      await clean();
    });
    await t.test("invitation is one-time, verified identity, disabled/unlinked denied", async () => {
      const token = await issueInvitation(db, "U001", new Date());
      await assert.rejects(linkParticipant(db, line(1), "U001", new Date()));
      await linkParticipant(db, line(1), token, new Date());
      await assert.rejects(linkParticipant(db, line(2), token, new Date()));
      const uid = await linkedActor(db, line(1)); await revokeParticipant(db, uid, true, new Date());
      await assert.rejects(linkedActor(db, line(1))); await assert.rejects(issueInvitation(db, "U001", new Date()));
      await clean();
    });
    await t.test("LINE verification endpoint checks audience issuer expiry and sub", async () => {
      const c = cfg(), claims = { sub: line(1), iss: "https://access.line.me", aud: "123", exp: Date.now()/1000+600, iat: Date.now()/1000 };
      const fetcher = (async (url, options) => { assert.equal(url, "https://api.line.me/oauth2/v2.1/verify"); assert.match(String(options?.body), /client_id=123/); return Response.json(claims); }) as typeof fetch;
      assert.equal(await verifyIdToken("valid-token", c, fetcher), line(1));
      for (const changes of [{ aud: "456" }, { iss: "evil" }, { exp: 0 }, { sub: "claimed-user" }]) await assert.rejects(verifyIdToken("token", c, (async () => Response.json({ ...claims, ...changes })) as typeof fetch));
      await clean();
    });
    await t.test("concurrent creators balance 4 models and immutable assignment", async () => {
      const c = cfg(), users = [];
      for (let n=1;n<=12;n++) users.push(await participant(db,n));
      await Promise.all(users.map(uid=>start(db,c,uid)));
      const counts = (await db.query("SELECT embedding_model,count(*)::integer AS n FROM conversations GROUP BY embedding_model")).rows;
      assert.equal(counts.length,4); assert.ok(counts.every(v=>v.n===3));
      const conv = await one(db,"SELECT * FROM conversations LIMIT 1");
      await assert.rejects(db.query("UPDATE conversations SET embedding_model=$2 WHERE id=$1",[conv!.id,conv!.embedding_model==="BAAI/bge-m3"?"text-embedding-3-small":"BAAI/bge-m3"]));
      assert.equal((await start(db,c,users[0])).code,"active"); await clean();
    });
    await t.test("webhook durable question → validated SSE → atomic answer/outbox → LINE accepted", async () => {
      const c=cfg(), uid=await participant(db); const cid=(await start(db,c,uid)).conversationId!;
      await webhook(db,c,[event()]); assert.equal(await count(db,"questions"),1); assert.equal(await count(db,"jobs"),1);
      const transport = ragTransport(c,(async (_url,options) => {
        const request = JSON.parse(String(options?.body)); const all=events(request,c).map(e=>`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
        return new Response(new ReadableStream({ start(ctrl) { const bytes=new TextEncoder().encode(all); for(let i=0;i<bytes.length;i+=7)ctrl.enqueue(bytes.slice(i,i+7));ctrl.close(); } }),{headers:{"Content-Type":"text/event-stream"}});
      }) as typeof fetch);
      await runJobOnce(db,c,id(),transport); const q=await one(db,"SELECT * FROM questions"); assert.equal(q!.state,"sending");
      const sender=lineSender({...c,lineToken:"mock-token"},(async (_url,options) => { assert.ok(new Headers(options?.headers).get("X-Line-Retry-Key"));const payload=JSON.parse(String(options?.body));assert.equal(payload.messages[0].text,"設備があります。[1]");return new Response(null,{status:200,headers:{"x-line-request-id":"request-1"}}); }) as typeof fetch);
      await runSendOnce(db,c,sender); assert.equal((await one(db,"SELECT * FROM questions"))!.state,"delivered");
      assert.equal((await history(db,cid)).length,2);assert.equal(await count(db,"answers"),1);
      const chunk=await one(db,"SELECT * FROM chunks");assert.equal(chunk!.is_cited,true);assert.equal("source_text" in chunk!,false);
      const attempt=await one(db,"SELECT * FROM attempts");assert.equal(attempt!.metrics.input_tokens,0);assert.equal(attempt!.metrics.output_tokens,null);assert.equal(attempt!.metrics.line_measurements.server_ttft_ms,0);
      await clean();
    });
    await t.test("redelivery, busy followups, end/new races never create duplicate research questions", async () => {
      const c=cfg(),uid=await participant(db),cid=(await start(db,c,uid)).conversationId!;
      await Promise.all([webhook(db,c,[event(1)]),webhook(db,c,[event(1)])]);
      await Promise.all([webhook(db,c,[event(2)]),db.transaction(tx=>endConversation(tx,uid,cid,c,new Date())),start(db,c,uid)]);
      assert.equal(await count(db,"questions"),1);assert.equal(await count(db,"jobs"),1);
      assert.equal((await one(db,"SELECT duplicates FROM webhook_events WHERE id='event-1'"))!.duplicates,1);
      assert.equal((await one(db,"SELECT outcome FROM webhook_events WHERE id='event-2'"))!.outcome,"busy");
      assert.equal((await one(db,"SELECT status FROM conversations WHERE id=$1",[cid]))!.status,"active");
      await clean();
    });
    await t.test("two workers claim at most once; queued reboot preserved; lease expiry interrupts without regeneration", async () => {
      const {c,qid}=await setup(db); const worker=id();
      await recover(db,new Date(Date.now()+1000)); assert.equal((await one(db,"SELECT state FROM jobs"))!.state,"queued");
      const claims=await Promise.all([claimJob(db,c,worker,new Date()),claimJob(db,c,id(),new Date())]);assert.equal(claims.filter(Boolean).length,1);
      const job=claims.find(Boolean)!; await checkpoint(db,job,events(job.request,c)[0],new Date());
      await db.query("UPDATE jobs SET lease_until=$1",[new Date(Date.now()-1000)]); await recover(db,new Date());
      assert.equal((await one(db,"SELECT status FROM attempts"))!.status,"interrupted");assert.equal((await one(db,"SELECT state FROM questions WHERE id=$1",[qid]))!.state,"interrupted");
      await assert.rejects(heartbeat(db,job,c,new Date()));assert.equal(await claimJob(db,c,id(),new Date()),null);assert.equal(await count(db,"answers"),0);
      await clean();
    });
    await t.test("explicit generation retry creates another attempt; interrupted partial excluded", async () => {
      const {c,uid,cid,qid}=await setup(db);const job=(await claimJob(db,c,id(),new Date()))!;
      const es=events(job.request,c);for(const e of es.slice(0,6))await checkpoint(db,job,e,new Date());
      await db.query("UPDATE jobs SET lease_until=$1",[new Date(Date.now()-1000)]);await recover(db,new Date());
      assert.equal((await history(db,cid)).length,0);const old=await one(db,"SELECT partial_text FROM attempts");assert.ok(old!.partial_text);
      assert.equal((await db.transaction(tx=>retryQuestion(tx,uid,qid,c,new Date()))).code,"recovering");
      await db.query("UPDATE gate SET guard_until=NULL,attempt_id=NULL");
      assert.equal((await db.transaction(tx=>retryQuestion(tx,uid,qid,c,new Date()))).code,"accepted");await generate(db,c);await flush(db,c);
      assert.equal(await count(db,"attempts"),2);assert.equal(await count(db,"answers"),1);assert.equal((await history(db,cid)).length,2);
      assert.equal((await one(db,"SELECT partial_text FROM attempts WHERE id=$1",[job.attemptId]))!.partial_text,old!.partial_text);
      await clean();
    });
    await t.test("queue timeout is separate from stale running; original question remains with failed job", async () => {
      const {c}=await setup(db);await db.query("UPDATE jobs SET queued_at=$1",[new Date(Date.now()-61000)]);await recover(db,new Date());
      assert.equal((await one(db,"SELECT state FROM jobs"))!.state,"queued");assert.equal(await claimJob(db,c,id(),new Date()),null);
      assert.equal((await one(db,"SELECT state FROM jobs"))!.state,"failed");assert.equal(await count(db,"attempts"),0);await clean();
    });
    await t.test("queue maximum wait expires while global execution guard is still occupied", async () => {
      const {c}=await setup(db);await db.query("UPDATE jobs SET queued_at=$1",[new Date(Date.now()-61000)]);await db.query("UPDATE gate SET guard_until=$1",[new Date(Date.now()+300000)]);
      assert.equal((await expireQueuedJobs(db,c,new Date())).waitTimedOut,1);assert.equal((await one(db,"SELECT state FROM questions"))!.state,"failed");assert.equal(await count(db,"attempts"),0);await clean();
    });
    await t.test("final-save failure rolls back answer/outbox/adoption and retains checkpoint", async () => {
      const {c}=await setup(db); const job=(await claimJob(db,c,id(),new Date()))!;for(const e of events(job.request,c))await checkpoint(db,job,e,new Date());
      await db.engine.exec("CREATE FUNCTION rag_line.reject_send() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$; CREATE TRIGGER reject_send BEFORE INSERT ON rag_line.outbox FOR EACH ROW EXECUTE FUNCTION rag_line.reject_send();");
      await assert.rejects(completeJob(db,job,c,"設備があります。[1]",[1],new Date()));assert.equal(await count(db,"answers"),0);assert.equal(await count(db,"outbox"),0);assert.equal((await one(db,"SELECT status FROM attempts"))!.status,"running");
      assert.equal((await one(db,"SELECT adopted_answer_id FROM questions"))!.adopted_answer_id,null);
      await db.engine.exec("DROP TRIGGER reject_send ON rag_line.outbox; DROP FUNCTION rag_line.reject_send();");await clean();
    });
    await t.test("saved answer survives sender restart; unknown uses identical key/body and accepted 409", async () => {
      const {c}=await setup(db);await generate(db,c);const first=(await claimDelivery(db,c,new Date()))!;
      await db.query("UPDATE outbox SET lease_until=$1 WHERE id=$2",[new Date(Date.now()-1000),first.id]);await recover(db,new Date());
      const second=(await claimDelivery(db,c,new Date()))!;assert.equal(second.retry_key,first.retry_key);assert.deepEqual(second.payload,first.payload);
      const sender=lineSender({...c,lineToken:"mock"},(async()=>new Response(null,{status:409,headers:{"x-line-accepted-request-id":"accepted-1"}})) as typeof fetch);
      const result=await sender(second.payload,second.retry_key);assert.equal(result.status,"accepted");await finishDelivery(db,c,second,result,1,new Date());
      assert.equal((await one(db,"SELECT state FROM questions"))!.state,"delivered");assert.equal(await count(db,"answers"),1);assert.equal(await count(db,"send_attempts"),2);
      assert.equal((await one(db,"SELECT duration_ms FROM send_attempts WHERE number=1"))!.duration_ms,null);await clean();
    });
    await t.test("409 without accepted id and 4xx are terminal; retry limit unlocks; explicit saved resend never regenerates", async () => {
      const {c,uid,qid,cid}=await setup(db);await generate(db,c);
      const sender=lineSender({...c,lineToken:"mock"},(async()=>new Response(null,{status:409})) as typeof fetch);await runSendOnce(db,c,sender);
      assert.equal((await one(db,"SELECT state FROM questions"))!.state,"delivery_failed");assert.equal((await history(db,cid)).length,0);
      await resumeSavedAnswer(db,uid,qid,c,new Date());await flush(db,c);assert.equal(await count(db,"attempts"),1);assert.equal((await history(db,cid)).length,2);await clean();
    });
    await t.test("retry window never resets unknown key; partial send ordering; max5 messages and intact citations/emoji", async () => {
      const c=cfg({sendMaxAttempts:1});const {uid,cid,qid}=await setup(db,c);const text="😀".repeat(12500)+"[1]続き";assert.equal(splitAnswer(text).join(""),text);assert.ok(splitAnswer(text).every(p=>p.length<=5000));assert.ok(splitAnswer(text).some(p=>p.includes("[1]")));assert.equal(answerUnits(text,cid).length,2);
      // Pipeline caps at 20000 Unicode code points; LINE counts UTF-16 units.
      await generate(db,c,text);const unit=(await claimDelivery(db,c,new Date()))!;assert.equal(unit.ordinal,0);
      assert.equal(await claimDelivery(db,c,new Date()),null);
      await finishDelivery(db,c,unit,{status:"accepted",httpStatus:200},2,new Date());assert.equal((await one(db,"SELECT state FROM questions"))!.state,"sending");
      const unit2=(await claimDelivery(db,c,new Date()))!;assert.equal(unit2.ordinal,1);
      assert.equal([...unit.payload.messages,...unit2.payload.messages].map((m:{text:string})=>m.text).join(""),text);
      await finishDelivery(db,c,unit2,{status:"unknown",httpStatus:500},2,new Date());assert.equal((await one(db,"SELECT state FROM questions"))!.state,"delivery_failed");
      await db.query("UPDATE outbox SET first_started_at=$1 WHERE kind='answer'",[new Date(Date.now()-24*3600000)]);
      await assert.rejects(resumeSavedAnswer(db,uid,qid,c,new Date()));assert.equal(await count(db,"attempts"),1);await clean();
    });
    await t.test("question latency persists only after all units, includes resend, and backfills from timestamps", async () => {
      const {c,uid,qid}=await setup(db);
      const acceptedAt=new Date("2026-11-07T00:00:00Z");
      await db.query("UPDATE questions SET accepted_at=$1 WHERE id=$2",[acceptedAt,qid]);
      await generate(db,c,"😀".repeat(12500)+"[1]続き");
      const latency=async()=> (await one(db,"SELECT acceptance_to_line_api_ms AS ms FROM questions WHERE id=$1",[qid])).ms;
      const points = async (userId: string) => Number((await one(db,"SELECT total_points FROM user_point_totals WHERE user_id=$1",[userId])).total_points);
      const other = await participant(db, 2);
      assert.equal(await latency(),null);
      assert.equal(await points(uid),0);
      const first=(await claimDelivery(db,c,new Date()))!;
      await finishDelivery(db,c,first,{status:"accepted",httpStatus:200},2,new Date(+acceptedAt+1000));
      assert.equal(await latency(),null);
      assert.equal(await points(uid),0);
      const second=(await claimDelivery(db,c,new Date()))!;
      await finishDelivery(db,c,second,{status:"failed",httpStatus:400},2,new Date(+acceptedAt+2000));
      assert.equal(await latency(),null);
      assert.equal(await points(uid),0);
      await resumeSavedAnswer(db,uid,qid,c,new Date());
      const retry=(await claimDelivery(db,c,new Date()))!;
      await finishDelivery(db,c,retry,{status:"accepted",httpStatus:200},2,new Date(+acceptedAt+4500));
      assert.equal(await latency(),4500);
      // A delayed completion from an old claim cannot overwrite the measurement.
      await finishDelivery(db,c,second,{status:"accepted",httpStatus:200},2,new Date(+acceptedAt+9000));
      assert.equal(await latency(),4500);
      assert.equal(await points(uid),1);
      assert.equal(await points(other),0);
      assert.deepEqual(await one(db,"SELECT user_id,question_id,points FROM rally_points"),{user_id:uid,question_id:qid,points:1});
      await assert.rejects(db.query("UPDATE questions SET acceptance_to_line_api_ms=-1 WHERE id=$1",[qid]));
      await db.engine.exec("ALTER TABLE rag_line.questions DROP COLUMN acceptance_to_line_api_ms");
      await db.engine.exec(readFileSync("migrations/004_question_latency.sql","utf8"));
      assert.equal(await latency(),4500);
      await db.query("UPDATE questions SET accepted_at=$1 WHERE id=$2",[new Date(+acceptedAt+10000),qid]);
      await db.engine.exec("ALTER TABLE rag_line.questions DROP COLUMN acceptance_to_line_api_ms");
      await db.engine.exec(readFileSync("migrations/004_question_latency.sql","utf8"));
      assert.equal(await latency(),null);
      await clean();
    });
    await t.test("negative clock difference remains NULL on delivery", async () => {
      const {c,qid}=await setup(db);await generate(db,c);
      await db.query("UPDATE questions SET accepted_at=$1 WHERE id=$2",[new Date(Date.now()+60000),qid]);
      await flush(db,c);
      const q=await one(db,"SELECT state,acceptance_to_line_api_ms FROM questions WHERE id=$1",[qid]);
      assert.equal(q.state,"delivered");assert.equal(q.acceptance_to_line_api_ms,null);
      await clean();
    });
    await t.test("past answer sources stay bound; ownership, missing and changed evidence rejected", async () => {
      const {c,uid,cid}=await setup(db);await generate(db,c);await flush(db,c);const answer=(await one(db,"SELECT * FROM answers"))!;
      await db.transaction(tx=>endConversation(tx,uid,cid,c,new Date()));await start(db,c,uid);
      const reader=async()=>[{chunk_id:"chunk-1",source_text:"設備があります。",property_name:"物件A"}];
      const view=await answerView(db,uid,answer.id,reader);assert.equal(view.conversationId,cid);assert.equal(view.citations[0].rank,1);assert.equal("embedding_model" in view,false);
      const links=await answerSourceLinks(db,uid,answer.id,reader);
      assert.deepEqual(links,{citations:view.citations.map(({rank,sourceUrl})=>({rank,sourceUrl}))});
      const other=await participant(db,2);await assert.rejects(answerView(db,other,answer.id,reader), (e:AppError)=>e.status===404);
      await assert.rejects(answerSourceLinks(db,other,answer.id,reader),(e:AppError)=>e.status===404);
      await assert.rejects(answerView(db,uid,answer.id,async()=>[]));await assert.rejects(answerView(db,uid,answer.id,async()=>[{chunk_id:"chunk-1",source_text:"changed",property_name:"物件A"}]),(e:AppError)=>e.code==="EVIDENCE_CHANGED");await clean();
    });
    await t.test("evaluation is independent of end/new conversation; idempotent retry, revision history, missing remains NULL", async () => {
      const {c,uid,cid}=await setup(db);await generate(db,c);await flush(db,c);await db.transaction(tx=>endConversation(tx,uid,cid,c,new Date()));
      const next=(await start(db,c,uid)).conversationId!;assert.notEqual(next,cid);assert.equal((await conversationView(db,uid,cid)).evaluation,null);
      const input={submission_id:id(),resolution:1,accuracy_completeness:2,usefulness:3,evidence:4,perceived_speed:5,comment:"任意"};
      const [a,b]=await Promise.all([saveEvaluation(db,uid,cid,input,new Date()),saveEvaluation(db,uid,cid,input,new Date())]);assert.equal(a.version,1);assert.equal(b.version,1);
      assert.deepEqual([a.pointsAwarded,b.pointsAwarded].sort(),[0,5]);
      assert.equal(Number((await one(db,"SELECT balance FROM user_point_balances WHERE user_id=$1",[uid])).balance),6);
      await assert.rejects(saveEvaluation(db,uid,cid,{...input,resolution:5},new Date()));await saveEvaluation(db,uid,cid,{...input,submission_id:id(),resolution:5},new Date());assert.equal(await count(db,"evaluations"),2);
      assert.equal(await count(db,"survey_points"),1);
      assert.equal(Number((await one(db,"SELECT balance FROM user_point_balances WHERE user_id=$1",[uid])).balance),6);
      await assert.rejects(saveEvaluation(db,uid,next,{...input,submission_id:id()},new Date()));await clean();
    });
    await t.test("inactivity starts after LINE API success, once per conversation, new question invalidates schedule", async () => {
      const c=cfg({inactivityEnabled:true,inactivitySeconds:1}),{uid,cid}=await setup(db,c);await generate(db,c);
      assert.equal(await scheduleInactivity(db,c,new Date(Date.now()+2000)),0);await flush(db,c);
      assert.equal(await scheduleInactivity(db,c,new Date(Date.now()+2000)),1);
      await ask(db,c,uid,cid,"続き");assert.equal((await one(db,"SELECT state FROM outbox WHERE kind='inactivity'"))!.state,"cancelled");
      await generate(db,c);await flush(db,c);assert.equal(await scheduleInactivity(db,c,new Date(Date.now()+2000)),1);await flush(db,c);
      assert.equal(await scheduleInactivity(db,c,new Date(Date.now()+4000)),0);assert.equal((await one(db,"SELECT status FROM conversations"))!.status,"active");
      assert.equal((await one(db,"SELECT count(*)::integer AS n FROM outbox WHERE kind='inactivity' AND state='accepted'"))!.n,1);await clean();
    });
    await t.test("outside-hours blocks new questions while end/citation/evaluation work; stale buttons target original", async () => {
      const {c,uid,cid}=await setup(db);await generate(db,c);await flush(db,c);const closed={...c,restriction:true,windows:[]};
      assert.equal((await ask(db,closed,uid,cid)).code,"closed");assert.equal((await db.transaction(tx=>endConversation(tx,uid,cid,closed,new Date()))).code,"ended");assert.equal((await start(db,closed,uid)).code,"closed");
      const newCid=(await start(db,c,uid)).conversationId!;await webhook(db,c,[{...event(99),type:"postback",postback:{data:`end:${cid}`}}]);assert.equal((await one(db,"SELECT status FROM conversations WHERE id=$1",[newCid]))!.status,"active");await clean();
    });
    await t.test("DeepEval selects adopted delivered answers only; successes/zero survive retry, version immutable", async () => {
      const {c}=await setup(db);await generate(db,c);assert.equal((await exportEvaluation(db,"deepeval-v2")).runs.length,0);await flush(db,c);
      const run=(await exportEvaluation(db,"deepeval-v2")).runs[0];assert.ok(run);assert.equal(run.chunks[0].rank,1);
      const body={run_id:run.id,config_version:"deepeval-v2",evaluation_model:c.answerModel,reasoning_effort:c.effort,deepeval_version:"4.2.8",metrics:{faithfulness:{status:"completed",score:0},answer_relevancy:{status:"failed",score:null},contextual_relevancy:{status:"not_applicable",score:null}}};
      await saveRagEvaluation(db,body,new Date());await saveRagEvaluation(db,{...body,metrics:{faithfulness:{status:"completed",score:1},answer_relevancy:{status:"completed",score:.5}}},new Date());
      assert.equal((await one(db,"SELECT score FROM rag_evaluations WHERE metric='faithfulness'"))!.score,0);assert.equal((await one(db,"SELECT score FROM rag_evaluations WHERE metric='answer_relevancy'"))!.score,.5);
      await assert.rejects(saveRagEvaluation(db,{...body,reasoning_effort:"low"},new Date()));assert.equal((await exportEvaluation(db,"deepeval-v2")).runs[0].evaluation.faithfulnessStatus,"completed");await clean();
    });
    await t.test("admin demo and development collection never enter formal research dataset", async () => {
      const c=cfg({demoEnabled:true});const result=await runDemo(db,c,{embedding_model:"text-embedding-3-small",query:"デモ質問"},fakeRag(c));
      assert.equal(result.storedAsResearch,false);for(const table of ["conversations","questions","jobs","attempts","answers","outbox"])assert.equal(await count(db,table),0);
      const dev=cfg({mode:"development"});await setup(db,dev);await generate(db,dev);await flush(db,dev);assert.equal((await exportEvaluation(db,"deepeval-v2")).runs.length,0);await clean();
    });
    await t.test("runtime condition mismatch fails closed before any completed answer", async () => {
      const {c}=await setup(db);await runJobOnce(db,c,id(),async(request,consume)=>{
        for(const event of events(request,c)){if(event.type==="started")event.runtime_config!.max_concurrent=2;await consume(event);}
      });assert.equal(await count(db,"answers"),0);assert.equal((await one(db,"SELECT state FROM questions"))!.state,"failed");await clean();
    });
    await t.test("LIFF access checks and separate admin/evaluation tokens", async () => {
      const {c,uid,cid}=await setup(db);const claims={sub:line(1),aud:c.loginChannelId,iss:"https://access.line.me",exp:Date.now()/1000+3600,iat:Date.now()/1000};const authFetch=(async()=>Response.json(claims)) as typeof fetch;
      const req=new Request(`https://line.example/api/liff/conversations/${cid}`,{headers:{Authorization:"Bearer verified-id-token"}});
      const response=await handleLiff(req,["conversations",cid],db,c,async()=>[],authFetch);assert.equal(response.status,200);assert.equal("embedding_model" in await response.json(),false);
      const status=await handleAdmin(new Request("http://localhost/api/admin/status",{headers:{Authorization:`Bearer ${c.adminToken}`}}),["status"],db,c);assert.equal(status.status,200);
      await assert.rejects(handleAdmin(new Request("http://localhost/api/admin/status",{headers:{Authorization:`Bearer ${c.evaluationToken}`}}),["status"],db,c));
      await revokeParticipant(db,uid,false,new Date());await assert.rejects(handleLiff(req,["conversations",cid],db,c,async()=>[],authFetch));await clean();
    });
    await t.test("question examples are a notice with four text actions, not a billable question", async () => {
      const c = cfg();
      const userId = await participant(db);
      await start(db, c, userId);
      await webhook(db, c, [event(1, "質問例")]);
      assert.equal(await count(db, "questions"), 0);
      const notice = await one(db, "SELECT payload FROM outbox WHERE kind='notice'");
      const actions = notice.payload.messages[0].quickReply.items.map((item: { action: Record<string, string> }) => item.action);
      assert.deepEqual(actions.map((action: { label: string }) => action.label), ["間取り", "駐車場", "最寄り駅", "買い物"]);
      assert.ok(actions.every((action: { type: string }) => action.type === "message"));
      assert.equal(actions[0].text, "各物件のプランごとの間取りについて教えて。");
      assert.equal(questionExamples("kumagawa").quickReply?.items[0].action.text, "久万川のプランごとの間取りについて教えて。");
      assert.equal(questionExamples("takajo").quickReply?.items[0].action.text, "鷹匠のプランごとの間取りについて教えて。");
      await webhook(db, c, [event(2, actions[0].text)]);
      assert.equal(await count(db, "questions"), 1);
      await clean();
    });
    await t.test("question examples reply directly, deduplicate the event, and queue a fallback on rejection", async () => {
      const c = cfg({ lineToken: "test-only" });
      const userId = await participant(db);
      await start(db, c, userId);
      const send = async (n: number, status: number) => {
        const items = [{ ...event(n, "質問例"), replyToken: "synthetic-reply" }];
        const body = Buffer.from(JSON.stringify({ destination: c.botUserId, events: items }));
        const sign = createHmac("sha256", c.lineSecret).update(body).digest("base64");
        let calls = 0;
        const reply = lineReply(c, async (url, init) => {
          calls++;
          assert.equal(url, "https://api.line.me/v2/bot/message/reply");
          const payload = JSON.parse(String(init?.body));
          assert.equal(payload.replyToken, "synthetic-reply");
          assert.equal(payload.messages[0].quickReply.items.length, 4);
          return new Response(null, { status });
        });
        await receiveWebhook(db, c, body, sign, new Date(), undefined, reply);
        await receiveWebhook(db, c, body, sign, new Date(), undefined, reply);
        assert.equal(calls, 1);
      };
      await send(1, 200);
      assert.equal(await count(db, "outbox"), 0);
      await send(2, 400);
      assert.equal(await count(db, "outbox"), 1);
      assert.equal(await count(db, "questions"), 0);
      await clean();
    });
    await t.test("point use is authorized, idempotent, and concurrent requests cannot overspend", async () => {
      const { c, cid, uid } = await setup(db);
      await generate(db, c); await flush(db, c);
      await ask(db, c, uid, cid, "次の質問"); await generate(db, c); await flush(db, c);
      const secondUser = await participant(db, 2);
      const requestId = randomUUID();
      const call = (body?: unknown, actor = line(1)) => {
        const path = body ? ["points", "redeem"] : ["points"];
        const request = new Request(`https://line.example/api/liff/${path.join("/")}`, {
          headers: { Authorization: "Bearer verified-id-token" },
          ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        });
        const auth = async () => Response.json({ sub: actor, aud: c.loginChannelId, iss: "https://access.line.me", exp: Date.now() / 1000 + 3600, iat: Date.now() / 1000 });
        return handleLiff(request, path, db, c, async () => [], auth);
      };
      assert.deepEqual(await (await call()).json(), { balance: 2, earned: 2, spent: 0 });
      await assert.rejects(call({ amount: -1, request_id: requestId }), /INVALID_POINT_AMOUNT/);
      const requests = [requestId, randomUUID()].map(request_id => ({ amount: 2, request_id }));
      const results = await Promise.allSettled(requests.map(body => call(body)));
      const winner = results.findIndex(result => result.status === "fulfilled");
      assert.notEqual(winner, -1);
      assert.match(String((results[1 - winner] as PromiseRejectedResult).reason), /INSUFFICIENT_POINTS/);
      const spend = requests[winner];
      assert.deepEqual(await (await call(spend)).json(), { balance: 0, earned: 2, spent: 2 });
      await assert.rejects(call({ ...spend, amount: 1 }), /IDEMPOTENCY_CONFLICT/);
      await assert.rejects(call(spend, line(2)), /INSUFFICIENT_POINTS/);
      assert.deepEqual(await (await call(undefined, line(2))).json(), { balance: 0, earned: 0, spent: 0 });
      assert.notEqual(uid, secondUser);
      assert.equal(await count(db, "point_redemptions"), 1);
      assert.equal(await count(db, "rally_points"), 2);
      await clean();
    });
    await t.test("multi-turn history uses last five delivered pairs and preserves the model", async () => {
      const {c,uid,cid}=await setup(db);const initial=(await one(db,"SELECT embedding_model FROM conversations"))!.embedding_model;
      await generate(db,c);await flush(db,c);
      for(let n=2;n<=7;n++){await ask(db,c,uid,cid,`質問${n}`);await generate(db,c,`回答${n}[1]`);await flush(db,c);}
      const messages=await history(db,cid);assert.equal(messages.length,10);assert.equal(messages[0].content,"質問3");assert.equal(messages[8].content,"質問7");
      assert.equal((await one(db,"SELECT embedding_model FROM conversations"))!.embedding_model,initial);
      assert.equal((await one(db,"SELECT count(*)::integer AS n FROM attempts WHERE snapshot->>'collectionMode'='experiment'"))!.n,7);await clean();
    });
    await t.test("out-of-order webhook cannot append to a later conversation", async () => {
      const c=cfg(),uid=await participant(db);await start(db,c,uid);const time=Date.now();await webhook(db,c,[event(701,"質問",time)]);
      await webhook(db,c,[event(702,"古い質問",time-100)]);assert.equal(await count(db,"questions"),1);assert.equal((await one(db,"SELECT outcome FROM webhook_events WHERE id='event-702'"))!.outcome,"stale_event");await clean();
    });
    await t.test("reproducibility config and DB isolation reject unsafe defaults/formal unapproved", async () => {
      assert.throws(()=>parseConfig({APP_MODE:"experiment"}));assert.throws(()=>parseConfig({RAG_SERVICE_URL:"http://127.0.0.1:8000"}));assert.throws(()=>requireDatabase(cfg()));
      const url="postgresql://user:secret@ep-demo-pooler.example:5432/neondb?sslmode=require";assert.equal(fingerprint(url),fingerprint(url.replace("-pooler.",".")));assert.equal(fingerprint(url).includes("secret"),false);
    });
  } finally { await db.close(); }
});

test("persistent queued job survives embedded database close/reopen", async () => {
  const directory=mkdtempSync(join(process.cwd(),".test-data-"));let db=await TestDatabase.create(directory);const c=cfg();await setup(db,c);await db.close();
  const { PGlite }=await import("@electric-sql/pglite");db=new TestDatabase(await PGlite.create(directory));await db.query("SET search_path TO rag_line,pg_catalog");
  try { await generate(db,c);await flush(db,c);assert.equal((await one(db,"SELECT state FROM questions"))!.state,"delivered"); } finally { await db.close(); }
});
