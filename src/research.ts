import { randomInt, randomUUID } from "node:crypto";
import { modelDefinition, researchSpec } from "@research/contracts";
import { AppError, experimentOpen, researchSnapshot, sha256, type Config } from "./config";
import type { Database, Row, Sql } from "./db";
import { NOTICE, liffUrl, postback, textMessage, uriAction, type LineMessage } from "./messages";
import { evaluationFields } from "./survey";
export { evaluationFields } from "./survey";

export const id = randomUUID;
export function uuid(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new AppError("NOT_FOUND", 404);
  return value;
}
export const one = async (tx: Sql, sql: string, args: unknown[] = []) => (await tx.query(sql, args)).rows[0];
export async function activeUser(tx: Sql, userId: string) {
  const u = await one(tx, "SELECT u.*,l.line_user_id FROM users u JOIN line_links l ON l.user_id=u.id WHERE u.id=$1 AND u.disabled_at IS NULL AND l.revoked_at IS NULL AND l.blocked_at IS NULL", [userId]);
  if (!u) throw new AppError("UNAUTHENTICATED", 401);
  return u;
}
export async function owned(tx: Sql, userId: string, conversationId: string) {
  await activeUser(tx, userId);
  const c = await one(tx, "SELECT * FROM conversations WHERE id=$1 AND user_id=$2", [uuid(conversationId), userId]);
  if (!c) throw new AppError("NOT_FOUND", 404);
  return c;
}
export async function enqueue(tx: Sql, lineUserId: string, messages: LineMessage[], kind: string, extra: { userId?: string; conversationId?: string; questionId?: string; answerId?: string; ordinal?: number; revision?: number } = {}) {
  const outboxId = id();
  await tx.query(`INSERT INTO outbox(id,line_user_id,user_id,conversation_id,question_id,answer_id,kind,ordinal,payload,retry_key,revision)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [outboxId, lineUserId, extra.userId || null, extra.conversationId || null, extra.questionId || null, extra.answerId || null, kind,
      extra.ordinal || 0, JSON.stringify({ to: lineUserId, messages }), id(), extra.revision ?? null]);
  return outboxId;
}
const busy = async (tx: Sql, cid: string) => !!(await one(tx, "SELECT id FROM questions WHERE conversation_id=$1 AND state IN ('queued','running','sending') LIMIT 1", [cid]));

// Do not acknowledge work whose queue lifetime cannot even start during recovery.
export async function admission(tx: Sql, c: Config, now: Date): Promise<{ code: string; message: LineMessage } | null> {
  const state = await one(tx, `SELECT (SELECT CASE WHEN count(guard_until)=count(*) THEN min(guard_until) END FROM gate WHERE singleton<=$2) AS guard_until,d.blocked_until,
    EXISTS(SELECT 1 FROM jobs WHERE state='running' AND lease_until>$1) AS running,
    (SELECT count(*)::integer FROM jobs WHERE state='queued') AS pending
    FROM gate g CROSS JOIN delivery_control d WHERE g.singleton=1 AND d.singleton=1`, [now,c.concurrency]);
  if (!state.running && state.guard_until && +new Date(state.guard_until) > +now) {
    const seconds = Math.max(1, Math.ceil((+new Date(state.guard_until) - +now) / 1000));
    return { code: "recovering", message: textMessage(`前の処理の停止を確認しています。約${seconds}秒後に、元の「生成を再試行」または質問の送信をお試しください。`) };
  }
  if (state.pending >= c.queueCapacity) return { code: "overloaded", message: textMessage("現在相談が混み合っています。この質問はまだ受け付けていません。少し時間をおいて、もう一度送信してください。") };
  if (state.blocked_until && +new Date(state.blocked_until) > +now) return { code: "delivery_unavailable", message: textMessage("現在LINEへの回答送信を一時停止しています。時間をおいてもう一度お試しください。") };
  return null;
}

export async function createConversation(tx: Sql, userId: string, c: Config, now: Date) {
  await activeUser(tx, userId);
  const existing = await one(tx, "SELECT id FROM conversations WHERE user_id=$1 AND status='active'", [userId]);
  if (existing) return { code: await busy(tx, existing.id) ? "busy" : "active" };
  if (!experimentOpen(c, now)) return { code: "closed" };
  const counts = (await tx.query("SELECT embedding_model,count(*)::integer AS count FROM conversations WHERE snapshot->>'collectionMode'=$1 GROUP BY embedding_model", [c.mode])).rows;
  const minimum = Math.min(...researchSpec.models.map(m => counts.find(v => v.embedding_model === m.id)?.count || 0));
  const candidates = researchSpec.models.filter(m => (counts.find(v => v.embedding_model === m.id)?.count || 0) === minimum);
  const model = candidates[randomInt(candidates.length)];
  const cid = id();
  await tx.query("INSERT INTO conversations(id,user_id,embedding_model,snapshot,started_at) VALUES($1,$2,$3,$4,$5)", [cid, userId, model.id, JSON.stringify(researchSnapshot(c)), now]);
  return { code: "start", conversationId: cid };
}
export async function endConversation(tx: Sql, userId: string, cid: string, c: Config, now: Date) {
  const conversation = await owned(tx, userId, cid);
  if (await busy(tx, cid)) return { code: "busy" };
  if (conversation.status === "active") {
    await tx.query("UPDATE conversations SET status='ended',ended_at=$2,idle_due_at=NULL,revision=revision+1 WHERE id=$1", [cid, now]);
    await tx.query("UPDATE outbox SET state='cancelled' WHERE conversation_id=$1 AND kind='inactivity' AND state IN ('pending','unknown')", [cid]);
  }
  const evaluated = await one(tx, "SELECT 1 FROM evaluations WHERE conversation_id=$1 LIMIT 1", [cid]);
  const message = textMessage(evaluated ? NOTICE.ended : `${NOTICE.ended}\nアンケートに回答すると5ポイント獲得できます（回答は任意です）。`);
  message.quickReply = { items: [uriAction("アンケートを開く", liffUrl(c.liffId, { conversation: cid })), postback("新しい相談", "new")] };
  return { code: "ended", message };
}
export async function acceptQuestion(tx: Sql, userId: string, cid: string, content: string, c: Config, now: Date) {
  const conversation = await one(tx, `SELECT c.*, EXISTS (
      SELECT 1 FROM questions q WHERE q.conversation_id=c.id AND q.state IN ('queued','running','sending')
    ) AS busy FROM conversations c JOIN users u ON u.id=c.user_id JOIN line_links l ON l.user_id=u.id
    WHERE c.id=$1 AND c.user_id=$2 AND u.disabled_at IS NULL AND l.revoked_at IS NULL AND l.blocked_at IS NULL`,
    [uuid(cid), userId]);
  if (!conversation) {
    // Preserve the original error for callers outside the normal linked LINE path.
    await owned(tx, userId, cid);
    throw new AppError("NOT_FOUND", 404);
  }
  if (conversation.busy) return { code: "busy" };
  if (conversation.status !== "active") return { code: "missing" };
  if (!experimentOpen(c, now)) return { code: "closed" };
  if (!content.trim() || [...content].length > 20000) return { code: "invalid" };
  // jsonb canonicalizes object key order; compare values semantically.
  const settingsChanged = !compatibleSnapshot(conversation.snapshot, c);
  // Only a new question in a development conversation may start a new corpus session.
  const startNewCorpus = c.mode === "development" && conversation.snapshot?.collectionMode === "development" &&
    typeof conversation.snapshot.corpusBinding === "string" && conversation.snapshot.corpusBinding !== c.corpusBinding;
  if (settingsChanged && !startNewCorpus) return { code: "settings_changed" };
  const unavailable = await admission(tx, c, now); if (unavailable) return unavailable;
  if (startNewCorpus) {
    const ended = await endConversation(tx, userId, cid, c, now);
    if (ended.code !== "ended") return { code: ended.code };
    const opened = await createConversation(tx, userId, c, now);
    if (!opened.conversationId) throw new AppError("CORPUS_CONVERSATION_START_FAILED", 503);
    await tx.query("INSERT INTO audit(id,operation,target_id,at) VALUES($1,'corpus_conversation_closed',$2,$3)", [id(), cid, now]);
    cid = opened.conversationId;
    if (conversation.property_mode) {
      await tx.query("UPDATE conversations SET property_mode=$2,property_segment=1 WHERE id=$1", [cid, conversation.property_mode]);
    }
  }
  const qid = id(), jobId = id();
  await tx.query(`WITH accepted AS (
    INSERT INTO questions(id,conversation_id,user_id,sequence,content,accepted_at,state)
    SELECT $1,$2,$3,coalesce(max(sequence),0)+1,$4,$5,'queued' FROM questions WHERE conversation_id=$2
    RETURNING id
  ), queued AS (
    INSERT INTO jobs(id,question_id,queued_at,state,attempt_no)
    SELECT $6,id,$5,'queued',1 FROM accepted
  ), revised AS (
    UPDATE conversations SET revision=revision+1,idle_due_at=NULL WHERE id=$2
  ) UPDATE outbox SET state='cancelled'
    WHERE conversation_id=$2 AND kind='inactivity' AND state IN ('pending','unknown')`,
    [qid, cid, userId, content, now, jobId]);
  return { code: "accepted", questionId: qid, conversationId: cid };
}
// Existing development sessions retain their original snapshot; attempts record the effective limit.
function compatibleSnapshot(snapshot: Row, c: Config) {
  const expected = researchSnapshot(c);
  const previous = c.mode === "development" && snapshot.concurrency === 1 && c.concurrency === 2
    ? { ...snapshot, concurrency: 2 } : snapshot;
  return stable(previous) === stable(expected);
}
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable((value as Row)[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
export async function retryQuestion(tx: Sql, userId: string, qid: string, c: Config, now: Date) {
  const q = await one(tx, "SELECT * FROM questions WHERE id=$1 AND user_id=$2", [uuid(qid), userId]);
  if (!q) throw new AppError("NOT_FOUND", 404);
  const conv = await owned(tx, userId, q.conversation_id);
  if (conv.status !== "active" || await busy(tx, conv.id)) return { code: "busy" };
  if (!experimentOpen(c, now)) return { code: "closed" };
  if (!compatibleSnapshot(conv.snapshot, c)) return { code: "settings_changed" };
  const last = await one(tx, "SELECT max(sequence)::integer AS n FROM questions WHERE conversation_id=$1", [conv.id]);
  if (last.n !== q.sequence || !["interrupted", "failed"].includes(q.state) || q.adopted_answer_id) return { code: "retry_unavailable" };
  const unavailable = await admission(tx, c, now); if (unavailable) {
    if (unavailable.message.type === "text") unavailable.message.quickReply = { items: [postback("生成を再試行", `retry:${qid}`), postback("相談を終えて評価する", `end:${conv.id}`)] };
    return unavailable;
  }
  const previous = await one(tx, "SELECT max(attempt_no)::integer AS n FROM jobs WHERE question_id=$1", [qid]);
  await tx.query("INSERT INTO jobs(id,question_id,queued_at,state,attempt_no) VALUES($1,$2,$3,'queued',$4)", [id(), qid, now, previous.n + 1]);
  await tx.query("UPDATE questions SET state='queued',loading_claim_until=NULL,loading_accepted_at=NULL WHERE id=$1", [qid]);
  await tx.query("UPDATE conversations SET revision=revision+1,idle_due_at=NULL WHERE id=$1", [conv.id]);
  return { code: "accepted", questionId: qid };
}
export async function saveEvaluation(db: Database, userId: string, cid: string, input: Row, now: Date) {
  const submission = uuid(input.submission_id);
  const values = Object.fromEntries(evaluationFields.map(([key]) => {
    if (!Number.isInteger(input[key]) || input[key] < 1 || input[key] > 5) throw new AppError("INVALID_EVALUATION");
    return [key, input[key]];
  }));
  if (input.comment != null && (typeof input.comment !== "string" || input.comment.length > 4000)) throw new AppError("INVALID_COMMENT");
  const comment = input.comment ?? null, hash = sha256(stable({ ...values, comment }));
  return db.transaction(async tx => {
    const conv = await owned(tx, userId, cid);
    if (conv.status !== "ended") throw new AppError("CONVERSATION_NOT_ENDED", 409);
    const duplicate = await one(tx, "SELECT version,payload_hash FROM evaluations WHERE conversation_id=$1 AND submission_id=$2", [cid, submission]);
    if (duplicate) {
      if (duplicate.payload_hash !== hash) throw new AppError("IDEMPOTENCY_CONFLICT", 409);
      return { version: duplicate.version, pointsAwarded: 0 };
    }
    const last = await one(tx, "SELECT coalesce(max(version),0)::integer AS n FROM evaluations WHERE conversation_id=$1", [cid]);
    await tx.query(`INSERT INTO evaluations(conversation_id,version,submission_id,payload_hash,resolution,accuracy_completeness,usefulness,evidence,perceived_speed,comment,evaluated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [cid, last.n + 1, submission, hash, ...evaluationFields.map(([key]) => values[key]), comment, now]);
    return { version: last.n + 1, pointsAwarded: last.n === 0 ? 5 : 0 };
  });
}
export async function history(tx: Sql, cid: string, beforeSequence = 2147483647, propertySegment?: number) {
  const rows = (await tx.query(`SELECT q.content AS query,a.content AS answer FROM questions q
    JOIN answers a ON a.id=q.adopted_answer_id JOIN attempts t ON t.id=q.adopted_attempt_id
    WHERE q.conversation_id=$1 AND q.sequence<$2 AND q.state='delivered' AND t.status='completed' AND ($3::integer IS NULL OR q.property_segment=$3)
    ORDER BY q.sequence DESC LIMIT 5`, [cid, beforeSequence, propertySegment ?? null])).rows.reverse();
  return rows.flatMap(r => [{ role: "user" as const, content: r.query }, { role: "assistant" as const, content: r.answer }]);
}
