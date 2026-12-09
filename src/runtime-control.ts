import { AppError } from "./config";
import type { Sql } from "./db";

export async function runtimeControl(db: Sql) {
  const row = (await db.query("SELECT backend,epoch,accepting_questions FROM runtime_control WHERE singleton=1")).rows[0];
  if (!row) throw new AppError("RUNTIME_CONTROL_REQUIRED", 503);
  return row;
}
export async function requireVercelBackend(db: Sql) {
  const control = await runtimeControl(db);
  if (control.backend !== "vercel") throw new AppError("EXECUTION_BACKEND_INACTIVE", 409);
  return control;
}
