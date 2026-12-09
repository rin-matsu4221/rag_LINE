// One development conversation, anchored to the evaluation already verified with the user.
// No participant/LINE IDs, question UUIDs, or credentials enter the exported artifact.
import { writeFileSync } from "node:fs";
import { database } from "../src/runtime";
import { readEvidence } from "../src/runtime";
import { evidenceHash } from "../apps/web/src/lib/run-policy";
const redact = (text: string | null) => text?.replace(/U[0-9a-f]{32}\b/gi, "[LINE識別子]")
  .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "[内部識別子]")
  .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[メールアドレス]")
  .replace(/\b0\d{1,4}-\d{1,4}-\d{3,4}\b/g, "[電話番号]") ?? null;
let db;
try {
  db = await database();
  const targets = (await db.query(`SELECT e.conversation_id,e.version,e.evaluated_at,e.resolution,e.accuracy_completeness,
    e.usefulness,e.evidence,e.perceived_speed,e.comment,c.started_at,c.ended_at,c.status,c.embedding_model,
    c.snapshot->>'collectionMode' AS mode,c.snapshot->>'promptVersion' AS prompt_version,c.snapshot->>'answerModel' AS answer_model
    FROM evaluations e JOIN conversations c ON c.id=e.conversation_id
    WHERE e.evaluated_at >= $1 AND e.evaluated_at < $1::timestamptz+interval '1 second'`, ["2026-11-07T04:11:23Z"])).rows;
  if (targets.length !== 1 || targets[0].mode !== "development") throw new Error("AMBIGUOUS_OR_NON_DEVELOPMENT_TARGET");
  const target = targets[0];
  const turns = (await db.query(`SELECT q.sequence,q.content AS question,a.content AS answer,q.state,q.accepted_at,
    q.acceptance_to_line_api_ms,t.number AS adopted_attempt,t.rewritten_query,t.property_filter,
    t.metrics->'timings' AS timings,t.metrics->'line_measurements' AS generation_measurements,
    t.worker_started_at,t.job_wait_ms,
    jsonb_build_object('mode',t.persistence_info->'mode','version',t.persistence_info->'version') AS persistence,
    extract(epoch FROM(t.answer_saved_at-t.generation_completed_at))*1000 AS generation_to_save_ms,
    extract(epoch FROM((SELECT max(o.accepted_at) FROM outbox o WHERE o.answer_id=a.id AND o.kind='answer')-t.worker_started_at))*1000 AS adopted_attempt_to_line_api_ms,
    (SELECT count(*)::integer FROM jobs j WHERE j.question_id=q.id) AS generation_attempts,
    (SELECT sum(o.attempt_count)::integer FROM outbox o WHERE o.answer_id=a.id AND o.kind='answer') AS send_attempts,
    (SELECT count(*)::integer FROM outbox o WHERE o.answer_id=a.id AND o.kind='answer') AS send_units,
    (SELECT jsonb_agg(jsonb_build_object('status',x.status,'code',x.error_code) ORDER BY x.number) FROM attempts x WHERE x.question_id=q.id) AS attempts
    FROM questions q LEFT JOIN answers a ON a.id=q.adopted_answer_id LEFT JOIN attempts t ON t.id=q.adopted_attempt_id
    WHERE q.conversation_id=$1 ORDER BY q.sequence`, [target.conversation_id])).rows;
  const report = {
    exportedAt: new Date().toISOString(), mode: target.mode,
    conversation: { startedAt: target.started_at, endedAt: target.ended_at, status: target.status, embeddingModel: target.embedding_model, answerModel: target.answer_model, promptVersion: target.prompt_version },
    evaluation: { savedAt: target.evaluated_at, version: target.version, ratings: Object.fromEntries(["resolution", "accuracy_completeness", "usefulness", "evidence", "perceived_speed"].map(k => [k, target[k]])), comment: redact(target.comment) },
    turns: turns.map(t => ({ ...t, question: redact(t.question), answer: redact(t.answer), rewritten_query: redact(t.rewritten_query),
      primaryLatencyEligible: t.state === "delivered" && t.adopted_attempt === 1 && t.send_attempts === t.send_units })),
    researchRowsWritten: false,
  };
  const savedChunks = (await db.query(`SELECT q.sequence,c.embedding_model,t.snapshot->>'promptVersion' AS prompt_version,
    ch.rank,ch.is_cited,ch.chunk_id,ch.evidence_sha256 FROM chunks ch JOIN attempts t ON t.id=ch.attempt_id
    JOIN questions q ON q.adopted_attempt_id=t.id JOIN conversations c ON c.id=q.conversation_id
    WHERE q.conversation_id=$1 ORDER BY q.sequence,ch.rank`, [target.conversation_id])).rows;
  const sources: { label: string; propertyName: string | null; text: string | null }[] = [];
  const restored = new Map<string, { label: string; text: string; propertyName: unknown }>();
  const unique = [...new Set(savedChunks.map(c => c.chunk_id as string))];
  for (let offset = 0; offset < unique.length; offset += 5) {
    const chunks = await readEvidence(target.embedding_model, unique.slice(offset, offset + 5));
    for (const chunk of chunks) {
      const label = `S${sources.length + 1}`;
      restored.set(chunk.chunk_id, { label, text: chunk.source_text, propertyName: chunk.property_name });
      sources.push({ label, propertyName: typeof chunk.property_name === "string" ? chunk.property_name : null, text: redact(chunk.source_text) });
    }
  }
  const turnEvidence = savedChunks.map(c => {
    const source = restored.get(c.chunk_id);
    return { sequence: c.sequence, rank: c.rank, source: source?.label, cited: c.is_cited,
      hashMatches: !!source && evidenceHash(source.text, source.propertyName, c.prompt_version) === c.evidence_sha256 };
  });
  const expanded = { ...report, turnEvidence, sources };
  writeFileSync("artifacts/trial-conversation-analysis-2026-11-07.json", JSON.stringify(expanded, null, 2));
  console.log(JSON.stringify({ exported: true, turnCount: turns.length, deliveredTurns: turns.filter(t => t.state === "delivered").length,
    primaryLatencyTurns: report.turns.filter(t => t.primaryLatencyEligible).length, ratings: report.evaluation.ratings,
    commentCharacters: report.evaluation.comment?.length || 0, restoredSources: sources.length,
    allSavedEvidenceHashesMatch: turnEvidence.every(c => c.hashMatches), researchRowsWritten: false }));
} catch { console.error("TRIAL_ANALYSIS_EXPORT_FAILED: private content suppressed"); process.exitCode = 1; }
finally { await db?.close(); }
