/**
 * Publishing meeting notes to the meetings repo (PUBLISH_GIT_REMOTE). Vercel deploys that repo
 * as a static site, one page per meeting at /m/<slug>/.
 *
 * Every push is a Vercel deploy, and the Hobby plan allows about 100 a day, so a meeting is
 * pushed twice: once when recording starts (a "recording in progress" page) and once when the
 * final notes are written. The 2-minute checkpoints stay in the LocalDirSink.
 *
 *   Meeting ── publicFiles() ── Publisher.publish(job) ── queue, one job at a time
 *     job: fetch, reset to origin/<branch>, clean, write meetings/<slug>/ and the site kit,
 *          commit, pull --rebase, push. A failed attempt is retried after a backoff.
 *
 * The clone lives on the data volume (PUBLISH_REPO_DIR). The recording never waits for a
 * publish: Meeting fires the job and records the result in its manifest.
 *
 * What is published is chosen here, file by file: meta.json, the doc (markdown and state),
 * the change log without the raw operation inputs, the diagram, and the transcript with display
 * names only. Never audio, user IDs, guild or channel IDs, tokens or server paths.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { formatTs } from "../core/types.js";
import { safeRelPath, type SinkFile } from "./sink.js";
import type { PublicEvent, PublicLine, PublicLive, PublicMeta } from "./publicTypes.js";
import type { LiveLine, MeetingManifest, PublishState } from "./types.js";

export type PublishKind = "started" | "final";
type Logger = (level: "info" | "warn" | "error", message: string) => void;

// ---------- slugs ----------

const SLUG_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
export const SLUG_RANDOM_LENGTH = 24;
export const SLUG_RE = /^\d{4}-\d{2}-\d{2}-[a-z0-9]{16,64}$/;

/**
 * "2026-12-05-k3x9..." : the UTC date and 24 random characters from [a-z0-9] (about 124 bits).
 * The production URL is public, so the slug is what keeps a meeting private.
 */
export function newSlug(date: Date, random: (n: number) => Buffer = randomBytes): string {
  let out = "";
  while (out.length < SLUG_RANDOM_LENGTH) {
    for (const b of random(32)) {
      // 252 = 7 * 36: drop the top values so every character is equally likely.
      if (b >= 252) continue;
      out += SLUG_CHARS[b % 36];
      if (out.length === SLUG_RANDOM_LENGTH) break;
    }
  }
  return `${date.toISOString().slice(0, 10)}-${out}`;
}

export function shareUrl(baseUrl: string | null, slug: string | undefined | null): string | null {
  if (!baseUrl || !slug) return null;
  return `${baseUrl.replace(/\/+$/, "")}/m/${slug}/`;
}

export function emptyPublishState(): PublishState {
  return { startedAt: null, finalAt: null, lastError: null };
}

// ---------- what gets published ----------

export interface PublishInfo {
  /** The doc model (e.g. anthropic/claude-sonnet-5-5), or null when the doc agent is off. */
  docModel: string | null;
  /** The transcription model (ASR_MODEL). */
  asrModel: string | null;
  /**
   * Whether the published summary.json keeps each action item's `ownerId` (the owner's Discord
   * user id), the one place an id is published. Default true; false publishes null there.
   */
  ownerIds?: boolean;
}

/** A meeting's files by their path relative to the meeting directory (as in the sink). */
export interface PublishSource {
  manifest: MeetingManifest;
  read(rel: string): string | null;
}

const SNOWFLAKE = /^\d{15,21}$/;

function jsonl<T>(text: string | null): T[] {
  if (!text) return [];
  const out: T[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l) as T);
    } catch {
      /* a torn last line */
    }
  }
  return out;
}

function parseJson<T>(text: string | null): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function hasContent(state: { items?: object; components?: object } | null): boolean {
  return !!state && (Object.keys(state.items ?? {}).length > 0 || Object.keys(state.components ?? {}).length > 0);
}

/**
 * Everything that identifies Discord objects or the server: user, guild and channel IDs and the
 * working directory. Replaced wherever it shows up (a transcript can quote anything).
 */
export function redactor(m: MeetingManifest): (s: string) => string {
  const ids = [m.guildId, m.channelId, ...Object.keys(m.speakers), SNOWFLAKE.test(m.requestedBy) ? m.requestedBy : ""].filter((x) => x && x.length >= 15);
  const paths = [m.outputs?.dir, m.outputs?.dir ? dirname(m.outputs.dir) : ""].filter((p): p is string => !!p && p.length > 1);
  return (s) => {
    let out = s;
    for (const p of paths) out = out.split(p).join("[path]");
    for (const id of ids) out = out.split(id).join("[id]");
    return out;
  };
}

