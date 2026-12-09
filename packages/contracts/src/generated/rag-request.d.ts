/* Generated from Pydantic schema. */

export type Version = 1;
export type ExecutionId = string;
export type ClientRequestId = string;
export type EmbeddingModel =
  "sarashina3-embedding" | "BAAI/bge-m3" | "text-embedding-3-small" | "text-embedding-3-large";
export type Query = string;
export type PropertyMode = ("kumagawa" | "takajo" | "both") | null;
export type RetrievalMode = ("rerank_shared" | "rerank_scoped") | null;
/**
 * @maxItems 10
 */
export type History =
  | []
  | [HistoryMessage]
  | [HistoryMessage, HistoryMessage]
  | [HistoryMessage, HistoryMessage, HistoryMessage]
  | [HistoryMessage, HistoryMessage, HistoryMessage, HistoryMessage]
  | [HistoryMessage, HistoryMessage, HistoryMessage, HistoryMessage, HistoryMessage]
  | [HistoryMessage, HistoryMessage, HistoryMessage, HistoryMessage, HistoryMessage, HistoryMessage]
  | [HistoryMessage, HistoryMessage, HistoryMessage, HistoryMessage, HistoryMessage, HistoryMessage, HistoryMessage]
  | [
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage
    ]
  | [
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage
    ]
  | [
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage,
      HistoryMessage
    ];
export type Role = "user" | "assistant";
export type Content = string;

/**
 * Server-to-server only. Participants cannot select an embedding model.
 */
export interface RagRequest {
  version: Version;
  execution_id: ExecutionId;
  client_request_id: ClientRequestId;
  embedding_model: EmbeddingModel;
  query: Query;
  property_mode?: PropertyMode;
  retrieval_mode?: RetrievalMode;
  history: History;
}
export interface HistoryMessage {
  role: Role;
  content: Content;
}
