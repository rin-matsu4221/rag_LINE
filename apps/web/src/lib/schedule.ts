export type ExperimentWindow = { start: string; end: string };
const offsetDateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function validDateTime(value: string) {
  if (!offsetDateTime.test(value) || !Number.isFinite(Date.parse(value))) return false;
  const [year = NaN, month = NaN, day = NaN, hour = NaN, minute = NaN, second = NaN] = value.slice(0, 19).split(/[-T:]/).map(Number);
  const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day &&
    hour < 24 && minute < 60 && second < 60;
}

export function parseWindows(raw: string): ExperimentWindow[] {
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value)) throw new Error("INVALID_EXPERIMENT_WINDOWS");
  return value.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) throw new Error("INVALID_EXPERIMENT_WINDOW");
    const { start, end } = entry as Record<string, unknown>;
    if (typeof start !== "string" || typeof end !== "string" ||
        !validDateTime(start) || !validDateTime(end) ||
        Date.parse(start) >= Date.parse(end)) throw new Error("INVALID_EXPERIMENT_WINDOW");
    return { start, end };
  });
}

export function isExperimentOpen(enabled: boolean, windows: ExperimentWindow[], now: Date): boolean {
  if (!Number.isFinite(now.getTime())) throw new Error("INVALID_CURRENT_TIME");
  return !enabled || windows.some(({ start, end }) =>
    Date.parse(start) <= now.getTime() && now.getTime() < Date.parse(end));
}
