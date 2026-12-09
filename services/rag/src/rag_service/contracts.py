from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, RootModel, StringConstraints, model_validator

from rag_service.spec import EmbeddingModel

Milliseconds = Annotated[float, Field(ge=0, allow_inf_nan=False)]
Text = Annotated[str, StringConstraints(min_length=1, max_length=20000, pattern=r"\S")]
Rank = Annotated[int, Field(ge=1, le=5)]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class HistoryMessage(Contract):
    role: Literal["user", "assistant"]
    content: Text


class RagRequest(Contract):
    """Server-to-server only. Participants cannot select an embedding model."""

    version: Literal[1]
    execution_id: UUID
    client_request_id: UUID
    embedding_model: EmbeddingModel
    query: Text
    property_mode: Literal["kumagawa", "takajo", "both"] | None = None
    retrieval_mode: Literal["rerank_shared", "rerank_scoped"] | None = None
    history: Annotated[list[HistoryMessage], Field(max_length=10)]

    @model_validator(mode="after")
    def paired_history(self):
        if len(self.history) % 2 or any(
            message.role != ("user" if i % 2 == 0 else "assistant")
            for i, message in enumerate(self.history)
        ):
            raise ValueError("History must contain at most five complete user/assistant pairs")
        return self


class EventBase(Contract):
    version: Literal[1]
    execution_id: UUID
    sequence: Annotated[int, Field(ge=0)]


class ProgressEvent(EventBase):
    type: Literal["progress"]
    stage: Literal["waiting", "rewrite", "property_filter", "embedding", "search", "generation"]


class HeartbeatEvent(EventBase):
    type: Literal["heartbeat"]


class RuntimeConfiguration(Contract):
    vector_backend: Literal["chroma", "pinecone"] = "chroma"
    vector_manifest_sha256: str | None = None
    answer_model: str
    reasoning_effort: str
    prompt_version: str
    research_spec_version: str
    prompt_sha256: dict[str, str]
    max_concurrent: int
    max_wait_seconds: float
    total_timeout_seconds: float
    openai_timeout_seconds: float
    sarashina_timeout_seconds: float
    cloudflare_timeout_seconds: float
    chroma_timeout_seconds: float
    sse_heartbeat_seconds: float
    corpus_binding_sha256: str
    bge_proof_sha256: str | None


class StartedEvent(EventBase):
    type: Literal["started"]
    wait_ms: Milliseconds
    runtime_config: RuntimeConfiguration | None = None


class RewriteEvent(EventBase):
    type: Literal["rewrite"]
    original_query: Text
    rewritten_query: Text
    rewrite_status: Literal["success", "unchanged", "failed", "skipped"]
    rewrite_error_code: str | None
    rewrite_ms: Milliseconds
    clarification_question: str | None = Field(
        default=None, min_length=1, max_length=300, pattern=r"\S"
    )

    @model_validator(mode="after")
    def fallback_consistency(self):
        if self.rewrite_status != "success" and self.original_query != self.rewritten_query:
            raise ValueError("A query without a successful rewrite must preserve the original text")
        if (self.rewrite_status == "failed") != bool(self.rewrite_error_code):
            raise ValueError("Only failed rewriting must have an error code")
        if self.rewrite_status == "skipped" and self.rewrite_ms != 0:
            raise ValueError("Skipped rewriting must record zero rewrite time")
        if self.clarification_question and (
            self.rewrite_status != "unchanged" or self.original_query != self.rewritten_query
        ):
            raise ValueError("Clarification must preserve the original query")
        return self


class ImageReference(Contract):
    id: str
    sha256: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    display_sha256: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class RetrievedChunk(Contract):
    chunk_id: Annotated[str, Field(min_length=1, max_length=512)]
    rank: Rank
    distance: Annotated[float, Field(ge=0, le=2)]
    source_text: Annotated[str, Field(min_length=1)]
    property_name: str | None
    context: str | None
    evidence_sha256: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    source_url: Annotated[str, Field(max_length=2000)] | None = None
    images: list[ImageReference] = Field(default_factory=list)


class RetrievalEvent(EventBase):
    type: Literal["retrieval"]
    collection: str
    property_names: list[str]
    chunks: Annotated[list[RetrievedChunk], Field(max_length=5)]

    @model_validator(mode="after")
    def ordered_unique_chunks(self):
        if [c.rank for c in self.chunks] != list(range(1, len(self.chunks) + 1)):
            raise ValueError("Chunk ranks must be contiguous and ordered")
        if len({c.chunk_id for c in self.chunks}) != len(self.chunks):
            raise ValueError("Chunk IDs must be unique")
        return self


class DeltaEvent(EventBase):
    type: Literal["delta"]
    text: Annotated[str, Field(min_length=1)]


class Timings(Contract):
    wait_ms: Milliseconds | None
    rewrite_ms: Milliseconds | None
    property_filter_ms: Milliseconds | None
    embedding_ms: Milliseconds | None
    search_ms: Milliseconds | None
    generation_ms: Milliseconds | None
    server_total_ms: Milliseconds | None
    other_ms: Milliseconds | None


class LineMeasurements(Contract):
    """FastAPI process clock only. Never a LINE-device display measurement."""

    rag_started_at: datetime
    answer_first_generated_at: datetime | None
    answer_generation_completed_at: datetime
    server_ttft_ms: Milliseconds | None
    rag_processing_ms: Milliseconds


class RerankMetrics(Contract):
    strategy: Literal["single", "shared", "scoped"]
    candidates_by_property: dict[str, int]
    status: Literal["success", "skipped", "fallback"]
    duration_ms: Milliseconds
    reason: Literal["few_candidates", "timeout", "rate_limited", "api_error", "invalid_response"] | None = None
    scope_fallback: Literal["embedding_failed", "scope_unavailable"] | None = None


class MetricsEvent(EventBase):
    type: Literal["metrics"]
    timings: Timings
    input_tokens: Annotated[int, Field(ge=0)] | None
    output_tokens: Annotated[int, Field(ge=0)] | None
    response_model: str
    reasoning_effort: str
    prompt_version: str
    line_measurements: LineMeasurements | None = None
    rerank: RerankMetrics | None = None


class CompletedEvent(EventBase):
    type: Literal["completed"]
    cited_ranks: Annotated[list[Rank], Field(max_length=5)]


class ErrorEvent(EventBase):
    type: Literal["error"]
    code: Literal[
        "BUSY",
        "EMBEDDING_FAILED",
        "EMBEDDING_RATE_LIMITED",
        "CHROMA_FAILED",
        "GENERATION_FAILED",
        "SERVICE_UNAVAILABLE",
        "UPSTREAM_TIMEOUT",
        "PROTOCOL_ERROR",
        "DB_WRITE_FAILED",
        "PROPERTY_CATALOG_UNAVAILABLE",
    ]
    stage: Literal[
        "waiting",
        "property_filter",
        "embedding",
        "search",
        "generation",
        "transport",
        "persistence",
    ]
    retryable: bool


class CancelledEvent(EventBase):
    type: Literal["cancelled"]
    reason: Literal["client_disconnected", "upstream_cancelled", "timeout"]


RagEventUnion = Annotated[
    ProgressEvent
    | HeartbeatEvent
    | StartedEvent
    | RewriteEvent
    | RetrievalEvent
    | DeltaEvent
    | MetricsEvent
    | CompletedEvent
    | ErrorEvent
    | CancelledEvent,
    Field(discriminator="type"),
]


class RagEvent(RootModel[RagEventUnion]):
    pass
