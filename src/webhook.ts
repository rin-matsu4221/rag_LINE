import { AppError, experimentOpen, researchSnapshot, sha256, type Config } from "./config";
import type { Database, Row } from "./db";
import { verifyWebhook } from "./auth";
import { id, acceptQuestion, createConversation, endConversation, enqueue, one, retryQuestion } from "./research";
import { NOTICE, liffUrl, postback, PROPERTY_LABELS, propertyMode, propertyPicker, questionExamples, textMessage, uriAction, type LineMessage } from "./messages";
import { resumeSavedAnswerIn } from "./delivery";
import { consentForAction, enrollParticipant, participationMessage } from "./participation";
import type { ReplySender } from "./line-reply";
import { quotaFreshSql } from "./delivery-limits";

export const isQuestionExamplesEvent = (event: Row | null) =>
  event?.type === "message" && event.message?.type === "text" && event.message.text === "質問例";

export const isPropertyControlEvent = (event: Row | null) =>
  (event?.type === "message" && event.message?.type === "text" && event.message.text === "物件を選ぶ") ||
  (event?.type === "postback" && typeof event.postback?.data === "string" &&
    /^property:(?:choose|[0-9a-f-]{36}:(?:kumagawa|takajo|both))$/.test(event.postback.data));

export async function acceptNormalWebhook(db: Database,c: Config,body: Row,received: Date) {
  return (await tryNormalWebhook(db,c,body,received,false)).accepted;
}

export async function tryNormalWebhook(db: Database,c: Config,body: Row,received: Date,requireFreshQuota: boolean) {
  const e = body.events[0], text = e?.message?.text, at = new Date();
  if (body.events.length !== 1 || e.type !== "message" || e.message?.type !== "text" ||
      typeof text !== "string" || !text.trim() || [...text].length > 20000 ||
      ["質問例","新しい相談","相談を終えて評価する","物件を選ぶ"].includes(text) || e.source?.type !== "user" ||
      !/^U[0-9a-f]{32}$/.test(e.source.userId) || !experimentOpen(c,at) || c.processingNoticeEnabled) return {accepted:null,quotaFresh:false};
  const questionId=id();
  const row=await db.transaction(tx=>one(tx,`WITH quota AS MATERIALIZED (
    SELECT NOT $13::boolean OR ${quotaFreshSql("statement_timestamp()")} AS fresh
  ) SELECT fresh,CASE WHEN fresh THEN rag_line.accept_normal_question(
    $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) END AS pending FROM quota`,
    [e.source.userId,e.webhookEventId,e.timestamp,received,at,sha256(e.source.userId),text,
      JSON.stringify(researchSnapshot(c)),c.queueCapacity,c.concurrency,questionId,id(),requireFreshQuota]));
  return {accepted:row?.pending ? {questionId,pending:row.pending as Row[]} : null, quotaFresh:!!row?.fresh};
}

export async function receiveWebhook(db: Database, c: Config, raw: Uint8Array, signature: string | null, receivedAt: Date, onAccepted?: (questionId: string) => void, reply?: ReplySender) {
  return handleSignedWebhook(db, c, parseSignedWebhook(c, raw, signature), receivedAt, onAccepted, reply);
}

export function parseSignedWebhook(c: Config, raw: Uint8Array, signature: string | null) {
  verifyWebhook(raw, signature, c.lineSecret);
  if (raw.byteLength > 1024 * 1024) throw new AppError("BODY_TOO_LARGE", 413);
  let body: Row;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); } catch { throw new AppError("INVALID_BODY"); }
  if (!c.botUserId || body.destination !== c.botUserId || !Array.isArray(body.events) || body.events.length > 100) throw new AppError("WRONG_CHANNEL_OR_BODY");
  for (const event of body.events as Row[]) {
    if (!event || typeof event.webhookEventId !== "string" || !event.webhookEventId || event.webhookEventId.length > 128 || typeof event.type !== "string" || !Number.isFinite(event.timestamp)) throw new AppError("INVALID_EVENT");
  }
  return body;
}

