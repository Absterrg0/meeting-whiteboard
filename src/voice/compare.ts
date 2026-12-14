/**
 * How much two transcripts of the same call differ, in words: the live lines against the lines
 * of the pass after the call. It answers whether transcribing the whole call again changes
 * enough to be worth the wait (FINAL_ASR). scripts/voice-replay.ts prints it.
 */
import { normalize } from "../core/grounding.js";

export interface TranscriptChange {
  /** Words in the first transcript (the live one). */
  words: number;
  /** Words in the second. */
  otherWords: number;
  /** Words inserted, deleted or replaced to get from one to the other, summed over the speakers. */
  changed: number;
  /** changed / the larger word count; 0 when both are empty. */
  rate: number;
}

function editDistance(a: string[], b: string[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * Word-level edit distance, speaker by speaker, ignoring case and punctuation. Each speaker's
 * lines are joined in time order first, so a line split at a different place is not a change.
 */
export function transcriptChange(a: { speaker: string; text: string }[], b: { speaker: string; text: string }[]): TranscriptChange {
  const words = (lines: { speaker: string; text: string }[]) => {
    const by = new Map<string, string[]>();
    for (const l of lines) by.set(l.speaker, [...(by.get(l.speaker) ?? []), ...normalize(l.text).split(" ").filter(Boolean)]);
    return by;
  };
  const wa = words(a);
  const wb = words(b);
  let changed = 0;
  for (const speaker of new Set([...wa.keys(), ...wb.keys()])) changed += editDistance(wa.get(speaker) ?? [], wb.get(speaker) ?? []);
  const count = (m: Map<string, string[]>) => [...m.values()].reduce((n, w) => n + w.length, 0);
  const [na, nb] = [count(wa), count(wb)];
  return { words: na, otherWords: nb, changed, rate: Math.max(na, nb) ? changed / Math.max(na, nb) : 0 };
}
