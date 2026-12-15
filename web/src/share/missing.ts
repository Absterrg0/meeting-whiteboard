import type { PublicMeta } from "../../../src/voice/publicTypes.js";

/** "Transcript incomplete: about 130 min of speech between 0:33 and 2:18 was not transcribed". */
export function missingText(m: NonNullable<PublicMeta["missing"]>): string {
  const clock = (s: number) => `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;
  const amount = m.speechSec < 90 ? `${m.speechSec} s` : `about ${Math.round(m.speechSec / 60)} min`;
  return `Transcript incomplete: ${amount} of speech between ${clock(m.fromSec)} and ${clock(m.toSec)} was not transcribed`;
}
