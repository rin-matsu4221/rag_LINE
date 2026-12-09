import type pg from "pg";
import type { Config } from "./config";
import { fingerprint } from "./config";
import { migrationClient } from "./database-driver";
import { STAGES, WORK_CHANNEL, WakeSignal, type Stage } from "./operations";

export type WorkSignals = Record<Stage, WakeSignal>;
export const workSignals = (): WorkSignals => Object.fromEntries(STAGES.map(stage => [stage, new WakeSignal()])) as WorkSignals;

/** LISTEN requires an unpooled, session-scoped connection. Keep the same DB identity. */
export function notificationClient(c: Config) {
  const url = new URL(c.databaseUrl);
  if (url.hostname.endsWith(".neon.tech")) url.hostname = url.hostname.replace("-pooler.", ".");
  if (fingerprint(url.toString()) !== c.databaseFingerprint) throw new Error("NOTIFICATION_DATABASE_MISMATCH");
  return migrationClient({ ...c, databaseUrl: url.toString() });
}

/** Notifications are wake-up hints only; durable work always stays in Neon. */
export class WorkNotifications {
  connected = false;
  private stopped = false;
  private task?: Promise<void>;
  private client?: pg.Client;
  private stopWake = new WakeSignal();
  constructor(private factory: () => pg.Client, private signals: WorkSignals,
    private status: (connected: boolean) => void = () => {}) {}
  start() { this.task ||= this.run(); }
  private setConnected(value: boolean) {
    if (value === this.connected) return;
    this.connected = value; this.status(value);
    for (const stage of STAGES) this.signals[stage].wake();
  }
  private async run() {
    let retryMs = 1000;
    while (!this.stopped) {
      const observed = this.stopWake.snapshot();
      let client: pg.Client | undefined;
      try {
        client = this.factory(); this.client = client;
        let disconnected!: () => void;
        const ended = new Promise<void>(resolve => { disconnected = resolve; });
        client.on("error", disconnected); client.on("end", disconnected);
        client.on("notification", message => {
          if (!this.stopped && message.channel === WORK_CHANNEL && STAGES.includes(message.payload as Stage)) {
            this.signals[message.payload as Stage].wake();
          }
        });
        await client.connect();
        if (this.stopped) break;
        await client.query(`LISTEN ${WORK_CHANNEL}`);
        if (this.stopped) break;
        this.setConnected(true);
        const connectedAt = Date.now();
        await ended;
        // Rapid connect/disconnect cycles must also back off.
        if (Date.now() - connectedAt >= 60000) retryMs = 1000;
      } catch { /* Provider text and connection strings must never reach logs. */ }
      finally {
        this.setConnected(false);
        await client?.end().catch(() => {});
        if (this.client === client) this.client = undefined;
      }
      if (!this.stopped) await this.stopWake.wait(retryMs, observed);
      retryMs = Math.min(60000, retryMs * 2);
    }
  }
  async close() {
    this.stopped = true; this.stopWake.wake();
    await this.client?.end().catch(() => {});
    await this.task;
  }
}
