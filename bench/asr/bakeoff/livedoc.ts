/**
 * What the live doc costs on a Discord-style call: the service's doc agent (Sonnet scribe, Haiku
 * editor, consolidation, and the end-of-call passes) replayed on a live transcript, with every
 * model call's token counts taken from the API response and priced at list prices.
 *
 *   pnpm exec tsx bench/asr/bakeoff/livedoc.ts --lines ~/bake/livedoc/lines-groq --batch 5 \
 *     --out ~/bake/livedoc/runs/groq-b5 --budget 0.60 [--calls m1-standup,m4-technical] [--dry 6.5]
 *
 * The lines come from livedoc_lines.py: each has `arrive`, when the service has it. The clock is
 * simulated as the service runs a call (src/voice/meeting.ts with the live doc):
 *  - a scribe turn starts LIVE_BATCH_SECONDS after the first pending line, also right after a
 *    turn (the session's schedule() waits the same debounce again); it takes as long as the model
 *    call really took, and every line that arrived by its start goes in it;
 *  - consolidation runs beside the turns (no clock), the editor on its own debounced timeline,
 *    as in runHeadless;
 *  - at the end, the session's finish() (reviewOnFinish false, as the service sets it), then the
 *    final correction against the final transcript (runFinalCorrection). With FINAL_ASR=gaps and
 *    nothing re-sent, the final transcript is the live one, so the same lines are used.
 * The decision layer is off (DECISION_MODEL=off): no Jev or TypeSafe call is made.
 *
 * Money: every call's usage is appended to <out>/calls.jsonl as it returns. When the run's cost
 * passes --budget, or any call fails with a usage-limit or billing error, the run stops at once
 * (exit 4 and 3) and writes <out>/STOPPED.
 *
 * --dry <sec>: no model at all. Each scribe turn takes <sec> of meeting time; counts the turns.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { anthropic } from "@ai-sdk/anthropic";
import { emptyUsage, setModelFactory, type ModelRef } from "../../../src/agent/llm.js";
import type { AgentRuntime } from "../../../src/agent/index.js";
import { batchDueAt, DEFAULT_SCHEDULE, MeetingSession, percentile } from "../../../src/session.js";
import type { Utterance } from "../../../src/core/types.js";
import { liveSchedule, agentSetup } from "../../../src/voice/setup.js";

process.env.DECISION_MODEL = "off";
delete process.env.TYPESAFE_AI_API_KEY;
delete process.env.OPENAI_API_KEY;

function arg(name: string, dflt?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}

const LINES = resolve(arg("lines")!);
const OUT = resolve(arg("out")!);
const BATCH = Number(arg("batch", "0.6"));
const BUDGET = Number(arg("budget", "0"));
const DRY = arg("dry") ? Number(arg("dry")) : null;
const CALLS = (arg("calls") ?? "m1-standup,m2-planning,m3-customer,m4-technical").split(",");
/** FINAL_CORRECTION=retranscribed: skip the correction when nothing was transcribed again (here: never). */
const SKIP_FINAL = (process.env.FINAL_CORRECTION ?? "always").trim() === "retranscribed";
if (!DRY && !(BUDGET > 0)) throw new Error("--budget is required for a paid run");
process.env.LIVE_BATCH_SECONDS = String(BATCH);
mkdirSync(OUT, { recursive: true });
if (existsSync(join(OUT, "STOPPED"))) throw new Error(`${OUT}/STOPPED exists; look at it first`);

// ---------- prices and the per-call ledger ----------

/** $ per million tokens at list price (platform.claude.com pricing page, 7 December 2026):
 * [input, output, cache read, 5-minute cache write]. Haiku 5.5 costs more past 100k prompt tokens. */
function price(model: string, promptTokens: number): [number, number, number, number] {
  if (model === "claude-sonnet-5-5") return [2, 10, 0.1, 2.5];
  if (model === "claude-haiku-5-5") return promptTokens > 100_000 ? [0.5, 2.5, 0.05, 0.625] : [0.1, 0.5, 0.01, 0.125];
  throw new Error(`no price for ${model}`);
}

interface CallRecord {
  call: string;
  seq: number;
  model: string;
  role?: string;
  phase?: string;
  /** Messages in the request (a scribe turn that restarts from a snapshot has 1 user message). */
  messages: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thinking: number | null;
  costUsd: number;
  ms: number;
}

