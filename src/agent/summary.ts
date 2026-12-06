/**
 * The end-of-meeting summary (Granola-style): one model call after the final pass, from the final
 * transcript and the final doc state. Plain English whatever language the call was in.
 *
 * The model returns a structured summary; code then checks it against the transcript: an action
 * item's owner must be someone who spoke or who was named, and its due date must have been said,
 * or the field is cleared. The markdown (summary.md) is rendered from the checked structure.
 */
import { generateText, Output, type LanguageModel } from "ai";
import { z } from "zod";
import { toMarkdown } from "../core/render.js";
import type { DocState, Utterance } from "../core/types.js";
import { addUsage, emptyUsage, languageModel, parseModel, providerOptions, type Effort, type Usage } from "./llm.js";

export const SummarySchema = z.object({
  tldr: z.string().describe("2 to 3 sentences: what the meeting was about and what came out of it."),
  topics: z
    .array(
      z.object({
        heading: z.string().describe("A short topic heading, 1 to 5 words."),
        points: z.array(z.string()).describe("Key points under this topic, one short sentence each."),
      }),
    )
    .describe("Key points grouped under short topic headings, in the order they came up."),
  decisions: z.array(z.string()).describe("What was decided, one sentence each. Empty if nothing was decided."),
  actionItems: z
    .array(
      z.object({
        task: z.string(),
        owner: z.string().nullable().describe("Who committed to it, exactly as named in the transcript; null if nobody did."),
        due: z.string().nullable().describe("The due date or day exactly as said; null if none was said."),
      }),
    )
    .describe("Things someone committed to do."),
  openQuestions: z.array(z.string()).describe("Questions left open."),
  nextSteps: z.array(z.string()).describe("What happens next, if anything was said about it."),
});
export type MeetingSummary = z.infer<typeof SummarySchema>;

export const SUMMARY_PROMPT = `You write the summary of a team call for people who were not in it. You get the call's transcript (from speech recognition, possibly in Hindi, English or both mixed) and the design notes that were taken during the call.

Write in plain, clear English, even when the call was in Hindi or mixed; translate what was said. Be concrete: name the systems, products, numbers and people that were mentioned. Use the notes for structure and correct names, and the transcript for what was actually said.

Rules:
- Ground everything in the transcript. Do not add anything that was not said or clearly implied.
- An action item needs someone who committed to it. Give the owner only if the transcript says who; never guess. Give a due date only if one was said, as it was said; otherwise null.
- A description of how something works today is a key point, not a decision. A decision is a choice the people in the call made or agreed to.
- TL;DR: 2 to 3 sentences.
- Topics: short headings (1 to 5 words), 1 to 5 points each, one sentence per point. Usually 1 to 6 topics.
- Leave a list empty when the call had none of it. Never write filler such as "No decisions were made".
- No preamble, no meeting narration ("The speaker said..."), no praise.`;

export interface SummaryConfig {
  model: string;
  effort: Effort;
  /** Team vocabulary block (canonical spellings); "" for none. */
  vocabulary?: string;
}

export interface SummaryInput {
  title: string;
  transcript: Pick<Utterance, "t" | "ts" | "speaker" | "text">[];
  state: DocState | null;
  signal?: AbortSignal;
}

export interface SummaryResult {
  summary: MeetingSummary;
  markdown: string;
  usage: Usage;
  model: string;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * Clears what the transcript does not support: an owner nobody named (neither a speaker nor a
 * name said in the call), a due date nobody said. Empty strings become null.
 */
export function groundSummary(s: MeetingSummary, transcript: SummaryInput["transcript"]): MeetingSummary {
  const said = ` ${norm(transcript.map((u) => u.text).join(" "))} `;
  const speakers = new Set(transcript.map((u) => norm(u.speaker)));
  const named = (owner: string) => {
    const o = norm(owner);
    if (!o) return false;
    if (speakers.has(o)) return true;
    // "Parv" for speaker "Parv Sharma", or a name said in the call.
    if ([...speakers].some((sp) => sp.split(" ").includes(o) || o.split(" ").includes(sp))) return true;
    return said.includes(` ${o} `);
  };
  const dueSaid = (due: string) => {
    const d = norm(due);
    return !!d && said.includes(` ${d} `);
  };
  const clean = (xs: string[]) => xs.map((x) => x.trim()).filter(Boolean);
  return {
    tldr: s.tldr.trim(),
    topics: s.topics.map((t) => ({ heading: t.heading.trim(), points: clean(t.points) })).filter((t) => t.heading && t.points.length),
    decisions: clean(s.decisions),
    actionItems: s.actionItems
      .filter((a) => a.task.trim())
      .map((a) => ({
        task: a.task.trim(),
        owner: a.owner && named(a.owner) ? a.owner.trim() : null,
        due: a.due && dueSaid(a.due) ? a.due.trim() : null,
      })),
    openQuestions: clean(s.openQuestions),
    nextSteps: clean(s.nextSteps),
  };
}

export function summaryMarkdown(title: string, s: MeetingSummary): string {
  const out: string[] = [`# ${title}`, "", "## TL;DR", "", s.tldr, ""];
  if (s.topics.length) {
    out.push("## Key points", "");
    for (const t of s.topics) out.push(`### ${t.heading}`, "", ...t.points.map((p) => `- ${p}`), "");
  }
  if (s.decisions.length) out.push("## Decisions", "", ...s.decisions.map((d) => `- ${d}`), "");
  if (s.actionItems.length) {
    out.push("## Action items", "");
    for (const a of s.actionItems) {
      const who = a.owner ? `**${a.owner}**: ` : "";
      out.push(`- [ ] ${who}${a.task}${a.due ? ` (due ${a.due})` : ""}`);
    }
    out.push("");
  }
  if (s.openQuestions.length) out.push("## Open questions", "", ...s.openQuestions.map((q) => `- ${q}`), "");
  if (s.nextSteps.length) out.push("## Next steps", "", ...s.nextSteps.map((n) => `- ${n}`), "");
  return out.join("\n");
}

/** The notes as the summary model sees them: the rendered doc without the diagram source and the changelog. */
function notesFor(state: DocState | null): string {
  if (!state) return "(no notes)";
  return toMarkdown(state)
    .replace(/```mermaid[\s\S]*?```\n*/g, "")
    .trim();
}

/** The system prompt and the user message of the summary call. */
export function summaryRequest(config: SummaryConfig, input: SummaryInput): { system: string; prompt: string } {
  const transcript = input.transcript.map((u) => `[${u.ts}] ${u.speaker}: ${u.text}`).join("\n");
  return {
    system: config.vocabulary ? `${SUMMARY_PROMPT}\n\n${config.vocabulary}` : SUMMARY_PROMPT,
    prompt: [`<title>${input.title}</title>`, "", "<notes>", notesFor(input.state), "</notes>", "", "<transcript>", transcript, "</transcript>"].join("\n"),
  };
}

export class Summarizer {
  /** `model` replaces the provider's model (tests pass a mock). */
  constructor(
    public config: SummaryConfig,
    private model?: LanguageModel,
  ) {}

