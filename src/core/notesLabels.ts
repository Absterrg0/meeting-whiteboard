/**
 * Words the notes page shows for values in the stored summary. No imports, so the summary
 * writer (src/agent/summary.ts) and the browser page (web/src/share) share one copy.
 */

export const KIND_LABEL = { design: "Design discussion", standup: "Standup", customer: "Customer call", planning: "Planning", general: "Call" } as const;

export function kindLabel(kind: keyof typeof KIND_LABEL): string {
  return KIND_LABEL[kind];
}

/** A note for the reader when the transcript has holes; null when it is whole. */
export function coverageNote<T extends { failedUtterances: number }>(c: T | undefined | null): string | null {
  if (!c || c.failedUtterances <= 0) return null;
  return `${c.failedUtterances} ${c.failedUtterances === 1 ? "stretch" : "stretches"} of speech could not be transcribed, so these notes may miss parts of the call.`;
}

/** Shown on a decision or action item whose quote is not in the transcript. */
export const UNVERIFIED = "quote not found in the transcript";

/** Shown on an action item whose owner did not take it on in their own words. */
export const UNCONFIRMED = "assigned, not confirmed";
