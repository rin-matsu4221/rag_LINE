// Read-only development export. Formal evaluation selection and storage stay unchanged.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { database, readEvidence } from "../src/runtime";
import { evidenceHash } from "../apps/web/src/lib/run-policy";
import { modelDefinition } from "@research/contracts";
import { sha256 } from "../src/config";

const output = resolve("artifacts/deepeval-development-2026-11-09/input.json");
let db;
try {
  if (existsSync(output)) throw new Error("SNAPSHOT_ALREADY_EXISTS");
  db = await database();
  const rows = (await db.query(`SELECT q.sequence,q.accepted_at,q.state,a.content AS actual_output,
    q.content AS original_query,t.rewritten_query,t.number AS generation_attempt,c.embedding_model,
    c.snapshot->>'collectionMode' AS collection_mode,c.snapshot->>'promptVersion' AS prompt_version,
    t.metrics->>'response_model' AS response_model,t.metrics->>'reasoning_effort' AS reasoning_effort,
    c.started_at AS conversation_started_at,c.ended_at AS conversation_ended_at,
    (SELECT jsonb_agg(jsonb_build_object('rank',ch.rank,'chunk_id',ch.chunk_id,'evidence_sha256',ch.evidence_sha256,'cited',ch.is_cited) ORDER BY ch.rank)
      FROM chunks ch WHERE ch.attempt_id=t.id) AS chunks
    FROM questions q JOIN answers a ON a.id=q.adopted_answer_id JOIN attempts t ON t.id=q.adopted_attempt_id
    JOIN conversations c ON c.id=q.conversation_id
    WHERE c.snapshot->>'collectionMode'='development' AND c.status='ended' AND q.state='delivered' AND t.status='completed'
    AND coalesce((t.property_filter->>'clarification_requested')::boolean,false)=false
    ORDER BY c.started_at,q.sequence`)).rows;
  const evidence = new Map<string, { alias: string; metadata: { source_text: string; property_name: string | null } }>();
  const models = [...new Set(rows.map(r => r.embedding_model as string))];
  for (const model of models) {
    const ids = [...new Set(rows.filter(r => r.embedding_model === model).flatMap(r => (r.chunks || []).map((c: { chunk_id: string }) => c.chunk_id)))] as string[];
    for (let offset = 0; offset < ids.length; offset += 5) {
      for (const chunk of await readEvidence(model, ids.slice(offset, offset + 5))) {
        evidence.set(`${model}:${chunk.chunk_id}`, { alias: `source-${String(evidence.size + 1).padStart(3,"0")}`,
          metadata: { source_text: chunk.source_text, property_name: typeof chunk.property_name === "string" ? chunk.property_name : null } });
      }
    }
  }
  const conversations = [...new Set(rows.map(r => new Date(r.conversation_started_at).toISOString()))];
  const cases = rows.map((row, i) => {
    const chunks = (row.chunks || []).map((c: { rank: number; chunk_id: string; evidence_sha256: string; cited: boolean }, index: number) => {
      const source = evidence.get(`${row.embedding_model}:${c.chunk_id}`);
      if (c.rank !== index + 1 || !source || evidenceHash(source.metadata.source_text, source.metadata.property_name, row.prompt_version) !== c.evidence_sha256) throw new Error("SAVED_EVIDENCE_CHANGED");
      return { rank: c.rank, chunk_id: source.alias, evidence_sha256: c.evidence_sha256, cited: c.cited };
    });
    return { case_id: `case-${String(i + 1).padStart(3,"0")}`, conversation: `conversation-${conversations.indexOf(new Date(row.conversation_started_at).toISOString()) + 1}`,
      sequence: row.sequence, collection_mode: row.collection_mode, embedding_model: row.embedding_model,
      collection: modelDefinition(row.embedding_model).collection, prompt_version: row.prompt_version,
      response_model: row.response_model, reasoning_effort: row.reasoning_effort, generation_attempt: row.generation_attempt,
      original_query: row.original_query, rewritten_query: row.rewritten_query, actual_output: row.actual_output, chunks };
  });
  const snapshot = { dataset: "rag-line-development-evaluation-v1", exported_at: new Date().toISOString(), mode: "development",
    selection: "ended-development-conversations/adopted-completed-and-line-api-accepted/non-clarification", input_policy: "rewritten-query-single-turn",
    cases, sources: Object.fromEntries([...evidence.values()].map(s => [s.alias, s.metadata])),
    human_ratings: "excluded: known test values", research_rows_written: false };
  const text = JSON.stringify(snapshot, null, 2);
  mkdirSync(resolve(output, ".."), { recursive: true }); writeFileSync(output, text, { flag: "wx" });
  console.log(JSON.stringify({ exported: true, cases: cases.length, conversations: conversations.length, models,
    judgeModels: [...new Set(cases.map(c => c.response_model))], sourceCount: evidence.size, sha256: sha256(text), researchRowsWritten: false }));
} catch { console.error("DEVELOPMENT_EVALUATION_EXPORT_FAILED: private details suppressed"); process.exitCode = 1; }
finally { await db?.close(); }
