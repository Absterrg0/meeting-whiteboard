import { readFileSync } from "node:fs";
import { emptyUsage, type AgentRuntime, type StepInput, type StepResult } from "../src/agent/index.js";
import { groundSummary, summaryContext, summaryMarkdown, type SummaryDraft, type SummaryInput, type SummaryResult } from "../src/agent/summary.js";
import type { AsrApi, ClipRequest, ClipResult, FinalJobView, FinalLine, FinalTrack, UtteranceResult } from "../src/voice/asrClient.js";

/** Mean absolute sample value of 16-bit PCM. */
export function level(pcm: Buffer): number {
  const n = Math.floor(pcm.length / 2);
  let acc = 0;
  for (let i = 0; i < n; i++) acc += Math.abs(pcm.readInt16LE(i * 2));
  return n ? acc / n : 0;
}

/** 20 ms of 16 kHz mono at a constant level: each test speaker has their own level. */
export function frame(lvl: number): Buffer {
  const b = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) b.writeInt16LE(lvl, i * 2);
  return b;
}

/**
 * Stands in for the Python worker. "Transcribes" by measuring the audio: the text says the
 * speaker's level and the speech length, so a test can check that each line came from the
 * right speaker's audio. The final pass reads the stored PCM files by path/offset/bytes, which
 * checks the audio index.
 */
export class FakeAsr implements AsrApi {
  utterances = 0;
  finalTracks: FinalTrack[] = [];
  /** How many transcription jobs were started after a call. */
  finalStarts = 0;
  fail = false;
  /** The final transcription job ends in an error (the worker restarted and lost it). */
  failFinal = false;
  /** What the final pass hears, by loudness (1000, 2000, ...); default "final level <n>". */
  finalText: Record<number, string> = {};
  private jobs = new Map<string, FinalJobView>();
  /** Clip requests (LIVE_CLIP), as sent. */
  clips: ClipRequest[] = [];
  /** What a clip answer says about the free budget. */
  budget: ClipResult["budget"] = { level: 1, stretch: 1 };

  /** A clip: each part's stored utterances read back by path/offset/bytes, "transcribed" by level and length. */
  async clip(req: ClipRequest): Promise<ClipResult> {
    if (this.fail) throw new Error("worker down");
    this.clips.push(req);
    const parts = req.parts.map((p) => {
      const speech = speechOnly(Buffer.concat(p.utterances.map((u) => readFileSync(u.path).subarray(u.offset, u.offset + u.bytes))));
      const text = speech.length ? `level ${Math.round(level(speech) / 100) * 100} for ${(speech.length / 32000).toFixed(1)} s` : "";
      return { speaker: p.speaker, text, language: speech.length ? "en" : null };
    });
    return { parts, backend: "fake", skipped: parts.every((p) => !p.text), budget: this.budget };
  }

  async utterance(pcm: Buffer): Promise<UtteranceResult> {
    if (this.fail) throw new Error("worker down");
    this.utterances++;
    const speech = speechOnly(pcm);
    if (!speech.length) return { text: "", language: null, skipped: true };
    return { text: `level ${Math.round(level(speech) / 100) * 100} for ${(speech.length / 32000).toFixed(1)} s`, language: "en", skipped: false };
  }

  async startFinal(tracks: FinalTrack[]): Promise<string> {
    this.finalTracks = tracks;
    this.finalStarts++;
    const lines: FinalLine[] = [];
    for (const t of tracks) {
      t.utterances.forEach((u, i) => {
        const buf = readFileSync(u.path).subarray(u.offset, u.offset + u.bytes);
        const speech = speechOnly(buf);
        const lvl = Math.round(level(speech) / 100) * 100;
        lines.push({ speaker: t.speaker, utt: i, start: u.start, end: u.start + buf.length / 32000, text: this.finalText[lvl] ?? `final level ${lvl}`, language: "en" });
      });
    }
    const id = `job${this.jobs.size + 1}`;
    if (this.failFinal) this.jobs.set(id, { id, status: "error", progress: 0.4, error: "unknown job (worker restarted)" });
    else this.jobs.set(id, { id, status: "done", progress: 1, lines: lines.sort((a, b) => a.start - b.start) });
    return id;
  }

  async job(id: string): Promise<FinalJobView> {
    return this.jobs.get(id) ?? { id, status: "error", progress: 0, error: "unknown job" };
  }

  async health() {
    return { ok: true, ready: true, model: "fake", queue: { live: 0, final: 0 }, rss_mb: 0, peak_rss_mb: 0 };
  }
}

/** Non-silent samples only (the segmenter fills short pauses with silence). */
function speechOnly(pcm: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const v = pcm.readInt16LE(i);
    if (v !== 0) out.push(v);
  }
  const b = Buffer.alloc(out.length * 2);
  out.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}

/** An agent that records each new line as a fact, through the real reducer. */
export function recordingAgent(): AgentRuntime & { calls: number } {
  const agent = {
    config: { model: "fake-scribe" },
    calls: 0,
    async step(input: StepInput): Promise<StepResult> {
      let applied = 0;
      if (input.mode === "batch") {
        agent.calls++;
        for (const u of input.fresh) {
          const r = input.apply({
            name: "record_item",
            input: { id: `fact-${u.idx}`, kind: "fact", title: `${u.speaker} spoke`, detail: u.text, status: "accepted", ts: u.ts, quote: u.text },
          });
          if (r.ok) applied++;
        }
      }
      return { applied, errors: [], note: "fake", usage: emptyUsage() };
    },
  };
  return agent;
}

/**
 * Stands in for the notes model: a fixed draft whose decision cites the first transcript line and
 * whose action item is owned by `owner` and cites that speaker's last line (or the last line). The
 * draft goes through the real checks (groundSummary), so the result has the shape the service stores.
 */
export function fakeNotes(input: SummaryInput, opts: { model?: string; owner?: string | null; draft?: Partial<SummaryDraft> } = {}): SummaryResult {
  const first = input.transcript[0];
  const owner = opts.owner === undefined ? (input.transcript.at(-1)?.speaker ?? null) : opts.owner;
  const theirs = input.transcript.filter((u) => u.speaker === owner).at(-1) ?? input.transcript.at(-1);
  const cite = (u: SummaryInput["transcript"][number] | undefined) => ({ ts: u?.ts ?? "00:00:00", quote: u?.text ?? "nothing was said" });
  const draft: SummaryDraft = {
    kind: "planning",
    topics: [{ heading: "Release", points: ["4.2 ships on Monday."] }],
    decisions: [{ text: "Ship 4.2 on Monday.", reason: { text: "The login test is flaky.", evidence: cite(first) }, status: "firm", rejected: ["Friday: a break would be fixed on the weekend"], evidence: cite(first) }],
    actionItems: [{ task: "Update the release calendar", owner, due: null, dueSaid: null, evidence: cite(theirs) }],
    declined: [],
    openQuestions: [],
    tldr: "The release moves to Monday.",
    ...opts.draft,
  };
  const summary = groundSummary(draft, input.transcript, summaryContext(input));
  return {
    summary,
    markdown: summaryMarkdown(input.title, summary),
    usage: { ...emptyUsage(), calls: 1, costUsd: 0.02, inputTokens: 3000, outputTokens: 900 },
    model: opts.model ?? "anthropic/claude-sonnet-5-5",
  };
}
