import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import type { Database, Row, Sql } from "../src/db";

/** Test-only embedded PostgreSQL. No network, no Web/Neon credentials. */
export class TestDatabase implements Database {
  constructor(public engine: PGlite) {}
  static async create(path?: string) {
    const db = new TestDatabase(await PGlite.create(path));
    await db.engine.exec(readFileSync("migrations/001_initial.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/002_participant_consents.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/003_final_persistence.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/004_question_latency.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/005_operations.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/006_work_notifications.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/007_on_demand_dispatch.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/008_native_runtime.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/009_rally_points.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/010_point_redemptions.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/011_evidence_images.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/012_loan_simulations.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/013_generation_slots.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/014_normal_question.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/015_survey_points.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/016_property_selection.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/017_reduce_background_work.sql", "utf8"));
    await db.engine.exec(readFileSync("migrations/018_retained_logs_and_queue_deadlines.sql", "utf8"));
    await db.engine.exec("SET rag_line.defer_queue_deadline='on'");
    return db;
  }
  async query<T extends Row = Row>(sql: string, args: unknown[] = []) { return this.engine.query<T>(sql, args); }
  async transaction<T>(fn: (tx: Sql) => Promise<T>) {
    return this.engine.transaction(async tx => {
      await tx.query("SELECT singleton FROM rag_line.gate WHERE singleton=1 FOR UPDATE");
      return fn({ query: (sql, args) => tx.query(sql, args) });
    });
  }
  async close() { await this.engine.close(); }
}
