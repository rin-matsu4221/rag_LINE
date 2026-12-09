import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { migrationClient } from "../src/database-driver";
import { AppError, requireDatabase, ROOT, sha256 } from "../src/config";
import { configuration } from "../src/runtime";
const c = configuration(); requireDatabase(c);
const client = migrationClient(c);
try {
  await client.connect();
  const original = await client.query("SELECT to_regnamespace('rag_research') AS source_schema");
  if (original.rows[0].source_schema) throw new AppError("WEB_DATABASE_REFUSED");
  const sql = readFileSync(resolve(ROOT, "migrations/001_initial.sql"), "utf8"), hash = sha256(sql);
  await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock(832900101::bigint)");
  const check = await client.query("SELECT to_regclass('rag_line.installation') AS existing");
  if (check.rows[0].existing) {
    const existing = await client.query("SELECT * FROM rag_line.installation WHERE singleton=1");
    const migration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=1");
    if (existing.rows[0]?.fingerprint !== c.databaseFingerprint || existing.rows[0]?.label !== c.databaseLabel || migration.rows[0]?.hash !== hash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    const schema = await client.query("SELECT to_regnamespace('rag_line') AS existing");
    if (schema.rows[0].existing) throw new AppError("EXISTING_UNKNOWN_SCHEMA_REFUSED");
    await client.query(sql);
    await client.query("INSERT INTO rag_line.installation(singleton,label,fingerprint) VALUES(1,$1,$2)", [c.databaseLabel, c.databaseFingerprint]);
    await client.query("CREATE TABLE rag_line.migrations(version integer PRIMARY KEY,hash text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())");
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(1,$1)", [hash]);
  }
  const consentSql = readFileSync(resolve(ROOT, "migrations/002_participant_consents.sql"), "utf8"), consentHash = sha256(consentSql);
  const consentMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=2");
  if (consentMigration.rows.length) {
    if (consentMigration.rows[0].hash !== consentHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(consentSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(2,$1)", [consentHash]);
  }
  const finalSql = readFileSync(resolve(ROOT, "migrations/003_final_persistence.sql"), "utf8"), finalHash = sha256(finalSql);
  const finalMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=3");
  if (finalMigration.rows.length) {
    if (finalMigration.rows[0].hash !== finalHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(finalSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(3,$1)", [finalHash]);
  }
  const latencySql = readFileSync(resolve(ROOT, "migrations/004_question_latency.sql"), "utf8"), latencyHash = sha256(latencySql);
  const latencyMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=4");
  if (latencyMigration.rows.length) {
    if (latencyMigration.rows[0].hash !== latencyHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(latencySql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(4,$1)", [latencyHash]);
  }
  const operationsSql = readFileSync(resolve(ROOT, "migrations/005_operations.sql"), "utf8"), operationsHash = sha256(operationsSql);
  const operationsMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=5");
  if (operationsMigration.rows.length) {
    if (operationsMigration.rows[0].hash !== operationsHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(operationsSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(5,$1)", [operationsHash]);
  }
  const notificationsSql = readFileSync(resolve(ROOT, "migrations/006_work_notifications.sql"), "utf8"), notificationsHash = sha256(notificationsSql);
  const notificationsMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=6");
  if (notificationsMigration.rows.length) {
    if (notificationsMigration.rows[0].hash !== notificationsHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(notificationsSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(6,$1)", [notificationsHash]);
  }
  const dispatchSql = readFileSync(resolve(ROOT, "migrations/007_on_demand_dispatch.sql"), "utf8"), dispatchHash = sha256(dispatchSql);
  const dispatchMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=7");
  if (dispatchMigration.rows.length) {
    if (dispatchMigration.rows[0].hash !== dispatchHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(dispatchSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(7,$1)", [dispatchHash]);
  }
  const nativeSql = readFileSync(resolve(ROOT, "migrations/008_native_runtime.sql"), "utf8"), nativeHash = sha256(nativeSql);
  const nativeMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=8");
  if (nativeMigration.rows.length) {
    if (nativeMigration.rows[0].hash !== nativeHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(nativeSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(8,$1)", [nativeHash]);
  }
  const pointsSql = readFileSync(resolve(ROOT, "migrations/009_rally_points.sql"), "utf8"), pointsHash = sha256(pointsSql);
  const pointsMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=9");
  if (pointsMigration.rows.length) {
    if (pointsMigration.rows[0].hash !== pointsHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(pointsSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(9,$1)", [pointsHash]);
  }
  const redemptionSql = readFileSync(resolve(ROOT, "migrations/010_point_redemptions.sql"), "utf8"), redemptionHash = sha256(redemptionSql);
  const redemptionMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=10");
  if (redemptionMigration.rows.length) {
    if (redemptionMigration.rows[0].hash !== redemptionHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(redemptionSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(10,$1)", [redemptionHash]);
  }
  const mediaSql = readFileSync(resolve(ROOT, "migrations/011_evidence_images.sql"), "utf8"), mediaHash = sha256(mediaSql);
  const mediaMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=11");
  if (mediaMigration.rows.length) {
    if (mediaMigration.rows[0].hash !== mediaHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(mediaSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(11,$1)", [mediaHash]);
  }
  const loanSql = readFileSync(resolve(ROOT, "migrations/012_loan_simulations.sql"), "utf8"), loanHash = sha256(loanSql);
  const loanMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=12");
  if (loanMigration.rows.length) {
    if (loanMigration.rows[0].hash !== loanHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(loanSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(12,$1)", [loanHash]);
  }
  const slotsSql = readFileSync(resolve(ROOT, "migrations/013_generation_slots.sql"), "utf8"), slotsHash = sha256(slotsSql);
  const slotsMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=13");
  if (slotsMigration.rows.length) {
    if (slotsMigration.rows[0].hash !== slotsHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(slotsSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(13,$1)", [slotsHash]);
  }
  const normalSql = readFileSync(resolve(ROOT, "migrations/014_normal_question.sql"), "utf8"), normalHash = sha256(normalSql);
  const normalMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=14");
  if (normalMigration.rows.length) {
    if (normalMigration.rows[0].hash !== normalHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(normalSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(14,$1)", [normalHash]);
  }
  const surveySql = readFileSync(resolve(ROOT, "migrations/015_survey_points.sql"), "utf8"), surveyHash = sha256(surveySql);
  const surveyMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=15");
  if (surveyMigration.rows.length) {
    if (surveyMigration.rows[0].hash !== surveyHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(surveySql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(15,$1)", [surveyHash]);
  }
  const propertySql = readFileSync(resolve(ROOT, "migrations/016_property_selection.sql"), "utf8"), propertyHash = sha256(propertySql);
  const propertyMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=16");
  if (propertyMigration.rows.length) {
    if (propertyMigration.rows[0].hash !== propertyHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(propertySql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(16,$1)", [propertyHash]);
  }
  const backgroundSql = readFileSync(resolve(ROOT, "migrations/017_reduce_background_work.sql"), "utf8");
  const backgroundHash = sha256(backgroundSql);
  const backgroundMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=17");
  if (backgroundMigration.rows.length) {
    if (backgroundMigration.rows[0].hash !== backgroundHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(backgroundSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(17,$1)", [backgroundHash]);
  }
  const retentionSql = readFileSync(resolve(ROOT, "migrations/018_retained_logs_and_queue_deadlines.sql"), "utf8");
  const retentionHash = sha256(retentionSql);
  const retentionMigration = await client.query("SELECT hash FROM rag_line.migrations WHERE version=18");
  if (retentionMigration.rows.length) {
    if (retentionMigration.rows[0].hash !== retentionHash) throw new AppError("LINE_DATABASE_OR_MIGRATION_MISMATCH");
  } else {
    await client.query(retentionSql);
    await client.query("INSERT INTO rag_line.migrations(version,hash) VALUES(18,$1)", [retentionHash]);
  }
  await client.query("COMMIT"); console.log("LINE_MIGRATION_VERIFIED");
} catch (e) { await client.query("ROLLBACK").catch(() => {}); console.error(e instanceof AppError ? e.code : "LINE_MIGRATION_FAILED"); process.exitCode = 1; }
finally { await client.end(); }
