import assert from "node:assert/strict";
import { OPERATIONS_VERSION, REQUIRED_MIGRATION } from "../src/operations.ts";
import { mkdirSync, writeFileSync } from "node:fs";
const origin = "https://rag-line-rin-2026.vercel.app";
const results = [];
let liffHtml = "";
let runtimeConfig;
for (const [path, expected] of [["/", 200], ["/liff", 200], ["/api/health", 200], ["/api/admin/status", 404], ["/api/work/probe", 404], ["/run", 404], ["/v1/rag", 404], ["/.env", 404], ["/api/liff/answers/00000000-0000-4000-8000-000000000000", 401]]) {
  const response = await fetch(origin + path, { redirect: "manual", signal: AbortSignal.timeout(30000) });
  results.push({ path, status: response.status });
  assert.equal(response.status, expected, `${path}: unexpected response`);
  if (path === "/liff") liffHtml = await response.text();
  if (path === "/api/health") runtimeConfig = await response.json();
}
assert.equal(runtimeConfig.persistenceVersion, 2);
assert.equal(runtimeConfig.vectorBackend, "pinecone");
assert.equal(runtimeConfig.checkpointWriteMode, "final");
assert.equal(runtimeConfig.loadingEnabled, true);
assert.equal(runtimeConfig.processingNoticeVersion, 2);
assert.equal(runtimeConfig.processingNoticeEnabled, false);
assert.equal(runtimeConfig.loadingVersion, 2);
assert.equal(runtimeConfig.operationsVersion, OPERATIONS_VERSION);
assert.equal(runtimeConfig.requiredMigration, REQUIRED_MIGRATION);
assert.equal(runtimeConfig.workWakeup, "vercel-queues-push");
assert.equal(runtimeConfig.periodicPolling, false);
assert.equal(runtimeConfig.daemonRequired, false);
assert.equal(runtimeConfig.healthScope, "web-process-only");
const entryResponse = await fetch(origin + "/api/liff/entry", { signal: AbortSignal.timeout(30000) });
assert.equal(entryResponse.status, 200, "registration mode endpoint");
const entry = await entryResponse.json();
assert.equal(entry.mode, "open", "development registration should not require an invitation");
const scripts = [...liffHtml.matchAll(/<script[^>]+src="([^"]+)"/g)].map(match => match[1]).filter(path => path.startsWith("/_next/") && path.endsWith(".js"));
let liffConfigured = false, codeFreeRegistrationUi = false;
for (const path of scripts) {
  const asset = await fetch(origin + path, { signal: AbortSignal.timeout(30000) });
  assert.equal(asset.status, 200, "LIFF script asset");
  const script = await asset.text();
  if (script.includes("2012326558-NhESPvFM")) liffConfigured = true;
  if (script.includes("招待コードは必要ありません")) codeFreeRegistrationUi = true;
}
assert.ok(liffConfigured, "LIFF ID missing from deployed client");
assert.ok(codeFreeRegistrationUi, "code-free registration UI missing from deployed client");
const response = await fetch(origin + "/api/line/webhook", { method: "POST", headers: { "Content-Type": "application/json", "x-line-signature": "invalid" }, body: "{}", redirect: "manual", signal: AbortSignal.timeout(30000) });
assert.equal(response.status, 401, "unsigned webhook");
const report = { checkedAt: new Date().toISOString(), deploymentHttpChecks: results, unsignedWebhookRejected: true, liffConfigured, entryMode: entry.mode, codeFreeRegistrationUi, runtimeConfig };
mkdirSync("artifacts", { recursive: true }); writeFileSync("artifacts/vercel-http-check.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
