/**
 * The Node side of the local ASR worker (asr/meeting_asr/server.py).
 *
 * AsrApi is what a meeting needs; HttpAsr talks to the worker over loopback HTTP. AsrSupervisor
 * starts the worker as a child process and restarts it if it exits, so the container is one
 * unit under one memory and CPU limit.
 */
import { spawn, type ChildProcess } from "node:child_process";

export interface UtteranceResult {
  text: string;
  language: string | null;
  language_prob?: number;
  skipped: boolean;
  speech_sec?: number;
  proc_sec?: number;
}

export interface FinalTrack {
  /** Discord user ID. */
  speaker: string;
  utterances: { start: number; path: string; offset: number; bytes: number }[];
}

export interface FinalLine {
  speaker: string;
  utt: number;
  start: number;
  end: number;
  text: string;
  language: string | null;
}

export interface FinalJobView {
  id: string;
  status: "queued" | "running" | "done" | "error";
  progress: number;
  lines?: FinalLine[];
  error?: string | null;
}

/** Several stored utterances, of one speaker or several, transcribed in one request (POST /v1/clip). */
export interface ClipRequest {
  parts: { speaker: string; utterances: { start: number; path: string; offset: number; bytes: number }[] }[];
  /** The end of the previous text, for the prompt (LIVE_CLIP_CONTEXT). */
  context?: string;
}

export interface ClipResult {
  parts: { speaker: string; text: string; language: string | null; speech_sec?: number }[];
  /** Which backend answered: "turbo", "large-v3", "local", or several joined by "+". */
  backend: string;
  skipped: boolean;
  /** Share of the day's free budget left, and how much longer clips should wait because of it. */
  budget?: { level: number; stretch: number };
}

export interface AsrHealth {
  ok: boolean;
  ready: boolean;
  model: string;
  queue: { live: number; final: number };
  rss_mb: number;
  peak_rss_mb: number;
  [k: string]: unknown;
}

export interface AsrApi {
  utterance(pcm16k: Buffer, signal?: AbortSignal): Promise<UtteranceResult>;
  startFinal(tracks: FinalTrack[]): Promise<string>;
  job(id: string): Promise<FinalJobView>;
  health(): Promise<AsrHealth>;
  /** Present when the worker takes clips (LIVE_CLIP); without it every utterance goes on its own. */
  clip?(req: ClipRequest, signal?: AbortSignal): Promise<ClipResult>;
}

export class AsrError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class HttpAsr implements AsrApi {
  constructor(
    readonly baseUrl: string,
    private token = "",
  ) {}

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (this.token) headers.set("X-Asr-Token", this.token);
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, { ...init, headers });
    } catch (e) {
      throw new AsrError(`ASR worker unreachable: ${(e as Error).message}`, 0);
    }
    const body = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new AsrError(body.error ?? `ASR worker answered ${res.status}`, res.status);
    return body;
  }

  utterance(pcm16k: Buffer, signal?: AbortSignal): Promise<UtteranceResult> {
    return this.call("/v1/utterance?preset=live", {
      method: "POST",
      body: new Blob([new Uint8Array(pcm16k)]),
      headers: { "Content-Type": "application/octet-stream" },
      signal,
    });
  }

  clip(req: ClipRequest, signal?: AbortSignal): Promise<ClipResult> {
    return this.call("/v1/clip", { method: "POST", body: JSON.stringify(req), headers: { "Content-Type": "application/json" }, signal });
  }

  async startFinal(tracks: FinalTrack[]): Promise<string> {
    const r = await this.call<{ id: string }>("/v1/jobs", { method: "POST", body: JSON.stringify({ tracks }), headers: { "Content-Type": "application/json" } });
    return r.id;
  }

  job(id: string): Promise<FinalJobView> {
    return this.call(`/v1/jobs/${encodeURIComponent(id)}`);
  }

  health(): Promise<AsrHealth> {
    return this.call("/health");
  }
}

export interface SupervisorOptions {
  python: string;
  cwd: string;
  env: Record<string, string>;
  /** Health URL to wait for. */
  api: HttpAsr;
  log: (msg: string) => void;
  startTimeoutMs?: number;
}

/** Runs `python -m meeting_asr` and keeps it running. */
export class AsrSupervisor {
  private child: ChildProcess | null = null;
  private stopped = false;
  private restarts = 0;
  ready = false;
  lastError: string | null = null;

  constructor(private opts: SupervisorOptions) {}

  start(): void {
    if (this.stopped) return;
    this.ready = false;
    const child = spawn(this.opts.python, ["-m", "meeting_asr"], {
      cwd: this.opts.cwd,
      env: { ...process.env, ...this.opts.env },
      stdio: ["ignore", "inherit", "pipe"],
    });
    this.child = child;
    child.stderr?.on("data", (d: Buffer) => {
      for (const line of d.toString().split("\n")) if (line.trim()) this.opts.log(line.trim());
    });
    child.on("exit", (code, sig) => {
      this.ready = false;
      this.child = null;
      if (this.stopped) return;
      this.lastError = `ASR worker exited (${sig ?? code})`;
      this.restarts++;
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.restarts, 5));
      this.opts.log(`${this.lastError}; restarting in ${delay / 1000}s`);
      setTimeout(() => this.start(), delay).unref();
    });
    void this.waitReady(child);
  }

  private async waitReady(child: ChildProcess) {
    const deadline = Date.now() + (this.opts.startTimeoutMs ?? 15 * 60_000); // first run may download the model
    while (Date.now() < deadline && this.child === child) {
      try {
        const h = await this.opts.api.health();
        if (h.ok) {
          this.ready = true;
          this.restarts = 0;
          this.opts.log(`ASR worker ready: ${h.model}, ${h.rss_mb} MB`);
          return;
        }
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const child = this.child;
    if (!child) return;
    child.kill("SIGTERM");
    await new Promise<void>((r) => {
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        r();
      }, 5000);
      child.once("exit", () => {
        clearTimeout(t);
        r();
      });
    });
  }
}
