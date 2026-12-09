import binding from "../../../../packages/contracts/vector-store.json";
import history from "../../../../packages/contracts/vector-history.json";
import { createHash } from "node:crypto";
import type { ImageRef } from "../../../../src/media";
import { modelDefinition } from "@research/contracts";

type Document = { _id: string; original_metadata_json: string };
type CorpusBinding = { namespace: string; api_version: string; models: Record<string, { host: string }> };
export async function restorePineconeChunks(env: NodeJS.ProcessEnv, model: string, ids: string[], corpusBinding?: string) {
  if (ids.length === 0) return [];
  if (ids.length > 5 || new Set(ids).size !== ids.length) throw new Error("INVALID_CHUNK_IDS");
  modelDefinition(model, { allowLegacy: true });
  const currentHash = createHash("sha256").update(JSON.stringify(binding, null, 2)+"\n").digest("hex");
  const selected = !corpusBinding || corpusBinding === currentHash ? binding :
    (history.bindings as Record<string, CorpusBinding>)[corpusBinding];
  if (!selected) throw new Error("UNKNOWN_SAVED_CORPUS");
  const entry = (selected.models as Record<string, { host: string }>)[model];
  if (!entry || !/^[a-zA-Z0-9.-]+\.pinecone\.io$/.test(entry.host) || !env.PINECONE_API_KEY) throw new Error("PINECONE_NOT_CONFIGURED");
  const response = await fetch(`https://${entry.host}/namespaces/${encodeURIComponent(selected.namespace)}/documents/fetch`, {
    method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(30000),
    headers: { "Api-Key": env.PINECONE_API_KEY, "X-Pinecone-Api-Version": selected.api_version, "Content-Type": "application/json" },
    body: JSON.stringify({ ids, include_fields: ["original_metadata_json"] }),
  });
  if (!response.ok) throw new Error("CITATION_UNAVAILABLE");
  const { documents } = await response.json() as { documents: Record<string, Document> };
  return ids.map(id => {
    const doc = documents[id];
    if (!doc || doc._id !== id) throw new Error("CITATION_UNAVAILABLE");
    const metadata = JSON.parse(doc.original_metadata_json);
    if (!metadata || typeof metadata.source_text !== "string" || !metadata.source_text.trim()) throw new Error("CITATION_UNAVAILABLE");
    return { chunk_id: id, source_text: metadata.source_text as string, property_name: metadata.property_name as unknown, context: metadata.context as unknown,
      images: (metadata.images || []) as ImageRef[], source_url: typeof metadata.source_url === "string" ? metadata.source_url : undefined };
  });
}
