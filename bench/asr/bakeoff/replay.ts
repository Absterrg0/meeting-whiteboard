/**
 * Plays one fabricated call (make_audio.py) through the meeting service's own flow with a bake-off
 * candidate as the ASR worker: the bot's 48 kHz -> 16 kHz downsampler, the per-speaker segmenter,
 * the live queue, the empty channel, and the final pass over the live record. Only the notes call
 * is left out (no API key on this machine); run_notes.sh makes it from the final transcript.
 *
 *   BAKEOFF_CANDIDATE=today BAKEOFF_MODELS=~/bake/models BAKEOFF_PY=~/bake/.venv/bin/python ASR_THREADS=8 \
 *     pnpm exec tsx bench/asr/bakeoff/replay.ts --call ~/bake/calls/m1-standup --out ~/bake/runs/today/m1-standup
 *
 * Time: each 20 ms frame is pushed at its time in the call on a virtual clock, so the segmenter
 * cuts utterances exactly as it would at real speed, but the feed does not wait for the clock. The
 * live lines do not depend on timing (each utterance is transcribed on its own), so they are the
 * ones a real call would get. After the last frame the clock follows real time, for the final pass.
 * Speed is measured from the worker: per-utterance processing time, and the worker's CPU seconds.
 *
 * BAKEOFF_FINAL=gaps runs the service's FINAL_ASR=gaps instead of the full final pass.
 * BAKEOFF_WORKER=service runs the service's own worker (`$BAKEOFF_PY -m meeting_asr`, configured by
 * the environment, e.g. ASR_BACKEND=groq) instead of a bake-off candidate, and LIVE_CLIP (and the
 * other LIVE_CLIP_* settings) turns on live clips as in the service. Clip contents are the same
 * as at real speed (every close rule is checked again when an utterance arrives); only the send
 * times are not, so lag is not measured here (groq_policy.py simulates it).
 *
 * Writes <out>/live.jsonl, final.jsonl (the transcript the notes are written from), timing.json.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Downsampler48to16 } from "../../../src/voice/audio.js";
import { AsrSupervisor, HttpAsr, type ClipRequest, type ClipResult, type UtteranceResult } from "../../../src/voice/asrClient.js";
import { clipPolicyFromEnv } from "../../../src/voice/clipper.js";
import { ScriptedVoiceSource } from "../../../src/voice/fakeSource.js";
import { MeetingManager } from "../../../src/voice/manager.js";
import { DEFAULT_MEETING_CONFIG, finalAsrMode } from "../../../src/voice/meeting.js";
import { LocalDirSink } from "../../../src/voice/sink.js";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0 || !args[i + 1]) throw new Error(`--${name} is required`);
  return args[i + 1]!;
};
const callDir = resolve(opt("call"));
const outDir = resolve(opt("out"));
mkdirSync(outDir, { recursive: true });
const here = resolve(new URL(".", import.meta.url).pathname);
const repo = resolve(here, "../../..");
// BAKEOFF_FINAL=gaps: the service's FINAL_ASR=gaps (the live lines are the transcript; only what the
// live pass missed is transcribed again). Default full, as the service runs today.
const finalAsr = finalAsrMode(process.env.BAKEOFF_FINAL ?? "full");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

interface Frame {
  t: number; // ms from the start of the call, end of the frame
  userId: string;
  pcm: Buffer;
}

function frames(): { people: { userId: string; name: string }[]; list: Frame[]; audioSec: number } {
  const manifest = JSON.parse(readFileSync(join(callDir, "meeting.json"), "utf8")) as { speakers: Record<string, { name: string }> };
  const list: Frame[] = [];
  let end = 0;
  for (const userId of readdirSync(join(callDir, "audio"))) {
    const pcm = readFileSync(join(callDir, "audio", userId, "0.pcm48"));
    const down = new Downsampler48to16(); // one per speaker, as the bot keeps one per subscription
    for (const line of readFileSync(join(callDir, "audio", userId, "0.jsonl"), "utf8").trim().split("\n")) {
      const e = JSON.parse(line) as { start: number; offset: number; bytes: number };
      const burst = pcm.subarray(e.offset, e.offset + e.bytes);
      for (let i = 0, n = 0; i + 3840 <= burst.length; i += 3840, n++) {
        list.push({ t: Math.round(e.start * 1000) + (n + 1) * 20, userId, pcm: down.process(burst.subarray(i, i + 3840)) });
      }
      end = Math.max(end, e.start + e.bytes / 192000);
    }
  }
  list.sort((a, b) => a.t - b.t || a.userId.localeCompare(b.userId));
  return { people: Object.entries(manifest.speakers).map(([userId, s]) => ({ userId, name: s.name })), list, audioSec: end };
}

/** The worker's HTTP API, with each live call's time and result kept. */
class TimedAsr extends HttpAsr {
  calls: { audioSec: number; wallSec: number; procSec: number | null; language: string | null; skipped: boolean }[] = [];
  override async utterance(pcm16k: Buffer, signal?: AbortSignal): Promise<UtteranceResult> {
    const t0 = Date.now();
    const r = (await super.utterance(pcm16k, signal)) as UtteranceResult & { proc_sec?: number };
    this.calls.push({ audioSec: pcm16k.length / 32000, wallSec: (Date.now() - t0) / 1000, procSec: r.proc_sec ?? null, language: r.language, skipped: r.skipped });
    return r;
  }
  clips: { parts: number; backend: string; wallSec: number }[] = [];
  override async clip(req: ClipRequest, signal?: AbortSignal): Promise<ClipResult> {
    const t0 = Date.now();
    const r = await super.clip(req, signal);
    this.clips.push({ parts: req.parts.length, backend: r.backend, wallSec: (Date.now() - t0) / 1000 });
    return r;
  }
}

