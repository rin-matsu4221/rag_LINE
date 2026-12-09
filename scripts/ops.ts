import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { configuration } from "../src/runtime";
import { fingerprint, parseConfig, researchSnapshot, ROOT, sha256 } from "../src/config";

const [command, target] = process.argv.slice(2);
const c = ["snapshot", "fingerprint"].includes(command) ? parseConfig({ ...process.env, APP_MODE: "development" }) : configuration();
if (command === "fingerprint") { console.log(fingerprint(c.databaseUrl)); }
else if (command === "snapshot") { const settings = researchSnapshot({ ...c, mode: "experiment" }); console.log(JSON.stringify({ settings, settingsHash: sha256(JSON.stringify(settings)) }, null, 2)); }
else {
  let method = "GET", endpoint = command, body: unknown;
  if (command === "invite") { endpoint = "invitations"; method = "POST"; body = { participant_code: target }; }
  else if (command === "revoke" || command === "disable") { endpoint = "revoke"; method = "POST"; body = { user_id: target, disable: command === "disable" }; }
  else if (command === "resend") { method = "POST"; body = { question_id: target }; }
  else if (command === "reconcile") method = "POST";
  else if (command === "log-retry") { method = "POST"; body = { attempt_id: target }; }
  else if (command !== "status") throw new Error("Usage: ops fingerprint|snapshot|status|invite CODE|revoke UUID|disable UUID|resend QUESTION_UUID|log-retry ATTEMPT_UUID|reconcile");
  const response = await fetch(`http://127.0.0.1:3100/api/admin/${endpoint}`, { method, redirect: "error", headers: { Authorization: `Bearer ${c.adminToken}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20000) });
  if (!response.ok) { console.error("ADMIN_OPERATION_FAILED", response.status); process.exitCode = 1; }
  else {
    const result = await response.json();
    if (command === "invite") {
      const dir = resolve(ROOT, "artifacts/invitations"); mkdirSync(dir, { recursive: true });
      const file = resolve(dir, `${target}-${Date.now()}.txt`);
      if (existsSync(file)) throw new Error("FILE_EXISTS");
      writeFileSync(file, result.invitation, { flag: "wx", mode: 0o600 });
      console.log(`Invitation saved to local file: ${file} (30 minutes; distribute only after identity verification)`);
    } else console.log(JSON.stringify(result, null, 2));
  }
}
