import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import eventSchema from "../schemas/rag-event.schema.json";
import requestSchema from "../schemas/rag-request.schema.json";
import spec from "../research-spec.json";
import type { RagEvent } from "./generated/rag-event";
import type { RagRequest } from "./generated/rag-request";

export type { RagEvent, RagRequest };
export const researchSpec = spec;

const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
const validEvent = ajv.compile<RagEvent>(eventSchema);
const validRequest = ajv.compile<RagRequest>(requestSchema);

// Pydantic cross-field validators cannot be represented in JSON Schema.
// Mirror those invariants here, with shared fixtures to guard drift.
export function isRagEvent(value: unknown): value is RagEvent {
  if (!validEvent(value)) return false;
  if (value.type === "rewrite") {
    if (value.rewrite_status !== "success" && value.original_query !== value.rewritten_query) return false;
    if ((value.rewrite_status === "failed") !== Boolean(value.rewrite_error_code)) return false;
    if (value.rewrite_status === "skipped" && value.rewrite_ms !== 0) return false;
    if (value.clarification_question && (value.rewrite_status !== "unchanged" || value.original_query !== value.rewritten_query)) return false;
  }
  if (value.type === "retrieval") {
    if (value.chunks.some((chunk, i) => chunk.rank !== i + 1)) return false;
    if (new Set(value.chunks.map((chunk) => chunk.chunk_id)).size !== value.chunks.length) return false;
  }
  return true;
}

export function isRagRequest(value: unknown): value is RagRequest {
  return validRequest(value) && value.history.length % 2 === 0 && value.history.every((message, i) =>
    message.role === (i % 2 === 0 ? "user" : "assistant"));
}

export function modelDefinition(id: string, options: { allowLegacy?: boolean } = {}) {
  const model = spec.models.find((item) => item.id === id)
    ?? (options.allowLegacy ? spec.legacy_models.find((item) => item.id === id) : undefined);
  if (!model) throw new Error("UNKNOWN_EMBEDDING_MODEL");
  return model;
}