async function main() {
  const { people, list, audioSec } = frames();
  const root = mkdtempSync(join(tmpdir(), "bakeoff-replay-"));
  const meetingsDir = join(root, "meetings");
  const token = "bakeoff-token";
  const port = process.env.BAKEOFF_PORT ?? "8797";
  const asr = new TimedAsr(`http://127.0.0.1:${port}`, token);
  const sup = new AsrSupervisor({
    python: process.env.BAKEOFF_WORKER === "service" ? process.env.BAKEOFF_PY! : join(here, "worker.sh"),
    cwd: join(repo, "asr"),
    api: asr,
    log: (m) => (/^\[asr\] (bake-off|loaded)|error|Error|Traceback/.test(m) ? console.log(m) : undefined),
    env: {
      ASR_PORT: port,
      ASR_TOKEN: token,
      ASR_DATA_ROOT: meetingsDir,
      ASR_THREADS: process.env.ASR_THREADS ?? "8",
      OMP_NUM_THREADS: process.env.ASR_THREADS ?? "8",
      ASR_VOCAB_FILE: resolve(process.env.ASR_VOCAB_FILE ?? join(repo, "config/vocabulary.txt")),
      HF_HUB_OFFLINE: "1",
      MALLOC_ARENA_MAX: "2",
    },
  });
  sup.start();
  while (!sup.ready) await sleep(500);
  const h0 = (await asr.health()) as Record<string, number>;

  // Virtual clock while frames are pushed; real time after the last one.
  let virt = Date.parse("2026-12-07T09:00:00Z");
  let realFrom: number | null = null;
  const now = () => (realFrom === null ? virt : virt + (Date.now() - realFrom));
  const source = new ScriptedVoiceSource(people);
  const manager = new MeetingManager({
    meetingsDir,
    sink: new LocalDirSink(join(root, "sink")),
    asr,
    sources: () => source,
    agent: () => null,
    agentNote: null,
    defaultDoc: "off",
    summarize: null,
    log: (level, msg) => (level !== "info" ? console.log(`${level} ${msg}`) : undefined),
    maxConcurrent: 1,
    now,
    config: {
      ...DEFAULT_MEETING_CONFIG,
      emptyTimeoutMs: 3000,
      checkpointMs: 3600_000,
      finalPollMs: 1000,
      finalAsr,
      clip: clipPolicyFromEnv(process.env),
      clipContext: process.env.LIVE_CLIP_CONTEXT === "on",
    },
  });
  const r = await manager.start("910000000000000100", "910000000000000200", people[0]!.userId);
  if (r.kind !== "created") throw new Error(`start: ${r.kind}`);
  const m = r.meeting;
  const t0 = virt;
  const feedStart = Date.now();
  for (let i = 0; i < list.length; i++) {
    const f = list[i]!;
    virt = t0 + f.t;
    source.frame(f.userId, f.pcm);
    if (i % 250 === 0) await sleep(0);
  }
  virt += 2000;
  await sleep(100);
  await m.liveIdle();
  const liveWall = (Date.now() - feedStart) / 1000;
  const h1 = (await asr.health()) as Record<string, number>;
  realFrom = Date.now();
  source.setHumans(0);
  await sleep(3500);
  await m.whenFinished();
  const h2 = (await asr.health()) as Record<string, number>;
  await sup.stop();

  const fin = m.manifest.final;
  const finalSec = fin?.startedAt && fin.finishedAt ? (Date.parse(fin.finishedAt) - Date.parse(fin.startedAt)) / 1000 : null;
  const name = Object.fromEntries(people.map((p) => [p.userId, p.name]));
  const named = (l: Record<string, unknown>) => ({ ...l, name: name[String(l.speaker)] ?? l.speaker });
  writeFileSync(join(outDir, "live.jsonl"), m.lines.map((l) => JSON.stringify(named(l as unknown as Record<string, unknown>))).join("\n") + "\n");
  const finalLines = m.manifest.outputs.transcript ? readFileSync(m.manifest.outputs.transcript, "utf8").split("\n").filter(Boolean) : [];
  writeFileSync(join(outDir, "final.jsonl"), finalLines.map((l) => JSON.stringify(named(JSON.parse(l) as Record<string, unknown>))).join("\n") + "\n");
  const proc = asr.calls.map((c) => c.procSec ?? c.wallSec).sort((a, b) => a - b);
  const timing = {
    candidate: process.env.BAKEOFF_CANDIDATE,
    threads: Number(process.env.ASR_THREADS ?? 8),
    call: callDir.split("/").pop(),
    audioSec: Math.round(audioSec * 10) / 10,
    finalAsr,
    status: m.status,
    finalSource: fin?.source ?? null,
    liveLines: m.lines.length,
    finalLines: finalLines.length,
    live: {
      utterances: asr.calls.length,
      utteranceAudioSec: Math.round(asr.calls.reduce((s, c) => s + c.audioSec, 0) * 10) / 10,
      procSec: Math.round(proc.reduce((s, x) => s + x, 0) * 10) / 10,
      p50: proc[Math.floor(proc.length / 2)] ?? null,
      p90: proc[Math.floor(proc.length * 0.9)] ?? null,
      max: proc.at(-1) ?? null,
      cpuSec: Math.round((h1.cpu_sec! - h0.cpu_sec!) * 10) / 10,
      wallSec: Math.round(liveWall * 10) / 10,
      languages: asr.calls.reduce<Record<string, number>>((a, c) => ((a[c.language ?? "none"] = (a[c.language ?? "none"] ?? 0) + 1), a), {}),
    },
    final: { wallSec: finalSec, cpuSec: Math.round((h2.cpu_sec! - h1.cpu_sec!) * 10) / 10, retranscribed: fin?.retranscribed ?? null, error: fin?.asrError ?? null },
    clips: { requests: asr.clips.length, parts: asr.clips.reduce((n, c) => n + c.parts, 0), backends: asr.clips.reduce<Record<string, number>>((a, c) => ((a[c.backend] = (a[c.backend] ?? 0) + 1), a), {}) },
    worker: { loadRssMb: h0.rss_mb, peakRssMb: h2.peak_rss_mb, languagesSeen: (h2 as unknown as { languages_seen?: unknown }).languages_seen ?? null },
    calls: asr.calls,
  };
  writeFileSync(join(outDir, "timing.json"), JSON.stringify(timing, null, 1));
  const { calls: _c, ...brief } = timing;
  console.log(JSON.stringify(brief));
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
