import { type Config, AppError } from "./config";
import type { Database, Row } from "./db";
import { authorizeToken, issueInvitation, liffIdentity, linkParticipant, linkedActor, revokeParticipant } from "./auth";
import { answerSourceLinks, answerView, conversationView, type EvidenceReader } from "./participant-view";
import { exportEvaluation, saveRagEvaluation } from "./evaluation";
import { recover } from "./jobs";
import { resumeSavedAnswer } from "./delivery";
import { one, saveEvaluation, uuid } from "./research";
import { runDemo } from "./demo";
import { ragTransport } from "./rag-client";
import { recordedEvents, retryLogProjection } from "./final-persistence";
import { OPERATIONS_VERSION, REQUIRED_MIGRATION } from "./operations";
import { loanAction } from "./loan";
import { pointBalance, redeemPoints } from "./points";

export const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
export async function boundedJson(request: Request): Promise<Row> {
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > 65536) throw new AppError("BODY_TOO_LARGE", 413);
  try { const value = JSON.parse(new TextDecoder().decode(bytes)); if (!value || Array.isArray(value) || typeof value !== "object") throw 0; return value; }
  catch { throw new AppError("INVALID_BODY"); }
}
export async function guarded(fn: () => Promise<Response>) {
  try { return await fn(); }
  catch (e) { return json({ error: e instanceof AppError ? e.code : "SERVICE_UNAVAILABLE" }, e instanceof AppError ? e.status : 503); }
}
export async function handleLiff(request: Request, path: string[], db: Database, c: Config, reader: EvidenceReader, fetcher: typeof fetch = fetch) {
  const origin = request.headers.get("origin");
  if (origin && origin !== c.publicOrigin) throw new AppError("INVALID_ORIGIN", 403);
  if (request.method === "GET" && path.join("/") === "entry") return json({ mode: c.entryMode });
  const lineId = await liffIdentity(request, c, fetcher);
  if (request.method === "GET" && path.join("/") === "session") {
    try { await linkedActor(db, lineId); return json({ linked: true }); }
    catch (e) { if (e instanceof AppError && e.code === "LINK_REQUIRED") return json({ linked: false }); throw e; }
  }
  if (request.method === "POST" && path.join("/") === "link") return json(await linkParticipant(db, lineId, (await boundedJson(request)).invitation, new Date()));
  const userId = await linkedActor(db, lineId);
  if (path[0] === "loan") return json(await loanAction(db, userId, path.join("/"), request.method, request.method === "POST" ? await boundedJson(request) : {}));
  if (request.method === "GET" && path.join("/") === "points") return json(await pointBalance(db, userId));
  if (request.method === "POST" && path.join("/") === "points/redeem") {
    const { amount, request_id } = await boundedJson(request);
    return json(await redeemPoints(db, userId, lineId, amount, request_id));
  }
  if (request.method === "GET" && path[0] === "conversations" && path.length === 2) return json(await conversationView(db, userId, path[1]));
  if (request.method === "GET" && path[0] === "answers" && path.length === 2) return json(await answerView(db, userId, path[1], reader));
  if (request.method === "GET" && path[0] === "answers" && path.length === 3 && path[2] === "sources") return json(await answerSourceLinks(db, userId, path[1], reader));
  if (request.method === "POST" && path[0] === "evaluations" && path.length === 2) return json(await saveEvaluation(db, userId, path[1], await boundedJson(request), new Date()));
  throw new AppError("NOT_FOUND", 404);
}
export async function handleAdmin(request: Request, path: string[], db: Database, c: Config) {
  const name = path.join("/");
  if (name === "evaluations") {
    authorizeToken(request, c.evaluationToken);
    if (request.method === "GET") { const params = new URL(request.url).searchParams; return json(await exportEvaluation(db, params.get("config_version") || "deepeval-v2", params.get("after") || undefined)); }
    if (request.method === "POST") return json(await saveRagEvaluation(db, await boundedJson(request), new Date()));
  }
  authorizeToken(request, c.adminToken);
  if (request.method === "POST" && name === "log-retry") return json(await retryLogProjection(db, uuid((await boundedJson(request)).attempt_id)));
  if (request.method === "GET" && path.length === 3 && path[0] === "attempts" && path[2] === "events") return json({ events: await recordedEvents(db, uuid(path[1])) });
  if (request.method === "POST" && name === "demo") return json(await runDemo(db, c, await boundedJson(request), ragTransport(c)));
  if (request.method === "GET" && name === "status") {
    const deliveryControl = (await db.query("SELECT blocked_until,reason,updated_at,quota_limit,quota_used,quota_checked_at FROM delivery_control WHERE singleton=1")).rows[0];
    const jobs = (await db.query("SELECT id,question_id,state,attempt_no,queued_at,started_at,heartbeat_at,lease_until,finished_at FROM jobs ORDER BY queued_at DESC LIMIT 100")).rows;
    const delivery = (await db.query("SELECT id,question_id,kind,ordinal,state,attempt_count,first_started_at,accepted_at,error_code FROM outbox WHERE state IN ('failed','unknown','sending') ORDER BY created_at DESC LIMIT 100")).rows;
    const users = (await db.query("SELECT u.id,u.participant_code,u.disabled_at,l.revoked_at,l.blocked_at FROM users u LEFT JOIN line_links l ON l.user_id=u.id ORDER BY u.created_at DESC LIMIT 100")).rows;
    const sendAttempts = (await db.query("SELECT id,outbox_id,number,started_at,finished_at,duration_ms,status,http_status,request_id,accepted_request_id,error_code FROM send_attempts ORDER BY started_at DESC LIMIT 100")).rows;
    const timing = (await db.query(`SELECT q.id,q.state,t.job_wait_ms,t.metrics->'timings'->'wait_ms' AS fastapi_wait_ms,
      t.metrics->'line_measurements' AS fastapi_measurements,
      q.acceptance_to_line_api_ms,
      t.number AS generation_attempt,coalesce(sum(o.attempt_count),0) AS send_attempt_count,
      CASE WHEN q.state='delivered' AND t.number=1 AND coalesce(sum(o.attempt_count),0)=count(o.id) THEN true ELSE false END AS primary_latency_eligible
      FROM questions q JOIN attempts t ON t.id=q.adopted_attempt_id LEFT JOIN outbox o ON o.answer_id=q.adopted_answer_id
      GROUP BY q.id,t.id ORDER BY q.accepted_at DESC LIMIT 100`)).rows;
    const logs = (await db.query("SELECT attempt_id,state,event_count,tries,error_code,created_at,projected_at,commit_duration_ms FROM attempt_log_packets ORDER BY created_at DESC LIMIT 100")).rows;
    return json({ mode: c.mode, persistenceMode: c.persistenceMode, loadingEnabled: c.loadingEnabled, formalApprovalPresent: c.mode === "experiment", operationsVersion: OPERATIONS_VERSION, requiredMigration: REQUIRED_MIGRATION, queueCapacity: c.queueCapacity, deliveryControl, jobs, delivery, sendAttempts, users, timing, logs });
  }
  if (request.method === "POST" && name === "invitations") {
    const body = await boundedJson(request); return json({ invitation: await issueInvitation(db, body.participant_code, new Date()), expiresInSeconds: 1800 });
  }
  if (request.method === "POST" && name === "revoke") { const b = await boundedJson(request); await revokeParticipant(db, uuid(b.user_id), b.disable === true, new Date()); return json({ revoked: true }); }
  if (request.method === "POST" && name === "reconcile") return json(await recover(db, new Date()));
  if (request.method === "POST" && name === "resend") {
    const b = await boundedJson(request), q = await one(db, "SELECT user_id FROM questions WHERE id=$1", [uuid(b.question_id)]);
    if (!q) throw new AppError("NOT_FOUND", 404);
    return json(await resumeSavedAnswer(db, q.user_id, b.question_id, c, new Date()));
  }
  throw new AppError("NOT_FOUND", 404);
}
