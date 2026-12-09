import { configuration, database } from "../src/runtime";
async function main() {
  const db = await database();
  try {
    const references = await db.query("SELECT embedding_model,count(*)::integer AS n FROM conversations GROUP BY embedding_model");
    const active = await db.query("SELECT state,count(*)::integer AS n FROM jobs WHERE state IN ('queued','running') GROUP BY state");
    console.log(JSON.stringify({ references: references.rows, activeJobs: active.rows, mode: configuration().mode, readOnly: true }));
  } finally { await db.close(); }
}
main().catch(() => { console.error("REFERENCE_AUDIT_FAILED; no data or credentials printed"); process.exitCode=1; });
