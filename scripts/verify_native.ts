/** Optional destructive-free native-PG concurrency probe; dedicated empty TEST DB only. */
import assert from "node:assert/strict";
import { configuration } from "../src/runtime";
import { PostgresDatabase } from "../src/db";
import { issueInvitation, linkParticipant, linkedActor } from "../src/auth";
import { acceptQuestion, createConversation, endConversation, id, one } from "../src/research";
import { claimJob } from "../src/jobs";

async function main() {
  const c = configuration();
  if (process.env.LINE_NATIVE_TEST_ACK !== "ISOLATED_TEST_DATABASE" || !c.databaseLabel.startsWith("rag-line-test-") || c.mode !== "development") throw new Error("NATIVE_TEST_REQUIRES_SEPARATE_EMPTY_TEST_DB");
  const db = new PostgresDatabase(c);
  try {
    await db.verify();
    if (Number((await one(db, "SELECT count(*)::integer AS n FROM users"))!.n)) throw new Error("NATIVE_TEST_DB_MUST_BE_EMPTY");
    const users: string[] = [];
    for (let n=1;n<=12;n++) {
      const token=await issueInvitation(db,`T${String(n).padStart(3,"0")}`,new Date()),lineId=`U${id().replaceAll("-","")}`;
      await linkParticipant(db,lineId,token,new Date());users.push(await linkedActor(db,lineId));
    }
    // Explicit synthetic conditions, recorded as development; no LINE/AI calls.
    const testConfig={...c,restriction:false,windows:[]};
    const created=await Promise.all(users.map(user=>db.transaction(tx=>createConversation(tx,user,testConfig,new Date()))));
    const counts=(await db.query("SELECT embedding_model,count(*)::integer AS n FROM conversations GROUP BY embedding_model")).rows;
    assert.equal(counts.length,4);assert.ok(counts.every(v=>v.n===3));
    const cid=created[0].conversationId!;
    const accepted=await Promise.all(Array.from({length:8},()=>db.transaction(tx=>acceptQuestion(tx,users[0],cid,"同時受付試験",testConfig,new Date()))));
    assert.equal(accepted.filter(v=>v.code==="accepted").length,1);assert.equal(accepted.filter(v=>v.code==="busy").length,7);
    assert.equal((await db.transaction(tx=>endConversation(tx,users[0],cid,testConfig,new Date()))).code,"busy");
    const claimed=await Promise.all(Array.from({length:4},()=>claimJob(db,testConfig,id(),new Date())));
    assert.equal(claimed.filter(Boolean).length,1);
    console.log("NATIVE_PG_CONCURRENCY_PASSED; 12 test participants retained in the dedicated test DB; no external APIs called");
  } finally { await db.close(); }
}
main().catch(()=>{console.error("NATIVE_PG_CONCURRENCY_FAILED_OR_NOT_CONFIGURED; no Web database was used");process.exitCode=1;});
