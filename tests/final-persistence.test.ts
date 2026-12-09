import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { modelDefinition, type RagEvent, type RagRequest } from "@research/contracts";
import { TestDatabase } from "./database";
import { parseConfig, type Config } from "../src/config";
import type { Database } from "../src/db";
import { id, one, createConversation, acceptQuestion, history } from "../src/research";
import { EventBuffer, finalizeBuffered, projectLogsOnce, recordedEvents, retryLogProjection } from "../src/final-persistence";
import { claimJob, recover } from "../src/jobs";
import { runJobOnce } from "../src/worker";
import { runSendOnce } from "../src/delivery";
import { expectedRuntime } from "../src/runtime-contract";
import { evidenceHash } from "../apps/web/src/lib/run-policy";
import { answerView } from "../src/participant-view";
import { revokeParticipant } from "../src/auth";
import { receiveWebhook } from "../src/webhook";
import { renewLoading } from "../src/loading";
import { NOTICE } from "../src/messages";
import mediaManifest from "../packages/contracts/media-manifest.json";
import type { ImageRef } from "../src/media";

const lineId = `U${"1".repeat(32)}`;
const config = (): Config => parseConfig({ CHECKPOINT_WRITE_MODE: "final", LINE_PROCESSING_NOTICE_ENABLED: "true", EXPERIMENT_TIME_RESTRICTION_ENABLED: "false", PUBLIC_ORIGIN: "https://line.example", LINE_CHANNEL_SECRET: "test", LINE_BOT_USER_ID: `U${"f".repeat(32)}`, LIFF_ID: "123-test", RAG_SERVICE_TOKEN: "r".repeat(32) });
async function setup(db: Database, c: Config) {
  const uid=id(); await db.query("INSERT INTO users(id,participant_code) VALUES($1,'TEST')",[uid]);
  await db.query("INSERT INTO line_links(line_user_id,user_id) VALUES($1,$2)",[lineId,uid]);
  const cid=(await db.transaction(tx=>createConversation(tx,uid,c,new Date()))).conversationId!;
  await db.query("UPDATE conversations SET property_mode='both' WHERE id=$1",[cid]);
  const qid=(await db.transaction(tx=>acceptQuestion(tx,uid,cid,"設備は？",c,new Date()))).questionId!;
  return {uid,cid,qid};
}
function events(r: RagRequest,c: Config,text="😀設備".repeat(25)+"[1]"): RagEvent[] {
  const values = [{type:"started",wait_ms:0,runtime_config:expectedRuntime(c)},
    {type:"rewrite",original_query:r.query,rewritten_query:r.query,rewrite_status:"unchanged",rewrite_error_code:null,rewrite_ms:0},
    {type:"retrieval",collection:modelDefinition(r.embedding_model).collection,property_names:[],chunks:[{rank:1,chunk_id:"chunk",distance:.2,source_text:"設備があります。",property_name:"物件",context:null,evidence_sha256:evidenceHash("設備があります。","物件",c.promptVersion)}]},
    ...Array.from(text).map(text=>({type:"delta",text})),
    {type:"metrics",timings:{wait_ms:0,rewrite_ms:0,property_filter_ms:0,embedding_ms:0,search_ms:0,generation_ms:0,server_total_ms:0,other_ms:0},input_tokens:0,output_tokens:null,response_model:c.answerModel,reasoning_effort:c.effort,prompt_version:c.promptVersion,
      line_measurements:{rag_started_at:new Date().toISOString(),answer_first_generated_at:new Date().toISOString(),answer_generation_completed_at:new Date().toISOString(),server_ttft_ms:0,rag_processing_ms:0}},
    {type:"completed",cited_ranks:[1]}];
  return values.map((v,sequence)=>({version:1,execution_id:r.execution_id,sequence,...v} as RagEvent));
}
const n = async(db: Database,table:string)=>Number((await one(db,`SELECT count(*)::integer AS n FROM ${table}`)).n);