/** The public transcript as markdown: title, channel and date, then one line per utterance. */
export function publicTranscriptMarkdown(meta: PublicMeta, lines: PublicLine[]): string {
  const when = `${meta.startedAt.slice(0, 16).replace("T", " ")} UTC`;
  const head = [`# ${meta.title}`, "", [meta.channel ? `Channel: ${meta.channel}.` : "", `Started ${when}.`, meta.durationSec ? `Duration ${Math.round(meta.durationSec / 60)} min.` : ""].filter(Boolean).join(" "), ""];
  return head.concat(lines.map((l) => `**${formatTs(l.t)} ${l.speaker}:** ${l.text}`), "").join("\n");
}

/**
 * The files for meetings/<slug>/. "started" is meta.json only; "final" adds the doc, the
 * diagram and the transcript. The final transcript is used when it exists, else the live one;
 * likewise the final doc, else the live doc if it has anything in it.
 */
export function publicFiles(kind: PublishKind, src: PublishSource, info: PublishInfo, now: Date): SinkFile[] {
  const m = src.manifest;
  const redact = redactor(m);
  const finalLines = src.read("final/transcript.jsonl");
  const raw = jsonl<LiveLine>(kind === "final" ? (finalLines ?? src.read("transcript.jsonl")) : null);
  const lines: PublicLine[] = raw.map((l) => ({ t: l.t, end: l.end, speaker: l.speaker, text: l.text, language: l.language ?? null }));

  let docDir: "final/" | "" | null = null;
  if (kind === "final") {
    if (src.read("final/state.json") !== null) docDir = "final/";
    else if (hasContent(parseJson(src.read("state.json")))) docDir = "";
  }
  const state = docDir !== null ? src.read(`${docDir}state.json`) : null;
  const doc = docDir !== null ? src.read(`${docDir}design-doc.md`) : null;
  const events = docDir !== null ? jsonl<PublicEvent & { input?: unknown }>(src.read(`${docDir}events.jsonl`)) : [];
  const diagram = docDir === "final/" ? src.read("final/diagram.mmd") : null;
  const summaryMd = kind === "final" ? src.read("final/summary.md") : null;
  const summaryJson = kind === "final" ? parseJson<object>(src.read("final/summary.json")) : null;
  const total = kind === "final" ? m.usage?.total : undefined;
  const docState = parseJson<{ meeting?: { title?: string } }>(state);

  const speakers: string[] = [];
  for (const l of lines) if (!speakers.includes(l.speaker)) speakers.push(l.speaker);
  if (!speakers.length) {
    for (const s of Object.values(m.speakers).sort((a, b) => a.firstSec - b.firstSec)) if (!speakers.includes(s.name)) speakers.push(s.name);
  }
  const status: PublicMeta["status"] = kind === "started" ? "recording" : m.status === "failed" ? "failed" : "done";
  const endedAt = kind === "final" ? m.endedAt : null;
  const meta: PublicMeta = {
    version: 1,
    status,
    title: docState?.meeting?.title?.trim() || m.title,
    channel: m.channelName ?? null,
    startedAt: m.startedAt,
    endedAt,
    durationSec: endedAt ? Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(m.startedAt)) / 1000)) : null,
    speakers,
    model: { doc: state ? info.docModel : null, transcription: info.asrModel },
    docNote: kind === "final" && !state ? (m.outputs?.docNote ?? (lines.length ? "no doc was written" : "nothing was said")) : null,
    missing: kind === "final" && m.final?.missing ? { speechSec: m.final.missing.speechSec, fromSec: m.final.missing.fromSec, toSec: m.final.missing.toSec } : null,
    lines: lines.length,
    files: { doc: !!doc, state: !!state, events: events.length > 0, diagram: !!diagram?.trim(), transcript: kind === "final", summary: !!summaryMd },
    usage: total
      ? {
          costUsd: Math.round(total.costUsd * 10000) / 10000,
          calls: total.calls,
          inputTokens: total.inputTokens,
          outputTokens: total.outputTokens,
          cacheReadTokens: total.cacheReadTokens,
          cacheWriteTokens: total.cacheWriteTokens,
        }
      : null,
    publishedAt: now.toISOString(),
  };

  const files: SinkFile[] = [{ path: "meta.json", data: JSON.stringify(meta, null, 2) + "\n" }];
  if (kind === "final") {
    files.push({ path: "transcript.json", data: JSON.stringify(lines) + "\n" });
    files.push({ path: "transcript.md", data: publicTranscriptMarkdown(meta, lines) });
    if (doc) files.push({ path: "doc.md", data: doc });
    if (state) files.push({ path: "state.json", data: state });
    if (events.length) {
      const slim = events.map(({ seq, kind: k, ts, at, source, op, targets, summary, reverted }) => ({ seq, kind: k, ts, at, source, op, targets, summary, ...(reverted ? { reverted } : {}) }));
      files.push({ path: "events.json", data: JSON.stringify(slim) + "\n" });
    }
    if (diagram?.trim()) files.push({ path: "diagram.mmd", data: diagram });
    if (summaryMd) files.push({ path: "summary.md", data: summaryMd });
    if (summaryMd && summaryJson) files.push({ path: "summary.json", data: JSON.stringify(summaryJson) + "\n" });
  }
  return files.map((f) => {
    const data = redact(String(f.data));
    return { path: f.path, data: f.path === "summary.json" && summaryJson ? publicSummaryJson(data, summaryJson, info.ownerIds === false ? [] : Object.keys(m.speakers)) : data };
  });
}

