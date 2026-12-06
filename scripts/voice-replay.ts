/**
 * Replays a recorded meeting's per-speaker audio through the whole pipeline: fake source, real ASR
 * worker, real doc agent, final pass from the live record, real summary. Nothing is published.
 *
 *   node dist-voice/scripts/voice-replay.mjs --meeting /path/to/<meeting dir> [--speed 1] [--doc off|live] [--final-asr full|gaps]
 *
 * The meeting dir is a working directory or a checkpoint: meeting.json (speakers) and
 * audio/<userId>/<n>.pcm with its .jsonl index. Each utterance plays at its recorded time, as
 * 20 ms frames (--speed 2 plays twice as fast). Prints which team names the final doc has, the
 * diagram, the summary, the cost per role, and what changed between the live and the final doc.
 * --doc off (the default, as in the service) replays without the live doc: transcript, summary and
 * cost only. --doc live runs the scribe and the editor too.
 * --final-asr (default: FINAL_ASR, else full) picks what is transcribed again after the call. With
 * "full" it also prints how many words differ between the live and the final transcript, which
 * is the measurement for switching to "gaps".
 * Needs a model key (ANTHROPIC_API_KEY) for the notes; EDITOR_MODEL, SUMMARY_MODEL, SUMMARY_EFFORT,
 * TEAM_TIMEZONE, VOCAB and LIVE_* apply as in the service. With SUMMARY_MODEL=off and --doc off it
 * makes no model call at all: transcription only, no cost beyond the machine's time.
 */
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configFromEnv, MeetingAgent } from "../src/agent/index.js";
import { summaryConfigFromEnv } from "../src/agent/summary.js";
import { loadVocabulary, vocabularyPrompt } from "../src/agent/vocab.js";
import { componentVisibility, edgeVisibility } from "../src/core/render.js";
import type { DocState } from "../src/core/types.js";
import { AsrSupervisor, HttpAsr } from "../src/voice/asrClient.js";
import { ScriptedVoiceSource } from "../src/voice/fakeSource.js";
import { MeetingManager } from "../src/voice/manager.js";
import { transcriptChange } from "../src/voice/compare.js";
import { DEFAULT_MEETING_CONFIG, defaultRebuild, finalAsrMode } from "../src/voice/meeting.js";
import { agentSetup, liveSchedule } from "../src/voice/setup.js";
import type { LiveLine } from "../src/voice/types.js";
import { LocalDirSink } from "../src/voice/sink.js";

const args = process.argv.slice(2);
const opt = (name: string, d: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1]! : d;
};
const src = resolve(opt("meeting", ""));
const speed = Number(opt("speed", "1"));
const docMode = opt("doc", "off") === "live" ? "live" : "off";
const finalAsr = finalAsrMode(opt("final-asr", process.env.FINAL_ASR ?? "full"));
const NAMES = ["OpenClaw", "Kurama", "Kakashi", "T3 Code", "Claude Code", "Codex", "Maritime", "Discord", "GitHub"];

interface Segment {
  userId: string;
  start: number;
  pcm: Buffer;
}

