// Read-only diagnostics. Never select question/answer text, tokens, LINE IDs or participant IDs.
import { writeFileSync } from "node:fs";
import { database } from "../src/runtime";

let db;
try {
  db = await database();
  const rows = (await db.query(`
    SELECT t.worker_started_at AS started_at,t.status,q.state,c.embedding_model,
      t.number AS generation_attempt,t.job_wait_ms,t.persistence_info,
      p.state AS log_projection_state,p.commit_duration_ms,
      t.metrics->'timings' AS rag_timings,
      (t.metrics->'line_measurements'->>'server_ttft_ms')::double precision AS server_ttft_ms,
      (t.metrics->'line_measurements'->>'rag_processing_ms')::double precision AS rag_processing_ms,
      extract(epoch FROM (t.rag_request_started_at-t.worker_started_at))*1000 AS worker_to_request_ms,
      extract(epoch FROM (t.answer_saved_at-t.generation_completed_at))*1000 AS generation_to_saved_ms,
      extract(epoch FROM (o.accepted_at-t.answer_saved_at))*1000 AS saved_to_line_api_ms,
      extract(epoch FROM (o.accepted_at-q.accepted_at))*1000 AS question_to_line_api_ms,
      extract(epoch FROM (q.accepted_at-w.received_at))*1000 AS webhook_to_question_ms,
      extract(epoch FROM (o.accepted_at-w.received_at))*1000 AS webhook_to_line_api_ms,
      extract(epoch FROM (e.last_delta-e.first_delta))*1000 AS observed_delta_span_ms,
      e.delta_count,e.event_count,o.send_attempts,o.line_network_ms,
      length(a.content) AS answer_characters,t.error_code
    FROM attempts t JOIN questions q ON q.id=t.question_id
    JOIN conversations c ON c.id=q.conversation_id
    LEFT JOIN answers a ON a.attempt_id=t.id
    LEFT JOIN attempt_log_packets p ON p.attempt_id=t.id
    LEFT JOIN LATERAL (
      SELECT min(received_at) AS received_at FROM webhook_events WHERE question_id=q.id
    ) w ON true
    LEFT JOIN LATERAL (
      SELECT count(*)::integer AS event_count,count(*) FILTER(WHERE kind='delta')::integer AS delta_count,
        min(observed_at) FILTER(WHERE kind='delta') AS first_delta,
        max(observed_at) FILTER(WHERE kind='delta') AS last_delta
      FROM (
        SELECT (x.value->'payload'->>'type') AS kind,(x.value->>'observedAt')::timestamptz AS observed_at
        FROM jsonb_array_elements(p.payload) x
        UNION ALL
        SELECT kind,observed_at FROM attempt_events WHERE attempt_id=t.id AND p.attempt_id IS NULL
      ) source_events
    ) e ON true
    LEFT JOIN LATERAL (
      SELECT CASE WHEN bool_and(b.state='accepted') THEN max(b.accepted_at) ELSE NULL END AS accepted_at,
        sum(b.attempt_count)::integer AS send_attempts,
        (SELECT sum(s.duration_ms) FROM send_attempts s JOIN outbox b2 ON b2.id=s.outbox_id WHERE b2.answer_id=a.id) AS line_network_ms
      FROM outbox b WHERE b.answer_id=a.id
    ) o ON true
    WHERE t.worker_started_at>now()-interval '7 days'
    ORDER BY t.worker_started_at DESC LIMIT 30
  `)).rows;
  const completed = rows.filter(row => row.state === "delivered" && row.generation_attempt === 1 && row.send_attempts === 1);
  const median = (values: number[]) => {
    values.sort((a,b) => a-b); const n=values.length;
    return n ? (n%2 ? values[(n-1)/2] : (values[n/2-1]+values[n/2])/2) : null;
  };
  const fields = ["job_wait_ms","worker_to_request_ms","server_ttft_ms","rag_processing_ms","generation_to_saved_ms","saved_to_line_api_ms","question_to_line_api_ms","webhook_to_question_ms","webhook_to_line_api_ms","line_network_ms","delta_count","answer_characters"];
  const summary = Object.fromEntries(fields.map(key => [key, median(completed.filter(row=>row[key]!=null).map(row=>Number(row[key])))]));
  const byPersistence = Object.fromEntries([...new Set(completed.map(row=>`${row.persistence_info.mode}-v${row.persistence_info.version}`))].map(version=>{
    const group=completed.filter(row=>`${row.persistence_info.mode}-v${row.persistence_info.version}`===version);
    return [version,{count:group.length,median:Object.fromEntries(fields.map(key=>[key,median(group.filter(row=>row[key]!=null).map(row=>Number(row[key])))]))}];
  }));
  const report = { checkedAt: new Date().toISOString(), window: "last-7-days-latest-30-attempts", sampleCount: rows.length,
    firstAttemptDeliveredCount: completed.length, median: summary, byPersistence, samples: rows,
    limitation: "LINE API acceptance is not handset display; no Web database or text read; no matched-question benchmark.", researchRowsWritten: false };
  writeFileSync("artifacts/latency-diagnostic.json", JSON.stringify(report,null,2));
  console.log(JSON.stringify(report));
} catch { console.error("LATENCY_DIAGNOSTIC_FAILED: credentials and upstream details suppressed"); process.exitCode=1; }
finally { await db?.close(); }
