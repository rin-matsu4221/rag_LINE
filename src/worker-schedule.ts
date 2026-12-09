import type { Config } from "./config";
import type { Database } from "./db";
import { IDLE_CHECK_MS, type Stage } from "./operations";

export function fallbackDelay(stage: Stage, connected: boolean, maxWaitSeconds: number) {
  const limit = stage === "generation" ? Math.min(IDLE_CHECK_MS[stage], maxWaitSeconds * 500) : IDLE_CHECK_MS[stage];
  return !connected && (stage === "generation" || stage === "delivery") ? Math.min(5000, limit) : limit;
}
export function dueDelay(maximum: number, due: unknown, now: Date) {
  const time = due == null ? NaN : +new Date(due as string);
  return Number.isFinite(time) && time >= +now ? Math.min(maximum, Math.max(250, time - +now)) : maximum;
}

/** One future deadline lookup after an empty pass; never spin on already-due, ineligible work. */
export async function nextCheck(db: Database, c: Config, stage: Stage, connected: boolean, now = new Date()) {
  const maximum = fallbackDelay(stage, connected, c.maxWaitSeconds);
  let due: unknown;
  if (stage === "generation") {
    due = (await db.query("SELECT min(guard_until) AS due FROM gate WHERE singleton<=$2 AND guard_until>=$1", [now,c.concurrency])).rows[0]?.due;
  } else if (stage === "delivery") {
    due = (await db.query(`SELECT CASE WHEN blocked_until>$1 THEN blocked_until ELSE
      (SELECT min(next_attempt_at) FROM outbox WHERE state IN ('pending','unknown') AND next_attempt_at>=$1) END AS due
      FROM delivery_control WHERE singleton=1`, [now])).rows[0]?.due;
  } else if (stage === "logs") {
    due = (await db.query("SELECT min(next_attempt_at) AS due FROM attempt_log_packets WHERE state='pending' AND next_attempt_at>=$1", [now])).rows[0]?.due;
  } else {
    due = (await db.query(`SELECT min(due) AS due FROM (
      SELECT lease_until AS due FROM jobs WHERE state='running'
      UNION ALL SELECT queued_at + $2 * interval '1 second' FROM jobs WHERE state='queued'
      UNION ALL SELECT lease_until FROM outbox WHERE state='sending'
      UNION ALL SELECT idle_due_at FROM conversations WHERE $3::boolean AND status='active' AND idle_consumed_at IS NULL
      ) pending WHERE due>=$1`, [now, c.maxWaitSeconds, c.inactivityEnabled])).rows[0]?.due;
  }
  return dueDelay(maximum, due, now);
}
