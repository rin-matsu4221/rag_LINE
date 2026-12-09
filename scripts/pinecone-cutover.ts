import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { database } from "../src/runtime";
import { spawnSync } from "node:child_process";

async function main() {
  const action = process.argv[2];
  const record = "artifacts/web-20261120-v2-intake-before.json";
  if(action==="pause") {
    const gate=spawnSync(process.execPath,["scripts/check_corpus_release.mjs"],{encoding:"utf8",windowsHide:true});
    if(gate.status!==0)throw Error("WEB_CORPUS_RELEASE_GATE_NOT_PASSED");
    if(existsSync(record)&&JSON.parse(readFileSync(record,"utf8")).resumedAt)throw Error("CUTOVER_ALREADY_FINISHED_USE_NEW_RECORD");
  }
  const db = await database();
  try {
    if (action === "pause") {
      await db.transaction(async tx => {
        const row = (await tx.query("SELECT backend,accepting_questions FROM runtime_control WHERE singleton=1 FOR UPDATE")).rows[0];
        if (row.backend !== "vercel") throw Error("UNEXPECTED_BACKEND");
        if (!existsSync(record)) writeFileSync(record, JSON.stringify(row));
        await tx.query("UPDATE runtime_control SET accepting_questions=false,updated_at=now() WHERE singleton=1");
      });
    } else if (action === "resume") {
      const previous = JSON.parse(readFileSync(record, "utf8"));
      await db.query("UPDATE runtime_control SET accepting_questions=$1,updated_at=now() WHERE singleton=1 AND backend='vercel'", [previous.accepting_questions]);
      writeFileSync(record,JSON.stringify({...previous,resumedAt:new Date().toISOString()}));
    } else if (action !== "status") throw Error("INVALID_ACTION");
    const control = (await db.query("SELECT backend,accepting_questions FROM runtime_control WHERE singleton=1")).rows[0];
    const jobs = (await db.query("SELECT count(*)::integer AS n FROM jobs WHERE state IN ('queued','running')")).rows[0].n;
    const sends = (await db.query("SELECT count(*)::integer AS n FROM outbox WHERE state IN ('pending','sending','unknown')")).rows[0].n;
    console.log(JSON.stringify({ action, control, activeJobs: jobs, unfinishedSends: sends }));
    if (action === "pause" && (jobs || sends)) process.exitCode=2;
  } finally { await db.close(); }
}
main().catch(error => { console.error(["WEB_CORPUS_RELEASE_GATE_NOT_PASSED","CUTOVER_ALREADY_FINISHED_USE_NEW_RECORD"].includes(error.message)?error.message:"CUTOVER_CONTROL_FAILED"); process.exitCode=1; });
