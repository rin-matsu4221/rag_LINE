import type { Config } from "./config";
import type { Database } from "./db";
import type { RagTransport } from "./rag-client";
import { dispatchRecord, nextMaintenance, type DispatchStage } from "./dispatch";
import { OPERATIONS_VERSION } from "./operations";
import { deferQueuedJob, recover, type ClaimedJob } from "./jobs";
import { runJobOnce } from "./worker";
import { lineSender, tryFreshAnswerSend, runSendOnce, scheduleInactivity, type LineSender } from "./delivery";
import { type CommitObservation, projectLogsOnce } from "./final-persistence";
import { id, one } from "./research";
import { checkDeliveryQuota } from "./delivery-limits";
import { AppError, ragRetrievalOptions } from "./config";

export async function executeWork(db: Database, c: Config, dispatchId: string, effects: {
  directDelivery?: boolean; expectedStage?: DispatchStage; transport: RagTransport; sender?: LineSender; probe?: () => Promise<void>; onClaimed?: () => Promise<void>;
}) {
  const workerId=id(), attemptId=id();
  let claimed: ClaimedJob | undefined;
  if (effects.expectedStage === "generation") {
    const info={version:2,mode:c.persistenceMode,loadingEnabled:c.loadingEnabled,processingNoticeEnabled:c.processingNoticeEnabled,
      operations:{version:OPERATIONS_VERSION,queueCapacity:c.queueCapacity,generationLimit:c.concurrency}};
    const raw=(await db.transaction(tx=>one(tx,"SELECT rag_line.claim_normal_generation($1,$2,$3,$4,$5,$6,$7,$8,$9) AS job",
      [dispatchId,workerId,attemptId,new Date(),c.concurrency,c.maxWaitSeconds,c.leaseSeconds,c.totalSeconds,JSON.stringify(info)])))?.job;
    if (raw) claimed={...raw,request:{version:1,execution_id:attemptId,client_request_id:raw.question.id,
      embedding_model:raw.conversation.embedding_model,query:raw.question.content, ...ragRetrievalOptions(c), ...(raw.question.property_mode ? {property_mode:raw.question.property_mode} : {}),
      history:raw.turns.flatMap((t:{query:string;answer:string})=>[{role:"user",content:t.query},{role:"assistant",content:t.answer}])}};
  }
  const row = claimed ? {id:dispatchId,stage:"generation",reference_id:claimed.id,runtime_backend:"vercel",due_at:0} : await dispatchRecord(db, dispatchId, effects.expectedStage);
  if (!row) return { done: true, duplicate: true };
  if (+new Date(row.due_at) > Date.now() + 1000) throw new Error("WORK_NOT_DUE");
  if (row.stage === "probe") {
    await effects.probe?.();
    if (row.reason === "deployment-check") {
      await db.query("SELECT rag_line.reserve_work('probe',NULL,'probe-continuation',now(),$1)", [`probe-return:${row.id}`]);
    }
    await db.query("UPDATE work_dispatches SET finished_at=coalesce(finished_at,now()),error_code=NULL WHERE id=$1", [row.id]);
    return { done: true, duplicate: false };
  }
  if (!row.runtime_backend) throw new AppError("RUNTIME_CONTROL_REQUIRED", 503);
  if (row.runtime_backend !== "vercel") throw new AppError("EXECUTION_BACKEND_INACTIVE", 409);
  let commit: CommitObservation | undefined;
  let answerId: string | undefined;
  if (row.stage === "generation") {
    await runJobOnce(db, c, workerId, effects.transport, {
      claimed, recovered: true, jobId: row.reference_id || undefined,
      onClaimed: effects.onClaimed,
      onCommit: value => { commit = value; },
      onSaved: savedId => { answerId = savedId; },
    });
    if (answerId && effects.directDelivery && (effects.sender || c.lineToken)) {
      try {
        await tryFreshAnswerSend(db, c, effects.sender || lineSender(c), answerId, !effects.sender);
      } catch {
        console.warn("FRESH_ANSWER_SEND_DEFERRED");
      }
    }
    // The initial generation message is durable. Add a separate deadline only when it actually has to wait.
    if (!answerId && row.reference_id && await deferQueuedJob(db, row.reference_id, c)) throw new Error("WORK_SLOT_BUSY");
  } else if (row.stage === "delivery") {
    // Quota checks are tied to requested work, never a 15-minute idle loop.
    if (!effects.sender) await checkDeliveryQuota(db, c, fetch, new Date(), row.quota_fresh);
    for (let n = 0; n < 10; n++) if (!(await runSendOnce(db, c, effects.sender || lineSender(c)))) break;
  } else if (row.stage === "logs") {
    for (let n = 0; n < 10; n++) if (!(await projectLogsOnce(db))) break;
  } else if (row.stage === "maintenance") {
    await recover(db, new Date(), c.maxWaitSeconds);
    await scheduleInactivity(db, c, new Date());
    await nextMaintenance(db, c.maxWaitSeconds, c.inactivityEnabled, new Date());
  }
  // Durable intents remain unpublished here. The Next consumer publishes before
  // acknowledging, including when this response or its commit acknowledgement is lost.
  if (commit) {
    await db.query(`WITH observed AS (UPDATE attempt_log_packets SET commit_observed_at=coalesce(commit_observed_at,$2),
      commit_duration_ms=coalesce(commit_duration_ms,$3) WHERE attempt_id=$4)
      UPDATE work_dispatches SET finished_at=coalesce(finished_at,now()),error_code=NULL WHERE id=$1`,
      [row.id, commit.observed, commit.duration, commit.attemptId]);
  } else await db.query("UPDATE work_dispatches SET finished_at=coalesce(finished_at,now()),error_code=NULL WHERE id=$1", [row.id]);
  return { done: true, duplicate: false, answerId };
}
