import pg from "pg";
import { AppError, requireDatabase, type Config } from "./config";
import { databasePool } from "./database-driver";
import { REQUIRED_MIGRATION } from "./operations";

// SQL data, never serialized wholesale to participant APIs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;
export interface Sql { query<T extends Row = Row>(sql: string, args?: unknown[]): Promise<{ rows: T[] }> }
export interface Database extends Sql { transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>; close(): Promise<void> }
export class PostgresDatabase implements Database {
  pool: pg.Pool;
  constructor(private config: Config) {
    requireDatabase(config);
    this.pool = databasePool(config);
    this.pool.on("error", () => console.error("DATABASE_CONNECTION_FAILED"));
  }
  async verify() {
    const { rows } = await this.query("SELECT label,fingerprint FROM rag_line.installation WHERE singleton=1");
    if (rows[0]?.label !== this.config.databaseLabel || rows[0]?.fingerprint !== this.config.databaseFingerprint) throw new AppError("WRONG_LINE_DATABASE", 503);
    try {
      // LIMIT 0 checks column visibility and existence without reading participant rows.
      const schema = await this.query(`SELECT max(version)::integer AS version FROM rag_line.migrations
        LEFT JOIN (SELECT acceptance_to_line_api_ms,loading_claim_until,loading_accepted_at FROM rag_line.questions LIMIT 0) q ON true
        LEFT JOIN (SELECT blocked_until,reason,quota_limit,quota_used,quota_checked_at FROM rag_line.delivery_control LIMIT 0) d ON true
        LEFT JOIN (SELECT images FROM rag_line.chunks LIMIT 0) c ON true`);
      if (schema.rows[0]?.version < REQUIRED_MIGRATION || !schema.rows[0]?.version) throw new Error();
    } catch { throw new AppError("LINE_SCHEMA_MIGRATION_REQUIRED", 503); }
    if (this.config.mode === "experiment") {
      const mixed = await this.query("SELECT id FROM rag_line.conversations WHERE snapshot->>'collectionMode' IS DISTINCT FROM 'experiment' LIMIT 1");
      if (mixed.rows.length) throw new AppError("FORMAL_DATABASE_CONTAINS_DEVELOPMENT_RECORDS", 503);
    }
  }
  async query<T extends Row = Row>(sql: string, args: unknown[] = []) {
    return this.session(tx => tx.query<T>(sql, args), false);
  }
  async transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T> { return this.session(fn, true); }
  private async session<T>(fn: (tx: Sql) => Promise<T>, lockGate: boolean): Promise<T> {
    const client = await this.pool.connect();
    try {
      // Transaction-local settings also work with Neon's transaction-mode pooler,
      // which rejects the startup 'options' parameter and cannot retain sessions.
      await client.query("BEGIN; SET LOCAL search_path=rag_line,pg_catalog; SET LOCAL statement_timeout=15000; SET LOCAL lock_timeout=10000; SET LOCAL rag_line.execution_backend='vercel'; SET LOCAL rag_line.defer_queue_deadline='on'");
      if (lockGate) await client.query("SELECT singleton FROM gate WHERE singleton=1 FOR UPDATE");
      const result = await fn({ query: (sql, args) => client.query(sql, args) });
      await client.query("COMMIT"); return result;
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; }
    finally { client.release(); }
  }
  async close() { await this.pool.end(); }
}
