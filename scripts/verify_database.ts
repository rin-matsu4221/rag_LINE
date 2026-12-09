import assert from "node:assert/strict";
import { database } from "../src/runtime";
let db, stage = "verify-installation", release: (() => void) | undefined;
try {
  db = await database();
  stage = "first-transaction";
  let entered!: () => void, failed!: (reason: unknown) => void;
  const hold = new Promise<void>(ok => { release = ok; });
  const firstEntered = new Promise<void>((ok, no) => { entered = ok; failed = no; });
  const first = db.transaction(async tx => {
    const r = await tx.query("SELECT current_schema() AS schema,pg_backend_pid() AS pid");
    assert.equal(r.rows[0].schema, "rag_line"); entered(); await hold; return r.rows[0].pid;
  });
  first.catch(failed);
  await firstEntered;
  stage = "second-transaction";
  const other = await db.pool.connect();
  let blocked = false;
  try {
    await other.query("BEGIN");
    try { await other.query("SELECT singleton FROM rag_line.gate WHERE singleton=1 FOR UPDATE NOWAIT"); }
    catch (e: any) { blocked = e.code === "55P03"; }
  } finally { await other.query("ROLLBACK"); other.release(); release?.(); }
  await first;
  stage = "gate-check"; assert.ok(blocked);
  stage = "rollback-check";
  await assert.rejects(db.transaction(async () => { throw new Error("ROLLBACK_PROBE"); }), /ROLLBACK_PROBE/);
  await db.query("SELECT 1");
  console.log(JSON.stringify({realDatabaseTransactions:"passed",crossConnectionGate:"serialized",rollback:"passed",researchRowsWritten:false}));
} catch (e: any) { console.error(JSON.stringify({result:"REAL_DATABASE_TRANSACTION_CHECK_FAILED",stage,code:/^[A-Z0-9_]+$/.test(e.code || "") ? e.code : "FAILED"})); process.exitCode = 1; }
finally { release?.(); await db?.close(); }
