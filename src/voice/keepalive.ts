/**
 * Self keep-awake. The sandbox pauses after a few idle minutes; during a meeting nothing outside
 * calls in, so the service calls its own private port URL (KEEPALIVE_URL) every minute while a
 * meeting is active or finalizing.
 *
 * KEEPALIVE_URL holds a token, so it is never logged, not even in part: failures are logged as the
 * HTTP status or the error class only.
 */

export interface KeepAliveOptions {
  /** KEEPALIVE_URL; empty or undefined turns keepalive off. */
  url: string | undefined;
  /** True while any meeting is active or finalizing. */
  busy: () => boolean;
  log: (level: "info" | "warn" | "error", msg: string) => void;
  fetch?: (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; body?: { cancel(): Promise<void> } | null }>;
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

/** The same origin and query as the configured URL, with the path /health. Null if it is not a URL. */
export function keepAliveTarget(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return `${u.origin}/health${u.search}`;
  } catch {
    return null;
  }
}

export class KeepAlive {
  readonly enabled: boolean;
  lastOkAt: number | null = null;
  lastError: string | null = null;
  private readonly target: string | null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight = false;

  constructor(private opts: KeepAliveOptions) {
    this.target = keepAliveTarget(opts.url);
    this.enabled = this.target !== null;
    if (opts.url?.trim() && !this.target) opts.log("warn", "KEEPALIVE_URL is not an http(s) URL; keepalive is off");
  }

  get running(): boolean {
    return this.timer !== null;
  }

  /** A meeting started or resumed: ping now and every intervalMs until no meeting needs it. */
  kick(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs ?? 60_000);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status() {
    const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
    return { enabled: this.enabled, running: this.running, lastOkAt: iso(this.lastOkAt), lastError: this.lastError };
  }

  /** One round: stop if nothing needs the sandbox awake, otherwise GET the health URL. */
  async tick(): Promise<void> {
    if (!this.opts.busy()) {
      this.stop();
      return;
    }
    if (this.inflight || !this.target) return;
    this.inflight = true;
    const ctl = new AbortController();
    const timeout = setTimeout(() => ctl.abort(), this.opts.timeoutMs ?? 20_000);
    try {
      const res = await (this.opts.fetch ?? fetch)(this.target, { signal: ctl.signal });
      await res.body?.cancel().catch(() => {});
      if (res.ok) {
        this.lastOkAt = (this.opts.now ?? Date.now)();
        this.lastError = null;
      } else {
        this.fail(`HTTP ${res.status}`);
      }
    } catch (e) {
      this.fail(ctl.signal.aborted ? "timeout" : errorClass(e));
    } finally {
      clearTimeout(timeout);
      this.inflight = false;
    }
  }

  private fail(why: string) {
    this.lastError = why;
    this.opts.log("warn", `keepalive failed: ${why}`);
  }
}

/** The error's class and system code (ENOTFOUND, ECONNREFUSED...), never its message: it may quote the URL. */
function errorClass(e: unknown): string {
  const err = e as { name?: unknown; cause?: { code?: unknown } };
  const name = typeof err?.name === "string" ? err.name : "Error";
  const code = typeof err?.cause?.code === "string" && /^[A-Z0-9_]{2,40}$/.test(err.cause.code) ? err.cause.code : null;
  return code ? `${name} ${code}` : name;
}
