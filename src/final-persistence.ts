import { officialSources } from "./source-links";
import { isRagEvent, type RagEvent } from "@research/contracts";
import { AppError, sha256, type Config } from "./config";
import type { Database, Row, Sql } from "./db";
import { failIn, liveJob, type ClaimedJob } from "./jobs";
import { answerUnits } from "./messages";
import { imagePreviews, mergeImages } from "./media";
import { id, one, stable } from "./research";

export type RecordedEvent = { payload: Row; observedAt: string };
export function sanitizedEvent(event: RagEvent): Row {
  return event.type === "retrieval" ? { ...event, chunks: event.chunks.map(({ source_text: _s, property_name: _n, context: _c, ...rest }) => rest) } : { ...event };
}
export class EventBuffer {
  readonly entries: RecordedEvent[] = [];
  private bytes = 0;
  constructor(private executionId: string) {}
  add(event: RagEvent, at: Date) {
    if (!isRagEvent(event) || event.execution_id !== this.executionId || event.sequence !== this.entries.length) throw new Error("INVALID_BUFFER_EVENT");
    const entry = { payload: sanitizedEvent(event), observedAt: at.toISOString() };
    const size = Buffer.byteLength(JSON.stringify(entry));
    if (this.entries.length >= 25000 || this.bytes + size > 8 * 1024 * 1024) throw new Error("EVENT_BUFFER_LIMIT");
    this.bytes += size; this.entries.push(entry);
  }
}

