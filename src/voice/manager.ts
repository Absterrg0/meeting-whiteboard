/**
 * Every meeting the service knows: start (one per guild, since a bot has one voice connection
 * per guild), stop, status, and resume after a restart.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentRuntime } from "../agent/index.js";
import type { AsrApi } from "./asrClient.js";
import { Meeting, newManifest, type Logger, type MeetingConfig, type MeetingDeps } from "./meeting.js";
import { emptyPublishState, publicFiles, type MeetingPublishing } from "./publish.js";
import { MANIFEST, type MeetingSink } from "./sink.js";
import type { UserChannel } from "./policy.js";
import type { DocMode, MeetingManifest } from "./types.js";
import type { VoiceSourceFactory } from "./source.js";

export interface ManagerDeps {
  meetingsDir: string;
  sink: MeetingSink;
  asr: AsrApi;
  sources: VoiceSourceFactory;
  agent: () => AgentRuntime | null;
  agentNote: string | null;
  /** What a meeting gets when its start does not say: the live doc, or only the notes after the call. Default "off". */
  defaultDoc?: DocMode;
  config: MeetingConfig;
  log: Logger;
  /** At most this many meetings recording at once (they share one ASR worker). */
  maxConcurrent: number;
  now?: () => number;
  rebuildDoc?: MeetingDeps["rebuildDoc"];
  summarize?: MeetingDeps["summarize"];
  /** Whether Kakashi may take notes in this channel (src/voice/policy.ts); null = yes. */
  checkChannel?: (guildId: string, channelId: string) => Promise<string | null>;
  /** The voice channel a user is in now (gateway voice states); null = in none. */
  findUserChannel?: (guildId: string, userId: string) => Promise<UserChannel | null>;
  /** A channel's name from the cache, for the status; null if unknown. */
  channelName?: (guildId: string, channelId: string) => string | null;
  /** Called when a meeting is created or resumed (starts the keepalive). */
  onActivity?: () => void;
  /** Publishing to the meetings repo; null or absent = off. */
  publishing?: MeetingPublishing | null;
}

export type StartResult =
  | { kind: "created"; meeting: Meeting }
  | { kind: "existing"; meeting: Meeting }
  | { kind: "conflict"; meeting: Meeting }
  | { kind: "busy"; error: string }
  | { kind: "refused"; error: string }
  | { kind: "not-in-voice"; error: string }
  | { kind: "failed"; meeting: Meeting; error: string };

const SNOWFLAKE = /^\d{15,21}$/;

export interface MeetingSummary {
  id: string;
  status: string;
  startedAt: string;
  guildId: string;
  channelId: string;
  channelName: string | null;
}

export type StartRequest = { guildId: string; requestedBy: string; doc?: DocMode } & ({ channelId: string; userId?: undefined } | { userId: string; channelId?: undefined });

/**
 * Two forms: {guildId, channelId, requestedBy} or {userId, requestedBy, guildId?}. In the user form
 * guildId defaults to defaultGuildId (DISCORD_GUILD_ID). requestedBy is a user ID or display name.
 * Both take an optional doc: "live" (the whiteboard during the call) or "off" (notes after the
 * call only); without it the service's default applies (VOICE_DOC).
 */
export function validStart(body: unknown, defaultGuildId: string | null = null): StartRequest | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "expected a JSON object";
  const b = body as Record<string, unknown>;
  const id = (k: string) => (typeof b[k] === "string" && SNOWFLAKE.test(b[k] as string) ? (b[k] as string) : null);
  if (b.channelId !== undefined && b.userId !== undefined) return "give channelId or userId, not both";
  if (b.channelId === undefined && b.userId === undefined) return "give channelId (a voice channel) or userId (start in that user's voice channel)";
  if (typeof b.requestedBy !== "string" || !b.requestedBy.trim() || b.requestedBy.length > 100) return "requestedBy must be a non-empty string (a user ID or display name, at most 100 characters)";
  const requestedBy = b.requestedBy.trim();
  if (b.doc !== undefined && b.doc !== "live" && b.doc !== "off") return 'doc must be "live" or "off"';
  const doc = b.doc === undefined ? {} : { doc: b.doc as DocMode };
  if (b.userId !== undefined) {
    const userId = id("userId");
    if (!userId) return "userId must be a Discord ID (a string of digits)";
    if (b.guildId !== undefined && !id("guildId")) return "guildId must be a Discord ID (a string of digits)";
    const guildId = id("guildId") ?? defaultGuildId;
    if (!guildId) return "guildId is required (DISCORD_GUILD_ID is not set)";
    return { guildId, userId, requestedBy, ...doc };
  }
  for (const k of ["guildId", "channelId"]) if (!id(k)) return `${k} must be a Discord ID (a string of digits)`;
  return { guildId: b.guildId as string, channelId: b.channelId as string, requestedBy, ...doc };
}

