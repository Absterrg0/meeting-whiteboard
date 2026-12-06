/**
 * A transcript through the meeting service's own flow, with the real notes call: for checking the
 * notes end to end when there is no recorded audio. Each transcript line is "spoken" by its speaker
 * as scripted audio frames (ScriptedVoiceSource), a stand-in ASR hears that line's text, and
 * everything after that is the service: live lines, the empty channel, the final pass, the notes
 * call, summary.json, the owner ids and the final publish job. Nothing is pushed anywhere.
 *
 *   pnpm exec tsx scripts/voice-transcript-run.ts --transcript transcripts/notes-standup.jsonl \
 *     --people '{"Tamsin":"910000000000000001",...}' --started 2026-11-17T09:00:00Z --out <dir>
 *
 * The notes call is the service's (agentSetup: SUMMARY_MODEL, retries, fallback), so it needs the
 * model's API key and costs one notes call. VOICE_DOC is ignored: the meeting runs with the doc off.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Summarize } from "../src/agent/summary.js";
import type { Utterance } from "../src/core/types.js";
import { parseTranscript } from "../src/ingest/transcript.js";
import { createApi } from "../src/voice/api.js";
import type { AsrApi, FinalJobView, FinalLine, FinalTrack, UtteranceResult } from "../src/voice/asrClient.js";
import { ScriptedVoiceSource } from "../src/voice/fakeSource.js";
import { MeetingManager } from "../src/voice/manager.js";
import { DEFAULT_MEETING_CONFIG } from "../src/voice/meeting.js";
import { shareUrl, type PublishJob } from "../src/voice/publish.js";
import { agentSetup } from "../src/voice/setup.js";
import { LocalDirSink } from "../src/voice/sink.js";

/** Line i is spoken at loudness 1000 + 100 i, which is how the stand-in ASR knows which line it hears. */
const levelOf = (i: number) => 1000 + 100 * i;

function frame(lvl: number): Buffer {
  const b = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) b.writeInt16LE(lvl, i * 2);
  return b;
}

/** The line whose loudness this audio has (silence that the segmenter padded in is skipped). */
function lineOf(pcm: Buffer, lines: Utterance[]): Utterance | null {
  let acc = 0;
  let n = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const v = pcm.readInt16LE(i);
    if (v) (acc += Math.abs(v)), n++;
  }
  return n ? (lines[Math.round((acc / n - 1000) / 100)] ?? null) : null;
}

/** An ASR that hears the transcript's text, live and in the final pass. */
class TranscriptAsr implements AsrApi {
  private jobs = new Map<string, FinalJobView>();
  constructor(private lines: Utterance[]) {}
  async utterance(pcm: Buffer): Promise<UtteranceResult> {
    const line = lineOf(pcm, this.lines);
    return line ? { text: line.text, language: "en", skipped: false } : { text: "", language: null, skipped: true };
  }
  async startFinal(tracks: FinalTrack[]): Promise<string> {
    const out: FinalLine[] = [];
    for (const t of tracks)
      t.utterances.forEach((u, i) => {
        const line = lineOf(readFileSync(u.path).subarray(u.offset, u.offset + u.bytes), this.lines);
        if (line) out.push({ speaker: t.speaker, utt: i, start: u.start, end: u.start + u.bytes / 32000, text: line.text, language: "en" });
      });
    const id = `job${this.jobs.size + 1}`;
    this.jobs.set(id, { id, status: "done", progress: 1, lines: out.sort((a, b) => a.start - b.start) });
    return id;
  }
  async job(id: string): Promise<FinalJobView> {
    return this.jobs.get(id) ?? { id, status: "error", progress: 0, error: "unknown job" };
  }
  async health() {
    return { ok: true, ready: true, model: "transcript", queue: { live: 0, final: 0 }, rss_mb: 0, peak_rss_mb: 0 };
  }
}

export interface TranscriptRun {
  /** GET /meetings/:id as the service answers it after the call. */
  view: Record<string, unknown> & { id: string; status: string };
  /** The files of the final publish job, by path. */
  published: Map<string, string>;
  /** Doc agents the service made: each one would bill scribe turns. */
  docAgents: number;
  dir: string;
}

