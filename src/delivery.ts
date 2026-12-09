import { AppError, type Config } from "./config";
import type { Database, Row, Sql } from "./db";
import { activeUser, enqueue, id, one, owned, uuid } from "./research";
import { NOTICE, liffUrl, postback, textMessage, uriAction } from "./messages";
import { checkDeliveryQuota, quotaFreshSql } from "./delivery-limits";

export type SendResult = { status: "accepted" | "unknown" | "failed"; httpStatus: number | null; requestId?: string | null; acceptedRequestId?: string | null; code?: string; retryAfterSeconds?: number };
export type LineSender = (payload: Row, retryKey: string, options?: { timeoutMs: number }) => Promise<SendResult>;
export function lineSender(c: Config, fetcher: typeof fetch = fetch): LineSender {
  return async (payload, retryKey, options) => {
    if (!c.lineToken) return { status: "failed", httpStatus: null, code: "LINE_NOT_CONFIGURED" };
    try {
      const response = await fetcher("https://api.line.me/v2/bot/message/push", { method: "POST", redirect: "error",
        headers: { Authorization: `Bearer ${c.lineToken}`, "Content-Type": "application/json", "X-Line-Retry-Key": retryKey },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(Math.min(options?.timeoutMs ?? c.sendTimeoutSeconds * 1000, c.sendTimeoutSeconds * 1000)) });
      const requestId = response.headers.get("x-line-request-id"), acceptedRequestId = response.headers.get("x-line-accepted-request-id");
      let rateLimited = false, monthlyQuota = false;
      if (response.status === 429) {
        // Extract an allowlisted classification only; never persist upstream text.
        const reader = response.body?.getReader(); let body = "";
        try {
          if (reader) { const decoder = new TextDecoder(); let size = 0;
            for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > 8192) break; body += decoder.decode(part.value, { stream: true }); }
          }
          const message = JSON.parse(body).message;
          rateLimited = message === "The API rate limit has been exceeded. Try again later.";
          monthlyQuota = message === "You have reached your monthly limit.";
        } catch { /* Unknown 4xx must not turn into an automatic retry. */ }
        finally { await reader?.cancel().catch(() => {}); }
      } else await response.body?.cancel();
      if (response.ok || (response.status === 409 && acceptedRequestId)) return { status: "accepted", httpStatus: response.status, requestId, acceptedRequestId };
      if (rateLimited) {
        const delay = Number(response.headers.get("retry-after"));
        return { status: "unknown", httpStatus: 429, requestId, code: "LINE_RATE_LIMITED", retryAfterSeconds: Number.isFinite(delay) && delay > 0 ? Math.min(3600, Math.max(30, delay)) : 30 };
      }
      if (monthlyQuota) return { status: "failed", httpStatus: 429, requestId, code: "LINE_MONTHLY_QUOTA" };
      return { status: response.status >= 500 ? "unknown" : "failed", httpStatus: response.status, requestId, code: `LINE_HTTP_${response.status}` };
    } catch { return { status: "unknown", httpStatus: null, code: "LINE_NETWORK_OUTCOME_UNKNOWN" }; }
  };
}
async function terminalFailure(tx: Sql, c: Config, row: Row, code: string, now: Date) {
  await tx.query("UPDATE outbox SET state='failed',error_code=$2,lease_until=NULL WHERE id=$1", [row.id, code]);
  if (row.kind === "answer") {
    await tx.query("UPDATE outbox SET state='failed',error_code='EARLIER_UNIT_FAILED' WHERE answer_id=$1 AND ordinal>$2 AND state IN ('pending','unknown')", [row.answer_id, row.ordinal]);
    await tx.query("UPDATE questions SET state='delivery_failed' WHERE id=$1 AND state='sending'", [row.question_id]);
    const message = textMessage(NOTICE.delivery);
    message.quickReply = { items: [uriAction("保存済み回答・履歴", liffUrl(c.liffId, { conversation: row.conversation_id })), postback("保存済み回答を再送", `resend:${row.question_id}`), postback("相談を終えて評価する", `end:${row.conversation_id}`)] };
    await enqueue(tx, row.line_user_id, [message], "delivery_failure", { userId: row.user_id, conversationId: row.conversation_id, questionId: row.question_id });
    await tx.query("INSERT INTO audit(id,operation,target_id,at) VALUES($1,'delivery_failed',$2,$3)", [id(), row.id, now]);
  }
}
async function idleStillValid(tx: Sql, row: Row) {
  const conv = await one(tx, "SELECT * FROM conversations WHERE id=$1", [row.conversation_id]);
  return conv && conv.status === "active" && conv.revision === row.revision &&
    !(await one(tx, "SELECT id FROM questions WHERE conversation_id=$1 AND state IN ('queued','running','sending') LIMIT 1", [conv.id]));
}
async function processingStillValid(tx: Sql, row: Row) {
  return !!(await one(tx, "SELECT id FROM questions WHERE id=$1 AND state IN ('queued','running')", [row.question_id]));
}
export async function claimDelivery(db: Database, c: Config, now: Date, freshAnswerId?: string): Promise<Row | null> {
  return db.transaction(async tx => {
    const rows = (await tx.query(`SELECT o.* FROM outbox o WHERE o.state IN ('pending','unknown') AND o.next_attempt_at<=$1
      AND NOT EXISTS(SELECT 1 FROM delivery_control WHERE singleton=1 AND blocked_until>$1)
      AND NOT EXISTS(SELECT 1 FROM outbox p WHERE p.line_user_id=o.line_user_id AND p.state='sending')
      AND (o.answer_id IS NULL OR NOT EXISTS(SELECT 1 FROM outbox p WHERE p.answer_id=o.answer_id AND p.ordinal<o.ordinal AND p.state<>'accepted'))
      AND ($2::uuid IS NULL OR (o.answer_id=$2 AND o.kind='answer' AND o.state='pending' AND o.attempt_count=0
        AND NOT EXISTS(SELECT 1 FROM outbox p WHERE p.line_user_id=o.line_user_id
          AND p.state IN ('pending','unknown') AND p.next_attempt_at<=$1
          AND (p.created_at,p.ordinal,p.id)<(o.created_at,o.ordinal,o.id))))
      ORDER BY o.created_at,o.ordinal,o.id LIMIT 50`, [now, freshAnswerId ?? null])).rows;
    for (const row of rows) {
      if (row.kind === "processing" && (!c.processingNoticeEnabled || row.attempt_count > 0 || !(await processingStillValid(tx, row)))) {
        await tx.query("UPDATE outbox SET state='cancelled',error_code='PROCESSING_NOTICE_EXPIRED' WHERE id=$1", [row.id]); continue;
      }
      if (row.user_id) {
        try {
          const user = await activeUser(tx, row.user_id);
          if (user.line_user_id !== row.line_user_id) throw 0;
        } catch {
          await tx.query("UPDATE outbox SET state='cancelled',error_code='PARTICIPANT_UNAVAILABLE' WHERE id=$1", [row.id]);
          if (row.question_id) await tx.query("UPDATE questions SET state='delivery_failed' WHERE id=$1 AND state='sending'", [row.question_id]);
          continue;
        }
      }
      if (row.kind === "inactivity" && !(await idleStillValid(tx, row))) { await tx.query("UPDATE outbox SET state='cancelled' WHERE id=$1", [row.id]); continue; }
      if (row.attempt_count >= c.sendMaxAttempts + row.manual_retries ||
          (row.first_started_at && +now - +new Date(row.first_started_at) >= c.retryWindowSeconds * 1000)) {
        await terminalFailure(tx, c, row, "SEND_RETRY_LIMIT_OR_WINDOW", now); continue;
      }
      const claimId = id(), number = row.attempt_count + 1;
      await tx.query(`WITH claimed AS (
        UPDATE outbox SET state='sending',attempt_count=$2,claim_id=$3,lease_until=$4,first_started_at=coalesce(first_started_at,$5)
        WHERE id=$1 RETURNING id,attempt_count
      ) INSERT INTO send_attempts(id,outbox_id,number,claim_id,started_at,status)
        SELECT $6,id,attempt_count,$3,$5,'started' FROM claimed`, [row.id, number, claimId, new Date(+now + c.leaseSeconds * 1000), now, id()]);
      if (row.kind === "inactivity") await tx.query("UPDATE conversations SET idle_consumed_at=coalesce(idle_consumed_at,$2),idle_due_at=NULL WHERE id=$1", [row.conversation_id, now]);
      return { ...row, claim_id: claimId, attempt_count: number, first_started_at: row.first_started_at || now };
    }
    return null;
  });
}
export async function finishDelivery(db: Database, c: Config, row: Row, result: SendResult, duration: number | null, now: Date) {
  if (result.status === "accepted") {
    await db.transaction(tx => tx.query(`WITH accepted AS (
      UPDATE outbox SET state='accepted',accepted_at=$3,lease_until=NULL,error_code=NULL
      WHERE id=$1 AND claim_id=$2 AND state='sending' RETURNING *
    ), finished_dispatches AS (
      UPDATE work_dispatches w SET finished_at=coalesce(w.finished_at,$3),error_code=NULL
      FROM accepted a WHERE w.reference_id=a.id AND w.finished_at IS NULL
        AND ((w.stage='delivery' AND w.reason='send') OR (w.stage='maintenance' AND w.reason='send-lease'))
    ), finished_attempt AS (
      UPDATE send_attempts s SET status='accepted',finished_at=$3,duration_ms=$4,http_status=$5,
        request_id=$6,accepted_request_id=$7,error_code=$8
      FROM accepted a WHERE s.outbox_id=a.id AND s.claim_id=a.claim_id AND s.status='started'
    ), last_unit AS (
      SELECT a.*, GREATEST($3, (SELECT max(o.accepted_at) FROM outbox o
        WHERE o.answer_id=a.answer_id AND o.id<>a.id AND o.kind='answer')) AS last_at
      FROM accepted a WHERE a.kind='answer' AND NOT EXISTS (
        SELECT 1 FROM outbox o WHERE o.answer_id=a.answer_id AND o.id<>a.id AND o.state<>'accepted')
    ), delivered AS (
      UPDATE questions q SET state='delivered',acceptance_to_line_api_ms=CASE
        WHEN q.adopted_answer_id=a.answer_id AND a.last_at>=q.accepted_at
          THEN extract(epoch FROM (a.last_at-q.accepted_at))*1000 END
      FROM last_unit a WHERE q.id=a.question_id AND q.state='sending'
    ), evaluated AS (
      UPDATE conversations c SET evaluation_requested_at=coalesce(c.evaluation_requested_at,$3)
      FROM accepted a WHERE a.kind='evaluation_request' AND c.id=a.conversation_id
    ) UPDATE conversations c SET last_answer_accepted_at=$3,
      idle_due_at=CASE WHEN c.status='active' AND c.idle_consumed_at IS NULL AND $9::boolean THEN $10::timestamptz END
    FROM last_unit a WHERE c.id=a.conversation_id`, [row.id, row.claim_id, now, duration, result.httpStatus,
      result.requestId || null, result.acceptedRequestId || null, result.code || null,
      c.inactivityEnabled, new Date(+now + c.inactivitySeconds * 1000)]));
    return;
  }
  await db.transaction(async tx => {
    const current = await one(tx, "SELECT * FROM outbox WHERE id=$1 AND claim_id=$2 AND state='sending'", [row.id, row.claim_id]);
    if (!current) return; // A revoked participant or expired sender cannot change adopted records.
    if (result.code === "LINE_MONTHLY_QUOTA") await tx.query("UPDATE delivery_control SET blocked_until=$1,reason='LINE_MONTHLY_QUOTA',updated_at=$2 WHERE singleton=1", [new Date(+now + 3600000), now]);
    await tx.query(`UPDATE send_attempts SET status=$3,finished_at=$4,duration_ms=$5,http_status=$6,request_id=$7,accepted_request_id=$8,error_code=$9
      WHERE outbox_id=$1 AND claim_id=$2 AND status='started'`, [row.id, row.claim_id, result.status, now, duration, result.httpStatus, result.requestId || null, result.acceptedRequestId || null, result.code || null]);
    if (row.kind === "processing" || result.status === "failed" || current.attempt_count >= c.sendMaxAttempts + current.manual_retries) {
      await terminalFailure(tx, c, current, result.code || "SEND_RETRY_LIMIT", now);
    } else {
      await tx.query("UPDATE outbox SET state='unknown',next_attempt_at=$2,lease_until=NULL,error_code=$3 WHERE id=$1", [row.id, new Date(+now + Math.max(Math.min(300, 2 ** current.attempt_count), Math.min(3600, result.retryAfterSeconds || 0)) * 1000), result.code || "SEND_OUTCOME_UNKNOWN"]);
    }
  });
}
export async function runSendOnce(db: Database, c: Config, sender: LineSender, onOutcome?: (ok: boolean) => void) {
  const row = await claimDelivery(db, c, new Date());
  if (!row) return false;
  return sendClaimed(db, c, sender, row, onOutcome);
}
export async function tryFreshAnswerSend(db: Database, c: Config, sender: LineSender, answerId: string, refreshQuota=false) {
  const claim = (requireFreshQuota:boolean) => {
    const now=new Date(), claimId=id();
    return db.transaction(tx=>one(tx,`WITH quota AS MATERIALIZED (
      SELECT NOT $7::boolean OR ${quotaFreshSql("$2::timestamptz")} AS fresh
    ), candidate AS (
    SELECT o.id FROM outbox o JOIN line_links l ON l.user_id=o.user_id AND l.line_user_id=o.line_user_id
    JOIN users u ON u.id=o.user_id WHERE o.answer_id=$1 AND o.kind='answer' AND o.state='pending' AND o.attempt_count=0
      AND o.next_attempt_at<=$2 AND o.first_started_at IS NULL AND $5+o.manual_retries>0
      AND u.disabled_at IS NULL AND l.blocked_at IS NULL AND l.revoked_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM delivery_control WHERE blocked_until>$2)
      AND NOT EXISTS(SELECT 1 FROM outbox p WHERE p.line_user_id=o.line_user_id AND
        (p.state='sending' OR (p.state IN ('pending','unknown') AND p.next_attempt_at<=$2
          AND (p.created_at,p.ordinal,p.id)<(o.created_at,o.ordinal,o.id))))
      AND NOT EXISTS(SELECT 1 FROM outbox p WHERE p.answer_id=o.answer_id AND p.ordinal<o.ordinal AND p.state<>'accepted')
    ORDER BY o.ordinal LIMIT 1
  ), claimed AS (
    UPDATE outbox SET state='sending',attempt_count=1,claim_id=$3,lease_until=$4,first_started_at=$2
    WHERE id IN (SELECT id FROM candidate) AND (SELECT fresh FROM quota) RETURNING *
  ), started AS (
    INSERT INTO send_attempts(id,outbox_id,number,claim_id,started_at,status)
    SELECT $6,id,1,$3,$2,'started' FROM claimed
  ) SELECT (SELECT to_jsonb(claimed) FROM claimed) AS unit,
    NOT quota.fresh AND EXISTS(SELECT 1 FROM candidate) AS refresh FROM quota`,
    [answerId,now,claimId,new Date(+now+c.leaseSeconds*1000),c.sendMaxAttempts,id(),requireFreshQuota]));
  };
  let result=await claim(refreshQuota);
  if (result?.refresh) {
    await checkDeliveryQuota(db,c,fetch,new Date(),false);
    result=await claim(false);
  }
  if (!result?.unit) return false;
  return transmit(db,c,sender,result.unit);
}
async function sendClaimed(db: Database, c: Config, sender: LineSender, row: Row, onOutcome?: (ok: boolean) => void) {
  // Check immediately before invoking the network request, including idle revision.
  const valid = await db.transaction(async tx => {
    const current = await one(tx, "SELECT * FROM outbox WHERE id=$1 AND state='sending' AND claim_id=$2", [row.id, row.claim_id]);
    if (!current) return false;
    if (row.kind === "processing" && !(await processingStillValid(tx, row))) {
      await tx.query("UPDATE outbox SET state='cancelled',lease_until=NULL WHERE id=$1", [row.id]);
      await tx.query("UPDATE send_attempts SET status='failed',finished_at=$2,error_code='PROCESSING_NOTICE_EXPIRED' WHERE outbox_id=$1 AND status='started'", [row.id,new Date()]);
      return false;
    }
    if (row.kind === "inactivity" && !(await idleStillValid(tx, row))) {
      await tx.query("UPDATE outbox SET state='cancelled',lease_until=NULL WHERE id=$1", [row.id]);
      await tx.query("UPDATE send_attempts SET status='failed',finished_at=$2,error_code='STALE_IDLE_CONFIRMATION' WHERE outbox_id=$1 AND status='started'", [row.id, new Date()]);
      return false;
    }
    return true;
  });
  if (!valid) return true;
  return transmit(db,c,sender,row,onOutcome);
}
async function transmit(db: Database,c: Config,sender: LineSender,row: Row,onOutcome?: (ok:boolean)=>void) {
  const started = performance.now();
  let result: SendResult;
  try { result = await sender(row.payload, row.retry_key, row.kind === "processing" ? { timeoutMs: 2000 } : undefined); }
  catch { result = { status: "unknown", httpStatus: null, code: "SENDER_EXCEPTION" }; }
  await finishDelivery(db, c, row, result, performance.now() - started, new Date());
  onOutcome?.(result.status === "accepted");
  return true;
}
export async function scheduleInactivity(db: Database, c: Config, now: Date) {
  if (!c.inactivityEnabled) return 0;
  return db.transaction(async tx => {
    const rows = (await tx.query(`SELECT c.*,l.line_user_id FROM conversations c JOIN users u ON u.id=c.user_id
      JOIN line_links l ON l.user_id=c.user_id WHERE c.status='active' AND c.idle_due_at<=$1 AND c.idle_consumed_at IS NULL
      AND u.disabled_at IS NULL AND l.revoked_at IS NULL AND l.blocked_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM questions q WHERE q.conversation_id=c.id AND q.state IN ('queued','running','sending'))
      AND NOT EXISTS(SELECT 1 FROM outbox o WHERE o.conversation_id=c.id AND o.kind='inactivity' AND o.state<>'cancelled')`, [now])).rows;
    for (const conv of rows) {
      const message = textMessage(NOTICE.idle);
      message.quickReply = { items: [postback("相談を終えて評価する", `end:${conv.id}`)] };
      await enqueue(tx, conv.line_user_id, [message], "inactivity", { userId: conv.user_id, conversationId: conv.id, revision: conv.revision });
    }
    return rows.length;
  });
}
export async function resumeSavedAnswer(db: Database, userId: string, questionId: string, c: Config, now: Date) {
  return db.transaction(tx => resumeSavedAnswerIn(tx, userId, questionId, c, now));
}
export async function resumeSavedAnswerIn(tx: Sql, userId: string, questionId: string, c: Config, now: Date) {
    const q = await one(tx, "SELECT * FROM questions WHERE id=$1 AND user_id=$2", [uuid(questionId), userId]);
    if (!q || q.state !== "delivery_failed" || !q.adopted_answer_id) throw new AppError("RESEND_UNAVAILABLE", 409);
    const conv = await owned(tx, userId, q.conversation_id);
    const latest = await one(tx, "SELECT max(sequence)::integer AS n FROM questions WHERE conversation_id=$1", [conv.id]);
    if (latest.n !== q.sequence || conv.status !== "active" || await one(tx, "SELECT id FROM questions WHERE conversation_id=$1 AND state IN ('queued','running','sending')", [conv.id])) throw new AppError("RESEND_AFTER_NEW_TURN_FORBIDDEN", 409);
    const units = (await tx.query("SELECT * FROM outbox WHERE answer_id=$1 AND state<>'accepted' ORDER BY ordinal", [q.adopted_answer_id])).rows;
    for (const unit of units) {
      if (unit.first_started_at && +now - +new Date(unit.first_started_at) >= c.retryWindowSeconds * 1000) throw new AppError("SEND_RETRY_WINDOW_EXPIRED", 409);
    }
    for (const unit of units) await tx.query("UPDATE outbox SET state='pending',manual_retries=manual_retries+1,next_attempt_at=$2,error_code=NULL WHERE id=$1", [unit.id, now]);
    await tx.query("UPDATE questions SET state='sending' WHERE id=$1", [q.id]);
    await tx.query("INSERT INTO audit(id,operation,target_id,at) VALUES($1,'saved_answer_resumed',$2,$3)", [id(), q.id, now]);
    return { resumed: true, code: "accepted" };
}
