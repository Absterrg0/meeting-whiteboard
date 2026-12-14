/**
 * Grounding check: an agent operation must quote something that was actually said.
 * This is a cheap, deterministic guard against the model inventing content.
 */
import type { Utterance } from "./types.js";
import { parseTs } from "./types.js";

/**
 * Letters, marks and digits of any script are kept: a Hindi quote is compared word by word like
 * an English one (Devanagari vowel signs are marks, so dropping them would break every word).
 */
export function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\p{L}\p{M}\p{N}'%$.\s]/gu, " ")
    .replace(/\.(?!\d)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(s: string): string[] {
  return normalize(s)
    .split(" ")
    .filter((t) => t.length > 0);
}

/** Fraction of quote tokens found in the utterance (multiset-aware). */
export function tokenCoverage(quote: string, text: string): number {
  const q = tokens(quote);
  if (q.length === 0) return 0;
  const bag = new Map<string, number>();
  for (const t of tokens(text)) bag.set(t, (bag.get(t) ?? 0) + 1);
  let hit = 0;
  for (const t of q) {
    const n = bag.get(t) ?? 0;
    if (n > 0) {
      hit++;
      bag.set(t, n - 1);
    }
  }
  return hit / q.length;
}

export function quoteMatches(quote: string, text: string): boolean {
  const nq = normalize(quote);
  const nt = normalize(text);
  if (nq.length === 0) return false;
  if (nt.includes(nq)) return true;
  // Tolerate small paraphrase / punctuation / elision differences.
  return tokenCoverage(quote, text) >= 0.8;
}

export interface GroundingResult {
  ok: boolean;
  utterance?: Utterance;
  error?: string;
}

/**
 * Find the utterance the agent is pointing at: the closest utterance within +/-90s of the
 * cited time whose text contains the quote. Quotes under three words must match verbatim
 * near the cited time, and a quote is accepted elsewhere in the transcript only if it is
 * an exact match of 5+ words.
 */
export function ground(ts: string, quote: string, transcript: Utterance[]): GroundingResult {
  const t = parseTs(ts);
  const n = tokens(quote).length;
  if (n < 3) {
    // Short quotes ("Agreed.", "Fine, five days") must match exactly, near the cited time:
    // two words verbatim, or a one-word line in full.
    const nq = normalize(quote);
    const hit = Number.isNaN(t)
      ? undefined
      : transcript.find(
          (u) =>
            Math.abs(u.t - t) <= 90 &&
            (n >= 2
              ? normalize(u.text).includes(nq)
              : // one word: the whole line, or the word that opens it ("Agreed. The secrets...")
                normalize(u.text) === nq || normalize(u.text).split(" ")[0] === nq),
        );
    if (hit) return { ok: true, utterance: hit };
    return { ok: false, error: `quote "${quote}" is too short to verify; quote at least three words of what was said.` };
  }
  // Prefer utterances near the cited time (models sometimes cite a neighbour).
  if (!Number.isNaN(t)) {
    const near = transcript
      .filter((u) => Math.abs(u.t - t) <= 90)
      .sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t));
    for (const u of near) if (quoteMatches(quote, u.text)) return { ok: true, utterance: u };
  }
  // A wrong timestamp is tolerated only for an exact, distinctive quote (5+ words).
  if (tokens(quote).length >= 5) {
    const nq = normalize(quote);
    const hit = transcript.find((u) => normalize(u.text).includes(nq));
    if (hit) return { ok: true, utterance: hit };
  }
  return {
    ok: false,
    error: `quote "${quote}" was not found in what was said near ${ts}. Cite the right timestamp and quote the speaker's actual words.`,
  };
}