export async function handleSignedWebhook(db: Database, c: Config, body: Row, receivedAt: Date, onAccepted?: (questionId: string) => void, reply?: ReplySender) {
  for (const event of body.events as Row[]) {
    let acceptedId: string | undefined;
    const direct = await db.transaction(async (tx): Promise<{ token: string; notice: LineMessage; lineId: string; userId: string } | undefined> => {
    const handledAt = new Date();
    const previous = await one(tx, "SELECT id FROM webhook_events WHERE id=$1", [event.webhookEventId]);
    if (previous) { await tx.query("UPDATE webhook_events SET duplicates=duplicates+1 WHERE id=$1", [event.webhookEventId]); return; }
    const lineId = event.source?.type === "user" && /^U[0-9a-f]{32}$/.test(event.source?.userId) ? event.source.userId as string : null;
    await tx.query("INSERT INTO webhook_events(id,received_at,event_ms,kind,line_subject_hash,outcome) VALUES($1,$2,$3,$4,$5,'ignored')", [event.webhookEventId, receivedAt, event.timestamp, event.type, lineId ? sha256(lineId) : null]);
    if (!lineId) return; // No group/room research conversations.
    const link = await one(tx, "SELECT l.*,u.disabled_at FROM line_links l JOIN users u ON u.id=l.user_id WHERE line_user_id=$1", [lineId]);
    const latest = !link ? await one(tx, "SELECT max(event_ms) AS ms FROM webhook_events WHERE line_subject_hash=$1 AND id<>$2", [sha256(lineId), event.webhookEventId]) : null;
    let outcome = "ignored", qid: string | undefined;
    if ((link && event.timestamp < link.last_event_ms) || (latest?.ms != null && event.timestamp < latest.ms)) outcome = "stale_event";
    else if (event.type === "unfollow") {
      if (link) await tx.query("UPDATE line_links SET blocked_at=$2,last_event_ms=$3 WHERE line_user_id=$1", [lineId, receivedAt, event.timestamp]);
      await tx.query("UPDATE outbox SET state='cancelled' WHERE line_user_id=$1 AND kind='registration' AND state IN ('pending','unknown')", [lineId]);
      outcome = "blocked";
    } else {
      if (link) await tx.query("UPDATE line_links SET last_event_ms=$2 WHERE line_user_id=$1", [lineId, event.timestamp]);
      if (event.type === "follow" && link && !link.revoked_at && !link.disabled_at) await tx.query("UPDATE line_links SET blocked_at=NULL WHERE line_user_id=$1", [lineId]);
      if (!["message", "postback", "follow"].includes(event.type)) return;
      const authorized = link && !link.revoked_at && !link.disabled_at && (!link.blocked_at || event.type === "follow");
      const entryCommand = event.type === "postback" ? event.postback?.data : null;
      const consent = consentForAction(entryCommand);
      if (c.entryMode === "open" && (!authorized || (typeof entryCommand === "string" && entryCommand.startsWith("participation:")))) {
        if (link && !authorized) {
          await enqueue(tx, lineId, [textMessage("現在この参加者登録は利用できません。研究担当者へお問い合わせください。")], "registration");
          outcome = "participant_unavailable";
        } else if (consent) {
          const enrollment = await enrollParticipant(tx, lineId, c, event.webhookEventId, event.timestamp, handledAt, consent);
          const active = await one(tx, "SELECT id,property_mode FROM conversations WHERE user_id=$1 AND status='active'", [enrollment.userId]);
          const result = enrollment.firstConsent ? await createConversation(tx, enrollment.userId, c, handledAt) : { code: active ? "active" : "registered" };
          const notice = textMessage(result.code === "closed" ? "参加者登録が完了しました。現在は相談の受付時間外です。受付開始後に「新しい相談」を選んでください。" :
            result.code === "registered" ? "参加者登録は完了しています。「新しい相談」から始められます。" : result.code === "start" ? "参加者登録が完了しました。相談する物件を選んでください。" : NOTICE[result.code as keyof typeof NOTICE] || NOTICE.active);
          const conversationId = active?.id || ("conversationId" in result ? result.conversationId : null);
          notice.quickReply = { items: conversationId ? [postback("相談を終えて評価する", `end:${conversationId}`)] : [postback("新しい相談", "new")] };
          await enqueue(tx, lineId, conversationId && result.code === "start" ? [notice, propertyPicker(conversationId)] : [notice], "notice", { userId: enrollment.userId });
          outcome = result.code;
        } else if (entryCommand === "participation:decline") {
          await tx.query("UPDATE outbox SET state='cancelled' WHERE line_user_id=$1 AND kind='registration' AND state IN ('pending','unknown')", [lineId]);
          await enqueue(tx, lineId, [textMessage("相談は開始しません。参加したくなった場合は、このトークにメッセージを送ってください。登録解除のご希望は研究担当者へお知らせください。")], "registration");
          outcome = "participation_declined";
        } else {
          // Pre-consent questions are neither stored nor submitted to the RAG service.
          await tx.query("UPDATE outbox SET state='cancelled' WHERE line_user_id=$1 AND kind='registration' AND state IN ('pending','unknown')", [lineId]);
          await enqueue(tx, lineId, [participationMessage()], "registration");
          outcome = "consent_required";
        }
      } else if (!authorized) {
        const message = textMessage(NOTICE.unlinked);
        message.quickReply = { items: [uriAction("参加者連携", liffUrl(c.liffId, { view: "link" }))] };
        await enqueue(tx, lineId, [message], "registration"); outcome = "link_required";
      } else {
        const userId = link.user_id;
        const active = await one(tx, "SELECT id,property_mode FROM conversations WHERE user_id=$1 AND status='active'", [userId]);
        const text = event.type === "message" && event.message?.type === "text" ? event.message.text as string : "";
        const command = event.type === "postback" ? event.postback?.data : text === "新しい相談" ? "new" : text === "相談を終えて評価する" ? `end:${active?.id || ""}` : null;
        let result: Row;
        if (text === "物件を選ぶ" || command === "property:choose") {
          if (active) result = { code: "choose_property", message: propertyPicker(active.id) };
          else {
            result = await createConversation(tx, userId, c, handledAt);
            if (result.conversationId) result.message = propertyPicker(result.conversationId);
          }
        } else if (typeof command === "string" && command.startsWith("property:")) {
          const [, conversationId, value] = command.split(":");
          const mode = propertyMode(value);
          if (!mode || !active || active.id !== conversationId) {
            result = active ? { code: "choose_property", message: propertyPicker(active.id) } : { code: "missing" };
          } else {
            await tx.query(`UPDATE conversations SET property_mode=$2,property_segment=property_segment+1,
              revision=revision+1,idle_due_at=NULL WHERE id=$1 AND property_mode IS DISTINCT FROM $2`, [active.id, mode]);
            result = { code: "property_selected", message: textMessage(`${PROPERTY_LABELS[mode]}について回答します。質問を送ってください。`) };
          }
        } else if (text === "質問例") result = active
          ? { code: "question_examples", message: active.property_mode ? questionExamples(propertyMode(active.property_mode)) : propertyPicker(active.id) }
          : { code: "missing" };
        else if (command === "new") {
          result = await createConversation(tx, userId, c, handledAt);
          const cid = result.conversationId || (active && !active.property_mode ? active.id : undefined);
          if (cid) result.message = propertyPicker(cid);
        }
        else if (typeof command === "string" && /^(end|retry|resend):/.test(command)) {
          const [kind, target] = command.split(":");
          if (!target || !/^[0-9a-f-]{36}$/i.test(target)) result = { code: "missing" };
          else {
            try {
              result = kind === "end" ? await endConversation(tx, userId, target, c, handledAt) : kind === "retry" ?
                await retryQuestion(tx, userId, target, c, handledAt) : await resumeSavedAnswerIn(tx, userId, target, c, handledAt);
            } catch (e) {
              if (e instanceof AppError && e.status === 404) result = { code: "missing" };
              else if (e instanceof AppError && e.status === 409) result = { code: "recovery_unavailable" };
              else throw e;
            }
          }
        } else if (event.type === "message" && event.message?.type === "text") {
          result = !active ? { code: "missing" } : active.property_mode ? await acceptQuestion(tx, userId, active.id, text, c, handledAt) : { code: "choose_property", message: propertyPicker(active.id) };
        } else result = { code: "help" };
        outcome = result.code; qid = result.questionId;
        if (result.code === "accepted" && qid) {
          acceptedId = qid;
          await tx.query("UPDATE outbox SET state='cancelled' WHERE question_id=$1 AND kind='processing' AND state IN ('pending','unknown')", [qid]);
          if (c.processingNoticeEnabled) await enqueue(tx, lineId, [textMessage(NOTICE.processing)], "processing", { userId, conversationId: result.conversationId || active?.id, questionId: qid });
        }
        if (result.code !== "accepted") {
          const notice = result.message || textMessage((NOTICE as Record<string, string>)[result.code] ||
            (result.code === "settings_changed" ? "研究設定が変更されています。担当者にご連絡ください。" :
              result.code === "recovery_unavailable" ? "この回答の自動再送期限が過ぎたか、次の質問・相談が始まっています。出典・履歴のリンクで保存済み回答を確認できます。復旧が必要な場合は研究担当者へご連絡ください。" :
                "「新しい相談」から相談を始められます。質問の再試行や送信復旧は元の回答にある操作をご利用ください。"));
          const currentConversationId = result.conversationId || active?.id;
          if (!notice.quickReply) notice.quickReply = { items: currentConversationId ?
            [postback("相談を終えて評価する", `end:${currentConversationId}`)] : [postback("新しい相談", "new")] };
          if (reply && (isQuestionExamplesEvent(event) || isPropertyControlEvent(event)) && typeof event.replyToken === "string" && event.replyToken.length > 0) {
            await tx.query("UPDATE webhook_events SET outcome=$2 WHERE id=$1", [event.webhookEventId, outcome]);
            return { token: event.replyToken, notice, lineId, userId };
          }
          await enqueue(tx, lineId, [notice], result.code === "ended" ? "evaluation_request" : "notice", { userId, conversationId: result.code === "ended" ? command.split(":")[1] : undefined });
        }
      }
    }
    await tx.query("UPDATE webhook_events SET outcome=$2,question_id=$3 WHERE id=$1", [event.webhookEventId, outcome, qid || null]);
    });
    if (direct && reply) {
      const outcome = await reply(direct.token, direct.notice);
      if (outcome === "rejected") {
        await db.transaction(tx => enqueue(tx, direct.lineId, [direct.notice], "notice", { userId: direct.userId }));
      } else if (outcome === "unknown") {
        // A network failure may hide a successful reply. Avoid a duplicate push.
        console.warn("LINE_DIRECT_REPLY_OUTCOME_UNKNOWN");
      }
    }
    if (acceptedId) onAccepted?.(acceptedId);
  }
  return { ok: true };
}
