/**
 * The live view of a meeting page while the meeting is recording: poll /api/live/<slug>.json every
 * 3 s (the site's function asks the meeting service) and render what comes back with the same
 * components as the final page. Polling stops when the meeting is over (the service answers 404
 * after it was live, or twice before it ever was), when the site has no live view (503), or
 * after 4 hours. Then the page waits for the final notes' deploy and reloads into them.
 *
 * The decisions are in `step`, a pure function, so they are testable without a browser.
 */
import { useEffect, useRef, useState } from "react";
import type { PublicLive } from "../../../src/voice/publicTypes.js";

export const POLL_MS = 3000;
export const MAX_POLL_MS = 4 * 3600_000;
/** After the meeting ends: check every this often whether the final page has been deployed... */
export const DEPLOY_CHECK_MS = 20_000;
/** ...for at most this long. */
export const DEPLOY_WAIT_MS = 20 * 60_000;

export type LivePhase = "connecting" | "live" | "ended" | "off";

export interface LiveState {
  phase: LivePhase;
  data: PublicLive | null;
  etag: string | null;
  /** 404s in a row before any data arrived. */
  misses: number;
  /** Failed requests in a row (network, 5xx other than 503). */
  failures: number;
}

export const initialLive: LiveState = { phase: "connecting", data: null, etag: null, misses: 0, failures: 0 };

export type PollResult = { status: 200; data: PublicLive; etag: string | null } | { status: 304 } | { status: number };

/** One poll's answer applied to the state; `again` says whether to keep polling. */
export function step(s: LiveState, r: PollResult): { state: LiveState; again: boolean } {
  if (r.status === 200 && "data" in r) return { state: { phase: "live", data: r.data, etag: r.etag ?? `"${r.data.version}"`, misses: 0, failures: 0 }, again: true };
  if (r.status === 304) return { state: { ...s, failures: 0 }, again: true };
  if (r.status === 404) {
    // The meeting is over (or the service never had it): after two misses with no data, stop.
    if (s.data) return { state: { ...s, phase: "ended" }, again: false };
    const misses = s.misses + 1;
    return misses >= 2 ? { state: { ...s, phase: "ended", misses }, again: false } : { state: { ...s, misses }, again: true };
  }
  // The site has no live view configured: keep the plain "recording in progress" page.
  if (r.status === 503 || r.status === 405) return { state: { ...s, phase: s.data ? s.phase : "off" }, again: false };
  return { state: { ...s, failures: s.failures + 1 }, again: true };
}

/** Polls a little slower while the service keeps failing (a paused sandbox wakes in seconds). */
export function delayAfter(s: LiveState): number {
  return s.failures >= 3 ? Math.min(15_000, POLL_MS * s.failures) : POLL_MS;
}

/** The slug of a meeting page: /m/<slug>/. */
export function slugFromPath(path: string): string | null {
  const m = path.match(/\/m\/(\d{4}-\d{2}-\d{2}-[a-z0-9]{16,64})\/?$/);
  return m ? m[1]! : null;
}

async function poll(slug: string, etag: string | null): Promise<PollResult> {
  try {
    // .json: vercel.json's trailingSlash would redirect an extensionless path (share/api/live/[slug].js).
    const res = await fetch(`/api/live/${slug}.json`, { cache: "no-store", headers: etag ? { "If-None-Match": etag } : {} });
    if (res.status === 200) {
      const data = (await res.json()) as PublicLive;
      if (typeof data?.version !== "number") return { status: 502 };
      return { status: 200, data, etag: res.headers.get("ETag") };
    }
    return { status: res.status };
  } catch {
    return { status: 0 };
  }
}

/** True once the deployed page no longer says "recording". */
async function finalDeployed(): Promise<boolean> {
  try {
    const res = await fetch(window.location.pathname, { cache: "no-store" });
    if (!res.ok) return false;
    const html = await res.text();
    const m = html.match(/<script id="meeting-data" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) return false;
    const data = JSON.parse(m[1]!) as { meta?: { status?: string } };
    return !!data.meta?.status && data.meta.status !== "recording";
  } catch {
    return false;
  }
}

export function useLiveMeeting(enabled: boolean): LiveState {
  const [state, setState] = useState<LiveState>(initialLive);
  const ref = useRef(state);
  useEffect(() => {
    const slug = slugFromPath(window.location.pathname);
    if (!enabled || !slug) {
      setState({ ...initialLive, phase: "off" });
      return;
    }
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const run = async () => {
      timer = null;
      if (stopped) return;
      // Only while someone is looking: a hidden tab polls again when it is shown.
      if (document.hidden) return;
      const r = await poll(slug, ref.current.etag);
      if (stopped) return;
      const next = step(ref.current, r);
      ref.current = next.state;
      setState(next.state);
      if (next.state.phase === "ended") void waitForDeploy();
      if (next.again && Date.now() - started < MAX_POLL_MS) timer = setTimeout(run, delayAfter(next.state));
    };
    const waitForDeploy = async () => {
      const until = Date.now() + DEPLOY_WAIT_MS;
      while (!stopped && Date.now() < until) {
        await new Promise((r) => setTimeout(r, DEPLOY_CHECK_MS));
        if (!stopped && (await finalDeployed())) {
          window.location.reload();
          return;
        }
      }
    };
    const onVisible = () => {
      if (!document.hidden && !timer && !stopped && ref.current.phase !== "ended" && ref.current.phase !== "off" && Date.now() - started < MAX_POLL_MS) void run();
    };
    document.addEventListener("visibilitychange", onVisible);
    void run();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled]);
  return state;
}
