// Explicitly authorized diagnostic push; never creates experiment conversations.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { configuration, database } from "../src/runtime";
import { lineSender } from "../src/delivery";

const participant = "afbbe58f-fb66-4fcd-8328-1e7292952bad";
const output = "data/corpus/web-20261120-v2/line-trial.json";
const digest = "af2c756e126ea6c27fd61de80cfc85f4b1b85c5b4bc9cb4d1b321866766eeb47";
const imageBase = `https://rag-line-rin-2026.vercel.app/corpus-assets/web-20261120-v2/${digest}`;
const messages = [
  { type: "text", text: "画像表示の試験です。ビ・ウェル久万川Aタイプの間取り図です。" },
  { type: "image", originalContentUrl: `${imageBase}.jpg`, previewImageUrl: `${imageBase}-preview.jpg` },
];
let db;
try {
  const c = configuration();
  db = await database();
  const rows = (await db.query(`SELECT u.id,u.disabled_at,l.line_user_id,l.revoked_at,l.blocked_at
    FROM users u LEFT JOIN line_links l ON l.user_id=u.id
    WHERE u.id::text=$1 OR u.participant_code=$1`, [participant])).rows;
  if (rows.length !== 1 || rows[0].disabled_at || rows[0].revoked_at || rows[0].blocked_at || !rows[0].line_user_id) {
    console.log(JSON.stringify({ participantMatched: rows.length, eligible: false, sent: false }));
    throw Error("TRIAL_RECIPIENT_NOT_UNIQUELY_ACTIVE");
  }
  const row = rows[0];
  const recipientSha256 = createHash("sha256").update(row.line_user_id).digest("hex");
  if (!process.argv.includes("--send")) {
    console.log(JSON.stringify({ participantMatched: 1, eligible: true, recipientSha256, sent: false }));
  } else {
    const control = (await db.query("SELECT blocked_until FROM delivery_control WHERE singleton=1")).rows[0];
    if (control?.blocked_until && +new Date(control.blocked_until) > Date.now()) throw Error("LINE_DELIVERY_CURRENTLY_BLOCKED");
    const verified = JSON.parse(readFileSync("data/corpus/web-20261120-v2/http-public-verification.json", "utf8"));
    if (!verified.passed || !JSON.stringify(verified).includes("rag-line-rin-2026.vercel.app")) throw Error("PUBLIC_IMAGE_NOT_VERIFIED");
    const previous = existsSync(output) ? JSON.parse(readFileSync(output, "utf8")) : undefined;
    const payloadSha256 = createHash("sha256").update(JSON.stringify({ recipientSha256, messages })).digest("hex");
    if (previous && (previous.recipientSha256 !== recipientSha256 || previous.payloadSha256 !== payloadSha256)) throw Error("TRIAL_PAYLOAD_CHANGED");
    if (previous?.result?.status === "accepted") {
      console.log(JSON.stringify({ alreadyAccepted: true, result: previous.result, sentAgain: false }));
    } else {
      if (previous?.result?.status === "failed") throw Error("TRIAL_PREVIOUSLY_FAILED_REVIEW_REQUIRED");
      if (previous && Date.now() - Date.parse(previous.startedAt) > 23 * 3600_000) throw Error("TRIAL_RETRY_WINDOW_EXPIRED");
      const record = previous || { startedAt: new Date().toISOString(), recipientSha256, participantId: row.id,
        retryKey: randomUUID(), payloadSha256, messages, researchRowsCreated: false, physicalDeviceConfirmed: false };
      writeFileSync(output, JSON.stringify(record, null, 2));
      const result = await lineSender(c)({ to: row.line_user_id, messages }, record.retryKey);
      writeFileSync(output, JSON.stringify({ ...record, checkedAt: new Date().toISOString(), result }, null, 2));
      console.log(JSON.stringify({ participantMatched: 1, result, messages: messages.length, physicalDeviceConfirmed: false }));
      if (result.status !== "accepted") process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "LINE_TRIAL_FAILED");
  process.exitCode = 1;
} finally { await db?.close(); }
