/**
 * End-to-end run of the Discord meeting pipeline without Discord, with the real ASR worker.
 *
 * Three "speakers" take turns playing benchmark clips (bench/asr/prepare.py) in real time, as
 * 20 ms frames, through ScriptedVoiceSource -> segmenter -> live ASR -> MeetingSession ->
 * checkpoints -> empty channel -> final pass. Prints the live and final transcript next to the
 * references, word error rates, live lag, and the peak memory of Node + the worker.
 *
 *   ASR_PYTHON=/path/to/venv/bin/python ASR_MODEL_DIR=/path/to/models \
 *     pnpm voice:demo --samples /path/to/samples [--turns 9] [--fast]
 *
 * Without --fast the audio plays at real speed, so the lag numbers are what a call would see.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AsrSupervisor, HttpAsr } from "../src/voice/asrClient.js";
import { ScriptedVoiceSource } from "../src/voice/fakeSource.js";
import { MeetingManager } from "../src/voice/manager.js";
import { DEFAULT_MEETING_CONFIG } from "../src/voice/meeting.js";
import { LocalDirSink } from "../src/voice/sink.js";
import type { LiveLine } from "../src/voice/types.js";

const args = process.argv.slice(2);
const opt = (name: string, d: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1]! : d;
};
const samples = resolve(opt("samples", "data/asr-samples"));
const turns = Number(opt("turns", "9"));
const fast = args.includes("--fast");

const PEOPLE = [
  { userId: "910000000000000001", name: "Asha", set: "hindi" },
  { userId: "910000000000000002", name: "Ben", set: "english" },
  { userId: "910000000000000003", name: "Chetan", set: "mixed" },
];

function wavPcm(path: string): Buffer {
  const b = readFileSync(path);
  let i = 12;
  while (i < b.length) {
    const id = b.toString("ascii", i, i + 4);
    const size = b.readUInt32LE(i + 4);
    if (id === "data") return b.subarray(i + 8, i + 8 + size);
    i += 8 + size;
  }
  throw new Error(`no data chunk in ${path}`);
}

function wer(ref: string, hyp: string): { errors: number; words: number } {
  const norm = (s: string) => s.toLowerCase().normalize("NFC").replace(/[\p{P}\p{S}]/gu, " ").split(/\s+/).filter(Boolean);
  const r = norm(ref);
  const h = norm(hyp);
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const cur = [i];
    for (let j = 1; j <= h.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (r[i - 1] === h[j - 1] ? 0 : 1));
    prev = cur;
  }
  return { errors: prev[h.length]!, words: r.length };
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), "voice-demo-"));
  const meetingsDir = join(root, "meetings");
  const token = "demo-token";
  const asr = new HttpAsr("http://127.0.0.1:8799", token);
  const sup = new AsrSupervisor({
    python: process.env.ASR_PYTHON ?? "python3",
    cwd: resolve(process.env.ASR_DIR ?? "asr"),
    api: asr,
    log: (m) => console.log(m.startsWith("[asr]") ? m : `[asr] ${m}`),
    env: {
      ASR_PORT: "8799",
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
  while (!sup.ready) await new Promise((r) => setTimeout(r, 500));

  let peakAsr = 0;
  let peakNode = 0;
  let peakSum = 0;
  const sampler = setInterval(async () => {
    const h = await asr.health().catch(() => null);
    const node = process.memoryUsage().rss / 2 ** 20;
    if (h) {
      peakAsr = Math.max(peakAsr, h.rss_mb);
      peakSum = Math.max(peakSum, h.rss_mb + node);
    }
    peakNode = Math.max(peakNode, node);
  }, 250);

  const source = new ScriptedVoiceSource(PEOPLE.map(({ userId, name }) => ({ userId, name })));
  const manager = new MeetingManager({
    meetingsDir,
    sink: new LocalDirSink(join(root, "sink")),
    asr,
    sources: () => source,
    agent: () => null,
    agentNote: "demo: transcript only",
    log: (level, msg) => console.log(`${level.padEnd(5)} ${msg}`),
    maxConcurrent: 1,
    config: { ...DEFAULT_MEETING_CONFIG, emptyTimeoutMs: 3000, checkpointMs: 30_000, finalPollMs: 1000 },
  });
  const r = await manager.start("910000000000000100", "910000000000000200", "910000000000000001");
  if (r.kind !== "created") throw new Error(`start: ${r.kind}`);
  const m = r.meeting;

  // The conversation: speakers take turns, one clip each, 1 s apart.
  const refs = new Map<string, { ref: string; id: string }[]>();
  for (const p of PEOPLE) refs.set(p.set, readFileSync(join(samples, p.set, "refs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
  const said: { speaker: string; ref: string; at: number }[] = [];
  const t0 = Date.now();
  for (let k = 0; k < turns; k++) {
    const p = PEOPLE[k % PEOPLE.length]!;
    const clip = refs.get(p.set)![Math.floor(k / PEOPLE.length)]!;
    const pcm = wavPcm(join(samples, p.set, `${clip.id}.wav`));
    said.push({ speaker: p.name, ref: clip.ref, at: m.meetingSec() });
    const frameBytes = 640;
    const start = Date.now();
    for (let i = 0, n = 0; i < pcm.length; i += frameBytes, n++) {
      source.frame(p.userId, pcm.subarray(i, i + frameBytes));
      if (!fast) {
        const due = start + (n + 1) * 20 - Date.now();
        if (due > 0) await new Promise((res) => setTimeout(res, due));
      }
    }
    await new Promise((res) => setTimeout(res, fast ? 1000 : 1000));
  }
  const audioSec = (Date.now() - t0) / 1000;
  console.log(`\nplayed ${turns} turns (${audioSec.toFixed(0)} s); waiting for live transcription...`);
  const tEnd = Date.now();
  await m.liveIdle();
  const drainSec = (Date.now() - tEnd) / 1000;
  const live = [...m.lines];

  source.setHumans(0);
  const tStop = Date.now();
  await new Promise((res) => setTimeout(res, 3500));
  await m.whenFinished();
  const finalSec = (Date.now() - tStop) / 1000 - 3;
  clearInterval(sampler);
  const final = readFileSync(m.manifest.outputs.transcript!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LiveLine);

  const score = (lines: LiveLine[]) => {
    let e = 0;
    let w = 0;
    for (const s of said) {
      const hyp = lines.filter((l) => l.speaker === s.speaker && Math.abs(l.t - s.at) < 3).map((l) => l.text).join(" ");
      const x = wer(s.ref, hyp);
      e += x.errors;
      w += x.words;
    }
    return e / Math.max(1, w);
  };
  console.log("\n--- live vs final, per turn ---");
  for (const s of said) {
    const pick = (lines: LiveLine[]) => lines.filter((l) => l.speaker === s.speaker && Math.abs(l.t - s.at) < 3).map((l) => l.text).join(" ");
    console.log(`\n[${s.at.toFixed(1)} s] ${s.speaker}\n  ref:   ${s.ref}\n  live:  ${pick(live)}\n  final: ${pick(final)}`);
  }
  console.log(`\nlines: live ${live.length}, final ${final.length}`);
  console.log(`WER (rough, against the dataset references): live ${(score(live) * 100).toFixed(1)}%, final ${(score(final) * 100).toFixed(1)}%`);
  console.log(`live transcription finished ${drainSec.toFixed(1)} s after the last word; final pass took ${finalSec.toFixed(1)} s for ${audioSec.toFixed(0)} s of call`);
  console.log(`peak RSS: worker ${peakAsr.toFixed(0)} MB, node ${peakNode.toFixed(0)} MB, both at once ${peakSum.toFixed(0)} MB`);
  // Inside a container (cgroup v2): the peak of everything in it, which is what mem_limit caps.
  try {
    const peak = Number(readFileSync("/sys/fs/cgroup/memory.peak", "utf8")) / 2 ** 20;
    const max = readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
    console.log(`cgroup memory.peak ${peak.toFixed(0)} MB (memory.max ${max === "max" ? "unlimited" : `${(Number(max) / 2 ** 30).toFixed(1)} GB`})`);
  } catch {
    /* not in a cgroup v2 container */
  }
  console.log(`outputs: ${m.manifest.outputs.dir}`);
  await sup.stop();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
