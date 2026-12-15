/**
 * One Discord call, from join to final outputs.
 *
 *   VoiceSource ── frames per user ──▶ SpeakerSegmenter ──▶ utterance
 *     utterance audio ──▶ audio/<userId>/<seq>.pcm (+ .jsonl index)      (kept for the final pass)
 *     utterance audio ──▶ ASR worker (live preset) ──▶ line ──▶ MeetingSession.addUtterance
 *   every checkpointMs: transcript, events, state, doc, new audio files, manifest ──▶ sink
 *   channel empty for emptyTimeoutMs, or stop(): leave ──▶ final ASR pass over all audio
 *     ──▶ final/transcript.jsonl ──▶ the live record corrected against it (runFinalCorrection)
 *     ──▶ final/ outputs ──▶ summary (one model call) ──▶ final/summary.md, summary.json
 *
 * The session, scribe, editor and reducer are the existing ones (src/session.ts, src/agent,
 * src/core); this class only feeds them lines and decides when things happen.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { emptyUsage, mergeUsage, type AgentRuntime, type Usage } from "../agent/index.js";
import type { Summarize, SummaryResult } from "../agent/summary.js";
import { toMermaid } from "../core/render.js";
import { formatTs, type ChangeEvent, type DocState, type Utterance } from "../core/types.js";
import { MeetingSession, runFinalCorrection, runHeadless, type SchedulePolicy } from "../session.js";
import type { AsrApi, ClipResult, FinalLine, FinalTrack } from "./asrClient.js";
import { ClipBatcher, type ClipItem, type ClipPolicy } from "./clipper.js";
import { BYTES_PER_SEC } from "./audio.js";
import { DEFAULT_SEGMENTER, SpeakerSegmenter, type SegmenterOptions, type SpeechSegment } from "./segmenter.js";
import { emptyPublishState, newSlug, publicFiles, publicLive, type MeetingPublishing, type PublishKind, type PublishSource } from "./publish.js";
import type { PublicLive } from "./publicTypes.js";
import { knownSpeakers, withOwnerIds } from "./owners.js";
import { MANIFEST, safeRelPath, type MeetingSink, type SinkFile } from "./sink.js";
import type { VoiceSource } from "./source.js";
import { USAGE_ROLES, type DocMode, type AudioIndexEntry, type LiveLine, type MeetingManifest, type MeetingOutputs, type MeetingStatus, type MeetingUsage, type MissingSpeech, type UsageRole } from "./types.js";

export interface MeetingConfig {
  checkpointMs: number;
  emptyTimeoutMs: number;
  maxDurationMs: number;
  joinTimeoutMs: number;
  segmenter: SegmenterOptions;
  /** Utterance requests in flight per meeting (lines are still added in order). */
  liveConcurrency: number;
  finalPollMs: number;
  /** Put audio in the sink (a git sink may not want it). */
  sinkAudio: boolean;
  /**
   * What is transcribed again after the call. "full": every stored utterance, and the result
   * replaces the live lines. "gaps": only the utterances that have no live line (live
   * transcription failed, or the service restarted before it got to them); the live lines stand.
   */
  finalAsr: FinalAsrMode;
  /**
   * The model pass that corrects the live record against the final transcript. "always" (default):
   * after every call. "retranscribed" (FINAL_CORRECTION=retranscribed): only when the final
   * transcript differs from the live one, i.e. with FINAL_ASR=full or when FINAL_ASR=gaps sent
   * something again. Otherwise the live record, finished by the session, is the final one.
   */
  finalCorrection?: FinalCorrectionMode;
  /**
   * Live clips (LIVE_CLIP): utterances batched into fewer requests (src/voice/clipper.ts). Null
   * or absent: one request per utterance, as before. Needs a worker that takes clips.
   */
  clip?: ClipPolicy | null;
  /** Prompt each clip with the end of the previous text (LIVE_CLIP_CONTEXT). */
  clipContext?: boolean;
  /**
   * When the live doc's model calls run, for a meeting that has the live doc: overrides of the
   * session's defaults (src/session.ts DEFAULT_SCHEDULE). A longer debounce gives the scribe
   * several lines per turn, and so fewer turns.
   */
  schedule?: Partial<SchedulePolicy>;
}

export type FinalAsrMode = "full" | "gaps";
export type FinalCorrectionMode = "always" | "retranscribed";

/** FINAL_CORRECTION: "retranscribed" skips the correction when nothing was transcribed again. */
export function finalCorrectionMode(v: string | undefined): FinalCorrectionMode {
  return v?.trim().toLowerCase() === "retranscribed" ? "retranscribed" : "always";
}

/** An utterance waiting for live transcription, with where its audio is stored. */
type LiveItem = ClipItem<LiveLine["audio"]>;
/** One speaker's line from a clip (or one utterance's line). */
interface ClipLine {
  items: LiveItem[];
  text: string;
  language: string | null;
}

/** FINAL_ASR: "gaps" transcribes only what the live pass missed; anything else is the full pass. */
export function finalAsrMode(v: string | undefined): FinalAsrMode {
  return v?.trim().toLowerCase() === "gaps" ? "gaps" : "full";
}

export const DEFAULT_MEETING_CONFIG: MeetingConfig = {
  checkpointMs: 120_000,
  emptyTimeoutMs: 120_000,
  maxDurationMs: 4 * 3600_000,
  joinTimeoutMs: 30_000,
  segmenter: DEFAULT_SEGMENTER,
  liveConcurrency: 2,
  finalPollMs: 2000,
  sinkAudio: true,
  finalAsr: "full",
};

export type Logger = (level: "info" | "warn" | "error", message: string) => void;

export interface RebuildResult {
  doc: string;
  state: string;
  events: string;
  diagram: string;
  /** What the final pass's model calls cost, by role. */
  usage?: Partial<Record<UsageRole, Usage>>;
}

/** The live record at the end of the call: what the final pass starts from. */
export interface LiveRecord {
  events: ChangeEvent[];
  transcript: Utterance[];
}

