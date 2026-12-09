import { spawn } from "node:child_process";
import net from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function free(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, "127.0.0.1", resolve));
  await new Promise(resolve => server.close(resolve));
}
try { await free(3100); await free(8100); }
catch { console.error("LINE_PORT_3100_OR_8100_IN_USE; no existing process was stopped"); process.exit(1); }
const children = [], stopping = { value: false };
function stop(code = 0) {
  if (stopping.value) return; stopping.value = true; process.exitCode = code;
  for (const child of children) {
    if (!child.pid || child.exitCode !== null) continue;
    if (process.platform === "win32") {
      // Only PIDs created by this launcher, never enumerate or stop existing services.
      spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else child.kill("SIGTERM");
  }
}
process.on("SIGINT", () => stop()); process.on("SIGTERM", () => stop());
function launch(name, executable, args, cwd = root) {
  const child = spawn(executable, args, { cwd, env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" }, windowsHide: true, stdio: ["inherit", "pipe", "pipe"] });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => process.stdout.write(`[${name}] ${bytes}`));
  child.on("error", () => { console.error(`${name.toUpperCase()}_START_FAILED`); stop(1); });
  child.on("exit", code => { if (!stopping.value) stop(code || 1); });
  return child;
}
launch("rag", resolve(root, process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python"), ["scripts/serve_rag.py"]);
const ready = Date.now() + 30000;
while (!stopping.value) {
  try { const response = await fetch("http://127.0.0.1:8100/health/live", { signal: AbortSignal.timeout(1000) }); if (response.ok) break; } catch { /* Initial start. */ }
  if (Date.now() > ready) { console.error("LINE_RAG_START_TIMEOUT"); stop(1); break; }
  await new Promise(resolve => setTimeout(resolve, 250));
}
if (!stopping.value) {
  launch("web", process.execPath, [resolve(root, "node_modules/next/dist/bin/next"), "dev", "--hostname", "127.0.0.1", "--port", "3100"], resolve(root, "apps/web"));
  launch("worker", process.execPath, ["--import", "tsx", "scripts/worker.ts"]);
}
