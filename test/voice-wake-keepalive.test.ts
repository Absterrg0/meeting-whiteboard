import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeepAlive, keepAliveTarget } from "../src/voice/keepalive.js";
import { GatewayLiveness } from "../src/voice/wake.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-05T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

/** Freeze the process for ms: the clock moves, no timer runs (what a sandbox pause looks like). */
const pause = (ms: number) => vi.setSystemTime(Date.now() + ms);

function liveness(opts: { ready?: () => boolean } = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const g = new GatewayLiveness({
    isReady: opts.ready ?? (() => true),
    probe: () => calls.push("probe"),
    reconnect: () => calls.push("reconnect"),
    log: (_l, m) => logs.push(m),
  });
  g.start();
  return { g, calls, logs };
}

describe("wake detection", () => {
  it("normal ticks are not a wake; a tick far later than scheduled is", async () => {
    const { g, calls } = liveness();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(g.resumedAt).toBeNull();
    expect(calls).toEqual([]);
    // A short stall (5 s late) is not a pause.
    pause(5000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(g.resumedAt).toBeNull();
    pause(120_000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(g.resumedAt).toBe(Date.now());
    expect(g.isSuspect).toBe(true);
    expect(calls).toEqual(["probe"]);
    g.stop();
  });

  it("a heartbeat ack after the wake confirms the gateway without a reconnect", async () => {
    const { g, calls } = liveness();
    pause(300_000);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(400);
    g.signal("ack");
    await vi.advanceTimersByTimeAsync(300);
    expect(g.isSuspect).toBe(false);
    expect(calls).toEqual(["probe"]);
    expect(g.lastEventAt).toBe(Date.now() - 300);
    g.stop();
  });

  it("no reply within 5 s forces a reconnect; a fresh READY/RESUMED ends it", async () => {
    const { g, calls, logs } = liveness();
    pause(300_000);
    await vi.advanceTimersByTimeAsync(2000);
    g.signal("dispatch"); // a stale buffered event is not proof of life
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toEqual(["probe", "reconnect"]);
    expect(g.isSuspect).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    g.signal("ready");
    await vi.advanceTimersByTimeAsync(300);
    expect(g.isSuspect).toBe(false);
    expect(logs.join("\n")).toMatch(/forcing a reconnect[\s\S]*reconnected/);
    g.stop();
  });

  it("a start right after the wake (before the overdue tick) waits for the gateway instead of failing", async () => {
    const { g, calls } = liveness();
    pause(600_000);
    // The request is handled before the interval fires: ensureLive itself notices the wake.
    const live = g.ensureLive(30_000);
    let settled: boolean | null = null;
    void live.then((v) => (settled = v));
    expect(g.resumedAt).toBe(Date.now());
    expect(calls).toEqual(["probe"]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(settled).toBeNull();
    expect(calls).toEqual(["probe", "reconnect"]);
    await vi.advanceTimersByTimeAsync(3000);
    g.signal("ready");
    await vi.advanceTimersByTimeAsync(300);
    expect(settled).toBe(true);
    g.stop();
  });

  it("gives up after the timeout when the gateway never comes back", async () => {
    const { g } = liveness();
    pause(600_000);
    const live = g.ensureLive(30_000);
    await vi.advanceTimersByTimeAsync(30_500);
    expect(await live).toBe(false);
    g.stop();
  });

  it("without a wake, a ready gateway is live at once and a connecting one is waited for", async () => {
    let ready = false;
    const { g, calls } = liveness({ ready: () => ready });
    const p = g.ensureLive(30_000);
    await vi.advanceTimersByTimeAsync(1000);
    ready = true;
    await vi.advanceTimersByTimeAsync(300);
    expect(await p).toBe(true);
    expect(await g.ensureLive(30_000)).toBe(true);
    expect(calls).toEqual([]);
    g.stop();
  });
});

type FakeFetch = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

describe("keepalive", () => {
  const URL_WITH_TOKEN = "https://8790-sbx-abc123.sb.mtm.sh/?token=s3cr3t-t0ken-value";

  it("targets the same origin and query with the path /health", () => {
    expect(keepAliveTarget(URL_WITH_TOKEN)).toBe("https://8790-sbx-abc123.sb.mtm.sh/health?token=s3cr3t-t0ken-value");
    expect(keepAliveTarget("https://h.example/some/path?token=x&a=1")).toBe("https://h.example/health?token=x&a=1");
    expect(keepAliveTarget("")).toBeNull();
    expect(keepAliveTarget(undefined)).toBeNull();
    expect(keepAliveTarget("not a url")).toBeNull();
    expect(keepAliveTarget("ftp://h.example/")).toBeNull();
  });

  function setup(fetchImpl: FakeFetch, url: string | undefined = URL_WITH_TOKEN) {
    let busy = true;
    const logs: string[] = [];
    const urls: string[] = [];
    const ka = new KeepAlive({
      url,
      busy: () => busy,
      log: (_l, m) => logs.push(m),
      fetch: (u, init) => {
        urls.push(u);
        return fetchImpl(u, init);
      },
    });
    return { ka, logs, urls, setBusy: (b: boolean) => (busy = b) };
  }

  it("pings every 60 s while a meeting is busy, and stops when none is", async () => {
    const { ka, urls, setBusy } = setup(async () => ({ ok: true, status: 200 }));
    expect(ka.status()).toEqual({ enabled: true, running: false, lastOkAt: null, lastError: null });
    ka.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(urls).toEqual(["https://8790-sbx-abc123.sb.mtm.sh/health?token=s3cr3t-t0ken-value"]);
    expect(ka.status().lastOkAt).toBe(new Date().toISOString());
    ka.kick(); // a second meeting: no second timer
    await vi.advanceTimersByTimeAsync(59_000);
    expect(urls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(urls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(urls).toHaveLength(4);
    setBusy(false); // the last meeting is done (not active, not finalizing)
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ka.running).toBe(false);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(urls).toHaveLength(4);
    // The next meeting starts it again.
    setBusy(true);
    ka.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(urls).toHaveLength(5);
    ka.stop();
  });

  it("logs failures by status or error class, never the URL or token", async () => {
    let mode: "status" | "network" | "hang" = "status";
    const { ka, logs } = setup(
      (_u, init) =>
        mode === "status"
          ? Promise.resolve({ ok: false, status: 502 })
          : mode === "network"
            ? Promise.reject(Object.assign(new TypeError(`fetch failed for ${URL_WITH_TOKEN}`), { cause: { code: "ENOTFOUND" } }))
            : new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(new DOMException(`aborted ${URL_WITH_TOKEN}`, "AbortError")))),
    );
    ka.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(ka.status().lastError).toBe("HTTP 502");
    mode = "network";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ka.status().lastError).toBe("TypeError ENOTFOUND");
    mode = "hang";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ka.status().lastError).toBe("TypeError ENOTFOUND"); // still waiting on the hung request
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ka.status().lastError).toBe("timeout");
    expect(logs).toEqual(["keepalive failed: HTTP 502", "keepalive failed: TypeError ENOTFOUND", "keepalive failed: timeout"]);
    for (const l of logs) expect(l).not.toMatch(/token|sbx|mtm|s3cr3t/);
    ka.stop();
  });

  it("is off without KEEPALIVE_URL, and an invalid one is reported without echoing it", async () => {
    const off = setup(async () => ({ ok: true, status: 200 }), "");
    off.ka.kick();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(off.urls).toEqual([]);
    expect(off.ka.status()).toEqual({ enabled: false, running: false, lastOkAt: null, lastError: null });
    const bad = setup(async () => ({ ok: true, status: 200 }), "8790-sbx-abc.sb.mtm.sh?token=s3cr3t");
    expect(bad.ka.enabled).toBe(false);
    expect(bad.logs).toEqual(["KEEPALIVE_URL is not an http(s) URL; keepalive is off"]);
  });
});
