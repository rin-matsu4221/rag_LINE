import { configuration, database } from "../../../../../../../src/runtime";
import { guarded, json } from "../../../../../../../src/http";
import { tryNormalWebhook, isQuestionExamplesEvent, isPropertyControlEvent, parseSignedWebhook, handleSignedWebhook } from "../../../../../../../src/webhook";
import { lineReply } from "../../../../../../../src/line-reply";
import { after } from "next/server";
import { renewLoading } from "../../../../../../../src/loading";
import { publishPending, flushDispatches } from "../../../../../../../src/dispatch";
import { publishWork } from "../../../../../../../src/queue-publisher";
import { checkDeliveryQuota } from "../../../../../../../src/delivery-limits";
export const runtime = "nodejs";
export async function POST(request: Request) {
  const received = new Date();
  return guarded(async () => {
    const raw = new Uint8Array(await request.arrayBuffer());
    const c = configuration();
    const body = parseSignedWebhook(c, raw, request.headers.get("x-line-signature"));
    const db = await database();
    const probe = body.diagnostic === "queue-probe-v3" && Array.isArray(body.events) && body.events.length === 0;
    const directRepliesOnly = Array.isArray(body.events) && body.events.length > 0 && body.events.every(event => isQuestionExamplesEvent(event) || isPropertyControlEvent(event));
    const needsQuota = !probe && !directRepliesOnly && !!c.lineToken;
    let {accepted,quotaFresh} = await tryNormalWebhook(db,c,body,received,needsQuota);
    if (needsQuota && !quotaFresh) {
      await checkDeliveryQuota(db,c);
      ({accepted}=await tryNormalWebhook(db,c,body,received,false));
    }
    if (accepted) {
      if (c.loadingEnabled) after(() => renewLoading(db,c,accepted.questionId).then(()=>{}));
      // The intake function returns the oldest batch. Reorder in SQL if that batch
      // is full, so newer ready deliveries can enter the publication window.
      if (accepted.pending.length > 100) await flushDispatches(db, publishWork);
      else await publishPending(db, publishWork, accepted.pending);
      return json({ok:true});
    }
    const result = await handleSignedWebhook(db, c, body, received,
      questionId => { if (c.loadingEnabled) after(() => renewLoading(db, c, questionId).then(() => {})); }, lineReply(c));
    await flushDispatches(db, publishWork, 100, probe ? "probe" : undefined);
    return json(result);
  });
}
