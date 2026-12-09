// Read-only: project no participant identifiers, prompts, answers or provider bodies.
import { database } from "../src/runtime";
let db;
try {
  db = await database();
  const attempts = (await db.query(`SELECT t.worker_started_at,t.status,t.error_code,t.job_wait_ms,
    t.snapshot->>'promptVersion' AS prompt_version,c.embedding_model,
    extract(epoch FROM (j.finished_at-j.started_at)) AS duration_seconds,
    p.event_count,
    (SELECT jsonb_agg(x.value->'payload'->>'type' ORDER BY x.ordinality)
      FROM jsonb_array_elements(p.payload) WITH ORDINALITY x(value,ordinality)
      WHERE x.value->'payload'->>'type'<>'delta') AS stages,
    (SELECT jsonb_build_object('code',x.value->'payload'->>'code','stage',x.value->'payload'->>'stage')
      FROM jsonb_array_elements(p.payload) x WHERE x.value->'payload'->>'type'='error' LIMIT 1) AS upstream_error
    FROM attempts t JOIN jobs j ON j.id=t.job_id JOIN questions q ON q.id=t.question_id
    JOIN conversations c ON c.id=q.conversation_id LEFT JOIN attempt_log_packets p ON p.attempt_id=t.id
    ORDER BY t.worker_started_at DESC LIMIT 8`)).rows;
  const jobs = (await db.query("SELECT state,count(*)::integer AS count FROM jobs GROUP BY state")).rows;
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), attempts, jobs, researchRowsWritten: false }));
} catch { console.error("FAILURE_DIAGNOSTIC_UNAVAILABLE"); process.exitCode = 1; }
finally { await db?.close(); }
