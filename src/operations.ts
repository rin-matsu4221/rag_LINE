export const OPERATIONS_VERSION = 12;
export const REQUIRED_MIGRATION = 18;
export type Stage = "generation" | "delivery" | "logs" | "maintenance";
export const WORK_CHANNEL = "rag_line_work_v1";
export const STAGES: Stage[] = ["generation", "delivery", "logs", "maintenance"];
export const IDLE_CHECK_MS: Record<Stage, number> = { generation: 30000, delivery: 60000, logs: 60000, maintenance: 60000 };
export class IdleBackoff {
  private ms = 250;
  constructor(private max = 2000) {}
  next(worked: boolean) { this.ms = worked ? 250 : Math.min(this.max, this.ms * 2); return worked ? 0 : this.ms; }
}
export class WakeSignal {
  private pending = new Set<() => void>();
  private revision = 0;
  snapshot() { return this.revision; }
  wake() { this.revision++; for (const done of [...this.pending]) done(); }
  wait(ms: number, observed = this.revision) {
    if (observed !== this.revision) return Promise.resolve();
    return new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); this.pending.delete(done); resolve(); };
      const timer = setTimeout(done, ms); this.pending.add(done);
    });
  }
}
export function healthReporter(send: (message: unknown) => void = message => { if (process.connected) process.send?.(message); }) {
  const stages = new Map<Stage, { failures: number; totalFailures: number; taskFailures: number; lastSuccessAt: number | null }>();
  return (stage: Stage, ok: boolean, busy = false, outcome?: boolean) => {
    const state = stages.get(stage) || { failures: 0, totalFailures: 0, taskFailures: 0, lastSuccessAt: null };
    if (!busy) { state.failures = ok ? 0 : state.failures + 1; if (ok) state.lastSuccessAt = Date.now(); else state.totalFailures++; }
    if (outcome !== undefined) state.taskFailures = outcome ? 0 : state.taskFailures + 1;
    stages.set(stage, state);
    send({ type: "worker_health", stage, ok, busy, at: Date.now(), ...state });
  };
}
