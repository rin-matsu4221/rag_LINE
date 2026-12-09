// Connection/transaction test only. No research rows, AI calls or LINE messages.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { configuration, database } from "../src/runtime";
import { notificationClient } from "../src/work-notifications";

const channel = "rag_line_notification_probe_v1";
let db: Awaited<ReturnType<typeof database>> | undefined;
let listener: ReturnType<typeof notificationClient> | undefined;
let timeout: ReturnType<typeof setTimeout> | undefined;
try {
  const c = configuration(); db = await database(); listener = notificationClient(c);
  listener.on("error", () => {});
  const received: string[] = [];
  let arrived!: () => void;
  let timedOut!: (error: Error) => void;
  const committed = new Promise<void>((resolve, reject) => { arrived = resolve; timedOut = reject; });
  // Attach the rejection handler before issuing any requests.
  const outcome = committed.then(() => true, () => false);
  listener.on("notification", message => {
    if (message.channel === channel) { received.push(message.payload || ""); if (message.payload === "committed") arrived(); }
  });
  await listener.connect(); await listener.query(`LISTEN ${channel}`);
  await assert.rejects(db.transaction(async tx => {
    await tx.query("SELECT pg_notify($1,$2)", [channel, "rolled_back"]);
    throw new Error("ROLLBACK_PROBE");
  }), /ROLLBACK_PROBE/);
  const started = performance.now();
  timeout = setTimeout(() => timedOut(new Error("PROBE_TIMEOUT")), 10000);
  await db.transaction(tx => tx.query("SELECT pg_notify($1,$2)", [channel, "committed"]));
  assert.equal(await outcome, true); assert.deepEqual(received, ["committed"]);
  const report = { checkedAt: new Date().toISOString(), directListen: true, crossConnectionNotify: true,
    rollbackSuppressed: true, commitToObservationMs: Math.round(performance.now() - started),
    researchRowsWritten: false, lineMessagesSent: false, credentialsPrinted: false };
  writeFileSync("artifacts/monitoring-notification-check-2026-11-09.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} catch { console.error("WORK_NOTIFICATION_VERIFICATION_FAILED"); process.exitCode = 1; }
finally { clearTimeout(timeout); await listener?.end().catch(() => {}); await db?.close(); }