let currentCall = "";
let phase = "live";
let seq = 0;
let runCost = 0;
const untagged: CallRecord[] = [];
const all: CallRecord[] = [];

function stop(code: number, why: string): never {
  writeFileSync(join(OUT, "STOPPED"), `${new Date().toISOString()} ${why}\n`);
  console.error(`STOPPED: ${why}`);
  process.exit(code);
}

const LIMIT = /usage limit|specified API usage|billing|credit balance|spend limit|insufficient.*credit/i;

function checkError(err: unknown) {
  const msg = err instanceof Error ? `${err.message} ${JSON.stringify((err as { responseBody?: unknown }).responseBody ?? "")}` : String(err);
  if (LIMIT.test(msg)) stop(3, `usage-limit or billing error: ${msg.slice(0, 300)}`);
}

function record(model: string, messages: number, raw: Record<string, unknown> | undefined, ms: number) {
  const n = (k: string) => Number((raw?.[k] as number | undefined) ?? 0);
  const input = n("input_tokens");
  const cacheRead = n("cache_read_input_tokens");
  const cacheWrite = n("cache_creation_input_tokens");
  const output = n("output_tokens");
  const details = raw?.output_tokens_details as { thinking_tokens?: number } | undefined;
  const p = price(model, input + cacheRead + cacheWrite);
  const costUsd = (input * p[0] + output * p[1] + cacheRead * p[2] + cacheWrite * p[3]) / 1e6;
  const r: CallRecord = { call: currentCall, seq: seq++, model, messages, input, output, cacheRead, cacheWrite, thinking: details?.thinking_tokens ?? null, costUsd, ms: Math.round(ms) };
  untagged.push(r);
  all.push(r);
  runCost += costUsd;
  if (runCost > BUDGET) {
    appendFileSync(join(OUT, "calls.jsonl"), JSON.stringify(r) + "\n");
    stop(4, `run cost $${runCost.toFixed(4)} passed the budget $${BUDGET}`);
  }
}

/** Every model call goes through here: its usage is recorded straight from the API's usage block. */
function logged(ref: ModelRef): LanguageModel {
  if (ref.provider !== "anthropic") throw new Error(`unexpected model ${ref.spec}`);
  return wrapLanguageModel({
    model: anthropic(ref.id),
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate, params }) => {
        const t0 = performance.now();
        try {
          const res = await doGenerate();
          record(ref.id, params.prompt.filter((m) => m.role !== "system").length, res.usage.raw as Record<string, unknown> | undefined, performance.now() - t0);
          return res;
        } catch (e) {
          checkError(e);
          throw e;
        }
      },
      wrapStream: async ({ doStream, params }) => {
        const t0 = performance.now();
        let res;
        try {
          res = await doStream();
        } catch (e) {
          checkError(e);
          throw e;
        }
        const messages = params.prompt.filter((m) => m.role !== "system").length;
        const stream = res.stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              if (part.type === "error") checkError(part.error);
              if (part.type === "finish") record(ref.id, messages, part.usage.raw as Record<string, unknown> | undefined, performance.now() - t0);
              controller.enqueue(part);
            },
          }),
        );
        return { ...res, stream };
      },
    },
  });
}

/** Tags the calls made since the last charge with the role the session books them under. */
function tagCharges(s: MeetingSession) {
  const orig = (s as unknown as { charge: (role: string, u: unknown) => void }).charge.bind(s);
  (s as unknown as { charge: (role: string, u: unknown) => void }).charge = (role, u) => {
    for (const r of untagged.splice(0)) {
      r.role = role === "review" ? "final-correction" : role;
      r.phase = phase;
      appendFileSync(join(OUT, "calls.jsonl"), JSON.stringify(r) + "\n");
    }
    orig(role, u);
  };
}

// ---------- the replay ----------

interface Line {
  t: number;
  end: number;
  arrive: number;
  speaker: string;
  text: string;
}

const DRY_AGENT: AgentRuntime = {
  config: { model: "dry" },
  step: async () => ({ applied: 0, errors: [], note: "", usage: emptyUsage() }),
};

