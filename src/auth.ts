import { randomBytes, timingSafeEqual, createHmac } from "node:crypto";
import { AppError, sha256, type Config } from "./config";
import type { Database } from "./db";
import { activeUser, id, one } from "./research";

export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export function verifyWebhook(raw: Uint8Array, signature: string | null, secret: string) {
  if (!secret || !signature || !safeEqual(createHmac("sha256", secret).update(raw).digest("base64"), signature)) throw new AppError("INVALID_SIGNATURE", 401);
}
export function authorizeToken(request: Request, expected: string) {
  if (expected.length < 32) throw new AppError("SERVICE_NOT_CONFIGURED", 503);
  if (!safeEqual(request.headers.get("authorization") || "", `Bearer ${expected}`)) throw new AppError("UNAUTHORIZED", 401);
}
export async function verifyIdToken(token: string, c: Config, fetcher: typeof fetch = fetch, now = new Date()) {
  if (!c.loginChannelId || !token || token.length > 10000) throw new AppError("UNAUTHENTICATED", 401);
  let response: Response;
  try {
    response = await fetcher("https://api.line.me/oauth2/v2.1/verify", { method: "POST", redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ id_token: token, client_id: c.loginChannelId }), signal: AbortSignal.timeout(10000) });
  } catch { throw new AppError("LINE_AUTH_UNAVAILABLE", 503); }
  if (!response.ok) throw new AppError("UNAUTHENTICATED", 401);
  const claims = await response.json();
  if (claims.iss !== "https://access.line.me" || String(claims.aud) !== c.loginChannelId ||
      !/^U[0-9a-f]{32}$/.test(claims.sub) || !Number.isFinite(claims.exp) || claims.exp * 1000 <= +now ||
      !Number.isFinite(claims.iat) || claims.iat * 1000 > +now + 60000) throw new AppError("UNAUTHENTICATED", 401);
  return claims.sub as string;
}
export async function liffIdentity(request: Request, c: Config, fetcher: typeof fetch = fetch) {
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "") || "";
  return verifyIdToken(token, c, fetcher);
}
export async function linkedActor(db: Database, lineId: string) {
  const link = await one(db, "SELECT user_id FROM line_links WHERE line_user_id=$1 AND revoked_at IS NULL AND blocked_at IS NULL", [lineId]);
  if (!link) throw new AppError("LINK_REQUIRED", 401);
  await activeUser(db, link.user_id); return link.user_id as string;
}
export async function issueInvitation(db: Database, code: string, now: Date) {
  if (!/^[A-Z][A-Z0-9_-]{2,31}$/.test(code)) throw new AppError("INVALID_PARTICIPANT_CODE");
  const token = randomBytes(32).toString("base64url");
  await db.transaction(async tx => {
    let user = await one(tx, "SELECT * FROM users WHERE participant_code=$1", [code]);
    if (!user) user = await one(tx, "INSERT INTO users(id,participant_code) VALUES($1,$2) RETURNING *", [id(), code]);
    if (user.disabled_at) throw new AppError("PARTICIPANT_DISABLED", 409);
    await tx.query("UPDATE invitations SET used_at=$2 WHERE user_id=$1 AND used_at IS NULL", [user.id, now]);
    await tx.query("INSERT INTO invitations(token_hash,user_id,expires_at) VALUES($1,$2,$3)", [sha256(token), user.id, new Date(+now + 30 * 60000)]);
    await tx.query("INSERT INTO audit(id,operation,target_id) VALUES($1,'invitation_issued',$2)", [id(), user.id]);
  });
  return token; // Only the explicit admin response contains the one-time secret; never log it.
}
export async function linkParticipant(db: Database, lineId: string, token: unknown, now: Date) {
  const ok = await db.transaction(async tx => {
    const subject = sha256(lineId);
    const rate = await one(tx, "SELECT * FROM auth_limits WHERE subject_hash=$1", [subject]);
    if (rate && +now - +new Date(rate.window_at) < 15 * 60000 && rate.failures >= 5) return false;
    const invite = typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token) ?
      await one(tx, "SELECT i.*,u.disabled_at FROM invitations i JOIN users u ON u.id=i.user_id WHERE token_hash=$1 AND used_at IS NULL AND expires_at>$2", [sha256(token), now]) : null;
    const existingLine = await one(tx, "SELECT * FROM line_links WHERE line_user_id=$1", [lineId]);
    const existingUser = invite ? await one(tx, "SELECT * FROM line_links WHERE user_id=$1", [invite.user_id]) : null;
    if (!invite || invite.disabled_at || (existingLine && existingLine.user_id !== invite.user_id) ||
        (existingUser && existingUser.line_user_id !== lineId && !existingUser.revoked_at)) {
      await tx.query(`INSERT INTO auth_limits(subject_hash,window_at,failures) VALUES($1,$2,1)
        ON CONFLICT(subject_hash) DO UPDATE SET failures=CASE WHEN auth_limits.window_at<$3 THEN 1 ELSE auth_limits.failures+1 END,
        window_at=CASE WHEN auth_limits.window_at<$3 THEN $2 ELSE auth_limits.window_at END`, [subject, now, new Date(+now - 15 * 60000)]);
      return false;
    }
    if (existingUser) await tx.query("UPDATE line_links SET line_user_id=$2,revoked_at=NULL,blocked_at=NULL,linked_at=$3 WHERE user_id=$1", [invite.user_id, lineId, now]);
    else await tx.query("INSERT INTO line_links(line_user_id,user_id,linked_at) VALUES($1,$2,$3)", [lineId, invite.user_id, now]);
    await tx.query("UPDATE invitations SET used_at=$2 WHERE token_hash=$1", [sha256(token as string), now]);
    await tx.query("UPDATE outbox SET state='cancelled' WHERE line_user_id=$1 AND kind='registration' AND state IN ('pending','unknown')", [lineId]);
    await tx.query("DELETE FROM auth_limits WHERE subject_hash=$1", [subject]);
    await tx.query("INSERT INTO audit(id,operation,target_id) VALUES($1,'participant_linked',$2)", [id(), invite.user_id]);
    return true;
  });
  if (!ok) throw new AppError("INVALID_OR_EXPIRED_INVITATION", 403);
  return { linked: true };
}
export async function revokeParticipant(db: Database, userId: string, disable: boolean, now: Date) {
  await db.transaction(async tx => {
    await tx.query("UPDATE line_links SET revoked_at=$2 WHERE user_id=$1", [userId, now]);
    if (disable) await tx.query("UPDATE users SET disabled_at=$2 WHERE id=$1", [userId, now]);
    await tx.query("UPDATE invitations SET used_at=$2 WHERE user_id=$1 AND used_at IS NULL", [userId, now]);
    await tx.query("UPDATE jobs SET state=CASE WHEN state='running' THEN 'interrupted' ELSE 'failed' END,finished_at=$2 WHERE question_id IN (SELECT id FROM questions WHERE user_id=$1) AND state IN ('queued','running')", [userId, now]);
    await tx.query("UPDATE attempts SET status='interrupted',error_code='PARTICIPANT_REVOKED' WHERE status='running' AND question_id IN (SELECT id FROM questions WHERE user_id=$1)", [userId]);
    await tx.query("UPDATE questions SET state=CASE WHEN state='sending' THEN 'delivery_failed' ELSE 'interrupted' END WHERE user_id=$1 AND state IN ('queued','running','sending')", [userId]);
    await tx.query("UPDATE outbox SET state='cancelled',error_code='PARTICIPANT_REVOKED' WHERE user_id=$1 AND state IN ('pending','unknown','sending')", [userId]);
    await tx.query("INSERT INTO audit(id,operation,target_id) VALUES($1,$2,$3)", [id(), disable ? "participant_disabled" : "participant_unlinked", userId]);
  });
}
