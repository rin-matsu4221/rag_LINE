import { officialSources } from "./source-links";
import type { RagEvent, RagRequest } from "@research/contracts";
import { modelDefinition } from "@research/contracts";
import { AppError, ragRetrievalOptions, type Config } from "./config";
import type { Database, Row, Sql } from "./db";
import { activeUser, enqueue, history, id, one } from "./research";
import { answerUnits, NOTICE, postback, textMessage } from "./messages";
import { OPERATIONS_VERSION } from "./operations";
import { imagePreviews, mergeImages } from "./media";

export async function failIn(tx: Sql, job: Row, code: string, now: Date, interrupted = false) {
  const status = interrupted ? "interrupted" : "failed";
  await tx.query("UPDATE jobs SET state=$2,finished_at=$3,lease_until=NULL WHERE id=$1 AND state IN ('running','queued')", [job.id, status, now]);
  await tx.query("UPDATE attempts SET status=$2,error_code=$3 WHERE job_id=$1 AND status='running'", [job.id, status, code]);
  await tx.query("UPDATE questions SET state=$2 WHERE id=$1 AND state IN ('running','queued')", [job.question_id, status]);
  await tx.query("UPDATE outbox SET state='cancelled' WHERE question_id=$1 AND kind='processing' AND state IN ('pending','unknown')", [job.question_id]);
  const q = await one(tx, "SELECT q.*,l.line_user_id,l.revoked_at,l.blocked_at,u.disabled_at FROM questions q JOIN line_links l ON l.user_id=q.user_id JOIN users u ON u.id=q.user_id WHERE q.id=$1", [job.question_id]);
  if (q && !q.disabled_at && !q.revoked_at && !q.blocked_at) {
    const m = textMessage(NOTICE.failed); m.quickReply = { items: [postback("生成を再試行", `retry:${q.id}`), postback("相談を終えて評価する", `end:${q.conversation_id}`)] };
    await enqueue(tx, q.line_user_id, [m], "generation_failure", { userId: q.user_id, conversationId: q.conversation_id, questionId: q.id });
  }
}
export async function recover(db: Database, now: Date, maxWaitSeconds?: number) {
  return db.transaction(async tx => {
    // queued jobs have no lease and are deliberately excluded.
    const stale = (await tx.query("SELECT * FROM jobs WHERE state='running' AND lease_until<$1", [now])).rows;
    for (const job of stale) await failIn(tx, job, "WORKER_LEASE_EXPIRED", now, true);
    await tx.query(`WITH expired_sends AS (
      UPDATE outbox SET state='unknown',lease_until=NULL,claim_id=NULL,error_code='SENDER_LEASE_EXPIRED'
      WHERE state='sending' AND lease_until<$1 RETURNING id
    ) UPDATE send_attempts SET status='unknown',finished_at=$1,error_code='SENDER_LEASE_EXPIRED'
      WHERE status='started' AND outbox_id IN (SELECT id FROM expired_sends)`, [now]);
    if (maxWaitSeconds !== undefined) await expireQueuedIn(tx, maxWaitSeconds, now);
    return { interrupted: stale.length };
  });
}
async function expireQueuedIn(tx: Sql, maxWaitSeconds: number, now: Date) {
  const expired = (await tx.query("SELECT * FROM jobs WHERE state='queued' AND queued_at<$1", [new Date(+now - maxWaitSeconds * 1000)])).rows;
  for (const job of expired) await failIn(tx, job, "JOB_WAIT_TIMEOUT", now);
  return { waitTimedOut: expired.length };
}
export async function expireQueuedJobs(db: Database, c: Config, now: Date) {
  return db.transaction(tx => expireQueuedIn(tx, c.maxWaitSeconds, now));
}
export async function deferQueuedJob(db: Database, jobId: string, c: Config, now = new Date()) {
  return db.transaction(async tx => {
    const job = await one(tx, `SELECT j.*,coalesce((c.snapshot->>'maxWaitSeconds')::double precision,$2) AS max_wait
      FROM jobs j JOIN questions q ON q.id=j.question_id JOIN conversations c ON c.id=q.conversation_id
      WHERE j.id=$1 AND j.state='queued'`, [jobId, c.maxWaitSeconds]);
    if (!job) return false;
    const expires = +new Date(job.queued_at) + Number(job.max_wait) * 1000;
    if (+now >= expires) {
      await failIn(tx, job, "JOB_WAIT_TIMEOUT", now);
      return false;
    }
    await tx.query("SELECT rag_line.reserve_work('maintenance',$1,'queue-deadline',$2,$3)",
      [jobId, new Date(expires + 1000), `queue-deadline:${jobId}`]);
    return true;
  });
}
export async function claimJob(db: Database, c: Config, workerId: string, now: Date, jobId?: string): Promise<ClaimedJob | null> {
  return db.transaction(async tx => {
    const queued = (await tx.query(`SELECT j.*,g.singleton AS slot FROM jobs j JOIN questions q ON q.id=j.question_id
      CROSS JOIN LATERAL (SELECT singleton FROM gate s WHERE s.singleton<=$3
        AND (s.guard_until IS NULL OR s.guard_until<=$2)
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.id=s.attempt_id AND a.status='running')
        ORDER BY singleton LIMIT 1) g
      WHERE NOT EXISTS (SELECT 1 FROM gate d WHERE d.guard_until>$2
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.id=d.attempt_id))
        AND j.state='queued' AND ($1::uuid IS NULL OR j.id=$1)
        AND NOT EXISTS (SELECT 1 FROM gate h JOIN attempts a ON a.id=h.attempt_id JOIN questions p ON p.id=a.question_id
          WHERE p.user_id=q.user_id AND (h.guard_until>$2 OR a.status='running'))
      ORDER BY j.queued_at,j.id LIMIT 50`, [jobId || null, now, c.concurrency])).rows;
    for (const job of queued) {
      if (+now - +new Date(job.queued_at) > c.maxWaitSeconds * 1000) { await failIn(tx, job, "JOB_WAIT_TIMEOUT", now); continue; }
      const context = await one(tx, `SELECT row_to_json(q) AS question,row_to_json(c) AS conversation,
        EXISTS (SELECT 1 FROM users u JOIN line_links l ON l.user_id=u.id WHERE u.id=q.user_id
          AND u.disabled_at IS NULL AND l.revoked_at IS NULL AND l.blocked_at IS NULL) AS available
        FROM questions q JOIN conversations c ON c.id=q.conversation_id WHERE q.id=$1`, [job.question_id]);
      if (!context?.available) { await failIn(tx, job, "PARTICIPANT_UNAVAILABLE", now); continue; }
      const { question: q, conversation: conv } = context;
      if (conv.status !== "active") { await failIn(tx, job, "CONVERSATION_ENDED", now); continue; }
      const attemptId = id();
      const elapsed = +now - +new Date(job.queued_at);
      const wait = elapsed >= 0 ? elapsed : null;
      const snapshot = JSON.stringify({ ...conv.snapshot, concurrency: c.concurrency });
      const persistenceInfo = JSON.stringify({
        version: 2,
        mode: c.persistenceMode,
        loadingEnabled: c.loadingEnabled,
        processingNoticeEnabled: c.processingNoticeEnabled,
        operations: {
          version: OPERATIONS_VERSION,
          queueCapacity: c.queueCapacity,
          generationLimit: c.concurrency,
          generationSlot: job.slot,
        },
      });
      await tx.query(`WITH started AS (
        UPDATE jobs SET state='running',worker_id=$2,lease_until=$3,heartbeat_at=$4,started_at=$4
        WHERE id=$1 RETURNING id, question_id, attempt_no
      ), marked AS (
        UPDATE questions SET state='running' WHERE id IN (SELECT question_id FROM started) RETURNING id
      ), recorded AS (
        INSERT INTO attempts(id,job_id,question_id,number,status,worker_started_at,job_wait_ms,snapshot,persistence_info)
        SELECT $5,started.id,started.question_id,started.attempt_no,'running',$4,$8,$9,$10
        FROM started JOIN marked ON marked.id=started.question_id
        RETURNING id
      ) UPDATE gate SET attempt_id=recorded.id,guard_until=$6 FROM recorded WHERE singleton=$7`,
        [job.id, workerId, new Date(+now + c.leaseSeconds * 1000), now, attemptId,
          new Date(+now + (c.totalSeconds + 30) * 1000), job.slot, wait, snapshot, persistenceInfo]);
      return { ...job, id: job.id, worker_id: workerId, attemptId, question: q, conversation: conv,
        request: { version: 1, execution_id: attemptId, client_request_id: q.id, embedding_model: conv.embedding_model,
          query: q.content, ...ragRetrievalOptions(c), ...(q.property_mode ? { property_mode: q.property_mode } : {}), history: await history(tx, conv.id, q.sequence, q.property_segment) } as RagRequest };
    }
    return null;
  });
}
export interface ClaimedJob extends Row { id: string; attemptId: string; worker_id: string; question: Row; conversation: Row; request: RagRequest }
export async function liveJob(tx: Sql, job: ClaimedJob, now: Date) {
  const current = await one(tx, "SELECT * FROM jobs WHERE id=$1 AND state='running' AND worker_id=$2 AND lease_until>$3", [job.id, job.worker_id, now]);
  const attempt = await one(tx, "SELECT status FROM attempts WHERE id=$1 AND job_id=$2", [job.attemptId, job.id]);
  if (!current || attempt?.status !== "running") throw new AppError("EXECUTION_LEASE_LOST", 409);
  return current;
}
export async function heartbeat(db: Database, job: ClaimedJob, c: Config, now: Date) {
  await db.transaction(async tx => {
    await liveJob(tx, job, now);
    await tx.query("UPDATE jobs SET heartbeat_at=$2,lease_until=$3 WHERE id=$1", [job.id, now, new Date(+now + c.leaseSeconds * 1000)]);
  });
}
export async function recordRequestStart(db: Database, job: ClaimedJob, now: Date) {
  await db.transaction(async tx => {
    const recorded = await one(tx, `UPDATE attempts a SET rag_request_started_at=$2 FROM jobs j
      WHERE a.id=$1 AND j.id=$3 AND a.job_id=j.id AND a.status='running'
        AND j.state='running' AND j.worker_id=$4 AND j.lease_until>$2 RETURNING a.id`,
      [job.attemptId, now, job.id, job.worker_id]);
    if (!recorded) throw new AppError("EXECUTION_LEASE_LOST", 409);
  });
}
export async function checkpoint(db: Database, job: ClaimedJob, event: RagEvent, now: Date) {
  await db.transaction(async tx => {
    await liveJob(tx, job, now);
    // Exclude source text/metadata from the research DB; restore with saved IDs and hashes.
    const payload = event.type === "retrieval" ? { ...event, chunks: event.chunks.map(({ source_text: _s, property_name: _n, context: _c, ...rest }) => rest) } : event;
    await tx.query("INSERT INTO attempt_events(attempt_id,sequence,kind,observed_at,payload) VALUES($1,$2,$3,$4,$5)", [job.attemptId, event.sequence, event.type, now, JSON.stringify(payload)]);
    switch (event.type) {
      case "started":
        await tx.query("UPDATE attempts SET rag_started_observed_at=$2 WHERE id=$1", [job.attemptId, now]); break;
      case "rewrite":
        await tx.query("UPDATE attempts SET rewritten_query=$2,rewrite_status=$3,rewrite_error_code=$4,property_filter=$5 WHERE id=$1", [job.attemptId, event.rewritten_query, event.rewrite_status, event.rewrite_error_code, JSON.stringify({ clarification_requested: !!event.clarification_question })]); break;
      case "retrieval":
        if (event.collection !== modelDefinition(job.conversation.embedding_model).collection) throw new Error("COLLECTION_MISMATCH");
        await tx.query("UPDATE attempts SET collection=$2,property_filter=property_filter || $3::jsonb WHERE id=$1", [job.attemptId, event.collection, JSON.stringify({ property_names: event.property_names })]);
        for (const chunk of event.chunks) await tx.query("INSERT INTO chunks(attempt_id,rank,chunk_id,cosine_distance,evidence_sha256,images) VALUES($1,$2,$3,$4,$5,$6)", [job.attemptId, chunk.rank, chunk.chunk_id, chunk.distance, chunk.evidence_sha256, JSON.stringify(chunk.images || [])]);
        break;
      case "delta":
        await tx.query("UPDATE attempts SET partial_text=partial_text || $2,first_answer_observed_at=coalesce(first_answer_observed_at,$3) WHERE id=$1", [job.attemptId, event.text, now]); break;
      case "metrics":
        await tx.query("UPDATE attempts SET metrics=$2,generation_completed_at=$3,rag_started_at=$4 WHERE id=$1", [job.attemptId, JSON.stringify(event), event.line_measurements?.answer_generation_completed_at || null, event.line_measurements?.rag_started_at || null]); break;
    }
  });
}
export async function completeJob(db: Database, job: ClaimedJob, c: Config, text: string, cited: number[], now: Date) {
  return db.transaction(tx => completeJobIn(tx, job, c, text, cited, now));
}
export async function completeJobIn(tx: Sql, job: ClaimedJob, c: Config, text: string, cited: number[], now: Date) {
    const a = await one(tx, `SELECT a.worker_started_at,a.partial_text,a.metrics,a.rewritten_query
      FROM attempts a JOIN jobs j ON j.id=a.job_id WHERE a.id=$1 AND j.id=$2
      AND j.worker_id=$3 AND j.state='running' AND j.lease_until>$4 AND a.status='running'`,
      [job.attemptId, job.id, job.worker_id, now]);
    if (!a) throw new AppError("EXECUTION_LEASE_LOST", 409);
    if (+now - +new Date(a.worker_started_at) > c.totalSeconds * 1000) throw new AppError("JOB_TOTAL_TIMEOUT", 409);
    const user = await activeUser(tx, job.question.user_id);
    if (!text.trim() || a.partial_text !== text || !a.metrics || !a.rewritten_query) throw new Error("INCOMPLETE_RESULT");
    const answerId = id();
    await tx.query("INSERT INTO answers(id,attempt_id,question_id,content,saved_at) VALUES($1,$2,$3,$4,$5)", [answerId, job.attemptId, job.question.id, text, now]);
    await tx.query("UPDATE attempts SET status='completed',answer_saved_at=$2 WHERE id=$1", [job.attemptId, now]);
    await tx.query("UPDATE jobs SET state='completed',finished_at=$2,lease_until=NULL WHERE id=$1", [job.id, now]);
    if (cited.length > 0) await tx.query("UPDATE chunks SET is_cited=true WHERE attempt_id=$1 AND rank=ANY($2::integer[])", [job.attemptId, cited]);
    await tx.query("UPDATE questions SET state='sending',adopted_attempt_id=$2,adopted_answer_id=$3 WHERE id=$1", [job.question.id, job.attemptId, answerId]);
    await tx.query("UPDATE outbox SET state='cancelled' WHERE question_id=$1 AND kind='processing' AND state IN ('pending','unknown')", [job.question.id]);
    const figures = (await tx.query(`SELECT c.rank,c.images,e.chunk->>'source_url' AS source_url FROM chunks c
      LEFT JOIN LATERAL (SELECT x.chunk FROM attempt_events a
        CROSS JOIN LATERAL jsonb_array_elements(a.payload->'chunks') x(chunk)
        WHERE a.attempt_id=c.attempt_id AND a.kind='retrieval' AND (x.chunk->>'rank')::integer=c.rank LIMIT 1) e ON true
      WHERE c.attempt_id=$1 AND c.is_cited=true ORDER BY c.rank`, [job.attemptId])).rows;
    const images = mergeImages(figures.flatMap(row => imagePreviews(row.images || [], row.rank)));
    const units = answerUnits(text, job.question.conversation_id, images, c.publicOrigin,
      officialSources(figures.map(row => ({rank: row.rank, sourceUrl: row.source_url}))));
    for (let i = 0; i < units.length; i++) await enqueue(tx, user.line_user_id, units[i], "answer", {
      userId: user.id, conversationId: job.question.conversation_id, questionId: job.question.id, answerId, ordinal: i,
    });
    await tx.query("UPDATE gate SET attempt_id=NULL,guard_until=NULL WHERE attempt_id=$1", [job.attemptId]);
    return answerId;
}
export async function failJob(db: Database, job: ClaimedJob, code: string, now: Date, upstreamStopped = false) {
  await db.transaction(async tx => {
    const current = await one(tx, "SELECT * FROM jobs WHERE id=$1 AND state='running'", [job.id]);
    if (!current) return;
    await failIn(tx, current, code, now);
    // Preserve guard until the upstream total timeout when transport outcome is uncertain.
    if (upstreamStopped || code === "RAG_REPORTED_ERROR") await tx.query("UPDATE gate SET attempt_id=NULL,guard_until=NULL WHERE attempt_id=$1", [job.attemptId]);
  });
}
