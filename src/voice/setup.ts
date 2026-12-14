/**
 * What the meeting service builds from its environment for the model side: the doc agent (the
 * live whiteboard), whether meetings get it by default, and the end-of-meeting summarizer.
 */
import { resolve } from "node:path";
import { configFromEnv, MeetingAgent } from "../agent/index.js";
import { hasKey, parseModel } from "../agent/llm.js";
import { Summarizer, summarizeWithRetry, summaryConfigFromEnv, summaryFallbackModel, type Summarize } from "../agent/summary.js";
import { loadVocabulary, vocabularyPrompt } from "../agent/vocab.js";
import type { SchedulePolicy } from "../session.js";
import type { DocMode } from "./types.js";

export interface AgentSetup {
  /** A fresh doc agent, or null when its models have no key. */
  make: () => MeetingAgent | null;
  /** Why there is no doc agent, or null when there is one. */
  note: string | null;
  /** What a meeting gets when its start request does not say (VOICE_DOC). */
  defaultDoc: DocMode;
  /** The notes after the call; null without a key for SUMMARY_MODEL, or with SUMMARY_MODEL=off. */
  summarizer: Summarizer | null;
  /** The model that writes the notes when SUMMARY_MODEL keeps failing; null = none. */
  summaryFallback: string | null;
  /** The notes call with retries and the fallback model; null when there is no summarizer. */
  summarize: Summarize | null;
  vocabTerms: number;
}

/**
 * When the live doc's model calls run (only meetings with the live doc make any):
 *  - LIVE_BATCH_SECONDS: how long the scribe waits after a line before its turn, so that the
 *    lines said meanwhile go in the same turn. Default 0.6. 20 gives about three turns a minute
 *    at most instead of one per line.
 *  - LIVE_CONSOLIDATE_SECONDS: how often a pass re-reads the recent meeting. Default 600; 0 = never.
 *  - LIVE_BATCH_PAUSE_SECONDS: close a batch early once no line has arrived for this long (a
 *    natural break), but not before LIVE_BATCH_MIN_SECONDS (default 0). Unset or 0 = off.
 * A value that is not a number of seconds from 0 up is ignored.
 */
export function liveSchedule(env: NodeJS.ProcessEnv = process.env): Partial<SchedulePolicy> {
  const seconds = (name: string): number | null => {
    const raw = env[name]?.trim();
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const out: Partial<SchedulePolicy> = {};
  const batch = seconds("LIVE_BATCH_SECONDS");
  if (batch !== null) out.debounceMs = Math.round(batch * 1000);
  const consolidate = seconds("LIVE_CONSOLIDATE_SECONDS");
  if (consolidate !== null) out.consolidateEverySec = consolidate;
  const pause = seconds("LIVE_BATCH_PAUSE_SECONDS");
  if (pause) out.batchPauseMs = Math.round(pause * 1000);
  const min = seconds("LIVE_BATCH_MIN_SECONDS");
  if (pause && min !== null) out.batchMinMs = Math.round(min * 1000);
  return out;
}

/** VOICE_DOC: "live" (or the older "on") gives every meeting the live doc; anything else, only meetings that ask. */
export function defaultDocMode(v: string | undefined): DocMode {
  const s = v?.trim().toLowerCase();
  return s === "live" || s === "on" ? "live" : "off";
}

/**
 * The summarizer is built whenever its model has a key, whatever VOICE_DOC says: the notes after
 * the call do not depend on the live doc. The doc agent and the summarizer both get the team
 * vocabulary (VOCAB and ASR_VOCAB_FILE) as canonical spellings.
 */
export function agentSetup(env: NodeJS.ProcessEnv = process.env, log: (message: string) => void = () => {}): AgentSetup {
  const entries = loadVocabulary(env, resolve("config/vocabulary.txt"));
  const vocabulary = vocabularyPrompt(entries);
  // .env.example's placeholder ("sk-ant-...") is not a key.
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) if (env[k]?.endsWith("...")) delete env[k];
  const sc = summaryConfigFromEnv(env);
  const summarizer = env.SUMMARY_MODEL === "off" || !hasKey(parseModel(sc.model)) ? null : new Summarizer(sc);
  const fallbackModel = summarizer ? summaryFallbackModel(sc.model, env.SUMMARY_FALLBACK_MODEL) : null;
  const summaryFallback = fallbackModel && hasKey(parseModel(fallbackModel)) ? fallbackModel : null;
  const fallback = summaryFallback ? new Summarizer({ ...sc, model: summaryFallback }) : null;
  const summarize = summarizer ? summarizeWithRetry((i) => summarizer.run(i), fallback ? (i) => fallback.run(i) : null, { attempts: 3, backoffMs: [3000, 15_000], log }) : null;
  const base = { defaultDoc: defaultDocMode(env.VOICE_DOC), summarizer, summaryFallback, summarize, vocabTerms: entries.length };
  const config = configFromEnv({ vocabulary });
  const missing = [config.model, config.editorModel, config.reviewModel].map((m) => parseModel(m)).filter((m) => !hasKey(m));
  if (missing.length) return { ...base, make: () => null, note: `no API key for ${[...new Set(missing.map((m) => m.provider))].join(", ")} (set ANTHROPIC_API_KEY or choose MODEL)` };
  return { ...base, make: () => new MeetingAgent(configFromEnv({ vocabulary })), note: null };
}
