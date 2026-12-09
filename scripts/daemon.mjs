// One daemon owns the worker and its private, single-process FastAPI.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import net from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sanitizeHealth, workerReady } from "./daemon-health.mjs";

const root = process.cwd(), children = [];
let stopping = false, ready = false;
const stages = new Map();
const server = createServer((request, response) => {
  const alive = ready && children.length === 2 && children.every(child => child.exitCode === null && !child.signalCode);
  const healthy = alive && workerReady(stages);
  const isReady = request.url === "/health/ready", known = isReady || request.url === "/health/live";
  response.writeHead(!known ? 404 : (isReady ? healthy : alive) ? 200 : 503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify({ status: isReady ? healthy ? "ready" : "degraded" : alive ? "alive" : "starting", stages: isReady ? Object.fromEntries(stages) : undefined }));
});
function stop(code) {
  if (stopping) return;
  stopping = true; ready = false; process.exitCode = code;
  // Let an in-flight generation finish and commit its outbox before stopping Python.
  const worker = children[1], rag = children[0];
  if (worker && worker.exitCode === null && !worker.signalCode) {
    worker.once("exit", () => rag?.kill("SIGTERM")); worker.kill("SIGTERM");
  } else rag?.kill("SIGTERM");
  server.close();
  const force = setTimeout(() => { for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); }, 320000);
  force.unref();
}
function launch(executable, args, worker = false) {
  // Child exception messages can contain provider details. Log only stable codes.
  const child = spawn(executable, args, { cwd: root, env: process.env, windowsHide: true, stdio: worker ? ["ignore", "ignore", "ignore", "ipc"] : "ignore" });
  if (worker) child.on("message", message => {
    const safe = sanitizeHealth(message); if (!safe) return;
    const previous = stages.get(message.stage);
    stages.set(message.stage, safe);
    if (!message.ok || previous?.failures > 0) console.info("WORKER_STAGE_HEALTH", JSON.stringify({ stage: message.stage, ...safe }));
  });
  children.push(child);
  child.on("error", () => { console.error("DAEMON_CHILD_START_FAILED"); stop(1); });
  child.on("exit", () => { if (!stopping) { console.error("DAEMON_CHILD_EXITED"); stop(1); } });
  return child;
}
process.on("SIGTERM", () => stop(0)); process.on("SIGINT", () => stop(0));
server.on("error", () => { console.error("DAEMON_HEALTH_START_FAILED"); stop(1); });
try {
  // Do not attach to, or stop, any server that was already listening.
  const check = net.createServer();
  await new Promise((ok, no) => check.once("error", no).listen(8100, "127.0.0.1", ok));
  await new Promise(ok => check.close(ok));
  server.listen(8090, "127.0.0.1");
  launch(resolve(root, process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python"), ["scripts/serve_rag.py"]);
  const deadline = Date.now() + 60000;
  while (!stopping) {
    try { if ((await fetch("http://127.0.0.1:8100/health/live", { signal: AbortSignal.timeout(1000) })).ok) break; } catch { /* Starting. */ }
    if (Date.now() >= deadline) throw new Error("START_TIMEOUT");
    await delay(250);
  }
  if (!stopping) { launch(process.execPath, ["--import", "tsx", "scripts/worker.ts"], true); ready = true; }
} catch { console.error("DAEMON_START_FAILED"); stop(1); }
