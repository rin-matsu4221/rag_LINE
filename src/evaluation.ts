import { AppError, sha256 } from "./config";
import type { Database, Row } from "./db";
import { one, stable, uuid } from "./research";

const metrics = ["faithfulness", "answer_relevancy", "contextual_relevancy"] as const;
const statusField = { faithfulness: "faithfulnessStatus", answer_relevancy: "answerRelevancyStatus", contextual_relevancy: "contextualRelevancyStatus" };
function configVersion(value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_.-]{1,64}$/.test(value)) throw new AppError("INVALID_CONFIG_VERSION"); return value;
}
export async function exportEvaluation(db: Database, version: string, after?: string) {
  configVersion(version); if (after) uuid(after);
  const runs = (await db.query(`SELECT t.*,q.content AS original_query,c.embedding_model,a.content AS actual_output FROM attempts t
    JOIN questions q ON q.adopted_attempt_id=t.id JOIN answers a ON a.id=q.adopted_answer_id
    JOIN conversations c ON c.id=q.conversation_id WHERE t.status='completed' AND q.state='delivered' AND t.snapshot->>'collectionMode'='experiment'
    AND coalesce((t.property_filter->>'clarification_requested')::boolean,false)=false
    AND ($1::uuid IS NULL OR t.id>$1::uuid) ORDER BY t.id LIMIT 21`, [after || null])).rows;
  const page = runs.slice(0, 20), output: Row[] = [];
  for (const run of page) {
    const chunks = (await db.query("SELECT chunk_id,rank,evidence_sha256 FROM chunks WHERE attempt_id=$1 ORDER BY rank", [run.id])).rows;
    const existing = (await db.query("SELECT metric,status FROM rag_evaluations WHERE attempt_id=$1 AND config_version=$2", [run.id, version])).rows;
    output.push({ id: run.id, embedding_model: run.embedding_model, collection: run.collection,
      rewritten_query: run.rewritten_query, actual_output: run.actual_output, chunks,
      prompt_version: run.snapshot.promptVersion, corpus_binding: run.snapshot.corpusBinding, response_model: run.metrics.response_model, reasoning_effort: run.metrics.reasoning_effort,
      evaluation: Object.fromEntries(existing.map(r => [statusField[r.metric as keyof typeof statusField], r.status])) });
  }
  return { dataset: "rag-line-research-v1", runs: output, nextCursor: runs.length > 20 ? page.at(-1)!.id : null };
}
export async function saveRagEvaluation(db: Database, body: Row, now: Date) {
  const runId = uuid(body.run_id), version = configVersion(body.config_version);
  if (body.deepeval_version !== "4.2.8" || !body.metrics || Object.keys(body.metrics).some(k => !metrics.includes(k as typeof metrics[number]))) throw new AppError("INVALID_EVALUATION_CONFIG");
  return db.transaction(async tx => {
    const run = await one(tx, `SELECT t.* FROM attempts t JOIN questions q ON q.adopted_attempt_id=t.id
      WHERE t.id=$1 AND t.status='completed' AND q.state='delivered' AND t.snapshot->>'collectionMode'='experiment' AND coalesce((t.property_filter->>'clarification_requested')::boolean,false)=false`, [runId]);
    if (!run) throw new AppError("NOT_EVALUATION_TARGET", 409);
    if (body.evaluation_model !== run.metrics.response_model || body.reasoning_effort !== run.metrics.reasoning_effort) throw new AppError("JUDGE_MUST_MATCH_GENERATION", 409);
    const settings = { model: body.evaluation_model, effort: body.reasoning_effort, deepeval: "4.2.8", metrics,
      include_reason: true, strict_mode: false, async_mode: true, eval_mode: "llm", evidence: "saved-id-and-versioned-hash", dataset: "line-adopted-delivered-v1" };
    const hash = sha256(stable(settings)), existing = await one(tx, "SELECT settings_hash FROM evaluation_configs WHERE version=$1", [version]);
    if (existing && existing.settings_hash !== hash) throw new AppError("CONFIG_VERSION_CONFLICT", 409);
    if (!existing) await tx.query("INSERT INTO evaluation_configs(version,settings_hash,settings) VALUES($1,$2,$3)", [version, hash, JSON.stringify(settings)]);
    for (const key of metrics) {
      const value = body.metrics[key]; if (!value) continue;
      if (!["completed", "failed", "not_applicable"].includes(value.status) ||
          (value.status === "completed" && (typeof value.score !== "number" || !Number.isFinite(value.score) || value.score < 0 || value.score > 1)) ||
          (value.status !== "completed" && value.score != null)) throw new AppError("INVALID_METRIC");
      await tx.query(`INSERT INTO rag_evaluations(attempt_id,config_version,metric,status,score,evaluated_at) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(attempt_id,config_version,metric) DO UPDATE SET status=excluded.status,score=excluded.score,evaluated_at=excluded.evaluated_at
        WHERE rag_evaluations.status IN ('pending','failed')`, [runId, version, key, value.status, value.status === "completed" ? value.score : null, now]);
    }
    return { saved: true };
  });
}
