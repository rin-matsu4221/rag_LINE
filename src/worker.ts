import type { Config } from "./config";
import { runtimeMatches } from "./runtime-contract";
import type { Database } from "./db";
import { type ClaimedJob, checkpoint, claimJob, completeJob, failJob, heartbeat, recordRequestStart, recover } from "./jobs";
import { protocol, RagNotStarted, type RagTransport } from "./rag-client";
import { type CommitObservation, EventBuffer, failBuffered, finalizeBuffered } from "./final-persistence";
import { setTimeout as delay } from "node:timers/promises";
import { workerLoading } from "./loading";
import { one } from "./research";

export async function runJobOnce(db: Database, c: Config, workerId: string, transport: RagTransport, effects: { claimed?: ClaimedJob; loadingFetcher?: typeof fetch; recovered?: boolean; onOutcome?: (ok: boolean) => void; jobId?: string; onClaimed?: () => Promise<void>; onCommit?: (value: CommitObservation) => void; onSaved?: (answerId: string) => void } = {}) {
  if (!effects.recovered) await recover(db, new Date());
  const job = effects.claimed ?? await claimJob(db, c, workerId, new Date(), effects.jobId);
  if (!job) return false;
  // Claim contains the worker fencing identity, not the stale queued row's NULL.
  job.worker_id = workerId;
  job.loadingEnabled = c.loadingEnabled;
  job.processingNoticeEnabled = c.processingNoticeEnabled;
  const controller = new AbortController();
  // This deadline includes checkpoint/save backpressure, in addition to transport timeout.
  const deadline = setTimeout(() => controller.abort(), c.totalSeconds * 1000);
  let renewing = false, renewal: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (renewing) return; renewing = true;
    renewal = heartbeat(db, job, c, new Date()).then(() => {})
      .catch(() => controller.abort()).finally(() => { renewing = false; });
  }, 5000);
  let loadingStopped=false, loadingTimer:ReturnType<typeof setTimeout>|undefined;
  let loading:Promise<void>|undefined, externalLoadingUntil=0;
  const showLoading = (stage:"start"|"refresh") => {
    loading=workerLoading(db,c,job,stage,effects.loadingFetcher).then(result => {
      externalLoadingUntil=result.reason==="in_flight" ? (result.nextAt ?? 0) : 0;
      if (!loadingStopped && result.nextAt && (result.ok || externalLoadingUntil>Date.now())) {
        loadingTimer=setTimeout(() => showLoading(result.ok?"refresh":stage),Math.max(1,result.nextAt-Date.now()));
      }
    });
  };
  if (c.loadingEnabled) showLoading("start");
  const stopLoading = async () => {
    loadingStopped=true;
    clearTimeout(loadingTimer);
    await loading;
    if (externalLoadingUntil>Date.now()) {
      const current=await one(db,"SELECT loading_claim_until FROM questions WHERE id=$1",[job.question.id]).catch(()=>null);
      if (current?.loading_claim_until) await delay(Math.max(0,Math.min(4000,+new Date(current.loading_claim_until)-Date.now())));
    }
  };
  const state = protocol(c, job.request);
  const buffer = new EventBuffer(job.attemptId);
  let completed: number[] | null = null, reportedError = false, upstreamStopped = false;
  try {
    try { await effects.onClaimed?.(); } catch { throw new RagNotStarted(); }
    await transport(job.request, async event => {
      if (controller.signal.aborted) throw new Error("WORKER_ABORTED");
      const observedAt = new Date();
      state.accept(event);
      if (event.type === "started" && !runtimeMatches(c, event.runtime_config)) throw new Error("RAG_RUNTIME_CONFIG_MISMATCH");
      if (event.type === "metrics" && event.response_model !== c.answerModel) throw new Error("RESPONSE_MODEL_MISMATCH");
      if (c.persistenceMode === "final") buffer.add(event, observedAt);
      else await checkpoint(db, job, event, observedAt);
      if (event.type === "completed") completed = event.cited_ranks;
      if (event.type === "error" || event.type === "cancelled") reportedError = true;
    }, controller.signal, at => recordRequestStart(db, job, at));
    upstreamStopped = completed !== null || reportedError;
    if (completed === null || reportedError) throw new Error("RAG_REPORTED_ERROR");
    await stopLoading();await renewal;
    if (controller.signal.aborted) throw new Error("WORKER_ABORTED");
    const answerId = c.persistenceMode === "final"
      ? await finalizeBuffered(db, job, c, buffer, state.text, completed, effects.onCommit)
      : await completeJob(db, job, c, state.text, completed, new Date());
    effects.onSaved?.(answerId);
    effects.onOutcome?.(true);
  } catch (error) {
    const aborted = controller.signal.aborted;
    controller.abort();
    await stopLoading();await renewal;
    const code = reportedError ? "RAG_REPORTED_ERROR" : aborted ? "WORKER_ABORTED" : "RAG_OR_SAVE_FAILED";
    if (c.persistenceMode === "final") {
      try { await failBuffered(db, job, buffer, code, upstreamStopped || error instanceof RagNotStarted); }
      catch { await failJob(db, job, code, new Date(), upstreamStopped || error instanceof RagNotStarted); }
    } else await failJob(db, job, code, new Date(), upstreamStopped || error instanceof RagNotStarted);
    effects.onOutcome?.(false);
  } finally { clearInterval(timer); clearTimeout(deadline); controller.abort(); await renewal; }
  return true;
}
