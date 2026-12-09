import { RagSseDecoder } from "@research/contracts/sse";
import { type RagEvent, type RagRequest, isRagRequest } from "@research/contracts";
import { RunProtocol } from "../apps/web/src/lib/run-policy";
import { type Config } from "./config";

export type RagTransport = (request: RagRequest, consume: (event: RagEvent) => Promise<void>, signal: AbortSignal, onRequestStart?: (at: Date) => Promise<void>) => Promise<void>;
export class RagNotStarted extends Error { constructor() { super("RAG_NOT_CONFIGURED"); } }
export function ragTransport(c: Config, fetcher: typeof fetch = fetch): RagTransport {
  return async (request, consume, signal, onRequestStart) => {
    if (c.ragToken.length < 32 || !isRagRequest(request)) throw new RagNotStarted();
    const abort = new AbortController();
    const total = setTimeout(() => abort.abort(), c.totalSeconds * 1000);
    let idle = setTimeout(() => abort.abort(), c.connectSeconds * 1000);
    const stop = () => abort.abort(); signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) abort.abort();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const requestedAt = new Date();
      const [response] = await Promise.all([
        fetcher(`${c.ragUrl}/v1/rag`, { method: "POST", redirect: "error", cache: "no-store",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.ragToken}` }, body: JSON.stringify(request), signal: abort.signal }),
        onRequestStart?.(requestedAt),
      ]);
      if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("RAG_UNAVAILABLE");
      reader = response.body.getReader();
      const decoder = new RagSseDecoder(request.execution_id);
      while (true) {
        clearTimeout(idle); idle = setTimeout(() => abort.abort(), c.idleSeconds * 1000);
        const chunk = await reader.read();
        if (chunk.done) break;
        for (const event of decoder.push(chunk.value)) await consume(event);
      }
      decoder.finish();
    } finally {
      clearTimeout(total); clearTimeout(idle); signal.removeEventListener("abort", stop);
      await reader?.cancel().catch(() => {}); abort.abort();
    }
  };
}
export function protocol(c: Config, request: RagRequest) { return new RunProtocol(request.query, request.embedding_model, c.effort, c.promptVersion); }