  async run(input: SummaryInput): Promise<SummaryResult> {
    const ref = parseModel(this.config.model);
    const usage = emptyUsage();
    const req = summaryRequest(this.config, input);
    const res = await generateText({
      model: this.model ?? languageModel(ref),
      instructions: { role: "system", content: req.system },
      prompt: req.prompt,
      output: Output.object({ schema: SummarySchema }),
      providerOptions: providerOptions(ref, this.config.effort),
      maxOutputTokens: 8000,
      abortSignal: input.signal,
    });
    addUsage(usage, res.usage, ref);
    const summary = groundSummary(res.output, input.transcript);
    return { summary, markdown: summaryMarkdown(input.title, summary), usage, model: ref.spec };
  }
}

export type Summarize = (input: SummaryInput) => Promise<SummaryResult>;

export interface SummaryRetry {
  /** Tries of the main model before the fallback. */
  attempts: number;
  /** Wait before try 2, try 3, ... (the last value repeats). */
  backoffMs: number[];
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export const DEFAULT_SUMMARY_RETRY: SummaryRetry = { attempts: 3, backoffMs: [3000, 15_000] };

/**
 * The notes call must not be lost to a bad minute at the provider: the main model is tried
 * `attempts` times with a wait in between (on top of the SDK's own retries of a single request),
 * then the fallback model once. Throws the last error only when all of that failed.
 */
export function summarizeWithRetry(main: Summarize, fallback: Summarize | null, retry: SummaryRetry = DEFAULT_SUMMARY_RETRY): Summarize {
  const sleep = retry.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async (input) => {
    let last: unknown;
    for (let i = 0; i < retry.attempts; i++) {
      if (i > 0) await sleep(retry.backoffMs[Math.min(i - 1, retry.backoffMs.length - 1)] ?? 0);
      try {
        return await main(input);
      } catch (e) {
        if (input.signal?.aborted) throw e;
        last = e;
        retry.log?.(`summary attempt ${i + 1} of ${retry.attempts} failed: ${(e as Error).message}`);
      }
    }
    if (!fallback) throw last;
    try {
      return await fallback(input);
    } catch (e) {
      retry.log?.(`summary fallback failed: ${(e as Error).message}`);
      throw new Error(`${(last as Error).message}; fallback: ${(e as Error).message}`);
    }
  };
}

/**
 * SUMMARY_FALLBACK_MODEL, or the small model of the main model's provider, which needs no extra
 * key. Null with SUMMARY_FALLBACK_MODEL=off, or when the fallback would be the main model again.
 */
export function summaryFallbackModel(main: string, env: string | undefined = process.env.SUMMARY_FALLBACK_MODEL): string | null {
  const v = env?.trim();
  if (v === "off") return null;
  const ref = parseModel(main);
  const fallback = parseModel(v || (ref.provider === "anthropic" ? "anthropic/claude-haiku-5-5" : "openai/gpt-6-luna")).spec;
  return fallback === ref.spec ? null : fallback;
}

export function summaryConfigFromEnv(vocabulary = ""): SummaryConfig {
  const e = process.env.SUMMARY_EFFORT;
  return {
    model: process.env.SUMMARY_MODEL?.trim() || "anthropic/claude-sonnet-5-5",
    effort: e === "medium" || e === "high" ? e : "low",
    vocabulary,
  };
}
