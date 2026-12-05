/** Types for build.mjs (the site build is plain JavaScript so Vercel runs it without installing anything). */
import type { ShareData } from "../src/voice/publicTypes.js";

export const SLUG: RegExp;
export function esc(s: unknown): string;
export function scriptJson(value: unknown): string;
export function meetingPage(data: ShareData, viewer: { js?: string; css?: string[] } | null): string;
export function build(opts?: { root?: string; out?: string }): { out: string; pages: string[]; viewer: boolean };