function bufferedCore(job: ClaimedJob, buffer: EventBuffer) {
  const get = (kind: string) => buffer.entries.find(e => e.payload.type === kind);
  const rewrite = get("rewrite")?.payload, retrieval = get("retrieval")?.payload, metrics = get("metrics")?.payload;
  const text = buffer.entries.filter(e => e.payload.type === "delta").map(e => e.payload.text).join("");
  const first = buffer.entries.find(e => e.payload.type === "delta" && e.payload.text.length > 0);
  return { retrieval, args: [job.attemptId, text,
    rewrite?.rewritten_query ?? null, rewrite?.rewrite_status ?? null, rewrite?.rewrite_error_code ?? null,
    JSON.stringify({ clarification_requested: !!rewrite?.clarification_question, property_names: retrieval?.property_names || [] }),
    retrieval?.collection ?? null, metrics ? JSON.stringify(metrics) : null, get("started")?.observedAt ?? null,
    first?.observedAt ?? null, metrics?.line_measurements?.answer_generation_completed_at ?? null,
    metrics?.line_measurements?.rag_started_at ?? null, JSON.stringify({ version: 2, mode: "final", eventCount: buffer.entries.length, loadingEnabled: job.loadingEnabled === true, processingNoticeEnabled: job.processingNoticeEnabled === true })] };
}
async function saveCore(tx: Sql, job: ClaimedJob, buffer: EventBuffer) {
  const { retrieval, args } = bufferedCore(job, buffer);
  await tx.query(`UPDATE attempts SET partial_text=$2,rewritten_query=$3,rewrite_status=$4,rewrite_error_code=$5,
    property_filter=$6,collection=$7,metrics=$8,rag_started_observed_at=$9,first_answer_observed_at=$10,
    generation_completed_at=$11,rag_started_at=$12,persistence_info=persistence_info || $13::jsonb WHERE id=$1`, args);
  if (retrieval?.chunks.length) await tx.query(`INSERT INTO chunks(attempt_id,rank,chunk_id,cosine_distance,evidence_sha256,images)
    SELECT $1,x.rank,x.chunk_id,x.distance,x.evidence_sha256,coalesce(x.images,'[]'::jsonb) FROM jsonb_to_recordset($2::jsonb)
    AS x(rank integer,chunk_id text,distance double precision,evidence_sha256 text,images jsonb)`, [job.attemptId, JSON.stringify(retrieval.chunks)]);
}
async function savePacket(tx: Sql, job: ClaimedJob, buffer: EventBuffer, hash: string) {
  await tx.query("INSERT INTO attempt_log_packets(attempt_id,payload,payload_hash,event_count,state) VALUES($1,$2,$3,$4,'retained')",
    [job.attemptId, JSON.stringify(buffer.entries), hash, buffer.entries.length]);
}
export interface CommitObservation { attemptId: string; observed: Date; duration: number }
export async function finalizeBuffered(db: Database, job: ClaimedJob, c: Config, buffer: EventBuffer, text: string, cited: number[], onCommit?: (value: CommitObservation) => void) {
  const hash = sha256(stable(buffer.entries)), started = performance.now();
  const existing = async () => one(db, `SELECT a.id,p.payload_hash,a.content FROM answers a
    JOIN attempt_log_packets p ON p.attempt_id=a.attempt_id JOIN questions q ON q.adopted_answer_id=a.id
    WHERE a.attempt_id=$1 AND q.adopted_attempt_id=$1`, [job.attemptId]);
  let answerId: string;
  try {
    answerId = await db.transaction(async tx => {
      const { retrieval, args } = bufferedCore(job, buffer);
      if (!text.trim() || args[1] !== text || !args[2] || !args[7]) throw new Error("INCOMPLETE_RESULT");
      const chunks = retrieval?.chunks || [];
      const citedChunks = chunks.filter((chunk: Row) => cited.includes(chunk.rank))
        .sort((a: Row, b: Row) => a.rank - b.rank);
      const images = mergeImages(citedChunks.flatMap((chunk: Row) => imagePreviews(chunk.images || [], chunk.rank)));
      const sources = officialSources(citedChunks.map((chunk: Row) => ({rank: chunk.rank, sourceUrl: chunk.source_url})));
      const newAnswerId = id();
      const units = answerUnits(text, job.question.conversation_id, images, c.publicOrigin, sources)
        .map((messages, ordinal) => ({ id: id(), retry_key: id(), ordinal, messages }));
      const result = await one(tx, `WITH existing AS (
        SELECT a.id FROM answers a JOIN attempt_log_packets p ON p.attempt_id=a.attempt_id
        JOIN questions q ON q.adopted_answer_id=a.id AND q.adopted_attempt_id=a.attempt_id
        WHERE a.attempt_id=$1 AND a.content=$2 AND p.payload_hash=$21
      ), eligible AS (
        SELECT j.id AS job_id,q.id AS question_id,q.user_id,q.conversation_id,l.line_user_id
        FROM attempts a JOIN jobs j ON j.id=a.job_id JOIN questions q ON q.id=j.question_id
        JOIN users u ON u.id=q.user_id JOIN line_links l ON l.user_id=u.id
        WHERE a.id=$1 AND j.id=$14 AND j.worker_id=$15 AND j.state='running'
          AND j.lease_until>statement_timestamp() AND a.status='running'
          AND a.worker_started_at>=statement_timestamp()-make_interval(secs=>$16)
          AND u.disabled_at IS NULL AND l.revoked_at IS NULL AND l.blocked_at IS NULL
      ), recorded AS (
        UPDATE attempts SET partial_text=$2,rewritten_query=$3,rewrite_status=$4,rewrite_error_code=$5,
          property_filter=$6,collection=$7,metrics=$8,rag_started_observed_at=$9,first_answer_observed_at=$10,
          generation_completed_at=$11,rag_started_at=$12,persistence_info=persistence_info || $13::jsonb,
          status='completed',answer_saved_at=statement_timestamp()
        FROM eligible WHERE attempts.id=$1 RETURNING attempts.id
      ), evidence AS (
        INSERT INTO chunks(attempt_id,rank,chunk_id,cosine_distance,evidence_sha256,images,is_cited)
        SELECT recorded.id,x.rank,x.chunk_id,x.distance,x.evidence_sha256,coalesce(x.images,'[]'::jsonb),x.rank=ANY($18::integer[])
        FROM recorded CROSS JOIN jsonb_to_recordset($17::jsonb)
          AS x(rank integer,chunk_id text,distance double precision,evidence_sha256 text,images jsonb)
      ), packet AS (
        INSERT INTO attempt_log_packets(attempt_id,payload,payload_hash,event_count,state)
        SELECT id,$20,$21,$22,'retained' FROM recorded
      ), answer AS (
        INSERT INTO answers(id,attempt_id,question_id,content,saved_at)
        SELECT $19,recorded.id,eligible.question_id,$2,statement_timestamp() FROM recorded CROSS JOIN eligible
        RETURNING id,question_id
      ), adopted AS (
        UPDATE questions SET state='sending',adopted_attempt_id=$1,adopted_answer_id=answer.id
        FROM answer WHERE questions.id=answer.question_id RETURNING questions.id
      ), stopped_notice AS (
        UPDATE outbox SET state='cancelled' WHERE question_id IN (SELECT id FROM adopted)
          AND kind='processing' AND state IN ('pending','unknown')
      ), reserved AS (
        INSERT INTO outbox(id,line_user_id,user_id,conversation_id,question_id,answer_id,kind,ordinal,payload,retry_key)
        SELECT x.id,e.line_user_id,e.user_id,e.conversation_id,e.question_id,a.id,'answer',x.ordinal,
          jsonb_build_object('to',e.line_user_id,'messages',x.messages),x.retry_key
        FROM answer a JOIN eligible e ON e.question_id=a.question_id
        CROSS JOIN jsonb_to_recordset($23::jsonb) AS x(id uuid,retry_key uuid,ordinal integer,messages jsonb)
      ), finished AS (
        UPDATE jobs SET state='completed',finished_at=statement_timestamp(),lease_until=NULL
        WHERE id IN (SELECT job_id FROM eligible) AND EXISTS (SELECT 1 FROM adopted)
        RETURNING id
      ), released AS (
        UPDATE gate SET attempt_id=NULL,guard_until=NULL WHERE attempt_id=$1 AND EXISTS (SELECT 1 FROM finished)
      ) SELECT id FROM answer UNION ALL SELECT id FROM existing`,
      [...args, job.id, job.worker_id, c.totalSeconds, JSON.stringify(chunks), cited, newAnswerId,
        JSON.stringify(buffer.entries), hash, buffer.entries.length, JSON.stringify(units)]);
      if (!result) throw new AppError("EXECUTION_LEASE_LOST", 409);
      return result.id as string;
    });
  } catch (error) {
    // An acknowledged SQL failure and an unknown COMMIT result are different.
    // Only an identical, fully adopted durable result resolves an unknown outcome.
    const saved = await existing().catch(() => null);
    if (!saved || saved.payload_hash !== hash || saved.content !== text) throw error;
    answerId = saved.id;
  }
  const observed = new Date(), duration = performance.now() - started;
  if (onCommit) onCommit({ attemptId: job.attemptId, observed, duration });
  else await db.query(`UPDATE attempt_log_packets SET commit_observed_at=coalesce(commit_observed_at,$2),
    commit_duration_ms=coalesce(commit_duration_ms,$3) WHERE attempt_id=$1`, [job.attemptId, observed, duration]).catch(() => {});
  return answerId;
}
export async function failBuffered(db: Database, job: ClaimedJob, buffer: EventBuffer, code: string, upstreamStopped = false) {
  await db.transaction(async tx => {
    const current = await one(tx, "SELECT * FROM jobs WHERE id=$1 AND state='running' AND worker_id=$2", [job.id, job.worker_id]);
    if (!current) return;
    await liveJob(tx, job, new Date());
    await saveCore(tx, job, buffer);
    await savePacket(tx, job, buffer, sha256(stable(buffer.entries)));
    await failIn(tx, current, code, new Date());
    if (upstreamStopped || code === "RAG_REPORTED_ERROR") await tx.query("UPDATE gate SET attempt_id=NULL,guard_until=NULL WHERE attempt_id=$1", [job.attemptId]);
  });
}

