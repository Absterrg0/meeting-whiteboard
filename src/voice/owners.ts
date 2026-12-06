/**
 * Who an action item's owner is, as a Discord user: the notes name an owner the way people said
 * it ("Tamsin"), the meeting knows its speakers by user id. A reader that pings people (Kurama)
 * needs the id, and matching names on its side guesses. The match is made here, where the
 * speakers are known, and only when it is not a guess.
 */
import type { SpeakerInfo } from "./types.js";

export interface KnownSpeaker {
  userId: string;
  /** The display name. */
  name: string;
  /** What their lines are labelled with: the name, made unique when two people share it. */
  label: string;
}

/** The speakers of a meeting as a list, in the order they were first heard. */
export function knownSpeakers(speakers: Record<string, SpeakerInfo>): KnownSpeaker[] {
  const all = Object.entries(speakers).sort((a, b) => a[1].firstSec - b[1].firstSec);
  return all.map(([userId, s]) => {
    const clash = all.some(([id, o]) => id !== userId && o.name === s.name);
    return { userId, name: s.name, label: clash ? `${s.name} (${userId.slice(-4)})` : s.name };
  });
}

const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const words = (s: string) => norm(s).split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

/**
 * The user id of the speaker an owner name means, or null. In order: the label or the display
 * name exactly; then one word of the display name ("Tamsin" for "Tamsin Hale"), or the display
 * name as one word of the owner ("Tamsin Hale" for "Tamsin"). Each step answers only when
 * exactly one speaker matches: two people called Sam give null, not the first Sam.
 */
export function ownerIdFor(owner: string | null | undefined, speakers: KnownSpeaker[]): string | null {
  const o = norm(owner ?? "");
  if (!o) return null;
  const only = (hits: KnownSpeaker[]) => (hits.length === 1 ? hits[0]!.userId : null);
  const byLabel = speakers.filter((s) => norm(s.label) === o);
  if (byLabel.length) return only(byLabel);
  const byName = speakers.filter((s) => norm(s.name) === o);
  if (byName.length) return only(byName);
  const ow = words(o);
  const byWord = speakers.filter((s) => {
    const nw = words(s.name);
    return (ow.length === 1 && nw.includes(ow[0]!)) || (nw.length === 1 && ow.includes(nw[0]!));
  });
  return only(byWord);
}

/** The action items with `ownerId` set: the speaker's user id, or null when the owner is not one speaker of this meeting. */
export function withOwnerIds<T extends { owner: string | null }>(items: T[], speakers: KnownSpeaker[]): (T & { ownerId: string | null })[] {
  return items.map((a) => ({ ...a, ownerId: ownerIdFor(a.owner, speakers) }));
}
