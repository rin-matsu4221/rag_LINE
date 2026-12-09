import { createHmac } from "node:crypto";
import { flushDispatches, QUEUE_REGION, topic, type Publisher } from "./dispatch";
import type { Database } from "./db";
import type { Config } from "./config";

// No poller, recurring timer, or personal content in queue messages.
let client: Promise<import("@vercel/queue").QueueClient> | undefined;
export const publishWork: Publisher = async (stage, dispatchId, due) => {
  client ||= import("@vercel/queue").then(({ QueueClient }) => new QueueClient({ region: QUEUE_REGION }));
  const queue = await client;
  const delaySeconds = Math.max(0, Math.ceil((+due - Date.now()) / 1000));
  if (delaySeconds > 6 * 86400) throw new Error("WORK_DELAY_OUT_OF_RANGE");
  await queue.send(topic(stage), { dispatchId }, {
    idempotencyKey: dispatchId, delaySeconds, retentionSeconds: 7 * 86400,
  });
};

/** Local operator tools use the deployed producer's identity, never a new stored Queue credential. */
export async function flushAdminWork(db: Database, c: Config) {
  if (process.env.VERCEL) return flushDispatches(db, publishWork);
  const body = JSON.stringify({ destination: c.botUserId, events: [] });
  const response = await fetch(new URL("/api/line/webhook", c.publicOrigin), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", "x-line-signature": createHmac("sha256", c.lineSecret).update(body).digest("base64") }, body,
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error("QUEUE_PUBLISH_FAILED");
}
