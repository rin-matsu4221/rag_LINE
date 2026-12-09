// Read-only verification. Payload is used in memory to check its hash, never logged.
import { writeFileSync } from "node:fs";
import { database } from "../src/runtime";
import { sha256 } from "../src/config";
import { stable } from "../src/research";

let db;
try {
  db = await database();
  const rows = (await db.query(`SELECT e.version,e.evaluated_at,e.payload_hash,
    jsonb_build_object('resolution',e.resolution,'accuracy_completeness',e.accuracy_completeness,
      'usefulness',e.usefulness,'evidence',e.evidence,'perceived_speed',e.perceived_speed,'comment',e.comment) AS payload,
    c.status,c.ended_at,c.evaluation_requested_at,c.snapshot->>'collectionMode' AS collection_mode,
    (SELECT count(*)::integer FROM evaluations x WHERE x.conversation_id=c.id) AS version_count,
    (SELECT count(DISTINCT x.submission_id)::integer FROM evaluations x WHERE x.conversation_id=c.id) AS distinct_submissions,
    (SELECT min(x.version) FROM evaluations x WHERE x.conversation_id=c.id) AS first_version,
    (SELECT max(x.version) FROM evaluations x WHERE x.conversation_id=c.id) AS last_version,
    EXISTS(SELECT 1 FROM outbox o WHERE o.conversation_id=c.id AND o.kind='evaluation_request' AND o.state='accepted') AS evaluation_notice_accepted,
    NOT EXISTS(SELECT 1 FROM questions q WHERE q.conversation_id=c.id AND q.state IN ('queued','running','sending')) AS no_unfinished_work,
    (SELECT count(*)::integer FROM questions q WHERE q.conversation_id=c.id AND q.state='delivered') AS delivered_questions,
    (SELECT count(*)::integer FROM line_links l WHERE l.revoked_at IS NULL AND l.blocked_at IS NULL) AS active_linked_accounts
    FROM evaluations e JOIN conversations c ON c.id=e.conversation_id
    ORDER BY e.evaluated_at DESC LIMIT 1`)).rows;
  if (!rows.length) {
    console.log(JSON.stringify({ result: "NO_SAVED_EVALUATION", researchRowsWritten: false }));
    process.exitCode = 1;
  } else {
    const r = rows[0];
    const fields = ["resolution", "accuracy_completeness", "usefulness", "evidence", "perceived_speed"];
    const checks = {
      conversationEnded: r.status === "ended" && r.ended_at !== null,
      savedAfterConversationEnd: +new Date(r.evaluated_at) >= +new Date(r.ended_at),
      allFiveRatingsValid: fields.every(k => Number.isInteger(r.payload[k]) && r.payload[k] >= 1 && r.payload[k] <= 5),
      savedPayloadHashMatches: sha256(stable(r.payload)) === r.payload_hash,
      distinctSubmissionIds: r.version_count === r.distinct_submissions,
      contiguousVersions: r.first_version === 1 && r.last_version === r.version_count,
      evaluationNoticeAccepted: r.evaluation_notice_accepted,
      noUnfinishedWorkInTargetConversation: r.no_unfinished_work,
    };
    const report = {
      checkedAt: new Date().toISOString(), result: Object.values(checks).every(Boolean) ? "VERIFIED" : "CHECK_REQUIRED",
      target: "latest-saved-evaluation", collectionMode: r.collection_mode,
      savedAtJst: new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date(r.evaluated_at)),
      version: r.version, savedVersionCount: r.version_count,
      commentPresent: typeof r.payload.comment === "string" && r.payload.comment.length > 0,
      deliveredQuestions: r.delivered_questions, activeLinkedAccounts: r.active_linked_accounts,
      checks, researchRowsWritten: false, participantContentPrinted: false,
    };
    writeFileSync("artifacts/evaluation-verification.json", JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
    if (report.result !== "VERIFIED") process.exitCode = 1;
  }
} catch { console.error("EVALUATION_VERIFICATION_UNAVAILABLE: private data suppressed"); process.exitCode = 1; }
finally { await db?.close(); }