/**
 * summary.json after redaction, with each action item's `ownerId` put back when it is one of
 * `allowed` (the meeting's speakers) and null otherwise. Readers ping the owner with it, which a
 * name cannot do reliably. It is the only id that is published, and only there: an id quoted in
 * the text of the notes stays redacted.
 */
function publicSummaryJson(redacted: string, original: object, allowed: string[]): string {
  const out = parseJson<{ actionItems?: { ownerId?: unknown }[] }>(redacted);
  const ids = ((original as { actionItems?: { ownerId?: unknown }[] }).actionItems ?? []).map((a) => a?.ownerId);
  if (!out || !Array.isArray(out.actionItems)) return redacted;
  out.actionItems.forEach((a, i) => {
    if (!a || typeof a !== "object" || !("ownerId" in a)) return;
    const id = ids[i];
    a.ownerId = typeof id === "string" && allowed.includes(id) ? id : null;
  });
  return JSON.stringify(out) + "\n";
}

// ---------- the live view ----------

/** What GET /live/<slug> needs from a meeting. */
export interface LiveSource {
  manifest: MeetingManifest;
  lines: LiveLine[];
  state: unknown;
  events: (PublicEvent & { input?: unknown })[];
  version: number;
  elapsedSec: number;
}

/**
 * The meeting while it is recording, for the site's live view: the same public shapes as the
 * published files (display names only, events without their raw inputs), redacted the same way.
 */
export function publicLive(src: LiveSource): PublicLive {
  const m = src.manifest;
  const transcript: PublicLine[] = src.lines.map((l) => ({ t: l.t, end: l.end, speaker: l.speaker, text: l.text, language: l.language ?? null }));
  const speakers: string[] = [];
  for (const l of transcript) if (!speakers.includes(l.speaker)) speakers.push(l.speaker);
  for (const s of Object.values(m.speakers).sort((a, b) => a.firstSec - b.firstSec)) if (!speakers.includes(s.name)) speakers.push(s.name);
  const state = src.state as { meeting?: { title?: string } } | null;
  const status = m.status === "joining" || m.status === "finalizing" ? m.status : "recording";
  const live: PublicLive = {
    version: src.version,
    status,
    title: state?.meeting?.title?.trim() || m.title,
    channel: m.channelName ?? null,
    startedAt: m.startedAt,
    elapsedSec: Math.round(src.elapsedSec),
    speakers,
    state: src.state,
    events: src.events.map(({ seq, kind: k, ts, at, source, op, targets, summary, reverted }) => ({ seq, kind: k, ts, at, source, op, targets, summary, ...(reverted ? { reverted } : {}) })),
    transcript,
  };
  return JSON.parse(redactor(m)(JSON.stringify(live))) as PublicLive;
}

// ---------- the publisher ----------

/** Runs git with these arguments in cwd and returns stdout; rejects with stderr. */
export type GitFn = (args: string[], cwd: string) => Promise<string>;

export interface PublishJob {
  meetingId: string;
  slug: string;
  kind: PublishKind;
  files: SinkFile[];
}

export interface PublishResult {
  ok: boolean;
  /** When the push went through. */
  at: string | null;
  commit: string | null;
  error: string | null;
  /** A newer job for the same meeting replaced this one before it ran. */
  skipped?: boolean;
}