/** Plays `lines` through a meeting with the live doc off and returns what the service produced. */
export async function runTranscriptMeeting(opts: { lines: Utterance[]; people: Record<string, string>; startedAt: string; root: string; summarize: Summarize | null }): Promise<TranscriptRun> {
  const clock = { ms: Date.parse(opts.startedAt) };
  const people = Object.entries(opts.people).map(([name, userId]) => ({ userId, name }));
  for (const u of opts.lines) if (!opts.people[u.speaker]) throw new Error(`no Discord id for speaker '${u.speaker}'`);
  const jobs: PublishJob[] = [];
  let source: ScriptedVoiceSource | null = null;
  let docAgents = 0;
  const secret = "transcript-run-secret-0123456789";
  const sink = new LocalDirSink(join(opts.root, "sink"));
  const manager = new MeetingManager({
    meetingsDir: join(opts.root, "meetings"),
    sink,
    asr: new TranscriptAsr(opts.lines),
    sources: () => (source = new ScriptedVoiceSource(people)),
    agent: () => {
      docAgents++;
      return null;
    },
    agentNote: null,
    defaultDoc: "off",
    summarize: opts.summarize,
    publishing: {
      publisher: { publish: async (j) => (jobs.push(j), { ok: true, at: new Date(clock.ms).toISOString(), commit: "local", error: null }) },
      shareUrl: (slug) => shareUrl("https://notes.example.invalid", slug),
      info: { docModel: "none", asrModel: "transcript" },
    },
    log: () => {},
    maxConcurrent: 1,
    now: () => clock.ms,
    config: { ...DEFAULT_MEETING_CONFIG, emptyTimeoutMs: 60, finalPollMs: 5, checkpointMs: 3600_000 },
  });
  const app = createApi({ manager, secret, sink, ready: () => null, health: async () => ({ ok: true }) });
  const call = async (path: string, body?: unknown) =>
    (await app.request(path, { method: body ? "POST" : "GET", headers: { "X-Meeting-Secret": secret, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) })).json() as Promise<TranscriptRun["view"]>;

  const started = await call("/meetings/start", { guildId: "111111111111111111", channelId: "222222222222222222", requestedBy: "transcript run" });
  const m = manager.get(started.id)!;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  for (const [i, u] of opts.lines.entries()) {
    const src = source as ScriptedVoiceSource | null;
    if (!src) throw new Error("the meeting did not open its voice source");
    for (let t = 0; t < 1000; t += 20) {
      clock.ms += 20;
      src.frame(opts.people[u.speaker]!, frame(levelOf(i)));
    }
    // Silence until the next line starts (at least a second, so the segmenter closes this one).
    const next = opts.lines[i + 1];
    clock.ms += Math.max(1000, next ? (next.t - u.t) * 1000 - 1000 : 1000);
    await wait(60);
  }
  for (let i = 0; m.lines.length < opts.lines.length && i < 200; i++) await wait(50);
  (source as ScriptedVoiceSource | null)?.setHumans(0);
  for (let i = 0; m.status === "recording" && i < 200; i++) await wait(50);
  await m.whenFinished();
  await m.publishing;
  const view = await call(`/meetings/${m.id}`);
  const published = new Map((jobs.filter((j) => j.kind === "final").at(-1)?.files ?? []).map((f) => [f.path, String(f.data)]));
  return { view, published, docAgents, dir: m.dir };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name: string) => {
    const i = args.indexOf(`--${name}`);
    if (i < 0 || !args[i + 1]) throw new Error(`--${name} is required`);
    return args[i + 1]!;
  };
  const out = resolve(opt("out"));
  mkdirSync(out, { recursive: true });
  const agent = agentSetup(process.env, (msg) => console.log(`warn  ${msg}`));
  if (!agent.summarize) throw new Error("no notes call: SUMMARY_MODEL has no API key, or is off");
  const run = await runTranscriptMeeting({
    lines: parseTranscript(readFileSync(opt("transcript"), "utf8")),
    people: JSON.parse(opt("people")) as Record<string, string>,
    startedAt: opt("started"),
    root: join(out, "service"),
    summarize: agent.summarize,
  });
  writeFileSync(join(out, "meeting.json"), JSON.stringify(run.view, null, 2));
  mkdirSync(join(out, "published"), { recursive: true });
  for (const [path, data] of run.published) writeFileSync(join(out, "published", path), data);
  console.log(JSON.stringify({ id: run.view.id, status: run.view.status, docAgents: run.docAgents, dir: run.dir, published: [...run.published.keys()], usage: run.view.usage }, null, 2));
}

if (process.argv[1] && /voice-transcript-run\.[cm]?[jt]s$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