export interface MeetingDeps {
  /** Parent of the meeting's working directory (DATA_DIR/meetings). */
  meetingsDir: string;
  sink: MeetingSink;
  asr: AsrApi;
  source: VoiceSource;
  /** A fresh agent for the live doc and one for the final rebuild; null = none can be made. Only called for meetings with doc "live". */
  agent: () => AgentRuntime | null;
  /** Why no agent can be made (shown in the status and outputs). */
  agentNote: string | null;
  config: MeetingConfig;
  log: Logger;
  now?: () => number;
  /**
   * The doc from the final transcript. Default: the live record corrected against it
   * (runFinalCorrection), or a headless run from scratch when the live pass recorded nothing.
   */
  rebuildDoc?: (utterances: Utterance[], dir: string, title: string, agent: AgentRuntime, live: LiveRecord) => Promise<RebuildResult>;
  /** Writes the end-of-meeting summary; null or absent = no summary. */
  summarize?: Summarize | null;
  /** Push the start page and the final notes to the meetings repo; null or absent = off. */
  publishing?: MeetingPublishing | null;
}

/** docNote of a meeting that ran without the live doc. */
export const DOC_OFF_NOTE = "the live doc was off for this meeting; the notes are in the summary";

/** An agent that never calls a model: the transcript is kept, the doc stays empty. */
export const TRANSCRIPT_ONLY: AgentRuntime = {
  config: { model: "none (transcript only)" },
  step: async () => ({ applied: 0, errors: [], note: "", usage: emptyUsage() }),
};

function jsonl<T>(text: string): T[] {
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);
}

