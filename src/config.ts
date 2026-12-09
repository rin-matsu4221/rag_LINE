import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { researchSpec } from "@research/contracts";
import prompts from "../packages/contracts/prompt-manifest.json";
import { parseWindows, isExperimentOpen } from "../apps/web/src/lib/schedule";

function locateRoot() {
  let path = process.cwd();
  for (;;) {
    try { if (JSON.parse(readFileSync(resolve(path, "package.json"), "utf8")).name === "rag-line-research") return path; } catch { /* Walk ancestors only. */ }
    const parent = dirname(path); if (parent === path) throw new Error("LINE_PROJECT_ROOT_NOT_FOUND"); path = parent;
  }
}
export const ROOT = locateRoot();
export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export class AppError extends Error {
  constructor(public code: string, public status = 400) { super(code); }
}
export function fingerprint(url: string) {
  try {
    const u = new URL(url);
    if (!["postgres:", "postgresql:"].includes(u.protocol) || !u.hostname || u.pathname === "/") throw 0;
    if (["host", "port", "dbname", "database", "options", "search_path"].some(k => u.searchParams.has(k))) throw 0;
    // Neon pool/direct hosts map to the same database identity.
    return sha256(`${u.hostname.toLowerCase().replace("-pooler.", ".")}:${u.port || "5432"}${decodeURIComponent(u.pathname)}`);
  } catch { throw new AppError("INVALID_DATABASE_URL"); }
}
export function parseConfig(env: NodeJS.ProcessEnv): Config {
  function bool(key: string, fallback: boolean) {
    const value = env[key]; if (!value) return fallback;
    if (value !== "true" && value !== "false") throw new AppError(`INVALID_${key}`);
    return value === "true";
  }
  function number(key: string, fallback: number, max = 86400) {
    const value = Number(env[key] || fallback);
    if (!Number.isFinite(value) || value <= 0 || value > max) throw new AppError(`INVALID_${key}`);
    return value;
  }
  const concurrency = number("RAG_MAX_CONCURRENT_REQUESTS", 1, env.APP_MODE === "experiment" ? 1 : 2);
  if (!Number.isInteger(concurrency)) throw new AppError("INVALID_RAG_MAX_CONCURRENT_REQUESTS");
  const ragUrl = env.RAG_SERVICE_URL || "http://127.0.0.1:8100";
  if (!/^http:\/\/127\.0\.0\.1:8100\/?$/.test(ragUrl)) throw new AppError("LINE_RAG_MUST_USE_SEPARATE_LOOPBACK_8100");
  const origin = env.PUBLIC_ORIGIN || "https://unconfigured.invalid";
  const parsed = new URL(origin);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new AppError("INVALID_PUBLIC_ORIGIN");
  const databaseTransport = env.DATABASE_TRANSPORT || "tcp";
  const entryMode = env.PARTICIPANT_ENTRY_MODE || "invitation";
  const persistenceMode = env.CHECKPOINT_WRITE_MODE || "final";
  if (env.DISPATCH_BACKEND && env.DISPATCH_BACKEND !== "vercel") throw new AppError("VERCEL_DISPATCH_REQUIRED");
  if (env.NATIVE_RUNTIME === "1" || env.NATIVE_WORKER_URL) throw new AppError("UNSUPPORTED_NATIVE_RUNTIME");
  if (!["per-event", "final"].includes(persistenceMode)) throw new AppError("INVALID_CHECKPOINT_WRITE_MODE");
  if (!["open", "invitation"].includes(entryMode)) throw new AppError("INVALID_PARTICIPANT_ENTRY_MODE");
  // The current explanation is for development testing. Formal enrollment needs its own reviewed text.
  if (env.APP_MODE === "experiment" && entryMode === "open") throw new AppError("OPEN_ENTRY_REQUIRES_FORMAL_CONSENT", 503);
  if (databaseTransport !== "tcp" && databaseTransport !== "neon-ws") throw new AppError("INVALID_DATABASE_TRANSPORT");
  if (databaseTransport === "neon-ws") {
    try { if (!new URL(env.DATABASE_URL || "").hostname.endsWith(".neon.tech")) throw 0; }
    catch { throw new AppError("NEON_TRANSPORT_REQUIRES_NEON_HOST"); }
  }
  const vectorManifestHash = env.VECTOR_BACKEND === "pinecone"
    ? sha256(readFileSync(resolve(ROOT, "packages/contracts/vector-store.json"), "utf8")) : null;
  const c = {
    vectorBackend: env.VECTOR_BACKEND || "chroma",
    rerankEnabled: bool("RAG_RERANK_ENABLED", false),
    rerankSplitEnabled: bool("RAG_RERANK_SPLIT_ENABLED", false),
    vectorManifestHash,
    mode: env.APP_MODE || "development", entryMode, persistenceMode, loadingEnabled: bool("LINE_LOADING_ENABLED", false), processingNoticeEnabled: bool("LINE_PROCESSING_NOTICE_ENABLED", false), databaseUrl: env.DATABASE_URL || "", databaseTransport,
    databaseFingerprint: env.LINE_DATABASE_FINGERPRINT || "", databaseLabel: env.LINE_DATABASE_LABEL || "",
    publicOrigin: parsed.origin, liffId: env.LIFF_ID || "",
    lineSecret: env.LINE_CHANNEL_SECRET || "", lineToken: env.LINE_CHANNEL_ACCESS_TOKEN || "",
    botUserId: env.LINE_BOT_USER_ID || "", loginChannelId: env.LINE_LOGIN_CHANNEL_ID || "",
    adminToken: env.ADMIN_API_TOKEN || "", evaluationToken: env.EVALUATION_API_TOKEN || "",
    demoEnabled: bool("ADMIN_DEMO_ENABLED", false),
    evaluationConfigVersion: env.EVALUATION_CONFIG_VERSION || "deepeval-v2",
    ragUrl: ragUrl.replace(/\/$/, ""), ragToken: env.RAG_SERVICE_TOKEN || "",
    answerModel: env.ANSWER_MODEL || "gpt-6-luna", effort: env.REASONING_EFFORT || "medium",
    promptVersion: env.PROMPT_VERSION || "rag-answer-v8",
    concurrency, maxWaitSeconds: number("RAG_MAX_WAIT_SECONDS", 60, 300),
    connectSeconds: number("RAG_CONNECT_TIMEOUT_SECONDS", 10), idleSeconds: number("RAG_IDLE_TIMEOUT_SECONDS", 90),
    totalSeconds: number("RAG_TOTAL_TIMEOUT_SECONDS", 300),
    openaiSeconds: number("OPENAI_TIMEOUT_SECONDS", 60), sarashinaSeconds: number("SARASHINA_TIMEOUT_SECONDS", 60),
    cloudflareSeconds: number("CLOUDFLARE_AI_TIMEOUT_SECONDS", 60), chromaSeconds: number("CHROMA_TIMEOUT_SECONDS", 30),
    heartbeatSeconds: number("SSE_HEARTBEAT_SECONDS", 10),
    corpusBinding: vectorManifestHash ?? sha256(JSON.stringify([env.CHROMA_TENANT || "", env.CHROMA_DATABASE || ""])),
    bgeProofHash: (() => { try { return sha256(readFileSync(resolve(ROOT, "artifacts/bge-cloudflare-compatibility.json"), "utf8")); } catch { return null; } })(),
    restriction: bool("EXPERIMENT_TIME_RESTRICTION_ENABLED", true), windows: parseWindows(env.EXPERIMENT_WINDOWS_JSON || "[]"),
    inactivityEnabled: bool("INACTIVITY_ENABLED", false), inactivitySeconds: number("INACTIVITY_SECONDS", 600),
    sendTimeoutSeconds: number("LINE_SEND_TIMEOUT_SECONDS", 15, 30), sendMaxAttempts: number("LINE_SEND_MAX_ATTEMPTS", 5, 10),
    leaseSeconds: 30, retryWindowSeconds: 23 * 3600,
    queueCapacity: number("LINE_QUEUE_CAPACITY", 4, 100),
  };
  if (!["development", "experiment"].includes(c.mode)) throw new AppError("INVALID_APP_MODE");
  if (!["chroma", "pinecone"].includes(c.vectorBackend)) throw new AppError("INVALID_VECTOR_BACKEND");
  if (!Number.isInteger(c.sendMaxAttempts)) throw new AppError("INVALID_SEND_ATTEMPTS");
  if (!Number.isInteger(c.queueCapacity)) throw new AppError("INVALID_LINE_QUEUE_CAPACITY");
  if (c.promptVersion !== prompts.version) throw new AppError("UNSUPPORTED_PROMPT_VERSION");
  if (c.mode === "experiment") {
    requireDatabase(c);
    if (!/^rag-line-experiment(?:-|$)/.test(c.databaseLabel) || !c.bgeProofHash || !/^U[0-9a-f]{32}$/.test(c.botUserId) || !/^\d+$/.test(c.loginChannelId) || !c.liffId ||
        [c.lineSecret, c.lineToken, c.ragToken, c.adminToken, c.evaluationToken].some(v => v.length < 32) ||
        new Set([c.ragToken, c.adminToken, c.evaluationToken]).size !== 3) throw new AppError("EXPERIMENT_SERVICES_NOT_CONFIGURED", 503);
    let approval;
    try { approval = JSON.parse(readFileSync(resolve(ROOT, env.EXPERIMENT_APPROVAL_FILE || "experiment-approval.json"), "utf8")); }
    catch { throw new AppError("EXPERIMENT_NOT_APPROVED", 503); }
    if (!approval.approvedBy || !Number.isFinite(Date.parse(approval.approvedAt)) || approval.scope !== "line-formal" ||
        approval.settingsHash !== sha256(JSON.stringify(researchSnapshot(c))) ||
        !["webOperationalSettings", "sarashinaDocumentTask", "bgeCompatibility", "liveLineLiff", "backupRestore"].every(k => approval.confirmations?.[k] === true)) {
      throw new AppError("EXPERIMENT_CONDITIONS_NOT_CONFIRMED", 503);
    }
  }
  return c;
}
export interface Config {
  vectorBackend?: string; vectorManifestHash?: string | null;
  rerankEnabled?: boolean; rerankSplitEnabled?: boolean;
  processingNoticeEnabled: boolean;
  persistenceMode: string; loadingEnabled: boolean;
  entryMode: string;
  mode: string; databaseUrl: string; databaseTransport: string; databaseFingerprint: string; databaseLabel: string;
  publicOrigin: string; liffId: string; lineSecret: string; lineToken: string; botUserId: string;
  loginChannelId: string; adminToken: string; evaluationToken: string; demoEnabled: boolean;
  evaluationConfigVersion: string;
  ragUrl: string; ragToken: string; answerModel: string; effort: string; promptVersion: string;
  concurrency: number; maxWaitSeconds: number; connectSeconds: number; idleSeconds: number; totalSeconds: number;
  openaiSeconds: number; sarashinaSeconds: number; cloudflareSeconds: number; chromaSeconds: number; heartbeatSeconds: number;
  corpusBinding: string; bgeProofHash: string | null;
  restriction: boolean; windows: { start: string; end: string }[];
  inactivityEnabled: boolean; inactivitySeconds: number; sendTimeoutSeconds: number; sendMaxAttempts: number;
  leaseSeconds: number; retryWindowSeconds: number;
  queueCapacity: number;
}
export function researchSnapshot(c: Omit<Config, never>) {
  return { version: "line-research-v1", collectionMode: c.mode, sourceSpec: researchSpec, prompts,
    answerModel: c.answerModel, effort: c.effort, promptVersion: c.promptVersion,
    llmOptions: { answerMaxOutputTokens: 4096, rewriteMaxOutputTokens: 4096, store: false, providerRetries: 0, judgeMaxOutputTokens: 8192 },
    history: "last-5-adopted-completed-and-all-send-units-accepted-pairs",
    concurrency: c.concurrency, maxWaitSeconds: c.maxWaitSeconds,
    connectSeconds: c.connectSeconds, idleSeconds: c.idleSeconds, totalSeconds: c.totalSeconds,
    openaiSeconds: c.openaiSeconds, sarashinaSeconds: c.sarashinaSeconds, cloudflareSeconds: c.cloudflareSeconds,
    chromaSeconds: c.chromaSeconds, heartbeatSeconds: c.heartbeatSeconds, corpusBinding: c.corpusBinding, bgeProofHash: c.bgeProofHash,
    timezone: "Asia/Tokyo", restriction: c.restriction, windows: c.windows,
    inactivity: { enabled: c.inactivityEnabled, seconds: c.inactivitySeconds, unit: "once-per-conversation" },
    linePresentation: c.promptVersion === "rag-answer-v8" ? "full-text-cited-images-max3-max5-per-unit-v2" : "full-text-5000-utf16-max5-per-unit-v1", noticesVersion: "line-ja-v1",
    sendTimeoutSeconds: c.sendTimeoutSeconds, sendMaxAttempts: c.sendMaxAttempts, leaseSeconds: c.leaseSeconds,
    retryWindowSeconds: c.retryWindowSeconds, evaluationConfigVersion: c.evaluationConfigVersion, deepeval: "4.2.8",
    databaseTransport: c.databaseTransport, databaseFingerprint: c.databaseFingerprint };
}
export function requireDatabase(c: Config) {
  if (!c.databaseUrl || !/^[0-9a-f]{64}$/.test(c.databaseFingerprint) ||
      fingerprint(c.databaseUrl) !== c.databaseFingerprint || !/^rag-line-[a-z0-9-]+$/.test(c.databaseLabel)) throw new AppError("LINE_DATABASE_NOT_CONFIRMED", 503);
}
export function ragRetrievalOptions(c: Config) {
  if (c.mode !== "development" || c.vectorBackend !== "pinecone" || !c.rerankEnabled) return {};
  return { retrieval_mode: c.rerankSplitEnabled ? "rerank_scoped" as const : "rerank_shared" as const };
}
export const experimentOpen = (c: Config, now: Date) => isExperimentOpen(c.restriction, c.windows, now);