export interface PublisherOptions {
  remote: string;
  branch?: string;
  /** The persistent clone (on the data volume). */
  repoDir: string;
  /** The site kit (dist-share/kit: build script, vercel.json, viewer assets), synced into the repo root on each publish. */
  siteDir: string | null;
  baseUrl: string | null;
  author: { name: string; email: string };
  log: Logger;
  /** For GIT_SSH_COMMAND, e.g. "ssh -F /app/docker/publish-ssh.conf". */
  sshCommand?: string | null;
  git?: GitFn;
  /** Waits between attempts; after the last one the job fails. */
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export const DEFAULT_RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 120_000, 300_000, 600_000];

/** One line, no credentials, bounded: safe for logs, /health and the manifest. */
export function cleanError(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  const lines = text
    .split("\n")
    .map((l) => l.replace(/^(remote|error|fatal|hint):\s*/i, "").trim())
    .filter(Boolean);
  const msg = lines.slice(-3).join(" | ") || "unknown error";
  return msg.replace(/(https?:\/\/)[^@\s/]+@/gi, "$1***@").replace(/(token|password|secret)=\S+/gi, "$1=***").slice(0, 300);
}

/** git with a small environment: no tokens from the service's own environment reach it. */
export function systemGit(sshCommand: string | null, timeoutMs = 120_000): GitFn {
  const keep = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR"];
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true" };
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  if (sshCommand) env.GIT_SSH_COMMAND = sshCommand;
  return (args, cwd) =>
    new Promise((resolve, reject) => {
      execFile("git", args, { cwd, env, timeout: timeoutMs, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`git ${args[0]}: ${String(stderr || err.message).trim()}`));
        else resolve(String(stdout));
      });
    });
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(root, p).split(sep).join("/"));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

interface Queued {
  job: PublishJob;
  resolve: (r: PublishResult) => void;
}

export class Publisher {
  readonly branch: string;
  pushes = 0;
  failures = 0;
  lastOkAt: string | null = null;
  lastError: string | null = null;
  private queue: Queued[] = [];
  private running: PublishJob | null = null;
  private idleWaiters: (() => void)[] = [];
  private git: GitFn;
  private delays: number[];
  private sleep: (ms: number) => Promise<void>;
  private now: () => number;

  constructor(private opts: PublisherOptions) {
    this.branch = opts.branch ?? "main";
    this.git = opts.git ?? systemGit(opts.sshCommand ?? null);
    this.delays = opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
  }

  /**
   * Queue a job. Jobs run one at a time. A queued job for the same meeting that has not started
   * is replaced (its promise resolves with skipped). Never rejects.
   */
  publish(job: PublishJob): Promise<PublishResult> {
    if (!SLUG_RE.test(job.slug)) return Promise.resolve({ ok: false, at: null, commit: null, error: `bad slug for ${job.meetingId}` });
    const i = this.queue.findIndex((q) => q.job.meetingId === job.meetingId);
    if (i >= 0) {
      const [old] = this.queue.splice(i, 1);
      old!.resolve({ ok: false, at: null, commit: null, error: null, skipped: true });
    }
    return new Promise((resolve) => {
      this.queue.push({ job, resolve });
      this.pump();
    });
  }