export class MeetingManager {
  readonly meetings = new Map<string, Meeting>();
  private starting = new Map<string, Promise<StartResult>>();

  constructor(private deps: ManagerDeps) {
    mkdirSync(deps.meetingsDir, { recursive: true });
  }

  private meetingDeps(guildId: string, channelId: string): MeetingDeps {
    const d = this.deps;
    return {
      meetingsDir: d.meetingsDir,
      sink: d.sink,
      asr: d.asr,
      source: d.sources(guildId, channelId),
      agent: d.agent,
      agentNote: d.agentNote,
      config: d.config,
      log: d.log,
      now: d.now,
      rebuildDoc: d.rebuildDoc,
      summarize: d.summarize,
      publishing: d.publishing,
    };
  }

  /** The meeting's public page, or null when publishing or PUBLIC_MEETINGS_BASE_URL is off. */
  shareUrl(slug: string | undefined | null): string | null {
    return this.deps.publishing?.shareUrl(slug) ?? null;
  }

  get(id: string): Meeting | undefined {
    return this.meetings.get(id);
  }

  /** The meeting in this process with this public slug (the newest, if a slug ever repeated). */
  bySlug(slug: string): Meeting | undefined {
    let found: Meeting | undefined;
    for (const m of this.meetings.values()) if (m.manifest.slug === slug && (!found || m.manifest.startedAt > found.manifest.startedAt)) found = m;
    return found;
  }

  active(): Meeting[] {
    return [...this.meetings.values()].filter((m) => m.status === "joining" || m.status === "recording");
  }

  /** Meetings that still need the process awake: joining, recording or finalizing. */
  busy(): boolean {
    return [...this.meetings.values()].some((m) => m.status === "joining" || m.status === "recording" || m.status === "finalizing");
  }

  /** `doc`: the live doc for this meeting or not; absent = the service's default. A meeting that is already running keeps its own. */
  start(guildId: string, channelId: string, requestedBy: string, channelName?: string | null, doc?: DocMode): Promise<StartResult> {
    // Two start calls for the same guild at once (the watcher retrying) get the same answer.
    const pending = this.starting.get(guildId);
    if (pending) return pending.then((r) => (r.kind === "created" && r.meeting.manifest.channelId === channelId ? { kind: "existing", meeting: r.meeting } : r));
    const p = this.doStart(guildId, channelId, requestedBy, channelName, doc).finally(() => this.starting.delete(guildId));
    this.starting.set(guildId, p);
    return p;
  }

  /** Start in the voice channel the user is in now. */
  async startForUser(guildId: string, userId: string, requestedBy: string, doc?: DocMode): Promise<StartResult> {
    if (!this.deps.findUserChannel) return { kind: "busy", error: "voice states are not available (no Discord gateway)" };
    let found: UserChannel | null;
    try {
      found = await this.deps.findUserChannel(guildId, userId);
    } catch (e) {
      return { kind: "busy", error: (e as Error).message };
    }
    if (!found) return { kind: "not-in-voice", error: `user ${userId} is not in a voice channel in guild ${guildId}` };
    return this.start(guildId, found.channelId, requestedBy, found.channelName, doc);
  }

