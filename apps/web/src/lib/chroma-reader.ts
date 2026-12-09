import type { CloudClient, EmbeddingFunction } from "chromadb";
import { modelDefinition } from "@research/contracts";

export const readOnlyEmbeddingFunction: EmbeddingFunction = {
  name: "read-only-no-embedding",
  async generate() { throw new Error("EMBEDDING_FORBIDDEN_FOR_CITATION_RESTORE"); },
};

/** Server helper only; API caller must resolve IDs from owned, actually cited saved chunks. */
export async function restoreChunks(client: Pick<CloudClient, "getCollection">, modelId: string, ids: string[]) {
  if (ids.length === 0) return [];
  if (ids.length > 5 || new Set(ids).size !== ids.length) throw new Error("INVALID_CHUNK_IDS");
  const definition = modelDefinition(modelId, { allowLegacy: true });
  try {
    const collection = await client.getCollection({ name: definition.collection, embeddingFunction: readOnlyEmbeddingFunction });
    const result = await collection.get({ ids, include: ["documents", "metadatas"] });
    const restored = new Map(result.ids.map((id, i) => [id, {
      chunk_id: id, source_text: result.metadatas[i]?.source_text,
      property_name: result.metadatas[i]?.property_name, context: result.metadatas[i]?.context,
    }]));
    return ids.map((id) => {
      const chunk = restored.get(id);
      if (!chunk || typeof chunk.source_text !== "string" || !chunk.source_text.trim()) {
        throw new Error("CHROMA_CHUNK_MISSING");
      }
      return chunk;
    });
  } catch {
    throw new Error("CITATION_UNAVAILABLE");
  }
}
