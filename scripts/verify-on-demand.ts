// One bounded infrastructure check. Does not create a conversation, LLM request or LINE message.
import { createHmac } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { configuration, database } from "../src/runtime";
import { id, one } from "../src/research";
import type { Database } from "../src/db";

const c = configuration();
let db: Database | undefined;
const bootstrap = process.argv.includes("--bootstrap");
const started = Date.now();
try {
  db = await database();
  if (process.argv.includes("--cancel-old-probes")) {
    const rows = (await db.query("UPDATE work_dispatches SET finished_at=now(),error_code='SUPERSEDED_PROBE' WHERE stage='probe' AND finished_at IS NULL RETURNING stage")).rows;
    console.log(JSON.stringify({ supersededOperationalProbes: rows.length, researchDataChanged: false }));
  } else if (process.argv.includes("--status")) {
    const rows = (await db.query("SELECT stage,published_at IS NOT NULL AS published,finished_at IS NOT NULL AS finished,error_code,count(*)::integer AS count FROM work_dispatches GROUP BY 1,2,3,4 ORDER BY 1,2,3,4")).rows;
    console.log(JSON.stringify({ dispatchStatus: rows }));
  } else {
  let dispatchId: string | undefined;
  if (!bootstrap) {
    dispatchId = id();
    await db.query("INSERT INTO work_dispatches(id,stage,reason,dedupe_key) VALUES($1,'probe','deployment-check',$2)", [dispatchId, `probe:${dispatchId}`]);
  }
  const body = JSON.stringify({ destination: c.botUserId, events: [], ...(bootstrap ? {} : { diagnostic: "queue-probe-v3" }) });
  const response = await fetch(new URL("/api/line/webhook", c.publicOrigin), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", "x-line-signature": createHmac("sha256", c.lineSecret).update(body).digest("base64") }, body,
  });
  await response.body?.cancel();
  if (!response.ok) throw Error("DISPATCH_BOUNDARY_FAILED");
  if (dispatchId) {
    let done = false;
    while (Date.now() - started < 180000) {
      const row = await one(db, "SELECT finished_at,(SELECT count(*)::integer FROM work_dispatches WHERE dedupe_key=$2 AND finished_at IS NOT NULL) AS continued FROM work_dispatches WHERE id=$1", [dispatchId, `probe-return:${dispatchId}`]);
      if (row.finished_at && row.continued === 1) { done = true; break; }
      await delay(2000);
    }
    if (!done) throw Error("ON_DEMAND_PROBE_TIMEOUT");
  }
  const report = { checkedAt: new Date().toISOString(), mode: bootstrap ? "bootstrap-existing-work" : "isolated-infrastructure-probe", passed: true, elapsedMs: Date.now() - started, researchDataCreated: false, syntheticLineMessagesSent: false };
  mkdirSync("artifacts", { recursive: true });
  writeFileSync(`artifacts/on-demand-${bootstrap ? "bootstrap" : "probe"}.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  }
} catch (e) { console.error(e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : "ON_DEMAND_VERIFICATION_FAILED"); process.exitCode = 1; }
finally { await db?.close(); }
