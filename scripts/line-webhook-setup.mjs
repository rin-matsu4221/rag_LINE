// Configure and test this LINE project's webhook without sending chat messages.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
const env = parseEnv(readFileSync(".env", "utf8"));
const endpoint = `${env.PUBLIC_ORIGIN}/api/line/webhook`;
if (new URL(endpoint).origin !== "https://rag-line-rin-2026.vercel.app") throw new Error("UNCONFIRMED_LINE_ORIGIN");
const headers = { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`, "Content-Type": "application/json" };
async function api(path, method = "GET", body) {
  const response = await fetch(`https://api.line.me/v2/bot/channel/webhook/${path}`, { method, headers, redirect: "error", signal: AbortSignal.timeout(30000), ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw new Error(`LINE_WEBHOOK_API_${response.status}`);
  return response.json();
}
try {
  const previous = await api("endpoint");
  if (process.argv.includes("--inspect")) {
    const url = previous.endpoint ? new URL(previous.endpoint) : null;
    console.log(JSON.stringify({ currentOrigin: url?.origin || null, webhookActive: previous.active === true }));
    process.exit(0);
  }
  if (process.argv.includes("--set")) {
    if (previous.endpoint && previous.endpoint !== endpoint) {
      if (!process.argv.includes("--replace-make") || new URL(previous.endpoint).hostname !== "hook.eu1.make.com") throw new Error("EXISTING_WEBHOOK_ENDPOINT_REQUIRES_REVIEW");
      mkdirSync("artifacts", { recursive: true });
      // A Make webhook URL is an access credential. Keep it out of logs and deployment source.
      writeFileSync("artifacts/line-webhook-before-vercel.json", JSON.stringify({ ...previous, savedAt: new Date().toISOString() }), { flag: "wx", mode: 0o600 });
    }
    await api("endpoint", "PUT", { endpoint });
  }
  let current = await api("endpoint");
  for (let attempt = 0; process.argv.includes("--set") && current.endpoint !== endpoint && attempt < 12; attempt++) {
    await delay(5000); current = await api("endpoint");
  }
  const report = { endpointMatches: current.endpoint === endpoint, webhookActive: current.active === true, testSuccess: false, chatMessagesSent: false };
  if (process.argv.includes("--test")) {
    const test = await api("test", "POST", { endpoint });
    report.testSuccess = test.success === true;
    report.testStatus = test.statusCode;
    report.testReason = test.reason;
  }
  mkdirSync("artifacts", { recursive: true });
  writeFileSync("artifacts/line-webhook-check.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  if (!report.endpointMatches || (process.argv.includes("--test") && !report.testSuccess)) process.exitCode = 1;
} catch (error) {
  console.error(/^[A-Z_0-9]+$/.test(error.message) ? error.message : "LINE_WEBHOOK_CONFIGURATION_FAILED"); process.exitCode = 1;
}
