import { CloudClient } from "chromadb";
import { restoreChunks } from "../apps/web/src/lib/chroma-reader";
import { restorePineconeChunks } from "../apps/web/src/lib/pinecone-reader";
import { evidenceHash } from "../apps/web/src/lib/run-policy";
import { AppError } from "./config";
import type { Database } from "./db";
import { activeUser, one, owned, uuid } from "./research";
import { imagePreviews, mergeImages, type ImageRef } from "./media";

export type EvidenceReader = (model: string, ids: string[], corpusBinding?: string) => Promise<{ chunk_id: string; source_text: string; property_name?: unknown; context?: unknown; images?: ImageRef[]; source_url?: string }[]>;
export function evidenceReader(env: NodeJS.ProcessEnv): EvidenceReader {
  let client: CloudClient | undefined;
  return async (model, ids, corpusBinding) => {
    if (env.VECTOR_BACKEND === "pinecone") return restorePineconeChunks(env, model, ids, corpusBinding);
    if (env.VECTOR_BACKEND && env.VECTOR_BACKEND !== "chroma") throw new AppError("EVIDENCE_UNAVAILABLE", 503);
    if (!env.CHROMA_API_KEY || !env.CHROMA_TENANT || !env.CHROMA_DATABASE) throw new AppError("EVIDENCE_UNAVAILABLE", 503);
    client ||= new CloudClient({ apiKey: env.CHROMA_API_KEY, tenant: env.CHROMA_TENANT, database: env.CHROMA_DATABASE });
    return (await restoreChunks(client, model, ids)).map(r => ({ ...r, source_text: r.source_text as string }));
  };
}
export async function conversationView(db: Database, userId: string, cid: string) {
  const conv = await owned(db, userId, cid);
  const messages = (await db.query(`SELECT q.id,q.content AS question,q.state,a.id AS answer_id,a.content AS answer
    FROM questions q LEFT JOIN answers a ON a.id=q.adopted_answer_id WHERE q.conversation_id=$1 ORDER BY q.sequence`, [cid])).rows;
  const last = await one(db, "SELECT version,resolution,accuracy_completeness,usefulness,evidence,perceived_speed,comment FROM evaluations WHERE conversation_id=$1 ORDER BY version DESC LIMIT 1", [cid]);
  return { id: conv.id, status: conv.status, startedAt: conv.started_at, endedAt: conv.ended_at,
    evaluation: last || null, messages: messages.map(m => ({ id: m.id, question: m.question, answerId: m.answer_id, answer: m.answer, state: m.state })) };
}
export async function answerView(db: Database, userId: string, answerId: string, reader: EvidenceReader) {
  const { row, verified } = await answerSources(db, userId, answerId, reader, true);
  const citations = verified.map(({ rank, sourceUrl, source }) => ({
    rank, sourceUrl, propertyName: typeof source.property_name === "string" ? source.property_name : null,
    sourceText: source.source_text, images: imagePreviews(source.images || [], rank),
  }));
  return { id: row.id, conversationId: row.conversation_id, question: row.question, answer: row.content, state: row.state, citations,
    images: mergeImages(citations.flatMap(c => c.images)) };
}
export async function answerSourceLinks(db: Database, userId: string, answerId: string, reader: EvidenceReader) {
  const { verified } = await answerSources(db, userId, answerId, reader, false);
  return { citations: verified.map(({ rank, sourceUrl }) => ({ rank, sourceUrl })) };
}
async function answerSources(db: Database, userId: string, answerId: string, reader: EvidenceReader, includeAnswer: boolean) {
  await activeUser(db, userId);
  const answerFields = includeAnswer ? "a.id,a.content,q.content AS question,q.state,q.conversation_id," : "";
  const row = await one(db, `SELECT ${answerFields} c.embedding_model,t.id AS attempt_id,t.snapshot
    FROM answers a JOIN questions q ON q.adopted_answer_id=a.id JOIN conversations c ON c.id=q.conversation_id
    JOIN attempts t ON t.id=a.attempt_id WHERE a.id=$1 AND q.user_id=$2 AND t.status='completed'`, [uuid(answerId), userId]);
  if (!row) throw new AppError("NOT_FOUND", 404);
  const saved = (await db.query("SELECT rank,chunk_id,evidence_sha256 FROM chunks WHERE attempt_id=$1 AND is_cited=true ORDER BY rank", [row.attempt_id])).rows;
  if (!saved.length) return { row, verified: [] };
  let restored: Awaited<ReturnType<EvidenceReader>>;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    restored = await Promise.race([
      reader(row.embedding_model, saved.map(r => r.chunk_id), row.snapshot.corpusBinding),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("EVIDENCE_TIMEOUT")), 30000); timeout.unref(); }),
    ]);
  } catch { throw new AppError("EVIDENCE_UNAVAILABLE", 503); }
  finally { clearTimeout(timeout); }
  const verified = saved.map(chunk => {
    const source = restored.find(r => r.chunk_id === chunk.chunk_id);
    if (!source || typeof source.source_text !== "string" || !source.source_text.trim()) throw new AppError("EVIDENCE_UNAVAILABLE", 503);
    if (evidenceHash(source.source_text, source.property_name, row.snapshot.promptVersion, source.images || []) !== chunk.evidence_sha256) throw new AppError("EVIDENCE_CHANGED", 409);
    return { rank: Number(chunk.rank), sourceUrl: source.source_url?.startsWith("https://") ? source.source_url : null, source };
  });
  // Recheck revocation after the external read too.
  await activeUser(db, userId);
  return { row, verified };
}
