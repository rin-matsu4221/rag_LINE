import { createHash } from "node:crypto";
import { modelDefinition, type RagEvent } from "@research/contracts";
export function evidenceContent(text: string, propertyName: unknown, promptVersion: string, images: { id: string; sha256: string; display_sha256: string }[] = []) {
  const version = /^rag-answer-v([0-9]+)$/.exec(promptVersion);
  const value = { property_name: typeof propertyName === "string" ? propertyName : null, source_text: text };
  if (version && Number(version[1]) >= 8) return JSON.stringify({ ...value, images: [...images].sort((a,b)=>a.id.localeCompare(b.id)).map(i=>({ id:i.id,sha256:i.sha256,display_sha256:i.display_sha256 })) });
  return version && Number(version[1]) >= 5 ? JSON.stringify(value) : text;
}
export function evidenceHash(text: string, propertyName: unknown = null, promptVersion = "rag-answer-v4", images: { id: string; sha256: string; display_sha256: string }[] = []) {
  return createHash("sha256").update(evidenceContent(text, propertyName, promptVersion, images), "utf8").digest("hex");
}
export function citedRanks(text: string, count: number) {
  const ranks = [...new Set([...text.matchAll(/\[([0-9]+)\]/g)].map((match) => Number(match[1])))].sort((a, b) => a - b);
  if (ranks.some((rank) => !Number.isInteger(rank) || rank < 1 || rank > count)) throw new Error("INVALID_CITATION");
  return ranks;
}
export class RunProtocol {
  started = false;
  rewritten = false;
  retrieved = false;
  metrics = false;
  terminal = false;
  count = 0;
  text = "";
  clarificationQuestion: string | null = null;
  constructor(private query: string, private model: string, private effort: string, private promptVersion: string) {}
  accept(event: RagEvent) {
    if (this.terminal) throw new Error("EVENT_AFTER_TERMINAL");
    switch (event.type) {
      case "started":
        if (this.started) throw new Error("DUPLICATE_STARTED");
        this.started = true; break;
      case "rewrite":
        if (!this.started || this.rewritten || event.original_query !== this.query) throw new Error("INVALID_REWRITE");
        this.clarificationQuestion = event.clarification_question ?? null;
        this.rewritten = true; break;
      case "retrieval":
        if (!this.rewritten || this.retrieved || event.collection !== modelDefinition(this.model).collection ||
            event.chunks.some((chunk) => evidenceHash(chunk.source_text, chunk.property_name, this.promptVersion, chunk.images) !== chunk.evidence_sha256) ||
            (this.clarificationQuestion !== null && (event.chunks.length > 0 || event.property_names.length > 0))) throw new Error("INVALID_RETRIEVAL");
        this.retrieved = true; this.count = event.chunks.length; break;
      case "delta":
        if (!this.retrieved || this.metrics || [...this.text].length + [...event.text].length > 20000) throw new Error("INVALID_DELTA");
        this.text += event.text; break;
      case "metrics":
        if (!this.started || this.metrics || event.reasoning_effort !== this.effort || event.prompt_version !== this.promptVersion) throw new Error("INVALID_METRICS");
        this.metrics = true; break;
      case "completed":
        if (!this.retrieved || !this.metrics || !this.text.trim() || JSON.stringify(citedRanks(this.text, this.count)) !== JSON.stringify(event.cited_ranks) ||
            (this.clarificationQuestion !== null && this.text !== this.clarificationQuestion)) throw new Error("INVALID_COMPLETION");
        this.terminal = true; break;
      case "error": case "cancelled": this.terminal = true; break;
    }
  }
}
