// Read-only operational diagnostics. Do not expose participant data or message bodies.
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { database } from "../src/runtime";
import type { Database } from "../src/db";

let db: Database | undefined;
try {
  db = await database();
  const stats = async () => (await db!.query(`SELECT relname,seq_scan+idx_scan AS scans
    FROM pg_stat_user_tables WHERE schemaname='rag_line'
    AND relname IN ('jobs','outbox','attempt_log_packets','delivery_control') ORDER BY relname`)).rows;
  const events = (await db.query(`SELECT received_at,kind,outcome,duplicates
    FROM webhook_events ORDER BY received_at DESC LIMIT 8`)).rows;
  const jobs = (await db.query(`SELECT state,count(*)::integer AS count,min(queued_at) AS oldest_queued_at,
    max(started_at) AS latest_started_at,max(heartbeat_at) AS latest_heartbeat_at
    FROM jobs GROUP BY state ORDER BY state`)).rows;
  const outbox = (await db.query(`SELECT state,kind,count(*)::integer AS count,
    min(created_at) AS oldest_created_at,max(accepted_at) AS latest_accepted_at,
    max(attempt_count) AS max_attempt_count FROM outbox GROUP BY state,kind ORDER BY state,kind`)).rows;
  const control = (await db.query(`SELECT blocked_until,reason,updated_at,quota_limit,quota_used,quota_checked_at
    FROM delivery_control WHERE singleton=1`)).rows;
  // Sample after our own diagnostic reads so they do not look like worker polling.
  const before = await stats();
  await delay(6000);
  const after = await stats();
  const polling = after.map(row => ({ table: row.relname,
    scanDelta: Number(row.scans) - Number(before.find(item => item.relname === row.relname)?.scans ?? 0) }));
  const report = { checkedAt: new Date().toISOString(), events, jobs, outbox, control, polling, researchRowsWritten: false };
  writeFileSync("artifacts/worker-outage-diagnostic.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} catch {
  console.error("WORKER_OUTAGE_DIAGNOSTIC_UNAVAILABLE"); process.exitCode = 1;
} finally { await db?.close(); }
