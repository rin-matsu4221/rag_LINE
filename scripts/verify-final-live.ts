// Dedicated in-memory test database, real read-only RAG providers, simulated LINE sender.
import { writeFileSync } from "node:fs";
import { TestDatabase } from "../tests/database";
import { configuration, readEvidence } from "../src/runtime";
import { id, one, createConversation, acceptQuestion } from "../src/research";
import { runJobOnce } from "../src/worker";
import { ragTransport } from "../src/rag-client";
import { runSendOnce } from "../src/delivery";
import { recordedEvents } from "../src/final-persistence";
import { answerView } from "../src/participant-view";

const db=await TestDatabase.create();
try {
  const c={...configuration(),mode:"development",restriction:false,windows:[],persistenceMode:"final",loadingEnabled:false,processingNoticeEnabled:false};
  const webCorpus=process.argv.includes("--web-corpus");
  const samples=[];
  const runs = process.argv.includes("--pinecone") ? 4 : 20;
  for(let i=0;i<runs;i++) {
    const uid=id(),lineId=`U${id().replaceAll("-","")}`;
    await db.query("INSERT INTO users(id,participant_code) VALUES($1,$2)",[uid,`LIVE_${i}`]);
    await db.query("INSERT INTO line_links(line_user_id,user_id) VALUES($1,$2)",[lineId,uid]);
    const cid=(await db.transaction(tx=>createConversation(tx,uid,c,new Date()))).conversationId!;
    for (let turn=0;turn<(webCorpus?2:1);turn++) {
    const query=webCorpus ? (turn===0?"ビ・ウェル久万川のAタイプの間取りを画像で見せてください。":"そのタイプの洋室の広さも教えてください。") : "資料で確認できる設備を1つだけ教えてください。";
    await db.transaction(tx=>acceptQuestion(tx,uid,cid,query,c,new Date()));
    await runJobOnce(db,c,id(),ragTransport(c));
    const row=await one(db,`SELECT t.*,a.id AS answer_id,p.commit_duration_ms,c.embedding_model FROM attempts t
      JOIN questions q ON q.adopted_attempt_id=t.id JOIN conversations c ON c.id=q.conversation_id
      JOIN answers a ON a.id=q.adopted_answer_id JOIN attempt_log_packets p ON p.attempt_id=t.id WHERE c.id=$1 ORDER BY q.sequence DESC LIMIT 1`,[cid]);
    if(!row || row.status!=="completed")throw Error("LIVE_FINALIZATION_FAILED");
    const view=await answerView(db,uid,row.answer_id,readEvidence);
    let imageMessages=0;
    while(await runSendOnce(db,c,async payload=>{
      imageMessages+=(payload.messages || []).filter((m: {type:string;contents?:{hero?:{type:string}}})=>m.type==="image" || m.contents?.hero?.type==="image").length;
      return {status:"accepted",httpStatus:200};
    })) { /* Drain simulated send units only. */ }
    if(webCorpus && turn===0 && (view.images.length===0 || imageMessages===0))throw Error("IMAGE_REQUEST_NOT_DELIVERED");
    if(!(await recordedEvents(db,row.id)).length)throw Error("LIVE_LOG_PACKET_MISSING");
    const sample={model:row.embedding_model,turn,query,rewrittenQuery:row.rewritten_query,images:view.images.length,imageMessages,ragMs:row.metrics.line_measurements.rag_processing_ms,commitMs:row.commit_duration_ms,
      generationToSavedMs:+new Date(row.answer_saved_at)-+new Date(row.generation_completed_at),citations:view.citations.length};
    samples.push(sample);console.log(JSON.stringify({completed:i+1,model:sample.model,commitMs:sample.commitMs}));
    }
  }
  const report={checkedAt:new Date().toISOString(),samples,database:"isolated-in-memory",lineMessagesSent:false,
    productionResearchRowsWritten:false,limitation:"Real providers; local embedded PostgreSQL, not Vercel/Neon end-to-end latency."};
  writeFileSync(webCorpus ? "data/corpus/web-20261120-v2/final-live-check.json" : process.argv.includes("--pinecone") ? "artifacts/pinecone-final-live-check.json" : "artifacts/final-live-check.json",JSON.stringify(report,null,2));
  console.log("FINAL_LIVE_CHECK_PASSED");
} catch {console.error("FINAL_LIVE_CHECK_FAILED: upstream details suppressed");process.exitCode=1;}
finally {await db.close();}
