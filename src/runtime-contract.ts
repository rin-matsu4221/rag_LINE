import type { RagEvent } from "@research/contracts";
import { researchSpec } from "@research/contracts";
import manifest from "../packages/contracts/prompt-manifest.json";
import type { Config } from "./config";
export function expectedRuntime(c: Config) {
  return { answer_model: c.answerModel, reasoning_effort: c.effort, prompt_version: c.promptVersion,
    ...(c.vectorBackend === "pinecone" ? { vector_backend: "pinecone", vector_manifest_sha256: c.vectorManifestHash } : {}),
    research_spec_version: researchSpec.version, max_concurrent: c.concurrency, max_wait_seconds: c.maxWaitSeconds,
    total_timeout_seconds: c.totalSeconds, openai_timeout_seconds: c.openaiSeconds, sarashina_timeout_seconds: c.sarashinaSeconds,
    cloudflare_timeout_seconds: c.cloudflareSeconds, chroma_timeout_seconds: c.chromaSeconds, sse_heartbeat_seconds: c.heartbeatSeconds,
    corpus_binding_sha256: c.corpusBinding, bge_proof_sha256: c.bgeProofHash,
    prompt_sha256: Object.fromEntries(Object.entries(manifest.prompts).map(([key, value]) => [key, value.sha256])) };
}
export function runtimeMatches(c: Config, actual: Extract<RagEvent, { type: "started" }>["runtime_config"]) {
  if (!actual) return false;
  const expected = expectedRuntime(c);
  return Object.entries(expected).every(([key, value]) => key === "prompt_sha256" ?
    Object.entries(value as Record<string, string>).every(([k, v]) => actual.prompt_sha256[k] === v) : (actual as unknown as Record<string, unknown>)[key] === value);
}
