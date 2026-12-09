import { isRagEvent, type RagEvent } from "./index";

const terminal = new Set(["completed", "error", "cancelled"]);

/** Incremental UTF-8 SSE reader shared by the server relay and protocol tests. */
export class RagSseDecoder {
  private decoder = new TextDecoder("utf-8", { fatal: true });
  private buffer = "";
  private sequence = 0;
  private ended = false;
  constructor(private executionId: string, private maxFrameChars = 2_000_000) {}

  push(bytes: Uint8Array): RagEvent[] {
    this.buffer += this.decoder.decode(bytes, { stream: true });
    const events: RagEvent[] = [];
    for (;;) {
      const match = /\r?\n\r?\n/.exec(this.buffer);
      if (!match) break;
      if (match.index > this.maxFrameChars) throw new Error("SSE_FRAME_TOO_LARGE");
      const frame = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      let eventName = "";
      const data: string[] = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") eventName = value;
        if (field === "data") data.push(value);
      }
      if (!data.length) continue;
      const value: unknown = JSON.parse(data.join("\n"));
      if (!isRagEvent(value) || value.type !== eventName ||
          value.execution_id !== this.executionId || value.sequence !== this.sequence || this.ended) {
        throw new Error("INVALID_SSE_EVENT");
      }
      this.sequence += 1;
      this.ended = terminal.has(value.type);
      events.push(value);
    }
    if (this.buffer.length > this.maxFrameChars) throw new Error("SSE_FRAME_TOO_LARGE");
    return events;
  }

  finish(): void {
    this.buffer += this.decoder.decode();
    if (this.buffer.trim() || !this.ended) throw new Error("SSE_INTERRUPTED");
  }
}
