import { readFileSync } from "node:fs";
import { configuration } from "../src/runtime";
const c = configuration(), path = process.argv[2];
if (!path) throw new Error("Usage: npm run demo -- path/to/demo-request.json");
const body = JSON.parse(readFileSync(path, "utf8"));
try {
  const response = await fetch("http://127.0.0.1:3100/api/admin/demo", { method: "POST", redirect: "error",
    headers: { Authorization: `Bearer ${c.adminToken}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout((c.totalSeconds + 20) * 1000) });
  if (!response.ok) { console.error("ADMIN_DEMO_FAILED", response.status); process.exitCode = 1; }
  else { const result = await response.json(); console.log(JSON.stringify(result, null, 2)); }
} catch { console.error("ADMIN_DEMO_CONNECTION_FAILED"); process.exitCode = 1; }
