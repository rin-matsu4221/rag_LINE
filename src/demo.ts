import { isRagRequest, type RagEvent } from "@research/contracts";
import { AppError, type Config } from "./config";
import type { Database, Row } from "./db";
import { id, one } from "./research";
import { protocol, type RagTransport } from "./rag-client";
import { runtimeMatches } from "./runtime-contract";

/** Admin-only, in-memory output. Uses the same global execution gate; no research rows. */
export async function runDemo(db: Database, c: Config, input: Row, transport: RagTransport) {
  if (!c.demoEnabled) throw new AppError("DEMO_DISABLED", 404);
  const executionId = id();
  const request = { version: 1, execution_id: executionId, client_request_id: id(), embedding_model: input.embedding_model, query: input.query, history: input.history || [] };
  if (!isRagRequest(request)) throw new AppError("INVALID_DEMO_INPUT");
  await db.transaction(async tx => {
    const slot = await one(tx, "SELECT max(guard_until) AS guard_until FROM gate");
    if ((slot.guard_until && +new Date(slot.guard_until) > Date.now()) || await one(tx, "SELECT id FROM jobs WHERE state='running' LIMIT 1")) throw new AppError("BUSY", 409);
    await tx.query("UPDATE gate SET attempt_id=$1,guard_until=$2 WHERE singleton=1", [executionId, new Date(Date.now() + (c.totalSeconds + 30) * 1000)]);
  });
  const state = protocol(c, request), output: RagEvent[] = [];
  let acknowledged = false;
  try {
    await transport(request, async event => {
      state.accept(event);
      if (event.type === "started" && !runtimeMatches(c, event.runtime_config)) throw new Error("RAG_RUNTIME_CONFIG_MISMATCH");
      output.push(event); if (["completed", "error", "cancelled"].includes(event.type)) acknowledged = true;
    }, AbortSignal.timeout(c.totalSeconds * 1000));
    if (!state.terminal) throw new Error("DEMO_INCOMPLETE");
    return { demo: true, storedAsResearch: false, text: state.text, events: output };
  } finally {
    if (acknowledged) await db.transaction(tx => tx.query("UPDATE gate SET attempt_id=NULL,guard_until=NULL WHERE attempt_id=$1", [executionId]));
  }
}
