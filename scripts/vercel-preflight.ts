// Inspect only this project's settings; never print credential values.
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { resolve } from "node:path";
import { parseConfig, requireDatabase, ROOT } from "../src/config";

const root = parseEnv(readFileSync(resolve(ROOT, ".env"), "utf8"));
const rag = parseEnv(readFileSync(resolve(ROOT, "services/rag/.env"), "utf8"));
const missing: string[] = [], conflicts: string[] = [];
const vectorKeys = root.VECTOR_BACKEND === "pinecone" ? ["PINECONE_API_KEY"] : ["CHROMA_API_KEY", "CHROMA_TENANT", "CHROMA_DATABASE"];
for (const key of ["DATABASE_URL", "LINE_DATABASE_FINGERPRINT", "LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN", "LINE_BOT_USER_ID", "LINE_LOGIN_CHANNEL_ID", "LIFF_ID", "NEXT_PUBLIC_LIFF_ID", "ADMIN_API_TOKEN", "EVALUATION_API_TOKEN", "RAG_SERVICE_TOKEN", "CHROMA_API_KEY", "CHROMA_TENANT", "CHROMA_DATABASE"]) {
  if (!key.startsWith("CHROMA_") && !root[key]?.trim()) missing.push(`.env:${key}`);
}
for (const key of ["OPENAI_API_KEY", "SARASHINA_API_KEY", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "CHROMA_API_KEY", "CHROMA_TENANT", "CHROMA_DATABASE"]) {
  if (!key.startsWith("CHROMA_") && !rag[key]?.trim()) missing.push(`services/rag/.env:${key}`);
}
for (const key of vectorKeys) {
  if (!root[key]?.trim()) missing.push(`.env:${key}`);
  if (!rag[key]?.trim()) missing.push(`services/rag/.env:${key}`);
  if (root[key] && rag[key] && root[key] !== rag[key]) conflicts.push(key);
}
if ((root.VECTOR_BACKEND || "chroma") !== (rag.VECTOR_BACKEND || "chroma")) conflicts.push("VECTOR_BACKEND");
if (root.VECTOR_BACKEND !== "pinecone" || rag.VECTOR_BACKEND !== "pinecone") conflicts.push("VECTOR_BACKEND:pinecone-required-for-this-container");
for (const key of ["RAG_SERVICE_TOKEN", "EVALUATION_API_TOKEN", "CHROMA_API_KEY", "CHROMA_TENANT", "CHROMA_DATABASE", "ANSWER_MODEL", "REASONING_EFFORT", "PROMPT_VERSION", "RAG_MAX_CONCURRENT_REQUESTS", "RAG_MAX_WAIT_SECONDS", "OPENAI_TIMEOUT_SECONDS", "SARASHINA_TIMEOUT_SECONDS", "CLOUDFLARE_AI_TIMEOUT_SECONDS", "CHROMA_TIMEOUT_SECONDS", "SSE_HEARTBEAT_SECONDS", "RAG_TOTAL_TIMEOUT_SECONDS"]) {
  if (root[key] && rag[key] && root[key] !== rag[key]) conflicts.push(key);
}
if (root.LIFF_ID !== root.NEXT_PUBLIC_LIFF_ID) conflicts.push("LIFF_ID/NEXT_PUBLIC_LIFF_ID");
if (!root.PUBLIC_ORIGIN || /replace-with|\.example|\.invalid/.test(root.PUBLIC_ORIGIN)) missing.push("PUBLIC_ORIGIN:actual-production-origin");
if (!existsSync(resolve(ROOT, "artifacts/bge-cloudflare-compatibility.json"))) missing.push("BGE_CLOUDFLARE_COMPATIBILITY_REPORT");
let configuration = "valid";
try { requireDatabase(parseConfig({ ...root, NODE_ENV: "development" })); } catch { configuration = "invalid"; }
// Formal mode requires a separate reviewed deployment that includes its approval artifact.
if (root.APP_MODE !== "development") conflicts.push("APP_MODE:development-required-for-this-deployment");
if (root.ADMIN_DEMO_ENABLED === "true") conflicts.push("ADMIN_DEMO_ENABLED:local-only");
console.log(JSON.stringify({ configuration, missing, conflicts, credentialsPrinted: false, connectivityProbed: false }, null, 2));
if (missing.length || conflicts.length || configuration !== "valid") process.exitCode = 1;