function segments(): { people: { userId: string; name: string }[]; segs: Segment[] } {
  const manifest = JSON.parse(readFileSync(join(src, "meeting.json"), "utf8")) as { speakers: Record<string, { name: string }> };
  const segs: Segment[] = [];
  for (const userId of readdirSync(join(src, "audio"))) {
    for (const f of readdirSync(join(src, "audio", userId)).filter((x) => x.endsWith(".jsonl"))) {
      const pcm = readFileSync(join(src, "audio", userId, f.replace(/\.jsonl$/, ".pcm")));
      for (const line of readFileSync(join(src, "audio", userId, f), "utf8").trim().split("\n")) {
        const e = JSON.parse(line) as { start: number; offset: number; bytes: number };
        segs.push({ userId, start: e.start, pcm: pcm.subarray(e.offset, e.offset + e.bytes) });
      }
    }
  }
  const people = Object.entries(manifest.speakers).map(([userId, s]) => ({ userId, name: s.name }));
  return { people, segs: segs.sort((a, b) => a.start - b.start) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

function diagram(state: DocState) {
  const name = (id: string) => state.components[id]?.name ?? id;
  return {
    components: state.order.components.map((id) => state.components[id]!).map((c) => `${c.name} [${componentVisibility(state, c)}]`),
    edges: state.order.edges.map((id) => state.edges[id]!).map((e) => `${name(e.from)} -> ${name(e.to)}${e.label ? ` "${e.label}"` : ""} [${edgeVisibility(state, e)}]`),
  };
}

async function main() {
  if (!src) throw new Error("--meeting <dir> is required");
  const { people, segs } = segments();
  const root = mkdtempSync(join(tmpdir(), "voice-replay-"));
  const meetingsDir = join(root, "meetings");
  const vocabulary = vocabularyPrompt(loadVocabulary(process.env, resolve("config/vocabulary.txt")));
  const cfg = configFromEnv({ vocabulary });
  const sc = summaryConfigFromEnv(process.env);
  console.log(`replay of ${src}: ${segs.length} utterances, speed ${speed}x; scribe ${cfg.model}, editor ${cfg.editorModel}, review ${cfg.reviewModel}, summary ${sc.model}`);

  const token = "replay-token";
  const asr = new HttpAsr("http://127.0.0.1:8798", token);
  const sup = new AsrSupervisor({
    python: process.env.ASR_PYTHON ?? "python3",
    cwd: resolve(process.env.ASR_DIR ?? "asr"),
    api: asr,
    log: (m) => console.log(m.startsWith("[asr]") ? m : `[asr] ${m}`),
    env: {
      ASR_PORT: "8798",
      ASR_TOKEN: token,
      ASR_DATA_ROOT: meetingsDir,
      ASR_THREADS: process.env.ASR_THREADS ?? "6",
      OMP_NUM_THREADS: process.env.ASR_THREADS ?? "6",
      ASR_VOCAB_FILE: resolve(process.env.ASR_VOCAB_FILE ?? "config/vocabulary.txt"),
      HF_HUB_OFFLINE: process.env.HF_HUB_OFFLINE ?? "1",
      MALLOC_ARENA_MAX: "2",
    },
  });
  sup.start();
  while (!sup.ready) await sleep(500);

  // The live record the final pass starts from, as it was handed over.
  let handedOver: DocState | null = null;
  const source = new ScriptedVoiceSource(people);
  // The notes call as the service makes it: retries, then the fallback model. Null when SUMMARY_MODEL is off or has no key.
  const notes = agentSetup(process.env, (msg) => console.log(`warn  ${msg}`));
  const manager = new MeetingManager({
    meetingsDir,
    sink: new LocalDirSink(join(root, "sink")),
    asr,
    sources: () => source,
    agent: () => new MeetingAgent(configFromEnv({ vocabulary })),
    agentNote: null,
    defaultDoc: docMode,
    summarize: notes.summarize,
    rebuildDoc: async (utterances, dir, title, agent, live) => {
      handedOver = live ? clone(liveMeeting!.session.state) : null;
      return defaultRebuild(utterances, dir, title, agent, live);
    },
    log: (level, msg) => console.log(`${level.padEnd(5)} ${msg}`),
    maxConcurrent: 1,
    config: { ...DEFAULT_MEETING_CONFIG, emptyTimeoutMs: 3000, checkpointMs: 60_000, finalPollMs: 1000, finalAsr, schedule: liveSchedule() },
  });
  const r = await manager.start("910000000000000100", "910000000000000200", people[0]!.userId);
  if (r.kind !== "created") throw new Error(`start: ${r.kind}`);
  const m = r.meeting;
  const liveMeeting = m;

  // Play each utterance at its recorded time (never before the previous one has finished).
  const t0 = Date.now();
  const liveVersions: number[] = [];
  for (const s of segs) {
    await sleep(t0 + (s.start * 1000) / speed - Date.now());
    const start = Date.now();
    for (let i = 0, n = 0; i < s.pcm.length; i += 640, n++) {
      source.frame(s.userId, s.pcm.subarray(i, i + 640));
      await sleep(start + ((n + 1) * 20) / speed - Date.now());
    }
    const v = m.live();
    if (v) liveVersions.push(v.version);
  }
  console.log(`\nplayed ${segs.length} utterances in ${((Date.now() - t0) / 1000).toFixed(0)} s; waiting for live transcription...`);
  await m.liveIdle();
  const liveView = m.live();
  source.setHumans(0);
  await sleep(3500);
  await m.whenFinished();
  await sup.stop();

  console.log("\n=== result ===");
  console.log(`status ${m.status}${m.manifest.outputs.docNote ? ` (${m.manifest.outputs.docNote})` : ""}; live lines ${m.lines.length}, final lines ${m.manifest.final?.lines}`);
  const fin = m.manifest.final;
  const finalSec = fin?.startedAt && fin.finishedAt ? Math.round((Date.parse(fin.finishedAt) - Date.parse(fin.startedAt)) / 1000) : null;
  console.log(`after the call (FINAL_ASR=${finalAsr}): transcript from ${fin?.source ?? "?"}, ${fin?.retranscribed ?? 0} of ${segs.length} utterances transcribed again, ${finalSec ?? "?"} s from the end of the call to the notes${fin?.asrError ? `; ${fin.asrError}` : ""}`);
  if (finalAsr === "full" && m.manifest.outputs.transcript && fin?.source === "final") {
    const finalLines = readFileSync(m.manifest.outputs.transcript, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LiveLine);
    const c = transcriptChange(m.lines, finalLines);
    console.log(`live against final transcript: ${c.changed} of ${Math.max(c.words, c.otherWords)} words differ (${(c.rate * 100).toFixed(1)}%); live ${c.words} words, final ${c.otherWords}`);
  }
  console.log(`live view: ${liveVersions.length} polls during the call, versions increasing: ${liveVersions.every((v, i) => i === 0 || v >= liveVersions[i - 1]!)}; at the end of the audio ${liveView ? `${liveView.status}, ${Object.keys((liveView.state as DocState).items).length} items, ${liveView.transcript.length} lines` : "none"}; after done: ${m.live() === null ? "404" : "still live"}`);
  if (m.manifest.outputs.state && m.manifest.outputs.doc) {
    const final = JSON.parse(readFileSync(m.manifest.outputs.state!, "utf8")) as DocState;
    const doc = readFileSync(m.manifest.outputs.doc!, "utf8");
    const live = handedOver as DocState | null;

    console.log(`\nnames in the final doc: ${NAMES.map((n) => `${n} ${doc.includes(n) ? "yes" : "NO"}`).join(", ")}`);
    const d = diagram(final);
    console.log(`\ndiagram components (${d.components.length}):\n  ${d.components.join("\n  ")}`);
    console.log(`diagram edges (${d.edges.length}):\n  ${d.edges.join("\n  ")}`);
    console.log(`\noverview: ${final.meeting.overview}`);

    if (live) {
      const lost = Object.keys(live.items).filter((id) => !final.items[id]);
      const changed = Object.keys(live.items)
        .filter((id) => final.items[id])
        .flatMap((id) => {
          const a = live.items[id]!;
          const b = final.items[id]!;
          const out: string[] = [];
          if (a.title !== b.title) out.push(`${id}: title "${a.title}" -> "${b.title}"`);
          if (a.status !== b.status) out.push(`${id}: status ${a.status} -> ${b.status}`);
          if (a.detail !== b.detail) out.push(`${id}: detail changed`);
          return out;
        });
      const added = Object.keys(final.items).filter((id) => !live.items[id]);
      const liveDiagram = diagram(live);
      const lostComponents = Object.keys(live.components).filter((id) => !final.components[id]);
      console.log(`\nlive -> final: live items ${Object.keys(live.items).length}, final items ${Object.keys(final.items).length}; lost ${lost.length ? lost.join(", ") : "none"}; added ${added.length ? added.map((id) => `${id} "${final.items[id]!.title}"`).join(", ") : "none"}`);
      console.log(`  corrections:\n    ${changed.length ? changed.join("\n    ") : "none"}`);
      console.log(`  live diagram: ${liveDiagram.components.length} components, ${liveDiagram.edges.length} edges; components lost in the final: ${lostComponents.length ? lostComponents.join(", ") : "none"}`);
      console.log(`  live items:\n    ${Object.values(live.items).map((i) => `${i.id} [${i.kind}/${i.status}] ${i.title}`).join("\n    ")}`);
    } else console.log("\nlive -> final: the final pass built the doc from scratch (no live record)");

    console.log(`\n=== final doc ===\n${doc}`);
  }

  console.log(`\n=== summary ===\n${m.manifest.outputs.summary ? readFileSync(m.manifest.outputs.summary, "utf8") : "(none)"}`);
  const usage = m.view().usage;
  console.log("=== cost per role ===");
  for (const [role, u] of Object.entries(usage.byRole)) console.log(`  ${role.padEnd(14)} ${String(u.calls).padStart(3)} calls  $${u.costUsd.toFixed(4)}  (in ${u.inputTokens}, out ${u.outputTokens}, cache read ${u.cacheReadTokens}, write ${u.cacheWriteTokens})`);
  console.log(`  ${"total".padEnd(14)} ${String(usage.total.calls).padStart(3)} calls  $${usage.total.costUsd.toFixed(4)}`);
  console.log(`outputs: ${m.manifest.outputs.dir ?? join(m.dir, "final")}`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
