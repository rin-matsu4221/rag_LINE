import { readFileSync, writeFileSync } from "node:fs";
const data = JSON.parse(readFileSync("artifacts/trial-conversation-analysis-2026-11-07.json", "utf8"));
const median = values => {
  const v = values.filter(n => typeof n === "number" && Number.isFinite(n)).sort((a,b) => a-b), n = v.length;
  return n ? n % 2 ? v[(n-1)/2] : (v[n/2-1]+v[n/2])/2 : null;
};
const primary = data.turns.filter(t => t.primaryLatencyEligible);
const seconds = turns => turns.map(t => t.acceptance_to_line_api_ms / 1000);
const describe = turns => {
  const times = seconds(turns);
  return { count: times.length, medianSeconds: median(times), meanSeconds: times.length ? times.reduce((a,b) => a+b,0)/times.length : null,
    minimumSeconds: times.length ? Math.min(...times) : null, maximumSeconds: times.length ? Math.max(...times) : null };
};
const grouped = Object.fromEntries([...new Set(primary.map(t => t.persistence.mode))].map(mode => {
  const turns = primary.filter(t => t.persistence.mode === mode);
  return [mode, { ...describe(turns), medianGenerationToSaveSeconds: median(turns.map(t => Number(t.generation_to_save_ms)/1000)),
    medianRewriteSeconds: median(turns.map(t => t.timings.rewrite_ms/1000)), medianGenerationSeconds: median(turns.map(t => t.timings.generation_ms/1000)) }];
}));
const retried = data.turns.filter(t => t.generation_attempts > 1).map(t => ({ turn: t.sequence, attempts: t.generation_attempts,
  originalQuestionToFinalApiSeconds: t.acceptance_to_line_api_ms/1000, successfulAttemptToApiSeconds: Number(t.adopted_attempt_to_line_api_ms)/1000 }));
const summary = { generatedAt: new Date().toISOString(), mode: data.mode, conversationCount: 1, turnCount: data.turns.length,
  ratings: data.evaluation.ratings, ratingInterpretation: "test-values: user confirmed; excluded from satisfaction analysis",
  deliveredTurns: data.turns.filter(t => t.state === "delivered").length,
  generationAttempts: data.turns.reduce((n,t) => n+t.generation_attempts,0),
  failedGenerationAttempts: data.turns.flatMap(t => t.attempts).filter(t => t.status === "failed").length,
  rewrittenTurns: data.turns.filter(t => t.question !== t.rewritten_query).length,
  retrievedSlots: data.turnEvidence.length, uniqueRestoredSources: data.sources.length,
  citedAnswerRankPairs: data.turnEvidence.filter(e => e.cited).length,
  matchingEvidenceHashes: data.turnEvidence.filter(e => e.hashMatches).length,
  primaryLatency: describe(primary), grouped, retried,
  perTurn: data.turns.map(t => ({ turn: t.sequence, secondsToApi: t.acceptance_to_line_api_ms/1000, persistence: t.persistence.mode,
    attempts: t.generation_attempts, primary: t.primaryLatencyEligible })),
  limitations: ["one development conversation with one embedding model", "ratings are test input", "mixed persistence versions and different questions", "API acceptance is not device display", "manual case review, not a DeepEval score"],
  researchRowsWritten: false,
};
writeFileSync("artifacts/trial-analysis-summary-2026-11-07.json", JSON.stringify(summary,null,2));
console.log(JSON.stringify(summary));
