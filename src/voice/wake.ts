/**
 * Waking from a sandbox pause. The sandbox freezes the whole process between meetings; when it
 * wakes, the Discord gateway websocket is usually dead while discord.js still reports ready.
 *
 *  - A timer ticks every tickMs. A tick that arrives more than lateMs after it was due means the
 *    process was frozen: that is a wake. check() runs the same test on demand, so a request that
 *    is handled before the overdue tick still sees the wake.
 *  - After a wake the gateway is suspect. recover() asks for a heartbeat ack (probe); if neither
 *    an ack nor a READY/RESUMED arrives within probeMs, it drops the socket (reconnect) so the
 *    library resumes or identifies again, then waits for READY/RESUMED.
 *  - ensureLive() is what callers await before they read voice states or join a channel.
 */

export type GatewaySignal = "dispatch" | "ack" | "ready";

export interface LivenessDeps {
  /** discord.js thinks it is connected (client.isReady()). */
  isReady(): boolean;
  /** Ask the gateway for a heartbeat ack. */
  probe(): void;
  /** Drop the gateway socket so the library resumes or identifies again. */
  reconnect(): void;
  log: (level: "info" | "warn" | "error", msg: string) => void;
  now?: () => number;
  /** Timer period (default 2 s). */
  tickMs?: number;
  /** A tick this much later than due is a wake (default 10 s). */
  lateMs?: number;
  /** How long to wait for an ack after the probe before forcing a reconnect (default 5 s). */
  probeMs?: number;
  /** How long to wait for READY/RESUMED after forcing a reconnect (default 25 s). */
  reconnectMs?: number;
  /** Poll period while waiting (default 250 ms). */
  pollMs?: number;
}

export class GatewayLiveness {
  /** Last gateway event of any kind (dispatch, heartbeat ack, ready), ms since epoch. */
  lastEventAt: number | null = null;
  /** Last detected wake, ms since epoch. */
  resumedAt: number | null = null;
  private lastAckAt = -1;
  private lastReadyAt = -1;
  private lastTick: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private suspect = false;
  private recovering: Promise<boolean> | null = null;
  private readonly now: () => number;
  private readonly tickMs: number;
  private readonly lateMs: number;

  constructor(private deps: LivenessDeps) {
    this.now = deps.now ?? Date.now;
    this.tickMs = deps.tickMs ?? 2000;
    this.lateMs = deps.lateMs ?? 10_000;
    this.lastTick = this.now();
  }

  start(): void {
    if (this.timer) return;
    this.lastTick = this.now();
    this.timer = setInterval(() => this.check(), this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Whether the gateway needs confirming before use. */
  get isSuspect(): boolean {
    return this.suspect;
  }

  /** Call on every gateway event. */
  signal(kind: GatewaySignal): void {
    const t = this.now();
    this.lastEventAt = t;
    if (kind === "ack") this.lastAckAt = t;
    if (kind === "ready") this.lastReadyAt = t;
  }

  /** Detects a wake from how late this call is since the last one. Returns true on a wake. */
  check(): boolean {
    if (!this.timer) return false;
    const t = this.now();
    const late = t - this.lastTick - this.tickMs;
    this.lastTick = t;
    if (late <= this.lateMs) return false;
    this.resumedAt = t;
    this.suspect = true;
    this.deps.log("info", `woke from a pause of about ${Math.round((late + this.tickMs) / 1000)} s; checking the Discord gateway`);
    void this.recover();
    return true;
  }

  /** Confirms the gateway after a wake: probe, then force a reconnect if nothing answers. */
  recover(): Promise<boolean> {
    if (this.recovering) return this.recovering;
    this.recovering = (async () => {
      const t0 = this.now();
      try {
        this.deps.probe();
      } catch (e) {
        this.deps.log("warn", `discord: heartbeat probe failed: ${(e as Error).message}`);
      }
      const answered = await this.waitFor(() => this.lastAckAt >= t0 || this.lastReadyAt >= t0, this.deps.probeMs ?? 5000);
      if (answered && this.deps.isReady()) {
        this.suspect = false;
        this.deps.log("info", "discord: gateway answered after the wake");
        return true;
      }
      this.deps.log("warn", "discord: no gateway reply after the wake; forcing a reconnect");
      const t1 = this.now();
      try {
        this.deps.reconnect();
      } catch (e) {
        this.deps.log("warn", `discord: reconnect failed: ${(e as Error).message}`);
      }
      const back = await this.waitFor(() => this.lastReadyAt >= t1 && this.deps.isReady(), this.deps.reconnectMs ?? 25_000);
      if (back) {
        this.suspect = false;
        this.deps.log("info", "discord: gateway reconnected after the wake");
      } else {
        this.deps.log("error", "discord: gateway did not come back after the wake");
      }
      return back;
    })().finally(() => {
      this.recovering = null;
    });
    return this.recovering;
  }

  /** Resolves true once the gateway is confirmed live and ready, false after timeoutMs. */
  ensureLive(timeoutMs: number): Promise<boolean> {
    this.check();
    return this.waitFor(() => {
      if (this.suspect && !this.recovering) void this.recover();
      return !this.suspect && this.deps.isReady();
    }, timeoutMs);
  }

  private async waitFor(cond: () => boolean, ms: number): Promise<boolean> {
    if (cond()) return true;
    const poll = this.deps.pollMs ?? 250;
    for (let waited = 0; waited < ms; waited += poll) {
      await new Promise((r) => setTimeout(r, poll));
      if (cond()) return true;
    }
    return false;
  }
}
