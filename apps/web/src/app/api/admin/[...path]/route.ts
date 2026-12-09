import { configuration, database } from "../../../../../../../src/runtime";
import { guarded, handleAdmin } from "../../../../../../../src/http";
import { flushAdminWork } from "../../../../../../../src/queue-publisher";
export const runtime = "nodejs";
async function handle(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return guarded(async () => {
    const path = (await context.params).path;
    const db = await database(), response = await handleAdmin(request, path, db, configuration());
    if (request.method === "POST" && response.ok && ["resend", "reconcile", "log-retry"].includes(path.join("/"))) await flushAdminWork(db, configuration());
    return response;
  });
}
export const GET = handle;
export const POST = handle;
