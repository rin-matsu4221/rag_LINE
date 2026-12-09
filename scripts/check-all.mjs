import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const python = resolve(root, process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
function run(executable, args, env = process.env) {
  const result = spawnSync(executable, args, { cwd: root, env, stdio: "inherit", windowsHide: true });
  if (result.error || result.status !== 0) process.exit(result.status || 1);
}
if (!process.argv.includes("--python-only")) {
  run(process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit"]);
  run(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=1", ...[
    ...(await import("node:fs")).readdirSync(resolve(root, "tests")).filter(n => n.endsWith(".test.ts")).map(n => `tests/${n}`),
    "packages/contracts/src/contracts.test.ts", "apps/web/src/lib/run-policy.test.ts",
  ]]);
}
const env = { ...process.env, PYTHONPATH: resolve(root, "services/rag/src") };
run(python, ["scripts/test_python.py", "services/rag/tests", "evaluation/tests"], env);
run(python, ["scripts/export_contracts.py", "--check"], env);
