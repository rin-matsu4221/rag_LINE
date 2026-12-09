const names = ["generation", "delivery", "logs", "maintenance"];
export function sanitizeHealth(message) {
  if (message?.type !== "worker_health" || !names.includes(message.stage) ||
      typeof message.ok !== "boolean" || typeof message.busy !== "boolean" || !Number.isFinite(message.at) ||
      !Number.isInteger(message.failures) || message.failures < 0 || !Number.isInteger(message.totalFailures) || message.totalFailures < 0 ||
      !Number.isInteger(message.taskFailures) || message.taskFailures < 0 ||
      !(message.lastSuccessAt === null || Number.isFinite(message.lastSuccessAt))) return null;
  return { stage: message.stage, ok: message.ok, busy: message.busy, at: message.at, failures: message.failures, totalFailures: message.totalFailures, taskFailures: message.taskFailures, lastSuccessAt: message.lastSuccessAt };
}
export function workerReady(stages, now = Date.now()) {
  return names.every(name => {
    const s = stages.get(name), age = s ? now - s.at : Infinity;
    return s && s.failures < 3 && s.taskFailures < 3 && age >= -5000 && age < (name === "generation" && s.busy ? 360000 : 90000);
  });
}
