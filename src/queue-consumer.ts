import { QueueClient } from "@vercel/queue";
import { configuration, database } from "./runtime";
import { flushDispatches, QUEUE_REGION, skipObsoleteDispatch, type DispatchStage } from "./dispatch";
import { publishWork } from "./queue-publisher";
const queue = new QueueClient({ region: QUEUE_REGION });
export function queueConsumer(stage: DispatchStage) {
  const handler = queue.handleCallback<{ dispatchId: string }>(async payload => {
    const callbackAt = Date.now();
    const c = configuration();
    const base = process.env.WORKER_INTERNAL_URL;
    if (!base) throw new Error("PRIVATE_WORKER_BINDING_REQUIRED");
    if (stage === "maintenance" || stage === "delivery") {
      const db = await database();
      const skipped = await skipObsoleteDispatch(db, payload.dispatchId, stage);
      if (skipped) {
        if (skipped.pending) await flushDispatches(db, publishWork);
        return;
      }
    }
    // Open and verify the consumer connection while the worker generates the answer.
    // If that attempt fails, database() in finally reopens it with the usual checks.
    if (stage === "generation") void database().catch(() => {});
    // URL comes only from the deployment's service binding, never queue payload/user input.
    try {
      const response = await fetch(new URL("run", base.endsWith("/") ? base : base + "/"), {
        method: "POST", redirect: "error", headers: { Authorization: `Bearer ${c.ragToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ dispatchId: payload.dispatchId, stage, callbackAt }), signal: AbortSignal.timeout(295000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error("ON_DEMAND_WORK_FAILED");
    } catch { throw new Error("ON_DEMAND_WORK_FAILED"); } finally {
      // Preserve the durable delivery and log intents even when the worker response or direct send fails.
      const db = await database();
      await flushDispatches(db, publishWork, 100, stage === "probe" ? "probe" : undefined);
    }
  }, { visibilityTimeoutSeconds: 120, retry: (_error, metadata) => ({ afterSeconds: Math.min(300, 5 * 2 ** Math.min(metadata.deliveryCount - 1, 6)) }) });
  // Narrow the SDK's multi-framework signature for Next's generated route types.
  return (request: Request) => handler(request);
}
