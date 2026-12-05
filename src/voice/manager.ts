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
import type { MeetingSink } from "./sink.js";
import type { VoiceSourceFactory } from "./source.js";

export interface ManagerDeps {
  meetingsDir: string;
  sink: MeetingSink;
  asr: AsrApi;
  sources: VoiceSourceFactory;
  agent: () => AgentRuntime | null;
  agentNote: string | null;
  config: MeetingConfig;
  log: Logger;
  /** At most this many meetings recording at once (they share one ASR worker). */
  maxConcurrent: number;
  now?: () => number;
  rebuildDoc?: MeetingDeps["rebuildDoc"];
  /** Whether Kakashi may take notes in this channel (src/voice/policy.ts); null = yes. */
  checkChannel?: (guildId: string, channelId: string) => Promise<string | null>;
}

export type StartResult =
  | { kind: "created"; meeting: Meeting }
  | { kind: "existing"; meeting: Meeting }
  | { kind: "conflict"; meeting: Meeting }
  | { kind: "busy"; error: string }
  | { kind: "refused"; error: string }
  | { kind: "failed"; meeting: Meeting; error: string };

const SNOWFLAKE = /^\d{15,21}$/;

export function validStart(body: unknown): { guildId: string; channelId: string; requestedBy: string } | string {
  if (!body || typeof body !== "object") return "expected a JSON object";
  const b = body as Record<string, unknown>;
  for (const k of ["guildId", "channelId", "requestedBy"]) {
    if (typeof b[k] !== "string" || !SNOWFLAKE.test(b[k] as string)) return `${k} must be a Discord ID (a string of digits)`;
  }
  return { guildId: b.guildId as string, channelId: b.channelId as string, requestedBy: b.requestedBy as string };
}

export class MeetingManager {
  readonly meetings = new Map<string, Meeting>();
  private starting = new Map<string, Promise<StartResult>>();

  constructor(private deps: ManagerDeps) {
    mkdirSync(deps.meetingsDir, { recursive: true });
  }

  private meetingDeps(guildId: string, channelId: string): MeetingDeps {
    const d = this.deps;
    return { meetingsDir: d.meetingsDir, sink: d.sink, asr: d.asr, source: d.sources(guildId, channelId), agent: d.agent, agentNote: d.agentNote, config: d.config, log: d.log, now: d.now, rebuildDoc: d.rebuildDoc };
  }

  get(id: string): Meeting | undefined {
    return this.meetings.get(id);
  }

  active(): Meeting[] {
    return [...this.meetings.values()].filter((m) => m.status === "joining" || m.status === "recording");
  }

  start(guildId: string, channelId: string, requestedBy: string): Promise<StartResult> {
    // Two start calls for the same guild at once (the watcher retrying) get the same answer.
    const pending = this.starting.get(guildId);
    if (pending) return pending.then((r) => (r.kind === "created" && r.meeting.manifest.channelId === channelId ? { kind: "existing", meeting: r.meeting } : r));
    const p = this.doStart(guildId, channelId, requestedBy).finally(() => this.starting.delete(guildId));
    this.starting.set(guildId, p);
    return p;
  }

  private async doStart(guildId: string, channelId: string, requestedBy: string): Promise<StartResult> {
    const running = this.active().find((m) => m.manifest.guildId === guildId);
    if (running) return running.manifest.channelId === channelId ? { kind: "existing", meeting: running } : { kind: "conflict", meeting: running };
    const refused = await this.deps.checkChannel?.(guildId, channelId);
    if (refused) return { kind: "refused", error: refused };
    if (this.active().length >= this.deps.maxConcurrent) return { kind: "busy", error: `already recording ${this.deps.maxConcurrent} meeting(s)` };
    const now = new Date(this.deps.now?.() ?? Date.now());
    const id = `${now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${randomBytes(3).toString("hex")}`;
    const manifest = newManifest(id, guildId, channelId, requestedBy, now, join(this.deps.meetingsDir, id));
    const meeting = new Meeting(this.meetingDeps(guildId, channelId), manifest);
    this.meetings.set(id, meeting);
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
        await m.resume();
        resumed.push(id);
      } catch (e) {
        this.deps.log("error", `[${id}] resume failed: ${(e as Error).message}`);
      }
    }
    return resumed;
  }

  /** Recent meetings from the sink plus the ones in memory. */
  async list(): Promise<ReturnType<Meeting["view"]>[] | { id: string; status: string; startedAt: string; guildId: string; channelId: string }[]> {
    const out = new Map<string, { id: string; status: string; startedAt: string; guildId: string; channelId: string }>();
    for (const { id, manifest } of await this.deps.sink.list()) out.set(id, { id, status: manifest.status, startedAt: manifest.startedAt, guildId: manifest.guildId, channelId: manifest.channelId });
    for (const m of this.meetings.values()) out.set(m.id, { id: m.id, status: m.status, startedAt: m.manifest.startedAt, guildId: m.manifest.guildId, channelId: m.manifest.channelId });
    return [...out.values()].sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)).slice(0, 100);
  }

  /** Service shutdown: checkpoint and leave, so the next start resumes. */
  async shutdown(): Promise<void> {
    await Promise.all([...this.meetings.values()].map((m) => m.suspend()));
  }
}