test("final persistence, independent delivery and durable log projection",async t=>{
  const db=await TestDatabase.create(),c=config();
  async function clean(){await db.engine.exec("TRUNCATE rag_line.users,rag_line.audit,rag_line.webhook_events CASCADE; UPDATE rag_line.gate SET attempt_id=NULL,guard_until=NULL;");}
  try {
    await t.test("cited image identities survive final persistence, delivery retry and citation restoration",async()=>{
      const image=Object.values(mediaManifest.images)[0] as ImageRef;
      const refs=[{id:image.id,sha256:image.sha256,display_sha256:image.display_sha256}];
      const imageConfig={...c,promptVersion:"rag-answer-v8"};
      const sourceUrl = "https://www.kano-kensetsu.com/bewell/kochi/kumagawa/equipment.html";
      const {uid}=await setup(db,imageConfig);
      await runJobOnce(db,imageConfig,id(),async(r,consume)=>{
        for(const e of events(r,imageConfig)) {
          if(e.type==="retrieval") {e.chunks[0].source_url=sourceUrl;e.chunks[0].images=refs;e.chunks[0].evidence_sha256=evidenceHash(e.chunks[0].source_text,e.chunks[0].property_name,imageConfig.promptVersion,refs);}
          await consume(e);
        }
      });
      assert.deepEqual((await one(db,"SELECT images FROM chunks")).images,refs);
      const answer=await one(db,"SELECT id FROM answers");
      const reader=async(_model:string,_ids:string[],binding?:string)=>{
        assert.equal(binding,imageConfig.corpusBinding);
        return [{chunk_id:"chunk",source_text:"設備があります。",property_name:"物件",images:refs}];
      };
      assert.equal((await answerView(db,uid,answer.id,reader)).images.length,1);
      const payload=(await one(db,"SELECT payload FROM outbox WHERE kind='answer'")).payload;
      const attachment = payload.messages.find((message: { contents?: { hero?: unknown } }) => message.contents?.hero).contents.hero;
      const asset = Object.values(mediaManifest.images)[0];
      assert.equal(attachment.url,new URL(asset.preview_path,imageConfig.publicOrigin).href);
      assert.equal(attachment.action.uri,asset.source_url.split("#")[0]);
      const action = payload.messages.find((message: { contents?: { body?: unknown } }) => message.contents?.body).contents.body.contents[1].action;
      assert.deepEqual(action, { type: "uri", label: "[1] 久万川｜設備", uri: sourceUrl });
      await runSendOnce(db,imageConfig,async()=>({status:"unknown",httpStatus:503}));
      assert.deepEqual((await one(db,"SELECT payload FROM outbox WHERE kind='answer'")).payload,payload);
      await assert.rejects(answerView(db,uid,answer.id,async()=>[{chunk_id:"chunk",source_text:"設備があります。",property_name:"物件",images:[{...refs[0],sha256:"0".repeat(64)}]}]),/EVIDENCE_CHANGED/);
      await projectLogsOnce(db);
      await clean();
    });
    await t.test("delivery and citations work while logs are retained as a single packet",async()=>{
      const {uid,cid}=await setup(db,c); let count=0;
      await runJobOnce(db,c,id(),async(r,consume)=>{
        for(const e of events(r,c)) {
          await consume(e);count++;
          assert.equal(await n(db,"attempt_events"),0);assert.equal(await n(db,"answers"),0);
        }
      });
      assert.equal(await n(db,"answers"),1);
      const packet=await one(db,"SELECT * FROM attempt_log_packets");assert.equal(packet.state,"retained");assert.equal(packet.event_count,count);
      assert.ok(!JSON.stringify(packet.payload).includes("source_text"));
      const attempt=await one(db,"SELECT * FROM attempts");assert.equal(attempt.persistence_info.mode,"final");assert.equal(attempt.metrics.input_tokens,0);
      const record=await recordedEvents(db,attempt.id);assert.equal(record.length,count);assert.equal(record[0].observedAt,new Date(attempt.rag_started_observed_at).toISOString());
      const answer=await one(db,"SELECT id FROM answers");
      assert.equal((await answerView(db,uid,answer.id,async()=>[{chunk_id:"chunk",source_text:"設備があります。",property_name:"物件"}])).citations.length,1);
      assert.equal(await runSendOnce(db,c,async()=>({status:"accepted",httpStatus:200})),true);
      assert.equal((await history(db,cid)).length,2);assert.equal(await n(db,"attempt_events"),0);
      assert.equal(await projectLogsOnce(db),false);
      await retryLogProjection(db,attempt.id);
      assert.equal(await projectLogsOnce(db),true);assert.equal(await n(db,"attempt_events"),count);
      assert.deepEqual(await recordedEvents(db,attempt.id),record);
      await db.query("UPDATE attempt_log_packets SET state='pending'");assert.equal(await projectLogsOnce(db),true);assert.equal(await n(db,"attempt_events"),count);
      await clean();
    });
    await t.test("a detected transport failure preserves received partial logs but never adopts a partial answer",async()=>{
      const {cid}=await setup(db,c);
      await runJobOnce(db,c,id(),async(r,consume)=>{for(const e of events(r,c).slice(0,8))await consume(e);throw Error("disconnect");});
      assert.equal(await n(db,"answers"),0);assert.equal((await one(db,"SELECT status FROM attempts")).status,"failed");
      assert.ok((await one(db,"SELECT partial_text FROM attempts")).partial_text.length>0);
      assert.equal((await one(db,"SELECT event_count FROM attempt_log_packets")).event_count,8);assert.equal((await history(db,cid)).length,0);
      await clean();
    });
    await t.test("failure of the final answer insert rolls back adoption and retains a failure packet",async()=>{
      await setup(db,c);
      await db.engine.exec("CREATE FUNCTION rag_line.reject_answer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$; CREATE TRIGGER reject_answer BEFORE INSERT ON rag_line.answers FOR EACH ROW EXECUTE FUNCTION rag_line.reject_answer();");
      await runJobOnce(db,c,id(),async(r,consume)=>{for(const e of events(r,c))await consume(e);});
      assert.equal(await n(db,"answers"),0);assert.equal((await one(db,"SELECT adopted_answer_id FROM questions")).adopted_answer_id,null);
      assert.equal((await one(db,"SELECT count(*)::integer AS n FROM outbox WHERE kind='answer'")).n,0);
      assert.equal(await n(db,"attempt_log_packets"),1);assert.equal((await one(db,"SELECT status FROM attempts")).status,"failed");
      await db.engine.exec("DROP TRIGGER reject_answer ON rag_line.answers; DROP FUNCTION rag_line.reject_answer();");await clean();
    });
    await t.test("revocation during generation prevents late final adoption",async()=>{
      const {uid}=await setup(db,c);
      await runJobOnce(db,c,id(),async(r,consume)=>{for(const e of events(r,c))await consume(e);await revokeParticipant(db,uid,true,new Date());});
      assert.equal(await n(db,"answers"),0);assert.equal((await one(db,"SELECT status FROM attempts")).status,"interrupted");await clean();
    });
    await t.test("an unknown successful COMMIT and repeated finalization never create a second answer or send unit",async()=>{
      await setup(db,c);const job=(await claimJob(db,c,id(),new Date()))!;const es=events(job.request,c),buffer=new EventBuffer(job.attemptId);
      es.forEach(e=>buffer.add(e,new Date()));const text=es.filter(e=>e.type==="delta").map(e=>e.type==="delta"?e.text:"").join("");
      let lost=true;
      const uncertain: Database={query:db.query.bind(db),close:async()=>{},transaction:async fn=>{const v=await db.transaction(fn);if(lost){lost=false;throw Error("commit acknowledgement lost");}return v;}};
      const first=await finalizeBuffered(uncertain,job,c,buffer,text,[1]);assert.equal(await finalizeBuffered(db,job,c,buffer,text,[1]),first);
      assert.equal(await n(db,"answers"),1);assert.equal((await one(db,"SELECT count(*)::integer AS n FROM outbox WHERE kind='answer'")).n,1);await clean();
    });
    await t.test("projection conflict rolls back safely and leaves delivery independent",async()=>{
      await setup(db,c);await runJobOnce(db,c,id(),async(r,consume)=>{for(const e of events(r,c))await consume(e);});
      const packet=await one(db,"SELECT * FROM attempt_log_packets"),entry=packet.payload[0];
      await db.query("INSERT INTO attempt_events(attempt_id,sequence,kind,observed_at,payload) VALUES($1,0,'started',$2,$3)",[packet.attempt_id,entry.observedAt,JSON.stringify({...entry.payload,wait_ms:123})]);
      await retryLogProjection(db,packet.attempt_id);
      assert.equal(await projectLogsOnce(db),false);assert.equal(await n(db,"attempt_events"),1);
      assert.equal((await one(db,"SELECT error_code FROM attempt_log_packets")).error_code,"LOG_PROJECTION_FAILED");
      assert.equal(await runSendOnce(db,c,async()=>({status:"accepted",httpStatus:200})),true);
      await db.query("DELETE FROM attempt_events");await retryLogProjection(db,packet.attempt_id);assert.equal(await projectLogsOnce(db),true);
      assert.equal((await one(db,"SELECT state FROM questions")).state,"delivered");
      await clean();
    });
    await t.test("accepted callbacks are after commit and deduplicated; loading failure cannot change a question",async()=>{
      await setup(db,c);await db.query("DELETE FROM jobs");await db.query("DELETE FROM questions");let called=0,qid="";
      const raw=Buffer.from(JSON.stringify({destination:c.botUserId,events:[{webhookEventId:"loading-event",timestamp:Date.now(),type:"message",source:{type:"user",userId:lineId},message:{type:"text",text:"質問"}}]}));
      const signature=createHmac("sha256",c.lineSecret).update(raw).digest("base64");
      for(let i=0;i<2;i++)await receiveWebhook(db,c,raw,signature,new Date(),value=>{called++;qid=value;});
      assert.equal(called,1);assert.equal(await n(db,"questions"),1);
      let requests=0;const lc={...c,loadingEnabled:true,lineToken:"fake"};
      assert.equal(await renewLoading(db,lc,qid,(async(_u,o)=>{requests++;assert.equal(JSON.parse(String(o?.body)).loadingSeconds,60);return new Response(null,{status:503});}) as typeof fetch),false);
      assert.equal((await one(db,"SELECT state FROM questions")).state,"queued");assert.equal(requests,1);
      await db.query("UPDATE questions SET state='failed'");await renewLoading(db,lc,qid,(async()=>{requests++;return new Response();}) as typeof fetch);assert.equal(requests,1);await clean();
    });
    async function acceptFromLine(setting=c) {
      const info=await setup(db,setting);await db.query("DELETE FROM jobs");await db.query("DELETE FROM questions");
      const raw=Buffer.from(JSON.stringify({destination:setting.botUserId,events:[{webhookEventId:"notice-event",timestamp:Date.now(),type:"message",source:{type:"user",userId:lineId},message:{type:"text",text:"設備は？"}}]}));
      const sig=createHmac("sha256",setting.lineSecret).update(raw).digest("base64");
      await receiveWebhook(db,setting,raw,sig,new Date());await receiveWebhook(db,setting,raw,sig,new Date());return info;
    }
    await t.test("receipt notice is sent once, uses a short timeout and never becomes an answer",async()=>{
      const {cid}=await acceptFromLine();assert.equal((await one(db,"SELECT count(*)::integer AS n FROM outbox WHERE kind='processing'")).n,1);
      await runSendOnce(db,c,async(payload,_key,options)=>{assert.equal(payload.messages[0].text,NOTICE.processing);assert.equal(options?.timeoutMs,2000);return {status:"accepted",httpStatus:200};});
      assert.equal((await one(db,"SELECT state FROM questions")).state,"queued");assert.equal((await history(db,cid)).length,0);
      await runJobOnce(db,c,id(),async(r,consume)=>{for(const e of events(r,c))await consume(e);});
      await runSendOnce(db,c,async(payload)=>{assert.notEqual(payload.messages[0].text,NOTICE.processing);return {status:"accepted",httpStatus:200};});
      assert.equal((await history(db,cid)).length,2);await clean();
    });
    await t.test("an unsent notice is cancelled when the answer finishes first",async()=>{
      await acceptFromLine();await runJobOnce(db,c,id(),async(r,consume)=>{for(const e of events(r,c))await consume(e);});
      assert.equal((await one(db,"SELECT state FROM outbox WHERE kind='processing'")).state,"cancelled");
      await runSendOnce(db,c,async(payload)=>{assert.notEqual(payload.messages[0].text,NOTICE.processing);return {status:"accepted",httpStatus:200};});await clean();
    });
    await t.test("an unknown notice outcome does not retry or block answer generation",async()=>{
      await acceptFromLine();await runSendOnce(db,c,async()=>({status:"unknown",httpStatus:null}));
      assert.equal((await one(db,"SELECT state FROM outbox WHERE kind='processing'")).state,"failed");
      assert.equal((await one(db,"SELECT state FROM questions")).state,"queued");assert.equal(await runSendOnce(db,c,async()=>{throw Error("must not retry");}),false);
      await runJobOnce(db,c,id(),async(r,consume)=>{for(const e of events(r,c))await consume(e);});assert.equal(await n(db,"answers"),1);await clean();
    });
    await t.test("a generation failure cancels the pending preparation notice",async()=>{
      await acceptFromLine();await runJobOnce(db,c,id(),async()=>{throw Error("provider unavailable");});
      assert.equal((await one(db,"SELECT state FROM outbox WHERE kind='processing'")).state,"cancelled");
      await runSendOnce(db,c,async(payload)=>{assert.equal(payload.messages[0].text,NOTICE.failed);return {status:"accepted",httpStatus:200};});await clean();
    });
    await t.test("receipt notices can be disabled",async()=>{
      await acceptFromLine({...c,processingNoticeEnabled:false});assert.equal((await one(db,"SELECT count(*)::integer AS n FROM outbox WHERE kind='processing'")).n,0);await clean();
    });
    await t.test("transient loading is the default flow without persisting a preparation message",async()=>{
      const setting=parseConfig({EXPERIMENT_TIME_RESTRICTION_ENABLED:"false",LINE_LOADING_ENABLED:"true",LINE_CHANNEL_SECRET:"test",LINE_BOT_USER_ID:c.botUserId,LINE_CHANNEL_ACCESS_TOKEN:"fake"});
      assert.equal(setting.processingNoticeEnabled,false);
      await acceptFromLine(setting);assert.equal(await n(db,"outbox"),0);
      const question=await one(db,"SELECT id FROM questions");let calls=0;
      assert.equal(await renewLoading(db,setting,question.id,(async(url,options)=>{
        calls++;assert.equal(url,"https://api.line.me/v2/bot/chat/loading/start");
        assert.deepEqual(JSON.parse(String(options?.body)),{chatId:lineId,loadingSeconds:60});return new Response(null,{status:202});
      }) as typeof fetch),true);
      assert.equal(calls,1);assert.equal(await n(db,"outbox"),0);assert.equal(await n(db,"answers"),0);
      await db.query("UPDATE questions SET state='sending'");
      await renewLoading(db,setting,question.id,(async()=>{calls++;return new Response(null,{status:200});}) as typeof fetch);
      assert.equal(calls,1);await clean();
    });
    await t.test("worker starts loading immediately without a webhook callback and preserves its HTTP result",async()=>{
      const setting={...c,loadingEnabled:true,lineToken:"fake"};await setup(db,setting);
      let started!:()=>void;const requested=new Promise<void>(resolve=>{started=resolve;});let calls=0;
      const fetcher=(async(url)=>{calls++;assert.equal(url,"https://api.line.me/v2/bot/chat/loading/start");started();return new Response(null,{status:202});}) as typeof fetch;
      await runJobOnce(db,setting,id(),async(r,consume)=>{await requested;for(const e of events(r,setting))await consume(e);},{loadingFetcher:fetcher});
      const row=await one(db,"SELECT persistence_info FROM attempts");assert.equal(calls,1);
      assert.equal(row.persistence_info.loading.httpStatus,202);assert.equal(row.persistence_info.loading.stage,"start");
      assert.equal(row.persistence_info.mode,"final");assert.equal(await n(db,"answers"),1);await clean();
    });
    await t.test("the worker reuses the webhook animation and renews an expiring animation",async()=>{
      const setting={...c,loadingEnabled:true,lineToken:"fake"};
      for(const expired of [false,true]) {
        await setup(db,setting);
        const question=await one(db,"SELECT id FROM questions");
        let calls=0;
        const fetcher=(async()=>{calls++;return new Response(null,{status:202});}) as typeof fetch;
        assert.equal(await renewLoading(db,setting,question.id,fetcher),true);
        if (expired) await db.query("UPDATE questions SET loading_accepted_at=now()-interval '51 seconds' WHERE id=$1",[question.id]);
        await runJobOnce(db,setting,id(),async(r,consume)=>{for(const e of events(r,setting))await consume(e);},{loadingFetcher:fetcher});
        assert.equal(calls,expired ? 2 : 1);
        const row=await one(db,"SELECT persistence_info FROM attempts");
        assert.equal(row.persistence_info.loadingInitial.reason,expired ? "accepted" : "recently_accepted");
        await clean();
      }
    });
    await t.test("worker records a loading failure while still completing the answer",async()=>{
      const setting={...c,loadingEnabled:true,lineToken:"fake"};await setup(db,setting);
      await runJobOnce(db,setting,id(),async(r,consume)=>{for(const e of events(r,setting))await consume(e);},
        {loadingFetcher:(async()=>new Response(null,{status:403})) as typeof fetch});
      const row=await one(db,"SELECT persistence_info FROM attempts");assert.equal(row.persistence_info.loading.ok,false);
      assert.equal(row.persistence_info.loading.httpStatus,403);assert.equal(await n(db,"answers"),1);await clean();
    });
    await t.test("loading request is drained before publishing the answer to avoid a late animation",async()=>{
      const setting={...c,loadingEnabled:true,lineToken:"fake"};await setup(db,setting);
      let release!:()=>void,generated!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
      const ready=new Promise<void>(resolve=>{generated=resolve;});
      const running=runJobOnce(db,setting,id(),async(r,consume)=>{for(const e of events(r,setting))await consume(e);generated();},
        {loadingFetcher:(async()=>{await hold;return new Response(null,{status:202});}) as typeof fetch});
      await ready;assert.equal(await n(db,"answers"),0);release();await running;assert.equal(await n(db,"answers"),1);await clean();
    });
    await t.test("writer transaction count stays bounded as the number of deltas grows",async()=>{
      const counts:Record<string,number>={}, timings:Record<string,number>={};
      for(const mode of ["per-event","final"]) {
        const setting={...c,persistenceMode:mode};await setup(db,setting);let transactions=0;
        const counted:Database={query:async(sql,args)=>{transactions++;await delay(20);return db.query(sql,args);},close:async()=>{},transaction:async fn=>{transactions++;await delay(20);return db.transaction(fn);}};
        const started=performance.now();
        await runJobOnce(counted,setting,id(),async(r,consume)=>{for(const e of events(r,setting))await consume(e);});
        timings[mode]=performance.now()-started;counts[mode]=transactions;await clean();
      }
      assert.ok(counts["per-event"]>70);assert.ok(counts.final<=5);assert.ok(counts.final<counts["per-event"]*.1);
      writeFileSync("artifacts/persistence-benchmark.json",JSON.stringify({checkedAt:new Date().toISOString(),synthetic:true,simulatedTransactionDelayMs:20,transactions:counts,elapsedMs:timings,limitation:"Synthetic local comparison; not measured LINE delivery or real provider latency."},null,2));
    });
    await t.test("invalid sequence and the event count limit are rejected",()=>{
      const r={execution_id:id(),query:"設備は？",embedding_model:"text-embedding-3-small"} as RagRequest;
      const es=events(r,c),buffer=new EventBuffer(r.execution_id);assert.throws(()=>buffer.add(es[1],new Date()),/INVALID_BUFFER_EVENT/);
      buffer.add(es[0],new Date());assert.throws(()=>buffer.add(es[0],new Date()),/INVALID_BUFFER_EVENT/);
      for(let i=1;i<25000;i++)buffer.add({version:1,execution_id:r.execution_id,sequence:i,type:"progress",stage:"waiting"},new Date());
      assert.throws(()=>buffer.add({version:1,execution_id:r.execution_id,sequence:25000,type:"progress",stage:"waiting"},new Date()),/EVENT_BUFFER_LIMIT/);
    });
  } finally {await db.close();}
});

