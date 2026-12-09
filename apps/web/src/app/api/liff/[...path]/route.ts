import { configuration, database, readEvidence } from "../../../../../../../src/runtime";
import { guarded, handleLiff } from "../../../../../../../src/http";
export const runtime = "nodejs";
async function handle(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return guarded(async () => handleLiff(request, (await context.params).path, await database(), configuration(), readEvidence));
}
export const GET = handle;
export const POST = handle;