  /** Resolves when nothing is queued or running (tests, shutdown). */
  idle(): Promise<void> {
    if (!this.running && !this.queue.length) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  status() {
    return {
      enabled: true,
      remote: this.opts.remote,
      branch: this.branch,
      baseUrl: this.opts.baseUrl,
      siteKit: !!this.opts.siteDir && existsSync(this.opts.siteDir),
      queued: this.queue.length,
      running: this.running ? { meetingId: this.running.meetingId, kind: this.running.kind } : null,
      pushes: this.pushes,
      failures: this.failures,
      lastOkAt: this.lastOkAt,
      lastError: this.lastError,
    };
  }

  private pump() {
    if (this.running) return;
    const next = this.queue.shift();
    if (!next) {
      for (const w of this.idleWaiters.splice(0)) w();
      return;
    }
    this.running = next.job;
    // run() never rejects: every failure becomes a result.
    void this.run(next.job).then((r) => {
      this.running = null;
      next.resolve(r);
      this.pump();
    });
  }

  private async run(job: PublishJob): Promise<PublishResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        const commit = await this.attempt(job);
        const at = new Date(this.now()).toISOString();
        this.pushes++;
        this.lastOkAt = at;
        this.lastError = null;
        this.opts.log("info", `[${job.meetingId}] published (${job.kind})${commit ? ` as ${commit.slice(0, 7)}` : ""}`);
        return { ok: true, at, commit, error: null };
      } catch (e) {
        const error = cleanError(e);
        this.lastError = `${job.kind} for ${job.meetingId}: ${error}`;
        const delay = this.delays[attempt];
        if (delay === undefined) {
          this.failures++;
          this.opts.log("error", `[${job.meetingId}] publish (${job.kind}) failed after ${attempt + 1} attempts: ${error}`);
          return { ok: false, at: null, commit: null, error };
        }
        this.opts.log("warn", `[${job.meetingId}] publish (${job.kind}) attempt ${attempt + 1} failed, retrying in ${Math.round(delay / 1000)} s: ${error}`);
        await this.sleep(delay);
      }
    }
  }

  private async attempt(job: PublishJob): Promise<string | null> {
    const dir = this.opts.repoDir;
    const git = (...args: string[]) => this.git(args, dir);
    await this.ensureRepo();

    // Start from what the remote has, so this commit goes on top of it.
    await git("fetch", "--quiet", "--prune", "origin");
    const remoteRef = `refs/remotes/origin/${this.branch}`;
    const hasRemote = await git("rev-parse", "--quiet", "--verify", remoteRef).then(
      () => true,
      () => false,
    );
    if (hasRemote) {
      await git("checkout", "--quiet", "--force", "-B", this.branch, `origin/${this.branch}`);
      await git("reset", "--quiet", "--hard", `origin/${this.branch}`);
    }
    await git("clean", "-fdq");

    // The meeting's directory is replaced as a whole.
    const target = join(dir, "meetings", job.slug);
    rmSync(target, { recursive: true, force: true });
    for (const f of job.files) {
      const p = join(target, safeRelPath(f.path));
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, f.data);
    }
    this.syncSite();

    await git("add", "--all");
    const dirty = (await git("status", "--porcelain")).trim().length > 0;
    if (dirty) await git("commit", "--quiet", "--no-verify", "-m", job.kind === "started" ? `Meeting ${job.slug.slice(0, 10)}: recording started` : `Meeting ${job.slug.slice(0, 10)}: notes`);
    const ahead = hasRemote ? Number((await git("rev-list", "--count", `origin/${this.branch}..HEAD`)).trim()) > 0 : dirty || (await this.hasCommits());
    if (!ahead) return (await git("rev-parse", "HEAD")).trim() || null;
    // Someone may have pushed while we wrote: rebase onto it, then push.
    if (hasRemote) await git("pull", "--quiet", "--rebase", "origin", this.branch);
    await git("push", "--quiet", "origin", `HEAD:refs/heads/${this.branch}`);
    return (await git("rev-parse", "HEAD")).trim() || null;
  }

  private async hasCommits(): Promise<boolean> {
    return this.git(["rev-parse", "--quiet", "--verify", "HEAD"], this.opts.repoDir).then(
      () => true,
      () => false,
    );
  }

  private async ensureRepo() {
    const dir = this.opts.repoDir;
    const git = (...args: string[]) => this.git(args, dir);
    if (!existsSync(join(dir, ".git"))) {
      mkdirSync(dir, { recursive: true });
      await git("init", "--quiet");
      await git("symbolic-ref", "HEAD", `refs/heads/${this.branch}`);
      await git("remote", "add", "origin", this.opts.remote);
    } else {
      await git("remote", "set-url", "origin", this.opts.remote);
    }
    await git("config", "user.name", this.opts.author.name);
    await git("config", "user.email", this.opts.author.email);
    await git("config", "commit.gpgsign", "false");
  }

  /**
   * Copy the site kit into the repo root: package.json, vercel.json, README.md, .gitignore,
   * site/ (the build script and the viewer) and api/ (the live view function). Files under site/
   * and api/ that the kit no longer has are removed. meetings/ is never touched.
   */
  private syncSite() {
    const kit = this.opts.siteDir;
    if (!kit || !existsSync(kit)) return;
    const dir = this.opts.repoDir;
    const files = listFiles(kit).filter((f) => !f.startsWith("meetings/"));
    const want = new Set(files);
    for (const f of files) {
      const data = readFileSync(join(kit, f));
      const dest = join(dir, f);
      if (existsSync(dest) && readFileSync(dest).equals(data)) continue;
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data);
    }
    for (const sub of ["site", "api"]) for (const f of listFiles(join(dir, sub))) if (!want.has(`${sub}/${f}`)) rmSync(join(dir, sub, f));
  }
}

/** What a Meeting needs to publish itself. */
export interface MeetingPublishing {
  publisher: Pick<Publisher, "publish">;
  shareUrl: (slug: string | undefined | null) => string | null;
  info: PublishInfo;
}
