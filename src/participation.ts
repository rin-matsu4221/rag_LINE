import { randomBytes } from "node:crypto";
import { AppError, sha256, type Config } from "./config";
import type { Sql } from "./db";
import { id, one } from "./research";
import { postback, textMessage } from "./messages";

const originalConsent = [
  "住まい相談Botの開発テストへようこそ。正式な研究実験はまだ開始していません。",
  "回答はAIが生成するため、誤りを含む場合があります。",
  "同意後の質問・回答・アンケート・操作時刻と、LINEアカウントを区別する識別子を、動作確認と改善のために保存します。氏名・住所などの個人情報は入力しないでください。",
  "参加は任意です。途中で利用をやめられます。登録の解除や保存データについては、このテストを案内した研究担当者にお問い合わせください。",
  "上記に同意する場合は「同意して相談を始める」を押してください。",
];
export const CONSENT_VERSION = "development-test-v2";
export const CONSENT_TEXT = [
  "住まい相談Botの開発テストへようこそ。",
  "相談で回答を受け取ると、質問1件につき1ポイント貯まります。相談終了後のアンケートに回答すると、1相談につき5ポイント貯まります。ポイントは店頭で特典と交換することができます（詳しくは担当者からお聞きください）。",
  ...originalConsent.slice(1),
].join("\n");
const consentByAction = new Map([
  ["participation:agree:development-test-v1", { version: "development-test-v1", text: originalConsent.join("\n\n") }],
  [`participation:agree:${CONSENT_VERSION}`, { version: CONSENT_VERSION, text: CONSENT_TEXT }],
]);
export function consentForAction(action: unknown) {
  return typeof action === "string" ? consentByAction.get(action) : undefined;
}
export const CONSENT_ACTION = `participation:agree:${CONSENT_VERSION}`;

export function participationMessage() {
  const message = textMessage(CONSENT_TEXT);
  message.quickReply = { items: [postback("同意して相談を始める", CONSENT_ACTION), postback("今回は参加しない", "participation:decline")] };
  return message;
}

/** Called only within the webhook transaction, after signature and event-order checks. */
export async function enrollParticipant(tx: Sql, lineId: string, c: Config, eventId: string, eventMs: number, now: Date, explanation: { version: string; text: string }) {
  if (c.entryMode !== "open" || c.mode !== "development") throw new AppError("OPEN_ENTRY_UNAVAILABLE", 403);
  const existing = await one(tx, "SELECT l.*,u.disabled_at FROM line_links l JOIN users u ON u.id=l.user_id WHERE line_user_id=$1", [lineId]);
  if (existing && (existing.revoked_at || existing.disabled_at || existing.blocked_at)) throw new AppError("PARTICIPANT_UNAVAILABLE", 403);
  let userId = existing?.user_id as string | undefined;
  if (!userId) {
    userId = id();
    await tx.query("INSERT INTO users(id,participant_code) VALUES($1,$2)", [userId, `P_${randomBytes(12).toString("hex").toUpperCase()}`]);
    await tx.query("INSERT INTO line_links(line_user_id,user_id,linked_at,last_event_ms) VALUES($1,$2,$3,$4)", [lineId, userId, now, eventMs]);
  }
  const priorConsent = existing && await one(tx, "SELECT 1 FROM participant_consents WHERE user_id=$1 LIMIT 1", [userId]);
  const consent = await tx.query(`INSERT INTO participant_consents(user_id,version,text_hash,explanation,consented_at,event_id)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,version) DO NOTHING RETURNING user_id`, [userId, explanation.version, sha256(explanation.text), explanation.text, now, eventId]);
  await tx.query("UPDATE outbox SET state='cancelled' WHERE line_user_id=$1 AND kind='registration' AND state IN ('pending','unknown')", [lineId]);
  return { userId, firstConsent: !priorConsent && consent.rows.length > 0 };
}
