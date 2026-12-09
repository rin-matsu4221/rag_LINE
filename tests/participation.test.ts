import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { TestDatabase } from "./database";
import { parseConfig, sha256, type Config } from "../src/config";
import { receiveWebhook } from "../src/webhook";
import { CONSENT_ACTION, CONSENT_TEXT, CONSENT_VERSION } from "../src/participation";
import { issueInvitation, linkParticipant, linkedActor, revokeParticipant } from "../src/auth";
import { handleLiff } from "../src/http";
import { endConversation, one } from "../src/research";

const line = (n: number) => `U${n.toString(16).padStart(32, "0")}`;
const config = () => parseConfig({ PARTICIPANT_ENTRY_MODE: "open", APP_MODE: "development", EXPERIMENT_TIME_RESTRICTION_ENABLED: "false", LINE_CHANNEL_SECRET: "test-secret", LINE_BOT_USER_ID: line(999), LINE_LOGIN_CHANNEL_ID: "123", PUBLIC_ORIGIN: "https://line.example" });

test("code-free development enrollment preserves consent and access boundaries", async t => {
  const db = await TestDatabase.create(), c = config();
  let sequence = 0;
  const base = Date.now();
  async function send(n: number, kind: string, data = "", options: { timestamp?: number; eventId?: string; config?: Config; reply?: import("../src/line-reply").ReplySender } = {}) {
    const event = { webhookEventId: options.eventId || `entry-${++sequence}`, timestamp: options.timestamp ?? base + sequence,
      type: kind, source: { type: "user", userId: line(n) }, replyToken: "test-reply",
      ...(kind === "postback" ? { postback: { data } } : kind === "message" ? { message: { type: "text", text: data } } : {}) };
    const setting = options.config || c, raw = Buffer.from(JSON.stringify({ destination: setting.botUserId, events: [event] }));
    await receiveWebhook(db, setting, raw, createHmac("sha256", setting.lineSecret).update(raw).digest("base64"), new Date(), undefined, options.reply);
    return event;
  }
  const total = async (table: string) => Number((await one(db, `SELECT count(*)::integer AS n FROM ${table}`)).n);
  try {
    await t.test("a message before consent presents explanation without saving the question", async () => {
      await send(1, "follow");
      await send(1, "message", "PRIVATE_PRECONSENT_QUESTION");
      assert.equal(await total("users"), 0);
      assert.equal(await total("questions"), 0);
      assert.equal(await total("jobs"), 0);
      const rows = (await db.query("SELECT payload FROM outbox WHERE state='pending'")).rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].payload.messages[0].text, CONSENT_TEXT);
      assert.ok(!JSON.stringify((await db.query("SELECT * FROM webhook_events")).rows).includes("PRIVATE_PRECONSENT_QUESTION"));
    });
    await t.test("one tap registers, records the actual explanation and starts exactly one conversation", async () => {
      const first = await send(1, "postback", CONSENT_ACTION);
      const uid = await linkedActor(db, line(1));
      const consent = await one(db, "SELECT * FROM participant_consents WHERE user_id=$1", [uid]);
      assert.equal(consent.version, CONSENT_VERSION); assert.equal(consent.text_hash, sha256(CONSENT_TEXT));
      assert.equal(consent.explanation, CONSENT_TEXT); assert.equal(consent.event_id, first.webhookEventId);
      assert.match((await one(db, "SELECT participant_code FROM users WHERE id=$1", [uid])).participant_code, /^P_[A-F0-9]{24}$/);
      await send(1, "postback", CONSENT_ACTION, { eventId: first.webhookEventId, timestamp: first.timestamp });
      await send(1, "postback", CONSENT_ACTION);
      assert.equal(await total("users"), 1); assert.equal(await total("participant_consents"), 1); assert.equal(await total("conversations"), 1);
      const active = await one(db, "SELECT * FROM conversations WHERE user_id=$1", [uid]);
      assert.equal(active.snapshot.collectionMode, "development");
      const queuedBeforePicker = await total("outbox");
      let pickerReplied = false;
      await send(1, "message", "物件を選ぶ", { reply: async (token, message) => {
        assert.equal(token, "test-reply");
        assert.equal(message.type, "template");
        if (message.type === "template") assert.equal(message.template.actions.length, 3);
        pickerReplied = true;
        return "accepted";
      } });
      assert.ok(pickerReplied);
      assert.equal(await total("outbox"), queuedBeforePicker);
      await send(1, "message", "設備を教えて");
      assert.equal(await total("questions"), 0);
      await send(1, "postback", `property:${active.id}:kumagawa`);
      await send(1, "message", "設備を教えて");
      await send(1, "postback", `property:${active.id}:takajo`);
      const scoped = await one(db, "SELECT property_mode,property_segment FROM questions");
      assert.deepEqual(scoped, { property_mode: "kumagawa", property_segment: 1 });
      assert.equal((await one(db, "SELECT property_mode FROM conversations WHERE id=$1", [active.id])).property_mode, "takajo");
      assert.equal(await total("questions"), 1); assert.equal(await total("jobs"), 1);
    });
    await t.test("declining or an unknown agreement never registers", async () => {
      await send(2, "postback", "participation:decline");
      await send(2, "postback", "participation:agree:old-version");
      assert.equal(await total("users"), 1);
      assert.equal((await one(db, "SELECT outcome FROM webhook_events ORDER BY event_ms DESC LIMIT 1")).outcome, "consent_required");
    });
    await t.test("closed intake permits registration but defers model allocation; repeat agreement cannot create a later conversation", async () => {
      await send(3, "postback", CONSENT_ACTION, { config: { ...c, restriction: true, windows: [] } });
      const uid = await linkedActor(db, line(3));
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM conversations WHERE user_id=$1", [uid])).n, 0);
      await send(3, "postback", CONSENT_ACTION);
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM conversations WHERE user_id=$1", [uid])).n, 0);
      await send(3, "postback", "new");
      const conversation = await one(db, "SELECT id FROM conversations WHERE user_id=$1", [uid]);
      await db.transaction(tx => endConversation(tx, uid, conversation.id, c, new Date()));
      await send(3, "postback", CONSENT_ACTION);
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM conversations WHERE user_id=$1", [uid])).n, 1);
    });
    await t.test("withdrawn, disabled and blocked accounts cannot be silently enrolled", async () => {
      for (const n of [4, 5, 6]) await send(n, "postback", CONSENT_ACTION);
      for (const n of [4, 5]) {
        const uid = await linkedActor(db, line(n)); await revokeParticipant(db, uid, n === 5, new Date());
        await send(n, "postback", CONSENT_ACTION); await send(n, "follow");
        await assert.rejects(linkedActor(db, line(n)));
      }
      await send(6, "unfollow"); await send(6, "postback", CONSENT_ACTION);
      await assert.rejects(linkedActor(db, line(6)));
      await send(6, "follow"); assert.ok(await linkedActor(db, line(6)));
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM participant_consents WHERE user_id IN (SELECT user_id FROM line_links WHERE line_user_id IN ($1,$2,$3))", [line(4),line(5),line(6)])).n, 3);
    });
    await t.test("late agreement after an unlinked account blocks the bot is ignored", async () => {
      await send(7, "unfollow", "", { timestamp: base + 10000 });
      await send(7, "postback", CONSENT_ACTION, { timestamp: base + 9999 });
      assert.equal((await one(db, "SELECT outcome FROM webhook_events WHERE line_subject_hash=$1 AND kind='postback'", [sha256(line(7))])).outcome, "stale_event");
      await assert.rejects(linkedActor(db, line(7)));
    });
    await t.test("switching back to invitation mode retains existing participants and requires a code for new ones", async () => {
      const invitationConfig = { ...c, entryMode: "invitation" };
      await send(8, "postback", CONSENT_ACTION, { config: invitationConfig });
      await assert.rejects(linkedActor(db, line(8)));
      const token = await issueInvitation(db, "TEST_INVITED", new Date());
      await linkParticipant(db, line(8), token, new Date());
      await send(8, "postback", "new", { config: invitationConfig });
      assert.ok(await linkedActor(db, line(1))); assert.ok(await linkedActor(db, line(8)));
    });
    await t.test("LIFF exposes only mode publicly, authenticates registration status and keeps existing ownership checks", async () => {
      const call = (path: string[], auth = true) => handleLiff(new Request(`https://line.example/api/liff/${path.join("/")}`, { headers: auth ? { Authorization: "Bearer test" } : {} }), path, db, c, async () => [], (async () => Response.json({ sub: line(2), iss: "https://access.line.me", aud: "123", exp: Date.now()/1000+600, iat: Date.now()/1000 })) as typeof fetch);
      assert.deepEqual(await (await call(["entry"], false)).json(), { mode: "open" });
      assert.deepEqual(await (await call(["session"])).json(), { linked: false });
      await assert.rejects(call(["answers", "00000000-0000-4000-8000-000000000000"]));
      await assert.rejects(call(["session"], false));
    });
    await t.test("a previously delivered agreement records its original text", async () => {
      const previous = await send(99, "postback", "participation:agree:development-test-v1");
      const consent = await one(db, "SELECT version,explanation,text_hash FROM participant_consents WHERE event_id=$1", [previous.webhookEventId]);
      assert.equal(consent.version, "development-test-v1");
      assert.match(consent.explanation, /正式な研究実験はまだ開始していません/);
      assert.equal(consent.text_hash, sha256(consent.explanation));
      await send(1, "postback", "participation:agree:development-test-v1");
      const uid = await linkedActor(db, line(1));
      assert.equal((await one(db, "SELECT count(*)::integer AS n FROM conversations WHERE user_id=$1", [uid])).n, 1);
    });
  } finally { await db.close(); }
});

test("open enrollment is an explicit development choice", () => {
  assert.equal(parseConfig({}).entryMode, "invitation");
  assert.throws(() => parseConfig({ PARTICIPANT_ENTRY_MODE: "invalid" }), /INVALID_PARTICIPANT_ENTRY_MODE/);
  assert.throws(() => parseConfig({ APP_MODE: "experiment", PARTICIPANT_ENTRY_MODE: "open" }), /OPEN_ENTRY_REQUIRES_FORMAL_CONSENT/);
});