async function replay(call: string) {
  currentCall = call;
  phase = "live";
  const lines: Line[] = readFileSync(join(LINES, `${call}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const meta = JSON.parse(readFileSync(join(LINES, `${call}.meta.json`), "utf8")) as { call_sec: number };
  const setup = agentSetup(process.env);
  const agent = DRY !== null ? DRY_AGENT : setup.make();
  if (!agent) throw new Error(`no doc agent: ${setup.note}`);
  const schedule = liveSchedule(process.env);
  const policy = { ...DEFAULT_SCHEDULE, ...schedule };
  // The session's batching rule (batchDueAt) on the simulated clock, in seconds.
  const sec = { debounceMs: policy.debounceMs / 1000, batchPauseMs: (policy.batchPauseMs ?? 0) / 1000, batchMinMs: (policy.batchMinMs ?? 0) / 1000 };
  const dir = join(OUT, call);
  mkdirSync(dir, { recursive: true });
  const s = new MeetingSession({ id: "live", outDir: dir, title: call, agent, reviewOnFinish: false, manual: true, schedule });
  s.on("error", () => {});
  tagCharges(s);

  const arriveOf = new Map<number, Line>();
  const docLag: number[] = [];
  const speechLag: number[] = [];
  const turns: { start: number; sec: number; lines: number; changes: number; firstArrive: number }[] = [];
  let clock = 0;
  let editorFree = 0;
  let i = 0;
  const n = lines.length;
  // The call is over once the last word is said and the last line is in. The service then runs
  // finish(), which takes what is pending at once instead of waiting out the batch.
  const endAt = Math.max(meta.call_sec, lines.at(-1)?.arrive ?? 0);
  let lastLine = 0;
  const take = () => {
    while (i < n && lines[i]!.arrive <= clock) {
      const l = lines[i++]!;
      s.setClock(clock);
      const u = s.addUtterance({ speaker: l.speaker, text: l.text, t: l.t });
      arriveOf.set(u.idx, l);
      lastLine = l.arrive;
    }
  };
  const t0 = performance.now();
  while (i < n || s.pendingCount() > 0) {
    // The batch opens at its first line, or when the last turn ended with lines already pending.
    if (s.pendingCount() === 0) clock = Math.max(clock, lines[i]!.arrive);
    take();
    const opened = clock;
    for (;;) {
      let due = batchDueAt(sec, opened, lastLine);
      if (due > endAt) due = Math.max(endAt, clock);
      if (i < n && lines[i]!.arrive <= due) {
        clock = lines[i]!.arrive;
        take();
        continue;
      }
      clock = Math.max(clock, due);
      break;
    }
    s.setClock(clock);
    const start = clock;
    const w0 = performance.now();
    const ev0 = s.events.length;
    const pendingFrom = s.transcript.slice(s.transcript.length - s.pendingCount());
    const firstArrive = pendingFrom.length ? arriveOf.get(pendingFrom[0]!.idx)!.arrive : clock;
    const done = await s.runTurn();
    const took = DRY !== null ? DRY : (performance.now() - w0) / 1000;
    clock += took;
    s.setClock(clock);
    turns.push({ start, sec: took, lines: done.length, changes: s.events.length - ev0, firstArrive });
    for (const u of done) {
      const l = arriveOf.get(u.idx)!;
      docLag.push(clock - l.arrive);
      speechLag.push(clock - l.end);
    }
    if (DRY !== null) continue;
    await s.maybeConsolidate();
    const since = s.editorPendingSince();
    if (s.editorDirty && since !== null) {
      const nextLine = i < n ? lines[i]!.arrive : Infinity;
      const ready = Math.max(editorFree, clock + policy.editorDebounceMs / 1000);
      const quietSoon = nextLine >= ready;
      const waitedLong = clock - since >= policy.editorMaxWaitMs / 1000;
      if (quietSoon || waitedLong) {
        const st = quietSoon ? ready : Math.max(editorFree, clock);
        const e0 = performance.now();
        await s.runEditor();
        editorFree = st + (performance.now() - e0) / 1000;
      }
    }
  }
  const liveEnd = clock;
  let endSec = 0;
  let correctionSec = 0;
  const liveDoc = s.markdown();
  let finalDoc = liveDoc;
  let state = s.state;
  if (DRY === null) {
    // End of call: what is left, the editor; then the correction against the final transcript.
    phase = "end";
    const e0 = performance.now();
    await s.finish();
    endSec = (performance.now() - e0) / 1000;
  }
  if (DRY === null && SKIP_FINAL) {
    // Nothing was transcribed again, so the final transcript is the live one: the live record stands.
    finalDoc = s.markdown();
    state = s.state;
    writeFileSync(join(dir, "log.json"), JSON.stringify({ live: s.log, final: [] }, null, 1));
  } else if (DRY === null) {
    const live = { events: s.events.map((e) => ({ ...e })), transcript: s.transcript.slice() };
    const finalAgent = setup.make()!;
    const f = new MeetingSession({ id: "final", outDir: dir, title: call, agent: finalAgent, manual: true, reviewOnFinish: false });
    f.on("error", () => {});
    tagCharges(f);
    f.loadRecorded(live.events, live.transcript);
    f.setClock(live.transcript.at(-1)?.t ?? 0);
    const final: Utterance[] = live.transcript.map((u) => ({ ...u }));
    const c0 = performance.now();
    await f.correctFromFinal(final);
    correctionSec = (performance.now() - c0) / 1000;
    finalDoc = f.markdown();
    state = f.state;
    f.persistAll();
    writeFileSync(join(dir, "log.json"), JSON.stringify({ live: s.log, final: f.log }, null, 1));
    f.dispose();
  }
  writeFileSync(join(dir, "design-doc.live.md"), liveDoc);
  writeFileSync(join(dir, "design-doc.md"), finalDoc);
  writeFileSync(join(dir, "state.json"), JSON.stringify(state, null, 1));
  const q = (xs: number[], p: number) => {
    const v = percentile(xs, p);
    return v === null ? null : Math.round(v * 100) / 100;
  };
  const summary = {
    call,
    batchSeconds: BATCH,
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(LIVE_|FINAL_CORRECTION|SCRIBE_|EFFORT|MODEL|REVIEW_|EDITOR_|FAST_THINKING)/.test(k))),
    callSec: meta.call_sec,
    lines: n,
    scribeTurns: turns.length,
    turnsPerMin: Math.round((turns.length / (meta.call_sec / 60)) * 100) / 100,
    meanLinesPerTurn: Math.round((n / turns.length) * 100) / 100,
    meanTurnSec: Math.round((turns.reduce((a, x) => a + x.sec, 0) / turns.length) * 100) / 100,
    docLag: { p50: q(docLag, 50), p90: q(docLag, 90), max: q(docLag, 100) },
    // The longest stretch of the call with no scribe turn ending, from the first line to the end.
    // How long the doc went without an update while something said was waiting for one: for each
    // turn, from the previous turn's end (or its first line's arrival, if later) to its own end.
    maxUpdateGapSec: Math.round(Math.max(0, ...turns.map((t, k) => t.start + t.sec - Math.max(k ? turns[k - 1]!.start + turns[k - 1]!.sec : 0, t.firstArrive))) * 10) / 10,
    endAt: Math.round(endAt * 10) / 10,
    liveEnd: Math.round(liveEnd * 10) / 10,
    endPhaseSec: Math.round(endSec * 10) / 10,
    correctionSec: Math.round(correctionSec * 10) / 10,
    // From the end of the call (the last word) to the finished doc: the last turn, finish() and the correction.
    toFinishedDocSec: Math.round((Math.max(liveEnd, endAt) + endSec + correctionSec - meta.call_sec) * 10) / 10,
    finalCorrection: SKIP_FINAL ? "skipped" : "ran",
    speechEndToDoc: { p50: q(speechLag, 50), p90: q(speechLag, 90) },
    docLagSamples: docLag.map((x) => Math.round(x * 100) / 100),
    speechLagSamples: speechLag.map((x) => Math.round(x * 100) / 100),
    agentErrors: s.log.filter((l) => l.kind === "error").map((l) => `${l.ts} ${l.message}`),
    wallSec: Math.round((performance.now() - t0) / 1000),
    costUsd: Math.round(all.filter((r) => r.call === call).reduce((a, r) => a + r.costUsd, 0) * 1e5) / 1e5,
    turns,
  };
  writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 1));
  console.log(`${call}: ${turns.length} turns (${summary.turnsPerMin}/min), doc lag p50 ${summary.docLag.p50}s p90 ${summary.docLag.p90}s, $${summary.costUsd.toFixed(4)}, run so far $${runCost.toFixed(4)}`);
  s.dispose();
}

setModelFactory(logged);
for (const c of CALLS) await replay(c);
if (untagged.length) for (const r of untagged.splice(0)) appendFileSync(join(OUT, "calls.jsonl"), JSON.stringify({ ...r, role: "untagged" }) + "\n");
console.log(`run total $${runCost.toFixed(4)} over ${all.length} calls`);