/** Works before and after projection, including after a rollback to the legacy writer. */
export async function recordedEvents(db: Sql, attemptId: string): Promise<RecordedEvent[]> {
  const packet = await one(db, "SELECT payload,payload_hash FROM attempt_log_packets WHERE attempt_id=$1", [attemptId]);
  if (packet) {
    if (sha256(stable(packet.payload)) !== packet.payload_hash) throw new AppError("LOG_PACKET_CORRUPT", 503);
    return packet.payload;
  }
  return (await db.query("SELECT payload,observed_at FROM attempt_events WHERE attempt_id=$1 ORDER BY sequence", [attemptId])).rows
    .map(row => ({ payload: row.payload, observedAt: new Date(row.observed_at).toISOString() }));
}
export async function projectLogsOnce(db: Database, now = new Date(), onFailure: () => void = () => {}) {
  let selected: string | undefined;
  try {
    return await db.transaction(async tx => {
      const packet = await one(tx, `SELECT * FROM attempt_log_packets WHERE state='pending' AND next_attempt_at<=$1 ORDER BY created_at,attempt_id LIMIT 1`, [now]);
      if (!packet) return false;
      selected = packet.attempt_id;
      const entries = packet.payload as RecordedEvent[];
      if (!Array.isArray(entries) || entries.length !== packet.event_count || sha256(stable(entries)) !== packet.payload_hash ||
          entries.some((e,i) => e.payload.sequence !== i || e.payload.execution_id !== selected || !Number.isFinite(Date.parse(e.observedAt)))) throw new Error("LOG_PACKET_CORRUPT");
      const conflict = await one(tx, `SELECT e.sequence FROM attempt_events e JOIN jsonb_to_recordset($2::jsonb)
        AS x(payload jsonb,"observedAt" timestamptz) ON e.sequence=(x.payload->>'sequence')::integer
        WHERE e.attempt_id=$1 AND (e.payload<>x.payload OR e.observed_at<>x."observedAt") LIMIT 1`, [selected, JSON.stringify(entries)]);
      if (conflict) throw new Error("LOG_PROJECTION_CONFLICT");
      await tx.query(`INSERT INTO attempt_events(attempt_id,sequence,kind,observed_at,payload)
        SELECT $1,(x.payload->>'sequence')::integer,x.payload->>'type',x."observedAt",x.payload
        FROM jsonb_to_recordset($2::jsonb) AS x(payload jsonb,"observedAt" timestamptz)
        ON CONFLICT(attempt_id,sequence) DO NOTHING`, [selected, JSON.stringify(entries)]);
      await tx.query("UPDATE attempt_log_packets SET state='done',projected_at=$2,error_code=NULL,tries=tries+1 WHERE attempt_id=$1", [selected, now]);
      return true;
    });
  } catch {
    onFailure();
    if (selected) await db.transaction(tx => tx.query(`UPDATE attempt_log_packets SET tries=tries+1,
      state=CASE WHEN tries>=4 THEN 'failed' ELSE 'pending' END,next_attempt_at=$2,error_code='LOG_PROJECTION_FAILED'
      WHERE attempt_id=$1 AND state='pending'`, [selected, new Date(+now + 30000)])).catch(() => {});
    return false;
  }
}
export async function retryLogProjection(db: Database, attemptId: string) {
  return db.transaction(async tx => {
    const row = await one(tx, "SELECT state FROM attempt_log_packets WHERE attempt_id=$1", [attemptId]);
    if (!row) throw new AppError("NOT_FOUND", 404);
    if (row.state !== "done") {
      await tx.query("UPDATE attempt_log_packets SET state='pending',tries=0,next_attempt_at=$2,error_code=NULL WHERE attempt_id=$1", [attemptId, new Date()]);
      await tx.query("INSERT INTO audit(id,operation,target_id) VALUES($1,'log_projection_retried',$2)", [id(), attemptId]);
    }
    return { queued: row.state !== "done" };
  });
}
