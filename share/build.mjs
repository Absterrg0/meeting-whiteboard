#!/usr/bin/env node
/**
 * Builds the meeting notes site into dist/. No dependencies: Vercel runs `npm install` and
 * `npm run build` (which is `node site/build.mjs`).
 *
 *   meetings/<slug>/meta.json, summary.json, summary.md, doc.md, state.json, events.json,
 *   transcript.json, transcript.md
 *     -> dist/m/<slug>/index.html, plus summary.md, doc.md and transcript.md for download
 *   api/live/[slug].js is a Vercel function next to this build (the live view while recording);
 *   Vercel finds it in api/ by itself, and this build leaves it alone.
 *   site/viewer.json, site/assets/*  -> dist/assets/*  (the viewer, bundled by meeting-whiteboard)
 *   dist/index.html and dist/404.html say what the site is and list nothing.
 *
 * Each page carries its meeting's data as JSON and a plain HTML version of the header and the
 * transcript. The viewer script replaces the plain version with the whiteboard's rendering.
 *
 * This file is generated: meeting-whiteboard's share/build.mjs is copied here on every publish.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SLUG = /^\d{4}-\d{2}-\d{2}-[a-z0-9]{16,64}$/;

const readText = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null);
function readJson(p) {
  const t = readText(p);
  if (t === null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** JSON that is safe inside <script type="application/json">. */
export function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function clock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${String(m).padStart(2, "0")}:${ss}`;
}

function duration(sec) {
  if (!sec && sec !== 0) return null;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min`;
}

function when(iso) {
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : "";
}

const FAVICON =
  "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect x='3' y='5' width='26' height='19' rx='3' fill='none' stroke='%236e56cf' stroke-width='2.5'/><path d='M9 18l5-6 4 4 5-6' fill='none' stroke='%236e56cf' stroke-width='2.5' stroke-linecap='round'/></svg>";

/** Enough style for the plain version (no script, or before it runs). */
const BASE_CSS = `
:root{color-scheme:light dark;--fg:#1d1d1b;--fg2:#4b4b47;--fg3:#85857f;--bg:#fff;--line:#ececea;--accent:#6e56cf;--live:#e5484d}
@media (prefers-color-scheme:dark){:root{--fg:#ecece8;--fg2:#bdbdb7;--fg3:#85857f;--bg:#1a1a19;--line:#2a2a28;--accent:#9d8cf5;--live:#ff6369}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
.plain{max-width:760px;margin:0 auto;padding:48px 20px 96px}
.plain h1{font:500 34px/1.15 Georgia,serif;margin:0 0 12px}
.plain .sub{color:var(--fg3);font-size:13.5px;margin:0 0 24px}
.plain .badge{display:inline-block;padding:2px 10px;border-radius:99px;font-size:12.5px;font-weight:600;border:1px solid var(--line)}
.plain .badge.rec{color:var(--live)}
.plain h2{font-size:15px;margin:32px 0 8px}
.plain pre{white-space:pre-wrap;font:13px/1.5 ui-monospace,Menlo,monospace;border:1px solid var(--line);border-radius:8px;padding:12px}
.plain p.l{margin:0 0 6px;color:var(--fg2)}
.plain p.l b{color:var(--fg)}
.plain p.l time{color:var(--fg3);font-size:12px;margin-right:6px;font-variant-numeric:tabular-nums}
`;