  private async doStart(guildId: string, channelId: string, requestedBy: string, channelName?: string | null, doc?: DocMode): Promise<StartResult> {
    const running = this.active().find((m) => m.manifest.guildId === guildId);
    if (running) return running.manifest.channelId === channelId ? { kind: "existing", meeting: running } : { kind: "conflict", meeting: running };
    const refused = await this.deps.checkChannel?.(guildId, channelId);
    if (refused) return { kind: "refused", error: refused };
    if (this.active().length >= this.deps.maxConcurrent) return { kind: "busy", error: `already recording ${this.deps.maxConcurrent} meeting(s)` };
    const now = new Date(this.deps.now?.() ?? Date.now());
    const id = `${now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${randomBytes(3).toString("hex")}`;
    const manifest = newManifest(id, guildId, channelId, requestedBy, now, join(this.deps.meetingsDir, id), doc ?? this.deps.defaultDoc ?? "off");
    manifest.channelName = channelName ?? this.deps.channelName?.(guildId, channelId) ?? null;
    const meeting = new Meeting(this.meetingDeps(guildId, channelId), manifest);
    this.meetings.set(id, meeting);
    this.deps.onActivity?.();
    try {
      await meeting.start();
    } catch (e) {
      return { kind: "failed", meeting, error: (e as Error).message };
    }
    return { kind: "created", meeting };
  }

  async stop(id: string): Promise<Meeting | undefined> {
    const m = this.meetings.get(id);
    if (m) await m.stop("api");
    return m;
  }

  /** On boot: every meeting in the sink that did not finish is restored and resumed. */
  async resumeAll(): Promise<string[]> {
    const resumed: string[] = [];
    for (const { id, manifest } of await this.deps.sink.list()) {
      if (this.meetings.has(id)) continue;
      if (!["joining", "recording", "finalizing"].includes(manifest.status)) continue;
      try {
        const files = await this.deps.sink.get(id);
        if (!files) continue;
        const m = Meeting.restore(this.meetingDeps(manifest.guildId, manifest.channelId), files);
        this.meetings.set(id, m);
        this.deps.onActivity?.();
        await m.resume();
        resumed.push(id);
      } catch (e) {
        this.deps.log("error", `[${id}] resume failed: ${(e as Error).message}`);
      }
    }
    return resumed;
  }

  /**
   * On boot, after resumeAll: finished meetings whose final notes were never pushed (the service
   * stopped before the push went through) are pushed from their checkpoint. Only meetings that
   * ended within `maxAgeDays`, so turning publishing on does not publish old meetings.
   */
  async republishPending(maxAgeDays = 7): Promise<string[]> {
    const p = this.deps.publishing;
    if (!p) return [];
    const now = this.deps.now?.() ?? Date.now();
    const out: string[] = [];
    for (const { id, manifest } of await this.deps.sink.list()) {
      if (this.meetings.has(id)) continue;
      if (manifest.status !== "done" && manifest.status !== "failed") continue;
      if (!manifest.slug || manifest.published?.finalAt) continue;
      if (!manifest.endedAt || now - Date.parse(manifest.endedAt) > maxAgeDays * 86_400_000) continue;
      const files = await this.deps.sink.get(id).catch(() => null);
      if (!files) continue;
      const read = (rel: string) => files.get(rel)?.toString("utf8") ?? null;
      const job = { meetingId: id, slug: manifest.slug, kind: "final" as const, files: publicFiles("final", { manifest, read }, p.info, new Date(now)) };
      out.push(id);
      void p.publisher.publish(job).then(async (r) => {
        if (r.skipped) return;
        manifest.published = { ...(manifest.published ?? emptyPublishState()), ...(r.ok ? { finalAt: r.at, lastError: null } : { lastError: `final: ${r.error}` }) };
        await this.deps.sink.put(id, [{ path: MANIFEST, data: JSON.stringify(manifest, null, 2) }], "published").catch((e: Error) => this.deps.log("warn", `[${id}] saving the publish state: ${e.message}`));
      });
    }
    return out;
  }

  /** Recent meetings from the sink plus the ones in memory. */
  async list(): Promise<MeetingSummary[]> {
    const out = new Map<string, MeetingSummary>();
    const summary = (m: MeetingManifest): MeetingSummary => ({ id: m.id, status: m.status, startedAt: m.startedAt, guildId: m.guildId, channelId: m.channelId, channelName: m.channelName ?? null });
    for (const { id, manifest } of await this.deps.sink.list()) out.set(id, { ...summary(manifest), id });
    for (const m of this.meetings.values()) out.set(m.id, summary(m.manifest));
    return [...out.values()].sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)).slice(0, 100);
  }

  /** Service shutdown: checkpoint and leave, so the next start resumes. */
  async shutdown(): Promise<void> {
    await Promise.all([...this.meetings.values()].map((m) => m.suspend()));
  }
}
