/* Generated from Pydantic schema. */

export type RagEvent =
  | ProgressEvent
  | HeartbeatEvent
  | StartedEvent
  | RewriteEvent
  | RetrievalEvent
  | DeltaEvent
  | MetricsEvent
  | CompletedEvent
  | ErrorEvent
  | CancelledEvent;
export type Version = 1;
export type ExecutionId = string;
export type Sequence = number;
export type Type = "progress";
export type Stage = "waiting" | "rewrite" | "property_filter" | "embedding" | "search" | "generation";
export type Version1 = 1;
export type ExecutionId1 = string;
export type Sequence1 = number;
export type Type1 = "heartbeat";
export type Version2 = 1;
export type ExecutionId2 = string;
export type Sequence2 = number;
export type Type2 = "started";
export type WaitMs = number;
export type VectorBackend = "chroma" | "pinecone";
export type VectorManifestSha256 = string | null;
export type AnswerModel = string;
export type ReasoningEffort = string;
export type PromptVersion = string;
export type ResearchSpecVersion = string;
export type MaxConcurrent = number;
export type MaxWaitSeconds = number;
export type TotalTimeoutSeconds = number;
export type OpenaiTimeoutSeconds = number;
export type SarashinaTimeoutSeconds = number;
export type CloudflareTimeoutSeconds = number;
export type ChromaTimeoutSeconds = number;
export type SseHeartbeatSeconds = number;
export type CorpusBindingSha256 = string;
export type BgeProofSha256 = string | null;
export type Version3 = 1;
export type ExecutionId3 = string;
export type Sequence3 = number;
export type Type3 = "rewrite";
export type OriginalQuery = string;
export type RewrittenQuery = string;
export type RewriteStatus = "success" | "unchanged" | "failed" | "skipped";
export type RewriteErrorCode = string | null;
export type RewriteMs = number;
export type ClarificationQuestion = string | null;
export type Version4 = 1;
export type ExecutionId4 = string;
export type Sequence4 = number;
export type Type4 = "retrieval";
export type Collection = string;
export type PropertyNames = string[];
/**
 * @maxItems 5
 */
export type Chunks =
  | []
  | [RetrievedChunk]
  | [RetrievedChunk, RetrievedChunk]
  | [RetrievedChunk, RetrievedChunk, RetrievedChunk]
  | [RetrievedChunk, RetrievedChunk, RetrievedChunk, RetrievedChunk]
  | [RetrievedChunk, RetrievedChunk, RetrievedChunk, RetrievedChunk, RetrievedChunk];
export type ChunkId = string;
export type Rank = number;
export type Distance = number;
export type SourceText = string;
export type PropertyName = string | null;
export type Context = string | null;
export type EvidenceSha256 = string;
export type SourceUrl = string | null;
export type Id = string;
export type Sha256 = string;
export type DisplaySha256 = string;
export type Images = ImageReference[];
export type Version5 = 1;
export type ExecutionId5 = string;
export type Sequence5 = number;
export type Type5 = "delta";
export type Text = string;
export type Version6 = 1;
export type ExecutionId6 = string;
export type Sequence6 = number;
export type Type6 = "metrics";
export type WaitMs1 = number | null;
export type RewriteMs1 = number | null;
export type PropertyFilterMs = number | null;
export type EmbeddingMs = number | null;
export type SearchMs = number | null;
export type GenerationMs = number | null;
export type ServerTotalMs = number | null;
export type OtherMs = number | null;
export type InputTokens = number | null;
export type OutputTokens = number | null;
export type ResponseModel = string;
export type ReasoningEffort1 = string;
export type PromptVersion1 = string;
export type RagStartedAt = string;
export type AnswerFirstGeneratedAt = string | null;
export type AnswerGenerationCompletedAt = string;
export type ServerTtftMs = number | null;
export type RagProcessingMs = number;
export type Strategy = "single" | "shared" | "scoped";
export type Status = "success" | "skipped" | "fallback";
export type DurationMs = number;
export type Reason = ("few_candidates" | "timeout" | "rate_limited" | "api_error" | "invalid_response") | null;
export type ScopeFallback = ("embedding_failed" | "scope_unavailable") | null;
export type Version7 = 1;
export type ExecutionId7 = string;
export type Sequence7 = number;
export type Type7 = "completed";
/**
 * @maxItems 5
 */
export type CitedRanks =
  | []
  | [number]
  | [number, number]
  | [number, number, number]
  | [number, number, number, number]
  | [number, number, number, number, number];
export type Version8 = 1;
export type ExecutionId8 = string;
export type Sequence8 = number;
export type Type8 = "error";
export type Code =
  | "BUSY"
  | "EMBEDDING_FAILED"
  | "EMBEDDING_RATE_LIMITED"
  | "CHROMA_FAILED"
  | "GENERATION_FAILED"
  | "SERVICE_UNAVAILABLE"
  | "UPSTREAM_TIMEOUT"
  | "PROTOCOL_ERROR"
  | "DB_WRITE_FAILED"
  | "PROPERTY_CATALOG_UNAVAILABLE";
export type Stage1 =
  "waiting" | "property_filter" | "embedding" | "search" | "generation" | "transport" | "persistence";
