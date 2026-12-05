/**
 * The team vocabulary: canonical spellings of names and products, and how speech recognition
 * tends to mishear them. One source for both sides:
 *
 *   - the ASR worker passes the terms to Whisper as hotwords (asr/meeting_asr/vocab.py);
 *   - the scribe, the editor and the summary get them as canonical spellings (vocabularyBlock).
 *
 * Sources, in order: the env var VOCAB, then the file (ASR_VOCAB_FILE, default
 * config/vocabulary.txt). Format of both, one entry per line in the file, or separated by commas
 * or semicolons in VOCAB:
 *
 *     OpenClaw = open-claw | open claw | open clause
 *     T3 Code
 *
 * The left side is the canonical term; the right side, optional, lists misheard forms. Lines
 * starting with "#" are comments and "prompt:" lines are Whisper's initial prompt (ASR only).
 */
import { existsSync, readFileSync } from "node:fs";
import { vocabularyBlock } from "./prompt.js";

export interface VocabEntry {
  term: string;
  heard: string[];
}

function entry(raw: string): VocabEntry | null {
  const line = raw.trim();
  if (!line || line.startsWith("#") || /^prompt:/i.test(line)) return null;
  const eq = line.indexOf("=");
  const term = (eq >= 0 ? line.slice(0, eq) : line).trim();
  if (!term) return null;
  const heard = eq >= 0 ? line.slice(eq + 1).split("|").map((h) => h.trim()).filter(Boolean) : [];
  return { term, heard };
}

/** Merges entries by term (case-insensitive); the first spelling of a term wins, misheard forms add up. */
function merge(lists: VocabEntry[][]): VocabEntry[] {
  const out: VocabEntry[] = [];
  const byKey = new Map<string, VocabEntry>();
  for (const list of lists) {
    for (const e of list) {
      const key = e.term.toLowerCase();
      const have = byKey.get(key);
      if (!have) {
        const copy = { term: e.term, heard: [...new Set(e.heard)] };
        byKey.set(key, copy);
        out.push(copy);
      } else {
        for (const h of e.heard) if (!have.heard.some((x) => x.toLowerCase() === h.toLowerCase())) have.heard.push(h);
      }
    }
  }
  return out;
}

export function parseVocabularyFile(text: string): VocabEntry[] {
  return merge([text.split("\n").map(entry).filter((e): e is VocabEntry => !!e)]);
}

/** VOCAB: entries separated by commas, semicolons or newlines. */
export function parseVocabularyEnv(text: string | undefined): VocabEntry[] {
  if (!text?.trim()) return [];
  return merge([text.split(/[,;\n]/).map(entry).filter((e): e is VocabEntry => !!e)]);
}

export function loadVocabulary(env: NodeJS.ProcessEnv = process.env, defaultFile = "config/vocabulary.txt"): VocabEntry[] {
  const file = env.ASR_VOCAB_FILE?.trim() || defaultFile;
  const fromFile = file && existsSync(file) ? parseVocabularyFile(readFileSync(file, "utf8")) : [];
  return merge([parseVocabularyEnv(env.VOCAB), fromFile]);
}

/** The prompt block for the scribe, editor and summary ("" when the vocabulary is empty). */
export function vocabularyPrompt(entries: VocabEntry[]): string {
  return vocabularyBlock(entries);
}
