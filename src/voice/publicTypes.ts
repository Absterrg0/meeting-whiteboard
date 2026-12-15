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
  /**
   * Recorded speech that is not in the transcript (the final transcription failed): how many
   * seconds of speech, between which seconds of the call. Absent or null when nothing is missing.
   */
  missing?: { speechSec: number; fromSec: number; toSec: number } | null;
  lines: number;
  /** Which of the optional files exist next to meta.json (summary: absent before summaries existed). */
  files: { doc: boolean; state: boolean; events: boolean; diagram: boolean; transcript: boolean; summary?: boolean };
  /** What the meeting's model calls cost in total (final page only; absent before cost logging). */
  usage?: { costUsd: number; calls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | null;
  publishedAt: string;
}

/** A transcript line that supports a decision or an action item. */
export interface PublicEvidence {
  ts: string;
  speaker: string;
  quote: string;
}

/**
 * meetings/<slug>/summary.json: the notes written after the call (src/agent/summary.ts
 * MeetingSummary). The first six fields are version 1 and never change name or type; the rest
 * came with version 2 and is absent in pages published before it.
 */
export interface PublicSummary {
  tldr: string;
  topics: { heading: string; points: string[] }[];
  decisions: string[];
  actionItems: {
    task: string;
    owner: string | null;
    due: string | null;
    dueDate?: string | null;
    committed?: boolean;
    evidence?: PublicEvidence | null;
    /** The owner's Discord user id, when the owner spoke in the call. */
    ownerId?: string | null;
  }[];
  openQuestions: string[];
  nextSteps: string[];
  version?: 2;
  /** Tasks people turned down, by whom. Not tasks to do: someone else may own the same task in actionItems. */
  declined?: { task: string; by: string; evidence: PublicEvidence | null }[];
  kind?: "design" | "standup" | "customer" | "planning" | "general";
  /** The decisions again, in the same order, with what version 1 had no room for. */
  decisionDetails?: { text: string; reason: string | null; status: "firm" | "tentative"; rejected: string[]; evidence: PublicEvidence | null }[];
  date?: string | null;
  attendees?: string[];
  durationSec?: number | null;
  coverage?: { lines: number; failedUtterances: number; transcript: "final" | "live" };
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
  /** The end-of-meeting summary, or null (absent in pages built before summaries). */
  summary?: PublicSummary | null;
  /** summary.md, for pages without summary.json. */
  summaryMd?: string | null;
}

/**
 * GET /live/<slug> on the meeting service, and the site's /api/live/<slug>: the meeting while it
 * is recording, in the shapes the viewer already renders. No user IDs, audio or server paths.
 */
export interface PublicLive {
  /** Changes whenever the content does; send it back as If-None-Match: "<version>" to get a 304. */
  version: number;
  status: "joining" | "recording" | "finalizing";
  title: string;
  channel: string | null;
  startedAt: string;
  /** Meeting seconds so far. */
  elapsedSec: number;
  speakers: string[];
  /** The live doc state (src/core/types DocState). */
  state: unknown;
  events: PublicEvent[];
  transcript: PublicLine[];
}
