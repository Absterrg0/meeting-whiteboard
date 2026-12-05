/**
 * What a published meeting looks like in the meetings repo (meetings/<slug>/), shared by the
 * publisher (src/voice/publish.ts), the site build (share/build.mjs) and the viewer
 * (web/src/share). Types only, so the browser bundle can import it.
 */

/** meetings/<slug>/meta.json */
export interface PublicMeta {
  version: 1;
  /** "recording": the start page. "done" or "failed": the final page. */
  status: "recording" | "done" | "failed";
  title: string;
  /** The voice channel's name, without IDs. */
  channel: string | null;
  startedAt: string;
  endedAt: string | null;
  durationSec: number | null;
  /** Display names, in the order they first spoke. */
  speakers: string[];
  model: { doc: string | null; transcription: string | null };
  /** Why there is no doc (no model key, nothing said), or null. */
  docNote: string | null;
  lines: number;
  /** Which of the optional files exist next to meta.json. */
  files: { doc: boolean; state: boolean; events: boolean; diagram: boolean; transcript: boolean };
  publishedAt: string;
}

/** One line of meetings/<slug>/transcript.json: no user IDs, no audio references. */
export interface PublicLine {
  /** Meeting seconds. */
  t: number;
  end: number;
  speaker: string;
  text: string;
  language: string | null;
}

/** The change log entries the viewer's changelog needs (the raw operation input is left out). */
export interface PublicEvent {
  seq: number;
  kind: string;
  ts: string;
  at: string;
  source: string;
  op: string;
  targets: string[];
  summary: string;
  reverted?: { at: string; by: number };
}

/** What the site build embeds in each meeting page for the viewer. */
export interface ShareData {
  meta: PublicMeta;
  /** The doc state (src/core/types DocState), or null. */
  state: unknown;
  events: PublicEvent[] | null;
  transcript: PublicLine[];
  /** The doc as markdown, or null. */
  doc: string | null;
}
