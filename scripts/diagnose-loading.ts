// Native loading only: no chat message, generation or research-row writes.
import { writeFileSync } from "node:fs";
import { configuration, database } from "../src/runtime";
let db;
try {
  const c=configuration();db=await database();
  const rows=(await db.query(`SELECT l.line_user_id FROM line_links l JOIN users u ON u.id=l.user_id
    WHERE l.revoked_at IS NULL AND l.blocked_at IS NULL AND u.disabled_at IS NULL`)).rows;
  const report: Record<string,unknown>={checkedAt:new Date().toISOString(),eligibleAccounts:rows.length,
    loadingEnabled:c.loadingEnabled,processingNoticeEnabled:c.processingNoticeEnabled,chatMessagesSent:false,researchRowsWritten:false};
  if(!process.argv.includes("--show")) report.recentLoading=(await db.query(`SELECT worker_started_at,status,
    persistence_info->'loadingInitial' AS initial_loading,persistence_info->'loading' AS latest_loading
    FROM attempts ORDER BY worker_started_at DESC LIMIT 3`)).rows;
  if(process.argv.includes("--show")) {
    if(rows.length!==1)throw Error("LOADING_TEST_REQUIRES_ONE_IDENTIFIED_ACCOUNT");
    const started=performance.now();
    const response=await fetch("https://api.line.me/v2/bot/chat/loading/start",{method:"POST",redirect:"error",
      headers:{Authorization:`Bearer ${c.lineToken}`,"Content-Type":"application/json"},
      body:JSON.stringify({chatId:rows[0].line_user_id,loadingSeconds:20}),signal:AbortSignal.timeout(5000)});
    report.httpStatus=response.status;report.durationMs=performance.now()-started;report.loadingSeconds=20;
    await response.body?.cancel();
    if(response.status!==202)process.exitCode=1;
  }
  writeFileSync(process.argv.includes("--show")?"artifacts/loading-diagnostic.json":"artifacts/loading-runtime-check.json",JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}catch(error){console.error(error instanceof Error&&/^[A-Z_]+$/.test(error.message)?error.message:"LOADING_DIAGNOSTIC_FAILED");process.exitCode=1;}
finally{await db?.close();}
