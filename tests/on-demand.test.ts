import { acceptNormalWebhook, tryNormalWebhook } from "../src/webhook";
import { publishPending } from "../src/dispatch";
import type { Database, Sql } from "../src/db";
import assert from "node:assert/strict";
import test from "node:test";
import { modelDefinition, type RagEvent, type RagRequest } from "@research/contracts";
import { TestDatabase } from "./database";
import { parseConfig } from "../src/config";
import { acceptQuestion, createConversation, id, one } from "../src/research";
import { dispatchRecord, flushDispatches, nextMaintenance, skipObsoleteDispatch, type Publisher } from "../src/dispatch";
import { executeWork } from "../src/on-demand-work";
import { claimJob } from "../src/jobs";
import { claimDelivery, tryFreshAnswerSend, type LineSender } from "../src/delivery";
import type { RagTransport } from "../src/rag-client";
import { expectedRuntime } from "../src/runtime-contract";
import { evidenceHash } from "../apps/web/src/lib/run-policy";
import { recordedEvents, retryLogProjection } from "../src/final-persistence";

const c = parseConfig({ EXPERIMENT_TIME_RESTRICTION_ENABLED: "false", CHECKPOINT_WRITE_MODE: "final", LINE_LOADING_ENABLED: "false", PUBLIC_ORIGIN: "https://line.example", LIFF_ID: "test", RAG_SERVICE_TOKEN: "r".repeat(32) });
const unused = async () => { throw Error("unexpected generation"); };
async function question(db: TestDatabase, config = c) {
  const uid = id();
  const lineId = `U${uid.replaceAll("-", "")}`;
  await db.query("INSERT INTO users(id,participant_code) VALUES($1,$2)", [uid, uid]);
  await db.query("INSERT INTO line_links(line_user_id,user_id) VALUES($1,$2)", [lineId, uid]);
  const cid = (await db.transaction(tx => createConversation(tx, uid, config, new Date()))).conversationId!;
  const qid = (await db.transaction(tx => acceptQuestion(tx, uid, cid, "設備は？", config, new Date()))).questionId!;
  return { qid, lineId, job: (await one(db, "SELECT id FROM jobs WHERE question_id=$1", [qid])).id };
}
function events(r: RagRequest, config = c, answer = "設備があります。[1]"): RagEvent[] {
  return [
    { type: "started", wait_ms: 0, runtime_config: expectedRuntime(config) },
    { type: "rewrite", original_query: r.query, rewritten_query: r.query, rewrite_status: "unchanged", rewrite_error_code: null, rewrite_ms: 0 },
    { type: "retrieval", collection: modelDefinition(r.embedding_model).collection, property_names: [], chunks: [{ rank: 1, chunk_id: "chunk", distance: .2, source_text: "設備があります。", property_name: "物件", context: null, evidence_sha256: evidenceHash("設備があります。", "物件", c.promptVersion) }] },
    { type: "delta", text: answer },
    { type: "metrics", timings: { wait_ms: 0, rewrite_ms: 0, property_filter_ms: 0, embedding_ms: 0, search_ms: 0, generation_ms: 0, server_total_ms: 0, other_ms: 0 }, input_tokens: 0, output_tokens: null, response_model: c.answerModel, reasoning_effort: c.effort, prompt_version: c.promptVersion },
    { type: "completed", cited_ranks: [1] },
  ].map((v, sequence) => ({ version: 1, execution_id: r.execution_id, sequence, ...v } as RagEvent));
}
test("normal question issues six business queries through the first LINE push", async () => {
  const db=await TestDatabase.create();
  const config={...c, lineToken:"test", processingNoticeEnabled:false};
  const uid=id(), lineId="U"+uid.replaceAll("-","");
  let queries=0, commands=0, pushes=0;
  const track=(tx:Sql):Sql=>({query:(sql,args)=>{queries++;commands++;return tx.query(sql,args);}});
  const counted:Database={
    query:(sql,args)=>{commands+=2;return track(db).query(sql,args);},
    transaction:fn=>{commands+=3;return db.transaction(tx=>fn(track(tx)));},
    close:()=>db.close(),
  };
  const fetcher=globalThis.fetch;
  try {
    await db.query("INSERT INTO users(id,participant_code) VALUES($1,$2)",[uid,uid]);
    await db.query("INSERT INTO line_links(line_user_id,user_id) VALUES($1,$2)",[lineId,uid]);
    await db.transaction(tx=>createConversation(tx,uid,config,new Date()));
    await db.query("UPDATE conversations SET property_mode='both' WHERE user_id=$1",[uid]);
    await db.query("UPDATE delivery_control SET quota_used=0,quota_limit=1000,quota_checked_at=now()");
    const input={events:[{webhookEventId:id(),timestamp:Date.now(),type:"message",source:{type:"user",userId:lineId},message:{type:"text",text:"設備は？"}}]};
    const {accepted,quotaFresh}=await tryNormalWebhook(counted,config,input,new Date(),true);
    assert.ok(accepted);
    assert.equal(quotaFresh,true);
    assert.equal((await one(db, "SELECT count(*)::int AS n FROM work_dispatches WHERE reason='queue-deadline'")).n, 0);
    await publishPending(counted,async()=>{},accepted.pending);
    const dispatch=accepted.pending.find(r=>r.stage==="generation")!;
    globalThis.fetch=async url=>{
      assert.ok(String(url).endsWith("/push"));
      assert.equal(queries,6);
      assert.equal(commands,23);
      pushes++;
      return new Response("{}",{status:200});
    };
    await executeWork(counted,config,dispatch.id,{expectedStage:"generation",directDelivery:true,
      transport:async(r,consume,_signal,start)=>{
        await start?.(new Date());
        for(const event of events(r,config)) await consume(event);
      }});
    assert.equal(pushes,1);
    assert.equal((await one(db,"SELECT state FROM questions WHERE id=$1",[accepted.questionId])).state,"delivered");
    assert.equal(await acceptNormalWebhook(db,config,input,new Date()),null);
  } finally {globalThis.fetch=fetcher;await db.close();}
});
test("overlapping generation uses two slots and sends each saved answer once to its participant", async () => {
  const db = await TestDatabase.create();
  const config = { ...c, concurrency: 2 };
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const work: Promise<unknown>[] = [];
  const sent = new Map<string, string>();
  const sender: LineSender = async payload => {
    assert.ok(!sent.has(payload.to));
    sent.set(payload.to, payload.messages[0].text);
    return { status: "accepted", httpStatus: 200 };
  };
  try {
    const participants = await Promise.all([0, 1, 2].map(() => question(db, config)));
    const dispatches = await Promise.all(participants.map(({ job }) =>
      one(db, "SELECT id FROM work_dispatches WHERE stage='generation' AND reference_id=$1", [job])));
    const answer = (index: number) => `回答${index + 1}：設備があります。[1]`;
    const transport = (index: number): RagTransport => async (request, consume) => {
      assert.equal(request.client_request_id, participants[index].qid);
      started[index]?.resolve();
      await release[index]?.promise;
      for (const event of events(request, config, answer(index))) await consume(event);
    };
    const begin = (index: number) => {
      const run = executeWork(db, config, dispatches[index].id, { expectedStage:"generation", transport: transport(index) });
      work.push(run);
      return run;
    };
    const first = begin(0), second = begin(1);
    await Promise.race([
      Promise.all(started.map(signal => signal.promise)),
      first.then(() => { throw Error("first generation finished before overlap"); }),
      second.then(() => { throw Error("second generation finished before overlap"); }),
    ]);
    await assert.rejects(executeWork(db, config, dispatches[2].id, { transport: unused }), /WORK_SLOT_BUSY/);
    assert.equal((await one(db, "SELECT state FROM questions WHERE id=$1", [participants[2].qid])).state, "queued");
    await assert.rejects(executeWork(db, config, dispatches[2].id, { transport: unused }), /WORK_SLOT_BUSY/);
    assert.equal((await one(db, "SELECT count(*)::int AS n FROM work_dispatches WHERE reason='queue-deadline' AND reference_id=$1 AND finished_at IS NULL", [participants[2].job])).n, 1);
    release[1].resolve();
    const finishedSecond = await second;
    assert.ok(finishedSecond.answerId);
    assert.ok(await tryFreshAnswerSend(db, config, sender, finishedSecond.answerId));
    const finishedThird = await begin(2);
    assert.ok(finishedThird.answerId);
    assert.equal((await one(db, "SELECT count(*)::int AS n FROM work_dispatches WHERE reason='queue-deadline' AND reference_id=$1 AND finished_at IS NULL", [participants[2].job])).n, 0);
    assert.ok(await tryFreshAnswerSend(db, config, sender, finishedThird.answerId));
    assert.equal((await one(db, "SELECT state FROM jobs WHERE id=$1", [participants[0].job])).state, "running");
    release[0].resolve();
    const finishedFirst = await first;
    assert.ok(finishedFirst.answerId);
    assert.ok(await tryFreshAnswerSend(db, config, sender, finishedFirst.answerId));
    const delivery = await one(db, "SELECT id FROM work_dispatches WHERE stage='delivery' LIMIT 1");
    await executeWork(db, config, delivery.id, { sender, transport: unused });
    assert.deepEqual([...sent.keys()], [1, 2, 0].map(index => participants[index].lineId));
    for (const [index, participant] of participants.entries()) {
      assert.ok(sent.get(participant.lineId)?.includes(answer(index)));
      assert.equal((await one(db, "SELECT state FROM questions WHERE id=$1", [participant.qid])).state, "delivered");
      assert.ok(await one(db, "SELECT 1 FROM rally_points WHERE question_id=$1", [participant.qid]));
    }
    assert.equal((await one(db, "SELECT count(*)::int AS n FROM rally_points")).n, 3);
    assert.equal((await one(db, "SELECT count(*)::int AS n FROM send_attempts")).n, 3);
  } finally {
    for (const signal of release) signal.resolve();
    await Promise.allSettled(work);
    await db.close();
  }
});
test("on-demand dispatch survives faults and never restarts a paid generation", async t => {
  const db = await TestDatabase.create();
  const sent: { stage: string; id: string; due: Date }[] = [];
  const publish: Publisher = async (stage, id, due) => { sent.push({ stage, id, due }); };
  const clean = async () => { await db.engine.exec("TRUNCATE rag_line.users,rag_line.work_dispatches CASCADE; UPDATE rag_line.gate SET attempt_id=NULL,guard_until=NULL;"); };
  try {
    await clean();
    await t.test("ready delivery enters the batch even when older work fills it", async () => {
      await db.query("SELECT rag_line.reserve_work('logs',NULL,'test',now(),'log-first')");
      await db.query("UPDATE work_dispatches SET created_at=now()-interval '5 seconds' WHERE dedupe_key='log-first'");
      await db.query("SELECT rag_line.reserve_work('delivery',NULL,'test',now(),'send-second')");
      const order: string[] = [];
      const record: Publisher = async stage => { order.push(stage); };
      await assert.rejects(flushDispatches(db, record, 1), /QUEUE_DISPATCH_BACKLOG/);
      assert.deepEqual(order, ["delivery"]);
      await flushDispatches(db, record, 1);
      assert.deepEqual(order, ["delivery", "logs"]);
      await clean();
    });
    await t.test("late first generation callback expires the queued question", async () => {
      const { qid, job } = await question(db);
      const work = await one(db, "SELECT id FROM work_dispatches WHERE stage='generation' AND reference_id=$1", [job]);
      await db.query("UPDATE jobs SET queued_at=now()-interval '2 minutes' WHERE id=$1", [job]);
      await executeWork(db, c, work.id, { expectedStage: "generation", transport: unused });
      assert.equal((await one(db, "SELECT state FROM questions WHERE id=$1", [qid])).state, "failed");
      assert.equal((await one(db, "SELECT count(*)::int AS n FROM attempts")).n, 0);
      assert.equal((await one(db, "SELECT count(*)::int AS n FROM outbox WHERE kind='generation_failure'")).n, 1);
      await clean();
    });
    await t.test("legacy intake still schedules its own queue deadline", async () => {
      await db.query("SET rag_line.defer_queue_deadline='off'");
      try {
        const { job } = await question(db);
        assert.ok(await one(db, "SELECT id FROM work_dispatches WHERE reason='queue-deadline' AND reference_id=$1", [job]));
      } finally {
        await db.query("SET rag_line.defer_queue_deadline='on'");
        await clean();
      }
    });
    await t.test("rollback cannot leave a launch intent; queue failure retains the same stable identifier", async () => {
      await assert.rejects(db.transaction(async tx => { await tx.query("SELECT rag_line.reserve_work('logs',NULL,'rollback',now(),'rollback')"); throw Error("rollback"); }));
      assert.equal((await db.query("SELECT * FROM work_dispatches")).rows.length, 0);
      await question(db);
      const pending = (await db.query("SELECT id FROM work_dispatches ORDER BY created_at,id")).rows;
      await assert.rejects(flushDispatches(db, async () => { throw Error("network"); }), /QUEUE_PUBLISH_FAILED/);
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM work_dispatches WHERE published_at IS NOT NULL")).n, 0);
      await flushDispatches(db, publish);
      assert.deepEqual(sent.map(r => r.id).sort(), pending.map(r => r.id).sort());
      assert.equal(await flushDispatches(db, unused), 0);
      // Unknown acknowledgement: republishing must retain the idempotency key.
      await db.query("UPDATE work_dispatches SET published_at=NULL WHERE id=$1", [pending[0].id]);
      await flushDispatches(db, publish);
      assert.equal(sent.at(-1)!.id, pending[0].id);
      await clean();
    });
    await t.test("generation keeps a single log copy; a repeated callback cannot regenerate", async () => {
      const { qid, job } = await question(db);
      const work = await one(db, "SELECT id FROM work_dispatches WHERE stage='generation' AND reference_id=$1", [job]);
      let calls = 0;
      await executeWork(db, c, work.id, { transport: async (r, consume) => { calls++; for (const e of events(r)) await consume(e); } });
      assert.equal((await one(db, "SELECT state FROM questions WHERE id=$1", [qid])).state, "sending");
      const packet = await one(db, "SELECT state,attempt_id FROM attempt_log_packets");
      assert.equal(packet.state, "retained");
      assert.equal((await recordedEvents(db, packet.attempt_id)).length, 6);
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM attempt_events")).n, 0);
      assert.ok((await executeWork(db, c, work.id, { transport: unused })).duplicate);
      assert.equal((await one(db, "SELECT count(*)::int AS n FROM work_dispatches WHERE stage='logs'")).n, 0);
      await assert.rejects(flushDispatches(db, unused), /QUEUE_PUBLISH_FAILED/);
      await flushDispatches(db, publish);
      assert.equal(calls, 1);
      const send = await one(db, "SELECT id FROM work_dispatches WHERE stage='delivery' AND reason='send' ORDER BY created_at DESC LIMIT 1");
      await executeWork(db, c, send.id, { transport: unused, sender: async () => ({ status: "accepted", httpStatus: 200 }) });
      assert.equal((await one(db, "SELECT state FROM questions WHERE id=$1", [qid])).state, "delivered");
      await retryLogProjection(db, packet.attempt_id);
      const logs = await one(db, "SELECT id FROM work_dispatches WHERE stage='logs' LIMIT 1");
      await executeWork(db, c, logs.id, { transport: unused });
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM attempt_events")).n, 6);
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM answers")).n, 1);
      await clean();
    });
    await t.test("a fresh saved answer sends before the queue round trip without sending twice", async () => {
      const { qid, job } = await question(db);
      const work = await one(db, "SELECT id FROM work_dispatches WHERE stage='generation' AND reference_id=$1", [job]);
      let sends = 0;
      const sender = async () => { sends++; return { status: "accepted" as const, httpStatus: 200 }; };
      const result = await executeWork(db, c, work.id, { directDelivery: true, sender, transport: async (request, consume) => { for (const event of events(request)) await consume(event); } });
      assert.ok(result.answerId);
      const answer = (await one(db, "SELECT id FROM answers WHERE question_id=$1", [qid]))!;
      assert.equal(result.answerId, answer.id);
      assert.equal(sends, 1);
      const dispatch = await one(db, "SELECT id FROM work_dispatches WHERE stage='delivery' AND reason='send'");
      assert.equal((await dispatchRecord(db, dispatch.id, "delivery")), null);
      assert.ok(await skipObsoleteDispatch(db, dispatch.id, "delivery"));
      assert.equal((await one(db, "SELECT count(*)::int AS n FROM work_dispatches WHERE reason IN ('job-lease','send-lease','queue-deadline') AND finished_at IS NULL")).n,0);
      await executeWork(db, c, dispatch.id, { transport: unused, sender });
      assert.equal(sends, 1);
      assert.equal((await one(db, "SELECT state FROM questions WHERE id=$1", [qid]))?.state, "delivered");
      assert.equal((await one(db, "SELECT state FROM attempt_log_packets"))?.state, "retained");
      await clean();
    });
    await t.test("a failed first delivery remains eligible for the queued retry with the same key", async () => {
      const { qid, job } = await question(db);
      const work = await one(db, "SELECT id FROM work_dispatches WHERE stage='generation' AND reference_id=$1", [job]);
      const result = await executeWork(db, c, work.id, { transport: async (request, consume) => { for (const event of events(request)) await consume(event); } });
      assert.ok(result.answerId);
      const keys: string[] = [];
      await tryFreshAnswerSend(db, c, async (_payload, key) => {
        keys.push(key);
        return { status: "unknown", httpStatus: 503 };
      }, result.answerId);
      await db.query("UPDATE outbox SET next_attempt_at=now()-interval '1 second' WHERE answer_id=$1", [result.answerId]);
      assert.equal(await tryFreshAnswerSend(db, c, async () => { throw Error("fresh path must not retry"); }, result.answerId), false);
      const dispatch = await one(db, "SELECT id FROM work_dispatches WHERE stage='delivery' AND reason='send' ORDER BY due_at LIMIT 1");
      assert.equal(await skipObsoleteDispatch(db, dispatch.id, "delivery"),null);
      await executeWork(db, c, dispatch.id, { transport: unused, sender: async (_payload, key) => {
        keys.push(key);
        return { status: "accepted", httpStatus: 200 };
      } });
      assert.equal(keys.length, 2);
      assert.equal(keys[0], keys[1]);
      assert.equal((await one(db, "SELECT state FROM questions WHERE id=$1", [qid]))?.state, "delivered");
      await clean();
    });
    await t.test("expired delivery releases its claim and keeps its LINE retry key", async () => {
      const { job } = await question(db);
      const work = await one(db, "SELECT id FROM work_dispatches WHERE stage='generation' AND reference_id=$1", [job]);
      await executeWork(db, c, work.id, { transport: async (request, consume) => { for (const event of events(request)) await consume(event); } });
      const first = (await claimDelivery(db, c, new Date()))!;
      await db.query("UPDATE outbox SET lease_until=now()-interval '1 second' WHERE id=$1", [first.id]);
      const lease = await one(db, "UPDATE work_dispatches SET due_at=now() WHERE reason='send-lease' AND reference_id=$1 RETURNING id", [first.id]);
      await executeWork(db, c, lease.id, { transport: unused });
      assert.equal((await one(db, "SELECT state FROM outbox WHERE id=$1", [first.id])).state, "unknown");
      assert.equal((await one(db, "SELECT status FROM send_attempts WHERE claim_id=$1", [first.claim_id])).status, "unknown");
      const retry = (await claimDelivery(db, c, new Date()))!;
      assert.equal(retry.id, first.id);
      assert.equal(retry.retry_key, first.retry_key);
      assert.equal(retry.attempt_count, first.attempt_count + 1);
      await clean();
    });
    await t.test("a failed commit after LINE acceptance retains the original key and resume reservation",async()=>{
      const {qid,job}=await question(db);
      const work=await one(db,"SELECT id FROM work_dispatches WHERE stage='generation' AND reference_id=$1",[job]);
      const generated=await executeWork(db,c,work.id,{transport:async(r,consume)=>{for(const e of events(r)) await consume(e);}});
      const faulty:Database={
        query:(sql,args)=>db.query(sql,args),
        close:()=>db.close(),
        transaction:fn=>db.transaction(tx=>fn({query:(sql,args)=>{
          if(sql.includes("WITH accepted AS")) throw Error("acceptance record unavailable");
          return tx.query(sql,args);
        }})),
      };
      let firstKey="";
      await assert.rejects(tryFreshAnswerSend(faulty,c,async(_payload,key)=>{
        firstKey=key; return {status:"accepted",httpStatus:200};
      },generated.answerId!),/acceptance record unavailable/);
      const unit=await one(db,"UPDATE outbox SET lease_until=now()-interval '1 second' WHERE answer_id=$1 RETURNING id",[generated.answerId]);
      const lease=await one(db,"UPDATE work_dispatches SET due_at=now() WHERE reason='send-lease' AND reference_id=$1 RETURNING id",[unit.id]);
      await executeWork(db,c,lease.id,{transport:unused});
      const retry=await one(db,"SELECT id FROM work_dispatches WHERE reason='send' AND reference_id=$1 AND finished_at IS NULL ORDER BY created_at DESC LIMIT 1",[unit.id]);
      await executeWork(db,c,retry.id,{transport:unused,sender:async(_payload,key)=>{
        assert.equal(key,firstKey);
        return {status:"accepted",httpStatus:409,acceptedRequestId:"same-request"};
      }});
      assert.equal((await one(db,"SELECT state FROM questions WHERE id=$1",[qid])).state,"delivered");
      assert.equal((await one(db,"SELECT count(*)::int AS n FROM work_dispatches WHERE reason='send' AND reference_id=$1 AND finished_at IS NULL",[unit.id])).n,0);
      await clean();
    });
    await t.test("a still-running job is not restarted; an expired lease becomes interrupted", async () => {
      const { job } = await question(db);
      await claimJob(db, c, id(), new Date(), job);
      const work = await one(db, "SELECT id FROM work_dispatches WHERE stage='generation'");
      await executeWork(db, c, work.id, { transport: unused });
      const startedLease = await one(db, "UPDATE work_dispatches SET due_at=now() WHERE reason='job-lease' AND reference_id=$1 RETURNING id", [job]);
      assert.deepEqual(await skipObsoleteDispatch(db,startedLease.id,"maintenance"),{pending:true});
      const nextDeadline=await one(db,"SELECT id FROM work_dispatches WHERE reason='job-lease' AND finished_at IS NULL");
      assert.ok(nextDeadline);
      await db.query("UPDATE jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [job]);
      await db.query("UPDATE work_dispatches SET due_at=now() WHERE id=$1",[nextDeadline.id]);
      assert.equal(await skipObsoleteDispatch(db,nextDeadline.id,"maintenance"),null);
      await executeWork(db, c, nextDeadline.id, { transport: unused });
      assert.equal((await one(db, "SELECT state FROM jobs WHERE id=$1", [job])).state, "interrupted");
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM attempts")).n, 1);
      await clean();
    });
    await t.test("idle state schedules nothing; active leases reserve only their actual deadline", async () => {
      await nextMaintenance(db, 60, false, new Date());
      assert.equal((await db.query("SELECT * FROM work_dispatches")).rows.length, 0);
      const { job } = await question(db);
      const claimed = (await claimJob(db, c, id(), new Date(), job))!;
      await db.query("DELETE FROM work_dispatches");
      const until = new Date(Date.now() + 45000);
      await db.query("UPDATE jobs SET lease_until=$2 WHERE id=$1", [claimed.id, until]);
      await nextMaintenance(db, 60, false, new Date());
      const rows = (await db.query("SELECT * FROM work_dispatches")).rows;
      assert.equal(rows.length, 1);
      assert.equal(+new Date(rows[0].due_at), +until + 1000);
      await clean();
    });
    await t.test("probe checks infrastructure without flushing or altering business work", async () => {
      await question(db);
      await db.query("SELECT rag_line.reserve_work('probe',NULL,'deployment-check',now(),'probe')");
      const probe = await one(db, "SELECT id FROM work_dispatches WHERE stage='probe'");
      await assert.rejects(dispatchRecord(db, probe.id, "generation"), /INVALID_WORK_DISPATCH/);
      let ready = 0;
      await executeWork(db, c, probe.id, { transport: unused, probe: async () => { ready++; } });
      assert.equal(ready, 1);
      const child = await one(db, "SELECT * FROM work_dispatches WHERE reason='probe-continuation'");
      assert.equal(child.published_at, null);
      await flushDispatches(db, publish, 100, "probe");
      await executeWork(db, c, child.id, { transport: unused, probe: async () => { ready++; } });
      assert.equal(ready, 2);
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM work_dispatches WHERE stage='probe'")).n, 2);
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM attempts")).n, 0);
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM work_dispatches WHERE stage!='probe' AND published_at IS NOT NULL")).n, 0);
      await clean();
    });
  } finally { await db.close(); }
});
