/** Shared types for the Discord meeting service (src/voice). */
import type { Usage } from "../agent/llm.js";

/** Whether a meeting gets the live doc (scribe, editor, whiteboard) or only the notes after the call. */
export type DocMode = "live" | "off";

export type MeetingStatus = "joining" | "recording" | "finalizing" | "done" | "failed";

export interface SpeakerInfo {
  name: string;
  /** Meeting seconds when first heard. */
  firstSec: number;
}

/** One line of the live transcript, as stored in transcript.jsonl. */
export interface LiveLine {
  /** Meeting seconds when the utterance started. */
  t: number;
  end: number;
  userId: string;
  speaker: string;
  text: string;
  language: string | null;
  /** Where the utterance's audio is, if it was kept: audio/<userId>/<seq>.pcm + byte range. */
  audio: { file: string; offset: number; bytes: number } | null;
  /** A line from a live clip (LIVE_CLIP) covers several utterances: all of them, the first being `audio`. */
  audioRefs?: { file: string; offset: number; bytes: number }[];
}

/** One utterance's audio, as indexed in audio/<userId>/<seq>.jsonl. */
export interface AudioIndexEntry {
  start: number;
  end: number;
  offset: number;
  bytes: number;
}

export interface MeetingOutputs {
  dir: string;
  /** Live (during the call). */
  live: { transcript: string; doc: string; state: string; events: string };
  /** After the final pass; null until written. */
  transcript: string | null;
  transcriptText: string | null;
  doc: string | null;
  state: string | null;
  events: string | null;
  diagram: string | null;
  /** The end-of-meeting summary (markdown and structured), absent in older manifests. */
  summary?: string | null;
  summaryJson?: string | null;
  /** Why there is no summary although one was tried; POST /meetings/:id/summarize tries again. */
  summaryError?: string | null;
  /** Why the doc is missing when the transcript is there (no model key, agent failure). */
  docNote: string | null;
}

/** Model roles a meeting pays for. */
export const USAGE_ROLES = ["scribe", "editor", "consolidation", "review", "decider", "summary"] as const;
export type UsageRole = (typeof USAGE_ROLES)[number];

/** Token usage and estimated USD per role, for the live pass, the final pass and the summary together. */
export interface MeetingUsage {
  byRole: Record<UsageRole, Usage>;
  total: Usage;
}

/** The two pushes to the meetings repo (src/voice/publish.ts). */
export interface PublishState {
  /** When the "recording in progress" page was pushed. */
  startedAt: string | null;
  /** When the final notes were pushed. */
  finalAt: string | null;
  lastError: string | null;
}

export interface MeetingManifest {
  version: 1;
  id: string;
  /** The page's path in the meetings site: /m/<slug>/. Date plus 24 random characters. Absent in older manifests. */
  slug?: string;
  published?: PublishState;
  guildId: string;
  channelId: string;
  /** The voice channel's name when the meeting started (absent in older manifests). */
  channelName?: string | null;
  requestedBy: string;
  /** Live doc or notes only. Absent in manifests from before the choice existed, which had the live doc. */
  doc?: DocMode;
  title: string;
  status: MeetingStatus;
  startedAt: string;
  endedAt: string | null;
  stopReason: "empty" | "api" | "max-duration" | "disconnected" | "error" | null;
  speakers: Record<string, SpeakerInfo>;
  checkpoint: { seq: number; at: string; meetingSec: number } | null;
  /** Lines the scribe had handled at the checkpoint. */
  processed: number;
  /** Utterances whose live transcription failed (after its retry). Absent in older manifests. */
  liveFailures?: number;
  /** Complete audio files in the sink (relative paths). */
  audioFiles: string[];
  resumes: number;
  final: {
    progress: number;
    startedAt: string | null;
    finishedAt: string | null;
    lines: number;
    /**
     * Where the final transcript's lines came from. "final": every utterance transcribed again
     * after the call. "gaps" (FINAL_ASR=gaps): the live lines, plus the utterances the live pass
     * missed, transcribed after the call. "live": the live lines alone, because the pass after
     * the call failed.
     */
    source?: "final" | "gaps" | "live";
    /** How many utterances were transcribed after the call. */
    retranscribed?: number;
    /** Why the final transcription pass failed, when the live lines stood in for it. */
    asrError?: string | null;
    /** Recorded speech that has no line in the transcript, because the final pass failed. */
    missing?: MissingSpeech | null;
  } | null;
  outputs: MeetingOutputs;
  /** Model spend so far (absent in older manifests). */
  usage?: MeetingUsage;
  error: string | null;
}

/** Recorded speech the transcript lacks: how much, and the call seconds it falls between. */
export interface MissingSpeech {
  utterances: number;
  speechSec: number;
  fromSec: number;
  toSec: number;
}
