/**
 * What the meeting service builds from its environment for the model side: the doc agent (the
 * live whiteboard), whether meetings get it by default, and the end-of-meeting summarizer.
 */
import { resolve } from "node:path";
import { configFromEnv, MeetingAgent } from "../agent/index.js";
import { hasKey, parseModel } from "../agent/llm.js";
import { Summarizer, summaryConfigFromEnv } from "../agent/summary.js";
import { loadVocabulary, vocabularyPrompt } from "../agent/vocab.js";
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
  vocabTerms: number;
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
export function agentSetup(env: NodeJS.ProcessEnv = process.env): AgentSetup {
  const entries = loadVocabulary(env, resolve("config/vocabulary.txt"));
  const vocabulary = vocabularyPrompt(entries);
  // .env.example's placeholder ("sk-ant-...") is not a key.
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) if (env[k]?.endsWith("...")) delete env[k];
  const sc = summaryConfigFromEnv(vocabulary);
  const summarizer = env.SUMMARY_MODEL === "off" || !hasKey(parseModel(sc.model)) ? null : new Summarizer(sc);
  const base = { defaultDoc: defaultDocMode(env.VOICE_DOC), summarizer, vocabTerms: entries.length };
  const config = configFromEnv({ vocabulary });
  const missing = [config.model, config.editorModel, config.reviewModel].map((m) => parseModel(m)).filter((m) => !hasKey(m));
  if (missing.length) return { ...base, make: () => null, note: `no API key for ${[...new Set(missing.map((m) => m.provider))].join(", ")} (set ANTHROPIC_API_KEY or choose MODEL)` };
  return { ...base, make: () => new MeetingAgent(configFromEnv({ vocabulary })), note: null };
}
