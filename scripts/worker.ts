import { configuration, database } from "../src/runtime";
import { id } from "../src/research";
import { expireQueuedJobs, recover } from "../src/jobs";
import { lineSender, runSendOnce, scheduleInactivity } from "../src/delivery";
import { ragTransport } from "../src/rag-client";
import { runJobOnce } from "../src/worker";
import { projectLogsOnce } from "../src/final-persistence";
import { STAGES, healthReporter } from "../src/operations";
import { checkDeliveryQuota } from "../src/delivery-limits";
import { notificationClient, WorkNotifications, workSignals } from "../src/work-notifications";
import { nextCheck } from "../src/worker-schedule";

const c = configuration(), db = await database(), workerId = id();
let stopped = false;
const signals = workSignals(), report = healthReporter();
const notifications = new WorkNotifications(() => notificationClient(c), signals,
  connected => console.info("WORKER_NOTIFICATION_STATUS", JSON.stringify({ connected })));
function stop() { stopped = true; for (const stage of STAGES) signals[stage].wake(); }
process.on("SIGINT", stop); process.on("SIGTERM", stop);
async function generation() {
  let errorDelay = 1000;
  while (!stopped) {
    const observed = signals.generation.snapshot();
    report("generation", true, true);
    try {
      let succeeded = true;
      const worked = await runJobOnce(db, c, workerId, ragTransport(c), { recovered: true, onOutcome: ok => { succeeded = ok; } });
      report("generation", succeeded, false, worked ? succeeded : undefined);
      if (worked) { signals.delivery.wake(); signals.logs.wake(); }
      errorDelay = 1000;
      if (!stopped) await signals.generation.wait(worked ? 0 : await nextCheck(db, c, "generation", notifications.connected), observed);
    } catch { report("generation", false); errorDelay = Math.min(30000, errorDelay * 2); if (!stopped) await signals.generation.wait(errorDelay); }
  }
}
async function delivery() {
  let errorDelay = 1000;
  while (!stopped) {
    const observed = signals.delivery.snapshot();
    try {
      let succeeded = true;
      const worked = await runSendOnce(db, c, lineSender(c), ok => { succeeded = ok; });
      report("delivery", succeeded, false, worked ? succeeded : undefined);
      errorDelay = 1000;
      if (!stopped) await signals.delivery.wait(worked ? 0 : await nextCheck(db, c, "delivery", notifications.connected), observed);
    } catch { report("delivery", false); errorDelay = Math.min(30000, errorDelay * 2); if (!stopped) await signals.delivery.wait(errorDelay); }
  }
}
async function maintenance() {
  let lastQuota = 0;
  let errorDelay = 1000;
  while (!stopped) {
    const observed = signals.maintenance.snapshot();
    try {
      await recover(db, new Date()); await expireQueuedJobs(db, c, new Date()); await scheduleInactivity(db, c, new Date());
      if (Date.now() - lastQuota >= 15 * 60000) { lastQuota = Date.now(); await checkDeliveryQuota(db, c); }
      report("maintenance", true);
      errorDelay = 1000;
      if (!stopped) await signals.maintenance.wait(await nextCheck(db, c, "maintenance", notifications.connected), observed);
    } catch { report("maintenance", false); errorDelay = Math.min(30000, errorDelay * 2); if (!stopped) await signals.maintenance.wait(errorDelay); }
  }
}
async function logProjection() {
  let errorDelay = 1000;
  while (!stopped) {
    const observed = signals.logs.snapshot();
    try {
      let failed = false;
      const worked = await projectLogsOnce(db, new Date(), () => { failed = true; });
      report("logs", !failed); errorDelay = 1000;
      if (!stopped) await signals.logs.wait(worked ? 0 : await nextCheck(db, c, "logs", notifications.connected), observed);
    } catch { report("logs", false); errorDelay = Math.min(30000, errorDelay * 2); if (!stopped) await signals.logs.wait(errorDelay); }
  }
}
// Recover once before accepting claims; periodic recovery belongs to one loop only.
await recover(db, new Date());
notifications.start();
try { await Promise.all([generation(), delivery(), logProjection(), maintenance()]); }
finally { await notifications.close(); await db.close(); }