export type Retryable = boolean;
export type Version9 = 1;
export type ExecutionId9 = string;
export type Sequence9 = number;
export type Type9 = "cancelled";
export type Reason1 = "client_disconnected" | "upstream_cancelled" | "timeout";

export interface ProgressEvent {
  version: Version;
  execution_id: ExecutionId;
  sequence: Sequence;
  type: Type;
  stage: Stage;
}
export interface HeartbeatEvent {
  version: Version1;
  execution_id: ExecutionId1;
  sequence: Sequence1;
  type: Type1;
}
export interface StartedEvent {
  version: Version2;
  execution_id: ExecutionId2;
  sequence: Sequence2;
  type: Type2;
  wait_ms: WaitMs;
  runtime_config?: RuntimeConfiguration | null;
}
export interface RuntimeConfiguration {
  vector_backend?: VectorBackend;
  vector_manifest_sha256?: VectorManifestSha256;
  answer_model: AnswerModel;
  reasoning_effort: ReasoningEffort;
  prompt_version: PromptVersion;
  research_spec_version: ResearchSpecVersion;
  prompt_sha256: PromptSha256;
  max_concurrent: MaxConcurrent;
  max_wait_seconds: MaxWaitSeconds;
  total_timeout_seconds: TotalTimeoutSeconds;
  openai_timeout_seconds: OpenaiTimeoutSeconds;
  sarashina_timeout_seconds: SarashinaTimeoutSeconds;
  cloudflare_timeout_seconds: CloudflareTimeoutSeconds;
  chroma_timeout_seconds: ChromaTimeoutSeconds;
  sse_heartbeat_seconds: SseHeartbeatSeconds;
  corpus_binding_sha256: CorpusBindingSha256;
  bge_proof_sha256: BgeProofSha256;
}
export interface PromptSha256 {
  [k: string]: string;
}
export interface RewriteEvent {
  version: Version3;
  execution_id: ExecutionId3;
  sequence: Sequence3;
  type: Type3;
  original_query: OriginalQuery;
  rewritten_query: RewrittenQuery;
  rewrite_status: RewriteStatus;
  rewrite_error_code: RewriteErrorCode;
  rewrite_ms: RewriteMs;
  clarification_question?: ClarificationQuestion;
}
export interface RetrievalEvent {
  version: Version4;
  execution_id: ExecutionId4;
  sequence: Sequence4;
  type: Type4;
  collection: Collection;
  property_names: PropertyNames;
  chunks: Chunks;
}
export interface RetrievedChunk {
  chunk_id: ChunkId;
  rank: Rank;
  distance: Distance;
  source_text: SourceText;
  property_name: PropertyName;
  context: Context;
  evidence_sha256: EvidenceSha256;
  source_url?: SourceUrl;
  images?: Images;
}
export interface ImageReference {
  id: Id;
  sha256: Sha256;
  display_sha256: DisplaySha256;
}
export interface DeltaEvent {
  version: Version5;
  execution_id: ExecutionId5;
  sequence: Sequence5;
  type: Type5;
  text: Text;
}
export interface MetricsEvent {
  version: Version6;
  execution_id: ExecutionId6;
  sequence: Sequence6;
  type: Type6;
  timings: Timings;
  input_tokens: InputTokens;
  output_tokens: OutputTokens;
  response_model: ResponseModel;
  reasoning_effort: ReasoningEffort1;
  prompt_version: PromptVersion1;
  line_measurements?: LineMeasurements | null;
  rerank?: RerankMetrics | null;
}
export interface Timings {
  wait_ms: WaitMs1;
  rewrite_ms: RewriteMs1;
  property_filter_ms: PropertyFilterMs;
  embedding_ms: EmbeddingMs;
  search_ms: SearchMs;
  generation_ms: GenerationMs;
  server_total_ms: ServerTotalMs;
  other_ms: OtherMs;
}
/**
 * FastAPI process clock only. Never a LINE-device display measurement.
 */
export interface LineMeasurements {
  rag_started_at: RagStartedAt;
  answer_first_generated_at: AnswerFirstGeneratedAt;
  answer_generation_completed_at: AnswerGenerationCompletedAt;
  server_ttft_ms: ServerTtftMs;
  rag_processing_ms: RagProcessingMs;
}
export interface RerankMetrics {
  strategy: Strategy;
  candidates_by_property: CandidatesByProperty;
  status: Status;
  duration_ms: DurationMs;
  reason?: Reason;
  scope_fallback?: ScopeFallback;
}
export interface CandidatesByProperty {
  [k: string]: number;
}
export interface CompletedEvent {
  version: Version7;
  execution_id: ExecutionId7;
  sequence: Sequence7;
  type: Type7;
  cited_ranks: CitedRanks;
}
export interface ErrorEvent {
  version: Version8;
  execution_id: ExecutionId8;
  sequence: Sequence8;
  type: Type8;
  code: Code;
  stage: Stage1;
  retryable: Retryable;
}
export interface CancelledEvent {
  version: Version9;
  execution_id: ExecutionId9;
  sequence: Sequence9;
  type: Type9;
  reason: Reason1;
}
