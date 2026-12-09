import { OPERATIONS_VERSION, REQUIRED_MIGRATION } from "../../../../../../src/operations";
export const dynamic = "force-dynamic";
export function GET() { return Response.json({ alive: true, channel: "line", externalConnectivity: "not_probed",
  persistenceVersion: 2, checkpointWriteMode: process.env.CHECKPOINT_WRITE_MODE || "final", loadingEnabled: process.env.LINE_LOADING_ENABLED === "true",
  processingNoticeVersion: 2, processingNoticeEnabled: process.env.LINE_PROCESSING_NOTICE_ENABLED === "true",
  loadingVersion: 2, generationLimit: Number(process.env.RAG_MAX_CONCURRENT_REQUESTS || 1),
  operationsVersion: OPERATIONS_VERSION, requiredMigration: REQUIRED_MIGRATION, periodicPolling: false, daemonRequired: false, workWakeup: "vercel-queues-push", healthScope: "web-process-only",
  deployment: process.env.VERCEL_DEPLOYMENT_ID || "local",
  vectorBackend: process.env.VECTOR_BACKEND || "chroma",
}, { headers: { "Cache-Control": "no-store" } }); }
