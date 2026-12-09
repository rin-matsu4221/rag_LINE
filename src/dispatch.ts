import type { Database, Row } from "./db";
import { AppError } from "./config";
import { uuid } from "./research";
import type { Stage } from "./operations";
import { quotaFreshSql } from "./delivery-limits";

export type DispatchStage = Stage | "probe";
export const QUEUE_REGION = "hnd1";
export const topic = (stage: DispatchStage) => `rag-line-${stage}-v3`;
export type Publisher = (stage: DispatchStage, id: string, due: Date) => Promise<void>;

/** Await queue acceptance before acknowledging a webhook/consumer. Repeating is safe. */
export async function flushDispatches(db: Database, publish: Publisher, limit = 100, only?: DispatchStage) {

  const rows = (await db.query(`SELECT id,stage,due_at,(stage='delivery' AND due_at<=now()) AS ready_delivery,
      (stage='generation' AND due_at<=now()) AS ready_generation
    FROM work_dispatches WHERE published_at IS NULL AND finished_at IS NULL AND ($2::text IS NULL OR stage=$2)
    ORDER BY ready_delivery DESC,ready_generation DESC,created_at,id LIMIT $1`, [limit + 1, only || null])).rows;
  return publishPending(db,publish,rows,limit);
}
export async function publishPending(db: Database,publish: Publisher,rows: Row[],limit=100) {
  const accepted: string[] = [];
  const batch = rows.slice(0, limit).sort((a, b) =>
    Number(b.ready_delivery) - Number(a.ready_delivery) || Number(b.ready_generation) - Number(a.ready_generation));
  for (const row of batch) {
    try {
      const publishStartedAt = Date.now();
      await publish(row.stage, row.id, new Date(row.due_at));
      if (row.stage === "generation") console.info("GENERATION_QUEUE_ACCEPTED", { dispatchId: row.id, publishStartedAt, acceptedAt: Date.now() });
      accepted.push(row.id);
    } catch {
      await db.query(`UPDATE work_dispatches SET publish_attempts=publish_attempts+1,
        published_at=CASE WHEN id=ANY($1::uuid[]) THEN coalesce(published_at,now()) ELSE published_at END,
        error_code=CASE WHEN id=$2 THEN 'QUEUE_PUBLISH_FAILED' END WHERE id=ANY($1::uuid[]) OR id=$2`,[accepted,row.id]);
      throw new AppError("QUEUE_PUBLISH_FAILED",503);
    }
  }
  if (accepted.length) await db.query("UPDATE work_dispatches SET published_at=coalesce(published_at,now()),publish_attempts=publish_attempts+1,error_code=NULL WHERE id=ANY($1::uuid[])",[accepted]);
  if (rows.length > limit) throw new AppError("QUEUE_DISPATCH_BACKLOG", 503);
  return accepted.length;
}
export async function dispatchRecord(db: Database, value: unknown, expected?: DispatchStage): Promise<Row | null> {
  const row = (await db.query(`SELECT w.*,(SELECT backend FROM runtime_control WHERE singleton=1) AS runtime_backend,
    CASE WHEN w.stage='delivery' THEN ${quotaFreshSql("now()")} END AS quota_fresh
    FROM work_dispatches w WHERE w.id=$1`, [uuid(value)])).rows[0];
  if (!row || (expected && row.stage !== expected)) throw new AppError("INVALID_WORK_DISPATCH", 400);
  return row.finished_at ? null : row;
}
/** Typed deadlines can be discarded only after their target leaves the protected state. */
export async function skipObsoleteDispatch(db: Database, value: unknown, stage: DispatchStage) {
  if (stage!=="maintenance" && stage!=="delivery") return null;
  const row=(await db.query(`WITH target AS (
      SELECT w.id,w.finished_at,w.reference_id,w.reason,w.stage,CASE w.reason
        WHEN 'queue-deadline' THEN j.id IS NOT NULL AND j.state<>'queued'
        WHEN 'job-lease' THEN j.id IS NOT NULL AND j.state NOT IN ('running','queued')
        WHEN 'send-lease' THEN o.id IS NOT NULL AND o.state<>'sending'
        WHEN 'idle-deadline' THEN c.id IS NOT NULL AND (c.status<>'active' OR c.idle_consumed_at IS NOT NULL OR c.idle_due_at IS NULL)
        WHEN 'send' THEN o.state IN ('accepted','cancelled','failed')
        ELSE false END AS obsolete,
      CASE WHEN w.finished_at IS NULL AND w.due_at<=now() AND w.stage='maintenance' AND w.reason='job-lease'
          AND j.state='running' AND j.lease_until+interval '1 second'>greatest(w.due_at,now())
        THEN j.lease_until+interval '1 second' END AS moved_due
      FROM work_dispatches w
      LEFT JOIN jobs j ON w.stage='maintenance' AND w.reason IN ('queue-deadline','job-lease') AND j.id=w.reference_id
      LEFT JOIN outbox o ON ((w.stage='maintenance' AND w.reason='send-lease') OR (w.stage='delivery' AND w.reason='send')) AND o.id=w.reference_id
      LEFT JOIN conversations c ON w.stage='maintenance' AND w.reason='idle-deadline' AND c.id=w.reference_id
      WHERE w.id=$1 AND w.stage=$2 AND (SELECT backend FROM runtime_control WHERE singleton=1)='vercel'
    ), rescheduled AS (
      INSERT INTO work_dispatches(stage,reference_id,reason,due_at,dedupe_key)
      SELECT stage,reference_id,reason,moved_due,'renewed-job-lease:'||reference_id||':'||moved_due
      FROM target WHERE moved_due IS NOT NULL ON CONFLICT(dedupe_key) DO NOTHING
      RETURNING id
    ), skipped AS (
      UPDATE work_dispatches w SET finished_at=now(),error_code=NULL
      FROM target t WHERE w.id=t.id AND w.finished_at IS NULL AND (t.obsolete OR t.moved_due IS NOT NULL)
      RETURNING w.id
    ) SELECT t.finished_at IS NOT NULL OR EXISTS(SELECT 1 FROM skipped) AS skip,
      (EXISTS(SELECT 1 FROM rescheduled) OR EXISTS(
        SELECT 1 FROM work_dispatches WHERE published_at IS NULL AND finished_at IS NULL AND id<>t.id
      )) AS pending
    FROM target t`, [uuid(value),stage])).rows[0];
  return row?.skip ? { pending: row.pending as boolean } : null;
}
export async function reserveMaintenance(db: Database, due: Date, reason = "deadline") {
  await db.query("SELECT rag_line.reserve_work('maintenance',NULL,$1,$2,$3)", [reason, due, `${reason}:${due.toISOString()}`]);
}
export async function nextMaintenance(db: Database, maxWaitSeconds: number, inactivity: boolean, now: Date) {
  const row = (await db.query(`SELECT min(due) AS due FROM (
    SELECT lease_until+interval '1 second' AS due FROM jobs WHERE state='running'
    UNION ALL SELECT queued_at+($2+1)*interval '1 second' FROM jobs WHERE state='queued'
    UNION ALL SELECT lease_until+interval '1 second' FROM outbox WHERE state='sending'
    UNION ALL SELECT idle_due_at+interval '1 second' FROM conversations WHERE $3::boolean AND status='active' AND idle_consumed_at IS NULL
    ) deadlines WHERE due>$1`, [now, maxWaitSeconds, inactivity])).rows[0];
  if (row?.due) await reserveMaintenance(db, new Date(row.due));
}