function shell({ title, body, viewer, data }) {
  const css = (viewer?.css ?? []).map((href) => `<link rel="stylesheet" href="/${esc(href)}">`).join("\n    ");
  const js = viewer?.js ? `<script type="module" src="/${esc(viewer.js)}"></script>` : "";
  const json = data ? `<script id="meeting-data" type="application/json">${scriptJson(data)}</script>` : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex, nofollow">
    <meta name="referrer" content="no-referrer">
    <meta name="color-scheme" content="light dark">
    <title>${esc(title)}</title>
    <link rel="icon" href="${FAVICON}">
    <style>${BASE_CSS}</style>
    ${data ? css : ""}
  </head>
  <body>
    <div id="root">${body}</div>
    ${json}
    ${data ? js : ""}
  </body>
</html>
`;
}

function rootPage() {
  return shell({
    title: "Meeting notes",
    body: `<main class="plain"><h1>Meeting notes</h1><p class="sub">This site hosts notes from team meetings. Each meeting has its own private link.</p></main>`,
  });
}

function notFoundPage() {
  return shell({ title: "Not found", body: `<main class="plain"><h1>Not found</h1><p class="sub">There is no page at this address.</p></main>` });
}

/** The page without its script: header, status, summary and doc as text, transcript. */
function plainMeeting(data) {
  const { meta, transcript, doc, summaryMd } = data;
  const bits = [meta.channel ? `#${esc(meta.channel)}` : "", esc(when(meta.startedAt)), esc(duration(meta.durationSec) ?? ""), meta.speakers.length ? esc(meta.speakers.join(", ")) : ""].filter(Boolean);
  const out = [`<main class="plain">`, `<h1>${esc(meta.title)}</h1>`, `<p class="sub">${bits.join(" · ")}</p>`];
  if (meta.status === "recording") out.push(`<p><span class="badge rec">Recording in progress</span></p><p class="sub">The notes and the transcript appear here when the meeting ends.</p>`);
  if (meta.status === "failed") out.push(`<p><span class="badge">Incomplete</span></p>`);
  if (summaryMd) out.push(`<h2>Summary</h2>`, `<pre>${esc(summaryMd)}</pre>`);
  if (doc) out.push(`<h2>Notes</h2>`, `<pre>${esc(doc)}</pre>`);
  else if (meta.docNote) out.push(`<p class="sub">No notes: ${esc(meta.docNote)}.</p>`);
  if (transcript.length) {
    out.push(`<h2>Transcript</h2>`);
    for (const l of transcript) out.push(`<p class="l"><time>${clock(l.t)}</time><b>${esc(l.speaker)}:</b> ${esc(l.text)}</p>`);
  }
  out.push(`</main>`);
  return out.join("\n");
}

export function meetingPage(data, viewer) {
  const title = data.meta.status === "recording" ? `${data.meta.title} (recording)` : data.meta.title;
  return shell({ title, body: plainMeeting(data), viewer, data });
}

export function build({ root = resolve(dirname(fileURLToPath(import.meta.url)), ".."), out } = {}) {
  out ??= join(root, "dist");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  const viewer = readJson(join(root, "site", "viewer.json"));
  if (viewer && existsSync(join(root, "site", "assets"))) cpSync(join(root, "site", "assets"), join(out, "assets"), { recursive: true });
  writeFileSync(join(out, "index.html"), rootPage());
  writeFileSync(join(out, "404.html"), notFoundPage());
  writeFileSync(join(out, "robots.txt"), "User-agent: *\nDisallow: /\n");

  const pages = [];
  const meetings = join(root, "meetings");
  for (const slug of existsSync(meetings) ? readdirSync(meetings).sort() : []) {
    if (!SLUG.test(slug)) continue;
    const src = join(meetings, slug);
    const meta = readJson(join(src, "meta.json"));
    if (!meta || typeof meta.title !== "string") continue;
    meta.speakers = Array.isArray(meta.speakers) ? meta.speakers : [];
    const data = {
      meta,
      state: readJson(join(src, "state.json")),
      events: readJson(join(src, "events.json")),
      transcript: readJson(join(src, "transcript.json")) ?? [],
      doc: readText(join(src, "doc.md")),
      summary: readJson(join(src, "summary.json")),
      summaryMd: readText(join(src, "summary.md")),
    };
    const target = join(out, "m", slug);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "index.html"), meetingPage(data, viewer));
    for (const f of ["summary.md", "doc.md", "transcript.md"]) if (existsSync(join(src, f))) copyFileSync(join(src, f), join(target, f));
    pages.push(slug);
  }
  return { out, pages, viewer: !!viewer };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const r = build();
  console.log(`built ${r.pages.length} meeting page(s) into ${r.out}${r.viewer ? "" : " (no viewer bundle: plain pages only)"}`);
}
