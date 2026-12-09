import type { Config } from "./config";
import type { Database } from "./db";
import { one } from "./research";
import type { ClaimedJob } from "./jobs";

export type LoadingResult = { attempted: boolean; ok: boolean; httpStatus: number | null; durationMs: number; reason: string; nextAt?: number };
const refreshAfterMs = 50000;

/** Optional UI effect; its failure never changes a question's outcome. */
export async function renewLoading(db: Database, c: Config, questionId: string, fetcher: typeof fetch = fetch) {
  return (await requestLoading(db,c,questionId,fetcher)).ok;
}
export async function requestLoading(db: Database, c: Config, questionId: string, fetcher: typeof fetch = fetch): Promise<LoadingResult> {
  const started=performance.now();
  const result=(attempted:boolean,ok:boolean,httpStatus:number|null,reason:string,nextAt?:number):LoadingResult=>
    ({attempted,ok,httpStatus,reason,nextAt,durationMs:performance.now()-started});
  if (!c.loadingEnabled || !c.lineToken) return result(false,false,null,"disabled_or_unconfigured");
  let attempted=false;
  try {
    const row = await one(db, `WITH eligible AS (
      SELECT q.id,l.line_user_id,q.loading_claim_until,q.loading_accepted_at
      FROM questions q JOIN users u ON u.id=q.user_id
      JOIN line_links l ON l.user_id=u.id JOIN conversations v ON v.id=q.conversation_id
      WHERE q.id=$1 AND q.state IN ('queued','running') AND v.status='active'
      AND u.disabled_at IS NULL AND l.revoked_at IS NULL AND l.blocked_at IS NULL
      FOR UPDATE OF q
    ), claimed AS (
      UPDATE questions q SET loading_claim_until=date_trunc('milliseconds',clock_timestamp())+interval '4 seconds'
      FROM eligible e WHERE q.id=e.id
      AND coalesce(e.loading_claim_until,'-infinity')<=clock_timestamp()
      AND coalesce(e.loading_accepted_at,'-infinity')<=clock_timestamp()-$2*interval '1 millisecond'
      RETURNING q.loading_claim_until
    ) SELECT e.*,c.loading_claim_until AS claim FROM eligible e LEFT JOIN claimed c ON true`, [questionId,refreshAfterMs]);
    if (!row) return result(false,false,null,"question_not_active");
    if (!row.claim) {
      const refreshAt = row.loading_accepted_at ? +new Date(row.loading_accepted_at)+refreshAfterMs : 0;
      if (refreshAt>Date.now()) return result(false,true,202,"recently_accepted",refreshAt);
      return result(false,false,null,"in_flight",+new Date(row.loading_claim_until));
    }
    attempted=true;
    let httpStatus: number|null = null;
    try {
      const response = await fetcher("https://api.line.me/v2/bot/chat/loading/start", { method: "POST", redirect: "error",
        headers: { Authorization: `Bearer ${c.lineToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ chatId: row.line_user_id, loadingSeconds: 60 }), signal: AbortSignal.timeout(3000) });
      httpStatus=response.status;
      await response.body?.cancel();
    } catch { /* Loading is optional and the worker can take over a failed request. */ }
    const acceptedAt = httpStatus===202 ? new Date() : null;
    await db.query(`UPDATE questions SET loading_claim_until=NULL,
      loading_accepted_at=coalesce($3,loading_accepted_at)
      WHERE id=$1 AND loading_claim_until=$2`, [questionId,row.claim,acceptedAt]).catch(()=>{});
    const status=result(true,!!acceptedAt,httpStatus,acceptedAt?"accepted":httpStatus===null?"network_or_timeout":"http_error",
      acceptedAt ? +acceptedAt+refreshAfterMs : undefined);
    console.info("LINE_LOADING_RESULT",JSON.stringify(status));
    return status;
  } catch { const status=result(attempted,false,null,attempted?"network_or_timeout":"database_unavailable");console.error("LINE_LOADING_RESULT",JSON.stringify(status));return status; }
}
/** Worker-owned request does not depend on request-lifecycle background callbacks. */
export async function workerLoading(db:Database,c:Config,job:ClaimedJob,stage:"start"|"refresh",fetcher:typeof fetch=fetch) {
  const result=await requestLoading(db,c,job.question.id,fetcher);
  const observation={...result,stage,observedAt:new Date().toISOString()};
  if(result.reason!=="in_flight" && c.loadingEnabled) await db.query(`UPDATE attempts SET persistence_info=persistence_info || $2::jsonb WHERE id=$1`,
    [job.attemptId,JSON.stringify({loading:observation,...(stage==="start"?{loadingInitial:observation}:{})})]).catch(()=>{});
  return result;
}
