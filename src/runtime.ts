import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseConfig, ROOT, type Config } from "./config";
import { PostgresDatabase } from "./db";
import { evidenceReader } from "./participant-view";
if (existsSync(resolve(ROOT, ".env"))) process.loadEnvFile(resolve(ROOT, ".env"));
let connection: Promise<PostgresDatabase> | undefined;
export const configuration = (): Config => parseConfig(process.env);
export async function database() {
  connection ||= (async () => {
    const db = new PostgresDatabase(configuration());
    try { await db.verify(); return db; } catch (e) { await db.close(); throw e; }
  })().catch(e => { connection = undefined; throw e; });
  return connection;
}
export const readEvidence = evidenceReader(process.env);
