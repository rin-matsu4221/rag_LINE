// HTTP function entrypoint. No queue polling, LISTEN, recurring maintenance or idle timer.
import { createServer } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { configuration, database } from "../src/runtime";
import { executeWork } from "../src/on-demand-work";
import { ragTransport, RagNotStarted } from "../src/rag-client";
import { AppError } from "../src/config";
import { runtimeMatches } from "../src/runtime-contract";

let rag: ChildProcess | undefined, starting: Promise<void> | undefined;
async function ensureRag() {
  if (rag && rag.exitCode === null && !rag.signalCode && !starting) return;
  if (starting) return starting;
  starting = (async () => {
    rag = spawn(resolve(".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python"), ["scripts/serve_rag.py"], {
      cwd: process.cwd(), env: process.env, windowsHide: true, stdio: "ignore",
    });
    let failed = false; rag.on("error", () => { failed = true; });
    const until = Date.now() + 30000;
    while (Date.now() < until && !failed && rag.exitCode === null && !rag.signalCode) {
      try { if ((await fetch("http://127.0.0.1:8100/health/live", { signal: AbortSignal.timeout(1000) })).ok) return; } catch { /* Cold start, only during an active request. */ }
      await delay(250);
    }
    rag.kill("SIGTERM"); throw new RagNotStarted();
  })();
  try { await starting; } finally { starting = undefined; }
}
const server = createServer(async (req, res) => {
  const reply = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
  const arrivedAt = Date.now();
  let phase = "CONFIGURATION";
  try {
    const c = configuration();
    const token = Buffer.from(req.headers.authorization || ""), expected = Buffer.from(`Bearer ${c.ragToken}`);
    if (c.ragToken.length < 32 || token.length !== expected.length || !timingSafeEqual(token, expected)) return reply(401, { error: "UNAUTHORIZED" });
    if (req.method !== "POST" || req.url !== "/run") return reply(404, { error: "NOT_FOUND" });
    let text = "";
    for await (const part of req) { text += part; if (Buffer.byteLength(text) > 1024) return reply(413, { error: "BODY_TOO_LARGE" }); }
    phase = "DATABASE";
    const input = JSON.parse(text);
    const preparationStartedAt = Date.now();
    const warm = Boolean(rag && rag.exitCode === null && !rag.signalCode && !starting);
    const preparation = input.stage === "generation" ? ensureRag() : undefined;
    // Observe early rejection even if DB validation exits before transport is called.
    void preparation?.catch(() => {});
    const db = await database();
    phase = "EXECUTION";
    const result = await executeWork(db, c, input.dispatchId, {
      expectedStage: input.stage, directDelivery: true,
      transport: async (...args) => {
        const startupAt = Date.now();
        await (preparation ?? ensureRag());
        console.info("GENERATION_TIMING", { dispatchId: input.dispatchId, callbackAt: input.callbackAt, arrivedAt, preparationStartedAt, startupAt, pythonReadyAt: Date.now(), warm });
        await ragTransport(c)(...args);
      },
      probe: async () => {
        phase = "PYTHON_STARTUP"; await ensureRag();
        phase = "VECTOR_CONNECTION";
        const response = await fetch("http://127.0.0.1:8100/health/vector", {
          headers: { Authorization: `Bearer ${c.ragToken}` }, signal: AbortSignal.timeout(90000),
        });
        if (!response.ok) throw Error("VECTOR_PROBE_FAILED");
        const probe = await response.json();
        if (!runtimeMatches(c, probe.configuration) || probe.summaries?.length !== 4) throw Error("VECTOR_PROBE_MISMATCH");
        console.info("SARASHINA_PROBE_RESULT", JSON.stringify({
          ok: probe.sarashina?.ok === true,
          httpStatus: Number.isInteger(probe.sarashina?.http_status) ? probe.sarashina.http_status : undefined,
          code: /^(SARASHINA_[A-Z_]+|EMBEDDING_DIMENSION_MISMATCH)$/.test(probe.sarashina?.code) ? probe.sarashina.code : undefined,
        }));
        phase = "EXECUTION";
      },
    });
    reply(200, result);
  } catch (e) {
    // Fixed classifications only. Never log provider errors, bodies or credentials.
    console.error(`ON_DEMAND_${phase}_FAILED`, e instanceof AppError ? e.code : e instanceof Error && ["WORK_NOT_DUE", "INVALID_WORK_DISPATCH"].includes(e.message) ? e.message : "UNAVAILABLE");
    reply(503, { error: "ON_DEMAND_WORK_FAILED" });
  }
});
server.listen(Number(process.env.PORT || 80), "0.0.0.0");
process.on("SIGTERM", () => { server.close(); rag?.kill("SIGTERM"); });