export function newManifest(id: string, guildId: string, channelId: string, requestedBy: string, startedAt: Date, dir: string, doc: DocMode = "off"): MeetingManifest {
  return {
    version: 1,
    id,
    slug: newSlug(startedAt),
    published: emptyPublishState(),
    guildId,
    channelId,
    requestedBy,
    doc,
    title: `Discord call ${startedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    status: "joining",
    startedAt: startedAt.toISOString(),
    endedAt: null,
    stopReason: null,
    speakers: {},
    checkpoint: null,
    processed: 0,
    audioFiles: [],
    resumes: 0,
    final: null,
    outputs: outputsFor(dir),
    error: null,
  };
}

function outputsFor(dir: string): MeetingOutputs {
  return {
    dir,
    live: { transcript: join(dir, "transcript.jsonl"), doc: join(dir, "design-doc.md"), state: join(dir, "state.json"), events: join(dir, "events.jsonl") },
    transcript: null,
    transcriptText: null,
    doc: null,
    state: null,
    events: null,
    diagram: null,
    summary: null,
    summaryJson: null,
    summaryError: null,
    docNote: null,
  };
}

function emptyRoles(): Record<UsageRole, Usage> {
  return Object.fromEntries(USAGE_ROLES.map((r) => [r, emptyUsage()])) as Record<UsageRole, Usage>;
}

/** Adds per-role usage to a running total (unknown roles count as review). */
function addRoles(into: Record<UsageRole, Usage>, add: Partial<Record<string, Usage>> | undefined) {
  for (const [role, u] of Object.entries(add ?? {})) {
    if (!u) continue;
    const r = (USAGE_ROLES as readonly string[]).includes(role) ? (role as UsageRole) : "review";
    into[r] = mergeUsage(into[r], u);
  }
}

/** A manifest's usage with one more role's spend added (for a meeting that is not loaded). */
export function withUsage(usage: MeetingUsage | undefined, role: UsageRole, add: Usage): MeetingUsage {
  const byRole = emptyRoles();
  addRoles(byRole, usage?.byRole);
  addRoles(byRole, { [role]: add });
  let total = emptyUsage();
  for (const r of USAGE_ROLES) total = mergeUsage(total, byRole[r]);
  for (const r of USAGE_ROLES) byRole[r] = round6(byRole[r]);
  return { byRole, total: round6(total) };
}

export const SUMMARY_FILES = { md: "final/summary.md", json: "final/summary.json" } as const;

/**
 * The summary of a meeting from its stored files (the working directory or a checkpoint): the
 * final transcript, else the live lines, and the final doc state when there is one. One notes
 * call. Returns the two files to store, or null when nothing was said. Throws when the call fails.
 */
export async function summarizeStored(src: PublishSource, summarize: Summarize): Promise<{ result: SummaryResult; files: SinkFile[] } | null> {
  const lines = jsonl<LiveLine>(src.read("final/transcript.jsonl") ?? src.read("transcript.jsonl") ?? "");
  if (!lines.length) return null;
  let state: DocState | null = null;
  try {
    const raw = src.read("final/state.json");
    state = raw ? (JSON.parse(raw) as DocState) : null;
  } catch {
    state = null;
  }
  const m = src.manifest;
  const title = state?.meeting.title?.trim() || m.title;
  const attendees: string[] = [];
  for (const l of lines) if (!attendees.includes(l.speaker)) attendees.push(l.speaker);
  // "final": every utterance was transcribed again. "gaps": the live lines, plus the ones the live pass missed. "live": the pass after the call failed.
  const source = m.final?.source ?? "final";
  const result = await summarize({
    title,
    transcript: lines.map((l, idx) => toUtterance(l, idx)),
    state,
    startedAt: m.startedAt,
    ...(m.endedAt ? { durationSec: Math.max(0, Math.round((Date.parse(m.endedAt) - Date.parse(m.startedAt)) / 1000)) } : {}),
    attendees,
    // The pass after the call picks up what failed live, so a line is only missing when that pass failed too.
    coverage: { lines: lines.length, failedUtterances: source === "live" ? (m.liveFailures ?? 0) : 0, transcript: source === "final" ? "final" : "live" },
  });
  // Who each owner is as a Discord user, for readers that ping people. Only in the JSON: the page as text has names.
  result.summary = { ...result.summary, actionItems: withOwnerIds(result.summary.actionItems, knownSpeakers(m.speakers)) };
  return {
    result,
    files: [
      { path: SUMMARY_FILES.md, data: result.markdown },
      { path: SUMMARY_FILES.json, data: JSON.stringify({ model: result.model, ...result.summary }, null, 2) },
    ],
  };
}

function round6(u: Usage): Usage {
  return { ...u, costUsd: Math.round(u.costUsd * 1e6) / 1e6 };
}

export class Meeting {
  manifest: MeetingManifest;
  readonly dir: string;
  session: MeetingSession;
  lines: LiveLine[] = [];
  private segmenters = new Map<string, SpeakerSegmenter>();
  private audioSeq = 0;
  private audioBytes = new Map<string, number>();
  private periodFiles = new Set<string>();
  private unsentAudio: string[] = [];
  private liveQueue: { items: LiveItem[]; clip: boolean }[] = [];
  private batcher: ClipBatcher<LiveLine["audio"]> | null = null;
  /** Utterances a live clip has transcribed (file@offset), including those that came back empty. */
  private covered = new Set<string>();
  /** The end of the last clip's text, per speaker (or "*" in pack mode), for LIVE_CLIP_CONTEXT. */
  private clipContext = new Map<string, string>();
  private inflight = 0;
  private outChain: Promise<void> = Promise.resolve();
  private pendingStarts: number[] = [];
  private timers: NodeJS.Timeout[] = [];
  private emptyTimer: NodeJS.Timeout | null = null;
  private checkpointing: Promise<void> | null = null;
  private finalizing: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private liveFailures = 0;
  private now: () => number;
  private log: Logger;
  /** Spend before this process (from the manifest of a restored meeting), by role. */
  private usageCarry: Record<UsageRole, Usage> = emptyRoles();
  /** Spend of the final pass and the summary. */
  private finalUsage: Record<UsageRole, Usage> = emptyRoles();
  /** The live view's version and what it was computed from. */
  private liveVersion = 0;
  private liveSig = "";

  constructor(
    private deps: MeetingDeps,
    manifest: MeetingManifest,
  ) {
    this.manifest = manifest;
    this.dir = join(deps.meetingsDir, manifest.id);
    this.now = deps.now ?? Date.now;
    this.log = (level, msg) => deps.log(level, `[${manifest.id}] ${msg}`);
    mkdirSync(this.dir, { recursive: true });
    addRoles(this.usageCarry, manifest.usage?.byRole);
    this.session = this.newSession();
    if (deps.config.clip && deps.asr.clip) {
      this.batcher = new ClipBatcher<LiveLine["audio"]>(deps.config.clip, (items) => this.enqueue(items, true), (uid) =>
        uid === "*" ? [...this.segmenters.values()].some((s) => s.open) : (this.segmenters.get(uid)?.open ?? false),
      );
    }
  }

  /** Token usage and estimated USD per role, live pass + final pass + summary. */
  usage(): MeetingUsage {
    const byRole = emptyRoles();
    addRoles(byRole, this.usageCarry);
    addRoles(byRole, this.session.usageByRole);
    addRoles(byRole, this.finalUsage);
    let total = emptyUsage();
    for (const r of USAGE_ROLES) total = mergeUsage(total, byRole[r]);
    for (const r of USAGE_ROLES) byRole[r] = round6(byRole[r]);
    return { byRole, total: round6(total) };
  }

  /**
   * The meeting for the site's live view (GET /live/<slug>), or null once it is over. The version
   * moves on whenever the status, the transcript or the event log changes; it is a wall-clock
   * millisecond count, so it also moves on across a restart.
   */
  live(): PublicLive | null {
    const st = this.manifest.status;
    if (st !== "joining" && st !== "recording" && st !== "finalizing") return null;
    const sig = `${st}|${this.lines.length}|${this.session.transcript.length}|${this.session.events.length}`;
    if (sig !== this.liveSig) {
      this.liveSig = sig;
      this.liveVersion = Math.max(this.liveVersion + 1, this.now());
    }
    return publicLive({
      manifest: this.manifest,
      lines: this.lines,
      state: this.session.state,
      events: this.session.events,
      version: this.liveVersion,
      elapsedSec: this.manifest.endedAt ? (Date.parse(this.manifest.endedAt) - Date.parse(this.manifest.startedAt)) / 1000 : this.meetingSec(),
    });
  }

  /** Manifests from before the choice existed had the live doc. */
  docMode(): DocMode {
    return this.manifest.doc ?? "live";
  }

  /** The doc agent for a meeting with the live doc; null when it is off or no agent can be made. */
  private docAgent(): AgentRuntime | null {
    return this.docMode() === "live" ? this.deps.agent() : null;
  }

  private newSession(): MeetingSession {
    const agent = this.docAgent() ?? TRANSCRIPT_ONLY;
    const s = new MeetingSession({ id: this.manifest.id, outDir: this.deps.meetingsDir, title: this.manifest.title, agent, reviewOnFinish: false, ...(this.deps.config.schedule ? { schedule: this.deps.config.schedule } : {}) });
    s.on("error", () => {});
    return s;
  }

  get id(): string {
    return this.manifest.id;
  }

  get status(): MeetingStatus {
    return this.manifest.status;
  }

  /** Meeting time, seconds since the call started (wall clock, so a restart shows as a gap). */
  meetingSec(): number {
    return Math.max(0, (this.now() - Date.parse(this.manifest.startedAt)) / 1000);
  }

  // ---------- lifecycle ----------

  /** Join the channel and start recording. */
  async start(): Promise<void> {
    this.manifest.status = "joining";
    this.writeManifest();
    try {
      await withTimeout(this.deps.source.start(this.handlers()), this.deps.config.joinTimeoutMs, "joining the voice channel timed out");
    } catch (e) {
      this.manifest.status = "failed";
      this.manifest.error = `could not join: ${(e as Error).message}`;
      this.manifest.endedAt = new Date(this.now()).toISOString();
      this.log("error", this.manifest.error);
      await this.checkpoint("join failed").catch(() => {});
      await this.deps.source.stop().catch(() => {});
      throw e;
    }
    this.manifest.status = "recording";
    this.session.startLive(this.meetingSec());
    this.startTimers();
    this.onPresence(this.deps.source.humans());
    await this.checkpoint("started");
    this.log("info", `recording in channel ${this.manifest.channelId}`);
    this.publish("started");
  }

  /**
   * Restore from a checkpoint's files (from the sink) into the working directory and rebuild
   * the session. Then resume(): rejoin (recording) or finalize again (finalizing).
   */
  static restore(deps: MeetingDeps, files: Map<string, Buffer>): Meeting {
    const manifest = JSON.parse(files.get(MANIFEST)!.toString("utf8")) as MeetingManifest;
    const dir = join(deps.meetingsDir, manifest.id);
    // The checkpoint is the truth: anything newer in the working directory is from after it.
    rmSync(dir, { recursive: true, force: true });
    for (const [p, data] of files) {
      const target = join(dir, safeRelPath(p));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
    }
    manifest.outputs = { ...outputsFor(dir), ...pickFinal(manifest.outputs) };
    // Manifests from before publishing existed get a slug now.
    manifest.slug ??= newSlug(new Date(manifest.startedAt));
    manifest.published ??= emptyPublishState();
    const m = new Meeting(deps, manifest);
    m.lines = existsSync(join(dir, "transcript.jsonl")) ? jsonl<LiveLine>(readFileSync(join(dir, "transcript.jsonl"), "utf8")) : [];
    for (const f of manifest.audioFiles) if (f.endsWith(".pcm")) m.audioBytes.set(f, files.get(f)?.length ?? 0);
    m.audioSeq = (manifest.checkpoint?.seq ?? -1) + 1;
    const events = existsSync(join(dir, "events.jsonl")) ? jsonl<ChangeEvent>(readFileSync(join(dir, "events.jsonl"), "utf8")) : [];
    m.session.restoreLive({ events, transcript: m.lines.map((l, idx) => toUtterance(l, idx)), processed: manifest.processed, at: m.meetingSec() });
    manifest.resumes++;
    return m;
  }

  /** After restore(): carry on where the checkpoint left off. */
  async resume(): Promise<void> {
    const st = this.manifest.status;
    if (st === "finalizing") {
      this.log("info", "resuming the final pass");
      void this.finalize();
      return;
    }
    if (st !== "recording" && st !== "joining") return;
    this.log("info", `resuming from checkpoint ${this.manifest.checkpoint?.seq ?? "-"} (${this.lines.length} lines)`);
    try {
      await withTimeout(this.deps.source.start(this.handlers()), this.deps.config.joinTimeoutMs, "rejoining the voice channel timed out");
    } catch (e) {
      // The channel can't be rejoined (gone, no permission, Discord down): finish with what we have.
      this.log("warn", `could not rejoin: ${(e as Error).message}; finalizing`);
      this.manifest.error = `could not rejoin after a restart: ${(e as Error).message}`;
      await this.stop("disconnected");
      return;
    }
    this.manifest.status = "recording";
    this.startTimers();
    this.onPresence(this.deps.source.humans());
    await this.checkpoint("resumed");
    if (!this.manifest.published?.startedAt) this.publish("started");
  }

  /** Leave the call and run the final pass. Idempotent; resolves once the bot has left. */
  stop(reason: NonNullable<MeetingManifest["stopReason"]>): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.manifest.status !== "recording" && this.manifest.status !== "joining") return Promise.resolve();
    this.log("info", `stopping (${reason})`);
    this.manifest.status = "finalizing";
    this.manifest.stopReason = reason;
    this.manifest.endedAt = new Date(this.now()).toISOString();
    this.stopTimers();
    for (const s of this.segmenters.values()) s.flush();
    this.batcher?.flush();
    this.stopping = (async () => {
      await this.deps.source.stop().catch((e) => this.log("warn", `leaving: ${(e as Error).message}`));
      await this.checkpoint(`stopped (${reason})`).catch((e) => this.log("error", `checkpoint: ${(e as Error).message}`));
      void this.finalize();
    })();
    return this.stopping;
  }

  /** Stop timers without finishing (service shutdown: the checkpoint lets a restart resume). */
  async suspend(): Promise<void> {
    this.stopTimers();
    if (this.manifest.status === "recording") {
      for (const s of this.segmenters.values()) s.flush();
      this.batcher?.flush();
      await this.checkpoint("service shutdown").catch(() => {});
      await this.deps.source.stop().catch(() => {});
    }
    this.session.dispose();
  }

  /** Resolves when the final pass is over (or at once if the meeting was never stopped). */
  async whenFinished(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.finalizing) await this.finalizing;
  }

  private handlers() {
    return {
      onAudio: (userId: string, pcm: Buffer) => this.onAudio(userId, pcm),
      onSpeaker: (userId: string, name: string) => this.onSpeaker(userId, name),
      onPresence: (n: number) => this.onPresence(n),
      onDisconnect: (reason: string) => {
        this.manifest.error = `voice connection lost: ${reason}`;
        void this.stop("disconnected");
      },
      onLog: (level: "info" | "warn" | "error", msg: string) => this.log(level, msg),
    };
  }

  private startTimers() {
    this.stopTimers();
    const tick = setInterval(() => {
      const ms = this.meetingSec() * 1000;
      for (const s of this.segmenters.values()) s.tick(ms);
      this.batcher?.tick(ms);
    }, 100);
    const cp = setInterval(() => void this.checkpoint("periodic").catch((e) => this.log("error", `checkpoint failed: ${(e as Error).message}`)), this.deps.config.checkpointMs);
    const maxLeft = this.deps.config.maxDurationMs - this.meetingSec() * 1000;
    const max = setTimeout(() => void this.stop("max-duration"), Math.max(0, maxLeft));
    this.timers.push(tick, cp, max);
  }

  private stopTimers() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.emptyTimer) clearTimeout(this.emptyTimer);
    this.emptyTimer = null;
  }

  // ---------- input ----------

  onAudio(userId: string, pcm16k: Buffer) {
    if (this.manifest.status !== "recording") return;
    let seg = this.segmenters.get(userId);
    if (!seg) {
      seg = new SpeakerSegmenter(userId, (s) => this.onSegment(s), this.deps.config.segmenter);
      this.segmenters.set(userId, seg);
    }
    seg.push(pcm16k, this.meetingSec() * 1000);
  }

  onSpeaker(userId: string, name: string) {
    const known = this.manifest.speakers[userId];
    if (known && known.name === name) return;
    this.manifest.speakers[userId] = { name, firstSec: known?.firstSec ?? Math.round(this.meetingSec()) };
  }

  onPresence(humans: number) {
    if (this.manifest.status !== "recording") return;
    if (humans > 0) {
      if (this.emptyTimer) {
        clearTimeout(this.emptyTimer);
        this.emptyTimer = null;
        this.log("info", "someone is back; not leaving");
      }
      return;
    }
    if (!this.emptyTimer) {
      this.log("info", `channel empty; leaving in ${this.deps.config.emptyTimeoutMs / 1000}s unless someone joins`);
      this.emptyTimer = setTimeout(() => void this.stop("empty"), this.deps.config.emptyTimeoutMs);
    }
  }

  /** The label a user's lines get: display name, made unique if two people share it. */
  speakerLabel(userId: string): string {
    return knownSpeakers(this.manifest.speakers).find((s) => s.userId === userId)?.label ?? `User ${userId.slice(-4)}`;
  }

  private onSegment(seg: SpeechSegment) {
    const ref = this.storeAudio(seg);
    this.pendingStarts.push(seg.startMs / 1000);
    if (this.batcher) this.batcher.add({ seg, ref }, this.meetingSec() * 1000);
    else this.enqueue([{ seg, ref }], false);
  }

  private enqueue(items: LiveItem[], clip: boolean) {
    this.liveQueue.push({ items, clip });
    this.pumpLive();
  }

  // ---------- audio store ----------

  private storeAudio(seg: SpeechSegment): LiveLine["audio"] {
    const file = `audio/${seg.userId}/${String(this.audioSeq).padStart(4, "0")}.pcm`;
    const offset = this.audioBytes.get(file) ?? 0;
    const abs = join(this.dir, safeRelPath(file));
    mkdirSync(dirname(abs), { recursive: true });
    appendFileSync(abs, seg.pcm);
    const entry: AudioIndexEntry = { start: round2(seg.startMs / 1000), end: round2(seg.endMs / 1000), offset, bytes: seg.pcm.length };
    appendFileSync(abs.replace(/\.pcm$/, ".jsonl"), JSON.stringify(entry) + "\n");
    this.audioBytes.set(file, offset + seg.pcm.length);
    this.periodFiles.add(file);
    return { file, offset, bytes: seg.pcm.length };
  }

  // ---------- live transcription ----------

  private pumpLive() {
    while (this.inflight < this.deps.config.liveConcurrency && this.liveQueue.length) {
      const job = this.liveQueue.shift()!;
      this.inflight++;
      const first = job.items[0]!;
      const result: Promise<ClipLine[] | null> = (
        job.clip ? this.transcribeClip(job.items) : this.transcribeLive(first.seg.pcm).then((r) => (r ? [{ items: [first], ...r }] : null))
      ).finally(() => {
        this.inflight--;
        this.pumpLive();
      });
      // Requests overlap; lines are added in the order the utterances (or clips) ended.
      this.outChain = this.outChain.then(async () => {
        const r = await result;
        this.pendingStarts.splice(0, job.items.length);
        for (const l of r ?? []) this.addLine(l.items, l.text, l.language);
      });
    }
  }

  private async transcribeLive(pcm: Buffer): Promise<{ text: string; language: string | null } | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await this.deps.asr.utterance(pcm);
        this.liveFailures = 0;
        return r.skipped || !r.text.trim() ? null : { text: r.text.trim(), language: r.language };
      } catch (e) {
        if (attempt === 1) {
          // The audio is stored, so the final pass still gets it.
          this.liveFailures++;
          this.manifest.liveFailures = (this.manifest.liveFailures ?? 0) + 1;
          this.log("warn", `live transcription failed (kept for the final pass): ${(e as Error).message}`);
        } else await new Promise((r) => setTimeout(r, 1000));
      }
    }
    return null;
  }

  /** One clip: every speaker's utterances in one request; a line per speaker who said something. */
  private async transcribeClip(items: LiveItem[]): Promise<ClipLine[] | null> {
    const bySpeaker = new Map<string, LiveItem[]>();
    for (const it of [...items].sort((a, b) => a.seg.startMs - b.seg.startMs)) {
      const l = bySpeaker.get(it.seg.userId) ?? [];
      l.push(it);
      bySpeaker.set(it.seg.userId, l);
    }
    const parts = [...bySpeaker].map(([speaker, its]) => ({
      speaker,
      utterances: its.map((i) => ({ start: round2(i.seg.startMs / 1000), path: join(this.dir, safeRelPath(i.ref!.file)), offset: i.ref!.offset, bytes: i.ref!.bytes })),
    }));
    const ctxKey = this.deps.config.clip?.mode === "pack" ? "*" : parts[0]!.speaker;
    const context = this.deps.config.clipContext ? this.clipContext.get(ctxKey) : undefined;
    let r: ClipResult | null = null;
    for (let attempt = 0; attempt < 2 && !r; attempt++) {
      try {
        r = await this.deps.asr.clip!({ parts, ...(context ? { context } : {}) });
      } catch (e) {
        if (attempt === 1) {
          this.liveFailures += items.length;
          this.manifest.liveFailures = (this.manifest.liveFailures ?? 0) + items.length;
          this.log("warn", `live transcription of a clip failed (${items.length} utterance(s) kept for the final pass): ${(e as Error).message}`);
          return null;
        }
        await new Promise((res) => setTimeout(res, 1000));
      }
    }
    this.liveFailures = 0;
    for (const it of items) if (it.ref) this.covered.add(`${it.ref.file}@${it.ref.offset}`);
    if (this.batcher && r!.budget && Number.isFinite(r!.budget.stretch) && r!.budget.stretch > 0) {
      if (r!.budget.stretch !== this.batcher.stretch) this.log("info", `free speech-to-text budget at ${Math.round(r!.budget.level * 100)}%: clips now wait ${r!.budget.stretch} times as long`);
      this.batcher.stretch = r!.budget.stretch;
    }
    const out: ClipLine[] = [];
    for (const p of r!.parts) {
      const its = bySpeaker.get(p.speaker);
      const text = p.text?.trim();
      if (its && text) out.push({ items: its, text, language: p.language });
    }
    if (this.deps.config.clipContext) {
      const all = out.map((l) => l.text).join(" ");
      if (all) this.clipContext.set(ctxKey, all);
    }
    return out;
  }

  private addLine(items: LiveItem[], text: string, language: string | null) {
    const seg = items[0]!.seg;
    const refs = items.map((i) => i.ref).filter((r): r is NonNullable<LiveLine["audio"]> => !!r);
    const line: LiveLine = {
      t: round2(Math.min(...items.map((i) => i.seg.startMs)) / 1000),
      end: round2(Math.max(...items.map((i) => i.seg.endMs)) / 1000),
      userId: seg.userId,
      speaker: this.speakerLabel(seg.userId),
      text,
      language,
      audio: items[0]!.ref,
      ...(refs.length > 1 ? { audioRefs: refs } : {}),
    };
    if (!this.manifest.speakers[seg.userId]) this.onSpeaker(seg.userId, line.speaker);
    this.lines.push(line);
    try {
      appendFileSync(join(this.dir, "transcript.jsonl"), JSON.stringify(line) + "\n");
    } catch {
      /* the checkpoint rewrites it */
    }
    if (this.manifest.status === "recording" || this.manifest.status === "finalizing") {
      this.session.addUtterance({ speaker: line.speaker, text: line.text, t: line.t });
    }
  }

  /** Wait until every utterance so far has been transcribed live (or failed). */
  async liveIdle(): Promise<void> {
    while (this.liveQueue.length || this.inflight) await this.outChain;
    await this.outChain;
  }

  // ---------- checkpoints ----------

  checkpoint(reason: string): Promise<void> {
    if (this.checkpointing) return this.checkpointing.then(() => this.checkpoint(reason));
    this.checkpointing = this.doCheckpoint(reason).finally(() => {
      this.checkpointing = null;
    });
    return this.checkpointing;
  }

  private async doCheckpoint(reason: string): Promise<void> {
    const seq = this.audioSeq;
    // New utterances go to the next period's files from here on.
    this.audioSeq++;
    // Audio files closed by this checkpoint, plus any a failed checkpoint could not send.
    const closed = [...new Set([...this.unsentAudio, ...this.periodFiles])].sort();
    this.periodFiles.clear();
    const files: SinkFile[] = [];
    for (const f of closed) {
      for (const p of [f, f.replace(/\.pcm$/, ".jsonl")]) {
        if (!this.manifest.audioFiles.includes(p)) this.manifest.audioFiles.push(p);
        if (this.deps.config.sinkAudio || p.endsWith(".jsonl")) files.push({ path: p, data: readFileSync(join(this.dir, safeRelPath(p))) });
      }
    }
    files.push({ path: "transcript.jsonl", data: this.lines.map((l) => JSON.stringify(l)).join("\n") + (this.lines.length ? "\n" : "") });
    files.push({ path: "events.jsonl", data: this.session.events.map((e) => JSON.stringify(e)).join("\n") + (this.session.events.length ? "\n" : "") });
    files.push({ path: "state.json", data: JSON.stringify(this.session.state, null, 2) });
    files.push({ path: "design-doc.md", data: this.session.markdown() });
    for (const f of ["final/transcript.jsonl", "final/transcript.md", "final/design-doc.md", "final/state.json", "final/events.jsonl", "final/diagram.mmd", "final/summary.md", "final/summary.json"]) {
      const abs = join(this.dir, safeRelPath(f));
      if (existsSync(abs)) files.push({ path: f, data: readFileSync(abs) });
    }
    this.manifest.checkpoint = { seq, at: new Date(this.now()).toISOString(), meetingSec: Math.round(this.meetingSec()) };
    this.manifest.processed = this.session.processedCount();
    this.manifest.usage = this.usage();
    const manifest = JSON.stringify(this.manifest, null, 2);
    files.push({ path: MANIFEST, data: manifest });
    writeFileSync(join(this.dir, MANIFEST), manifest);
    try {
      await this.deps.sink.put(this.manifest.id, files, `checkpoint ${seq}: ${reason}, ${this.lines.length} lines`);
      this.unsentAudio = [];
    } catch (e) {
      this.unsentAudio = closed;
      throw e;
    }
  }

  private writeManifest() {
    writeFileSync(join(this.dir, MANIFEST), JSON.stringify(this.manifest, null, 2));
  }

  // ---------- final pass ----------

  finalize(): Promise<void> {
    if (!this.finalizing) this.finalizing = this.runFinal();
    return this.finalizing;
  }

  /**
   * The stored utterances, grouped by speaker, for the worker. With `onlyGaps`, only those that
   * have no line in the live transcript.
   */
  finalTracks(onlyGaps = false): FinalTrack[] {
    const heard = new Set<string>();
    if (onlyGaps) {
      for (const l of this.lines) for (const r of [l.audio, ...(l.audioRefs ?? [])]) if (r) heard.add(`${r.file}@${r.offset}`);
      for (const k of this.covered) heard.add(k);
    }
    const byUser = new Map<string, FinalTrack["utterances"]>();
    for (const f of this.manifest.audioFiles) {
      if (!f.endsWith(".jsonl")) continue;
      const pcmRel = f.replace(/\.jsonl$/, ".pcm");
      const pcmAbs = join(this.dir, safeRelPath(pcmRel));
      if (!existsSync(pcmAbs)) continue; // audio not kept (sinkAudio off and restored elsewhere)
      const userId = f.split("/")[1]!;
      const list = byUser.get(userId) ?? [];
      for (const e of jsonl<AudioIndexEntry>(readFileSync(join(this.dir, safeRelPath(f)), "utf8"))) {
        if (heard.has(`${pcmRel}@${e.offset}`)) continue;
        list.push({ start: e.start, path: pcmAbs, offset: e.offset, bytes: e.bytes });
      }
      if (list.length) byUser.set(userId, list);
    }
    return [...byUser].map(([speaker, utterances]) => ({ speaker, utterances: utterances.sort((a, b) => a.start - b.start) }));
  }

  private async runFinal(): Promise<void> {
    this.manifest.status = "finalizing";
    this.manifest.final = { progress: 0, startedAt: new Date(this.now()).toISOString(), finishedAt: null, lines: 0 };
    try {
      // The live doc catches up beside the final pass (it is the fallback if the rebuild fails).
      const liveDone = (async () => {
        await this.liveIdle();
        await this.session.finish();
      })().catch((e) => this.log("warn", `live doc: ${(e as Error).message}`));

      // "gaps": the live lines are the transcript. Wait until every utterance has had its live
      // attempt, then send only the ones that got no line.
      const gaps = this.deps.config.finalAsr === "gaps";
      if (gaps) await this.liveIdle();
      const tracks = this.finalTracks(gaps);
      const sent = tracks.reduce((n, t) => n + t.utterances.length, 0);
      if (gaps) this.log("info", sent ? `transcribing ${sent} utterance(s) the live pass missed; the other lines are the live ones` : "the live transcript is complete; nothing is transcribed again");
      let covered = new Set<string>();
      let finalLines: FinalLine[] = [];
      let asrError: string | null = null;
      if (tracks.length) {
        try {
          finalLines = await this.transcribeFinal(tracks);
          covered = new Set(tracks.flatMap((t) => t.utterances.map((u) => `${t.speaker}@${u.start}`)));
        } catch (e) {
          // The live lines are a full transcript of their own: the notes are written from them.
          asrError = (e as Error).message;
          this.log("warn", `${asrError}; continuing with the live transcript`);
        }
      }
      await liveDone;
      const merged = this.mergeFinal(finalLines, covered);
      if (asrError && !merged.length) throw new Error(`${asrError}, and there are no live lines to fall back on`);
      Object.assign(this.manifest.final!, {
        source: asrError ? "live" : gaps ? "gaps" : "final",
        asrError,
        retranscribed: asrError ? 0 : sent,
        missing: asrError ? missingSpeech(this.finalTracks(true)) : null,
      });
      const dir = join(this.dir, "final");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "transcript.jsonl"), merged.map((l) => JSON.stringify(l)).join("\n") + (merged.length ? "\n" : ""));
      writeFileSync(join(dir, "transcript.md"), transcriptMarkdown(this.manifest, merged));
      this.manifest.outputs.transcript = join(dir, "transcript.jsonl");
      this.manifest.outputs.transcriptText = join(dir, "transcript.md");
      this.manifest.final!.lines = merged.length;
      this.manifest.final!.progress = 1;

      const agent = this.docAgent();
      const utterances = merged.map((l, idx) => toUtterance(l, idx));
      if (!agent) {
        this.manifest.outputs.docNote = this.docMode() === "off" ? DOC_OFF_NOTE : (this.deps.agentNote ?? "no model configured");
      } else if (!merged.length) {
        this.manifest.outputs.docNote = "nothing was said";
      } else {
        const rebuild = this.deps.rebuildDoc ?? defaultRebuild;
        const live: LiveRecord = { events: this.session.events, transcript: this.session.transcript };
        // Nothing was transcribed again: the final transcript is the live one, and the live
        // record (already finished, editor included) stands without another model pass.
        const unchanged = gaps && sent === 0 && !asrError && this.deps.config.finalCorrection === "retranscribed" && live.events.some((e) => e.source === "agent" && !e.reverted);
        if (unchanged) {
          const r = writeOutputs(dir, this.session.state, this.session.events, this.session.markdown());
          Object.assign(this.manifest.outputs, { ...r, docNote: null });
          this.log("info", "nothing was transcribed again; the live doc is the final doc (no correction pass)");
        } else {
          try {
            const r = await rebuild(utterances, dir, this.manifest.title, agent, live);
            addRoles(this.finalUsage, r.usage);
            Object.assign(this.manifest.outputs, { doc: r.doc, state: r.state, events: r.events, diagram: r.diagram, docNote: null });
          } catch (e) {
            // The live record is still good: publish it rather than nothing.
            this.log("warn", `final correction failed, keeping the live notes: ${(e as Error).message}`);
            const r = writeOutputs(dir, this.session.state, this.session.events, this.session.markdown());
            Object.assign(this.manifest.outputs, { ...r, docNote: `the final correction failed (${(e as Error).message}); these are the notes taken live` });
          }
        }
      }
      if (this.deps.summarize && merged.length) {
        try {
          const r = await this.writeSummary();
          if (r) this.log("info", `summary written (${r.model}, $${r.usage.costUsd.toFixed(4)})`);
        } catch (e) {
          // The transcript is published either way; POST /meetings/:id/summarize tries again.
          this.manifest.outputs.summaryError = (e as Error).message;
          this.log("warn", `summary failed: ${(e as Error).message}`);
        }
      }
      this.manifest.status = "done";
      this.manifest.final!.finishedAt = new Date(this.now()).toISOString();
      this.log("info", `done: ${merged.length} lines${this.manifest.outputs.doc ? ", doc rebuilt" : `, no doc (${this.manifest.outputs.docNote})`}${this.manifest.outputs.summary ? ", summary written" : ", no summary"}`);
    } catch (e) {
      this.manifest.status = "failed";
      this.manifest.error = (e as Error).message;
      this.log("error", `final pass failed: ${(e as Error).message}`);
    } finally {
      this.session.dispose();
      await this.checkpoint(this.manifest.status === "done" ? "final outputs" : "final pass failed").catch((e) => this.log("error", `checkpoint: ${(e as Error).message}`));
      this.publish("final");
    }
  }

  /** Starts the final transcription job and waits for its lines. Throws when the job fails or the worker cannot be reached. */
  private async transcribeFinal(tracks: FinalTrack[]): Promise<FinalLine[]> {
    try {
      const jobId = await this.deps.asr.startFinal(tracks);
      for (;;) {
        const view = await this.deps.asr.job(jobId);
        if (this.manifest.final) this.manifest.final.progress = view.progress;
        if (view.status === "done") return view.lines ?? [];
        if (view.status === "error") throw new Error(view.error ?? "unknown error");
        await new Promise((r) => setTimeout(r, this.deps.config.finalPollMs));
      }
    } catch (e) {
      throw new Error(`final transcription failed: ${(e as Error).message}`);
    }
  }

  /** Writes final/summary.md and summary.json from the stored transcript. Null when nothing was said; throws when the notes call fails. */
  private async writeSummary(): Promise<SummaryResult | null> {
    const out = await summarizeStored({ manifest: this.manifest, read: (rel) => readText(join(this.dir, safeRelPath(rel))) }, this.deps.summarize!);
    if (!out) return null;
    mkdirSync(join(this.dir, "final"), { recursive: true });
    for (const f of out.files) writeFileSync(join(this.dir, safeRelPath(f.path)), f.data);
    addRoles(this.finalUsage, { summary: out.result.usage });
    Object.assign(this.manifest.outputs, { summary: join(this.dir, safeRelPath(SUMMARY_FILES.md)), summaryJson: join(this.dir, safeRelPath(SUMMARY_FILES.json)), summaryError: null });
    return out.result;
  }

  /**
   * Writes the summary again from the stored files, saves it and pushes the final page again.
   * For a finished meeting. Null when nothing was said; throws when the notes call fails.
   */
  async resummarize(): Promise<SummaryResult | null> {
    const r = await this.writeSummary();
    if (!r) return null;
    this.log("info", `summary re-run (${r.model}, $${r.usage.costUsd.toFixed(4)})`);
    await this.checkpoint("summary re-run").catch((e) => this.log("error", `checkpoint: ${(e as Error).message}`));
    this.publish("final");
    return r;
  }

  // ---------- publishing ----------

  /** Resolves when the last publish this meeting started has finished (tests). */
  publishing: Promise<void> = Promise.resolve();

  /**
   * Push the start page or the final notes to the meetings repo, in the background. The result
   * goes into manifest.published; after the final push a checkpoint saves it, so a restart
   * does not push again.
   */
  private publish(kind: PublishKind): void {
    const p = this.deps.publishing;
    const m = this.manifest;
    if (!p || !m.slug) return;
    const state = (m.published ??= emptyPublishState());
    let files: SinkFile[];
    try {
      files = publicFiles(kind, { manifest: m, read: (rel) => readText(join(this.dir, safeRelPath(rel))) }, p.info, new Date(this.now()));
    } catch (e) {
      state.lastError = `${kind}: ${(e as Error).message}`;
      this.log("warn", `publish (${kind}) skipped: ${(e as Error).message}`);
      return;
    }
    this.publishing = p.publisher.publish({ meetingId: m.id, slug: m.slug, kind, files }).then(async (r) => {
      if (r.skipped) return;
      if (r.ok) {
        if (kind === "started") state.startedAt = r.at;
        else state.finalAt = r.at;
        state.lastError = null;
      } else state.lastError = `${kind}: ${r.error}`;
      if (kind === "final") await this.checkpoint("published").catch((e) => this.log("warn", `checkpoint: ${(e as Error).message}`));
    });
  }

  shareUrl(): string | null {
    return this.deps.publishing?.shareUrl(this.manifest.slug) ?? null;
  }

  /**
   * Final transcript: the final pass's lines, plus live lines whose audio the final pass did
   * not have (audio not kept in the sink, or lost). Sorted by time.
   */
  private mergeFinal(lines: FinalLine[], covered: Set<string>): LiveLine[] {
    const out: LiveLine[] = lines.map((l) => ({
      t: l.start,
      end: l.end,
      userId: l.speaker,
      speaker: this.speakerLabel(l.speaker),
      text: l.text,
      language: l.language,
      audio: null,
    }));
    for (const l of this.lines) {
      const hasAudio = l.audio && covered.has(`${l.userId}@${round2(l.t)}`);
      if (!hasAudio) out.push({ ...l, audio: null });
    }
    return out.sort((a, b) => a.t - b.t || a.userId.localeCompare(b.userId));
  }

  // ---------- status ----------

  view() {
    const m = this.manifest;
    const oldest = this.pendingStarts[0];
    return {
      id: m.id,
      guildId: m.guildId,
      channelId: m.channelId,
      channelName: m.channelName ?? null,
      requestedBy: m.requestedBy,
      doc: this.docMode(),
      title: m.title,
      status: m.status,
      startedAt: m.startedAt,
      endedAt: m.endedAt,
      stopReason: m.stopReason,
      speakers: knownSpeakers(m.speakers),
      lines: this.lines.length,
      live: {
        pendingUtterances: this.liveQueue.reduce((n, j) => n + j.items.length, 0) + this.inflight + (this.batcher?.pending ?? 0),
        lagSec: oldest === undefined ? 0 : Math.round(this.meetingSec() - oldest),
        transcriptionFailures: this.liveFailures,
        docItems: Object.keys(this.session.state.items).length,
        model: this.session.agent.config.model,
      },
      source: m.status === "recording" ? this.deps.source.stats() : undefined,
      checkpoint: m.checkpoint,
      resumes: m.resumes,
      final: m.final,
      outputs: m.outputs,
      usage: this.usage(),
      shareUrl: this.shareUrl(),
      published: m.published ?? null,
      error: m.error,
      summary: storedSummary(m.outputs?.summaryJson ? readText(join(this.dir, safeRelPath(SUMMARY_FILES.json))) : null),
    };
  }
}

/** final/summary.json as an object (the notes, with each action item's ownerId), or null. */
export function storedSummary(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * What GET /meetings/:id answers for a meeting that is no longer in memory (finished before a
 * restart), from its stored files: the manifest, with the speakers as the same list a meeting in
 * memory gives, and the notes.
 */
export function storedView(manifest: MeetingManifest, summaryJson: string | null | undefined, shareUrl: string | null) {
  return {
    ...manifest,
    channelName: manifest.channelName ?? null,
    doc: manifest.doc ?? ("live" as DocMode),
    speakers: knownSpeakers(manifest.speakers ?? {}),
    shareUrl,
    published: manifest.published ?? null,
    summary: storedSummary(summaryJson),
  };
}

function pickFinal(o: MeetingOutputs | undefined): Partial<MeetingOutputs> {
  if (!o) return {};
  const { transcript, transcriptText, doc, state, events, diagram, summary, summaryJson, summaryError, docNote } = o;
  return { transcript, transcriptText, doc, state, events, diagram, summary: summary ?? null, summaryJson: summaryJson ?? null, summaryError: summaryError ?? null, docNote };
}

/** final/ outputs from a state and its event log. */
function writeOutputs(dir: string, state: DocState, events: ChangeEvent[], markdown: string): Pick<RebuildResult, "doc" | "state" | "events" | "diagram"> {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "design-doc.md"), markdown);
  writeFileSync(join(dir, "state.json"), JSON.stringify(state, null, 2));
  writeFileSync(join(dir, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + (events.length ? "\n" : ""));
  writeFileSync(join(dir, "diagram.mmd"), toMermaid(state));
  return { doc: join(dir, "design-doc.md"), state: join(dir, "state.json"), events: join(dir, "events.jsonl"), diagram: join(dir, "diagram.mmd") };
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function toUtterance(l: LiveLine, idx: number): Utterance {
  return { t: l.t, ts: formatTs(l.t), speaker: l.speaker, text: l.text, idx };
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)))]).finally(() => clearTimeout(timer));
}

export function transcriptMarkdown(m: MeetingManifest, lines: LiveLine[]): string {
  const head = [`# ${m.title}`, "", `Guild ${m.guildId}, channel ${m.channelId}. Started ${m.startedAt}${m.endedAt ? `, ended ${m.endedAt}` : ""}.`, ""];
  return head.concat(lines.map((l) => `**${formatTs(l.t)} ${l.speaker}:** ${l.text}`), "").join("\n");
}

/**
 * The default final pass. When the live pass recorded something, its record is the starting
 * point: it is corrected against the final transcript (runFinalCorrection), so nothing the live
 * pass had is lost to a rebuild that read the call differently. When it recorded nothing (no
 * model during the call, or live transcription failed throughout), the doc is built from the
 * final transcript with a headless run of the same agent.
 */
export async function defaultRebuild(utterances: Utterance[], dir: string, title: string, agent: AgentRuntime, live?: LiveRecord): Promise<RebuildResult> {
  const fromLive = !!live && live.events.some((e) => e.source === "agent" && !e.reverted);
  // Both write design-doc.md, state.json and events.jsonl to <outDir>/<id> = dir.
  const s = fromLive
    ? await runFinalCorrection(live!, utterances, { agent, outDir: dirname(dir), id: "final", title })
    : await runHeadless(utterances, { agent, outDir: dirname(dir), id: "final", title });
  const r = writeOutputs(dir, s.state, s.events, s.markdown());
  const usage = { ...s.usageByRole };
  s.dispose();
  return { ...r, usage };
}

export { BYTES_PER_SEC };

/** What the transcript lacks when the final pass failed: the utterances with no line. */
export function missingSpeech(tracks: FinalTrack[]): MissingSpeech | null {
  const all = tracks.flatMap((t) => t.utterances);
  if (!all.length) return null;
  return {
    utterances: all.length,
    // 16 kHz 16-bit mono
    speechSec: Math.round(all.reduce((n, u) => n + u.bytes, 0) / 32000),
    fromSec: Math.round(Math.min(...all.map((u) => u.start))),
    toSec: Math.round(Math.max(...all.map((u) => u.start + u.bytes / 32000))),
  };
}