test("durable packets survive restart; uncommitted memory is treated as interrupted",async()=>{
  const path=mkdtempSync(join(process.cwd(),".test-data-final-"));let db=await TestDatabase.create(path);const c=config();
  await setup(db,c);await runJobOnce(db,c,id(),async(r,consume)=>{for(const e of events(r,c))await consume(e);});await db.close();
  // Reopen an existing database without applying the initial schema a second time.
  const {PGlite}=await import("@electric-sql/pglite");db=new TestDatabase(await PGlite.create(path));
  await db.query("SET search_path TO rag_line,pg_catalog");
  const packet=await one(db,"SELECT attempt_id,event_count FROM attempt_log_packets");
  assert.equal((await recordedEvents(db,packet.attempt_id)).length,packet.event_count);
  assert.equal(await projectLogsOnce(db),false);assert.equal(await runSendOnce(db,c,async()=>({status:"accepted",httpStatus:200})),true);await db.close();
  const memoryDb=await TestDatabase.create();await setup(memoryDb,c);const job=(await claimJob(memoryDb,c,id(),new Date()))!;
  const buffer=new EventBuffer(job.attemptId);events(job.request,c).slice(0,6).forEach(e=>buffer.add(e,new Date()));
  await memoryDb.query("UPDATE jobs SET lease_until=$1",[new Date(Date.now()-1000)]);await recover(memoryDb,new Date());
  assert.equal(await n(memoryDb,"attempt_log_packets"),0);assert.equal((await one(memoryDb,"SELECT status FROM attempts")).status,"interrupted");assert.equal(await n(memoryDb,"answers"),0);await memoryDb.close();
});
