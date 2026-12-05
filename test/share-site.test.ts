/**
 * The meetings site build (share/build.mjs), run the way Vercel runs it: `npm run build` in a
 * repo laid out like the meetings repo, with a fixture meeting written by publicFiles().
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { build } from "../share/build.mjs";
import type { PublicMeta, ShareData } from "../src/voice/publicTypes.js";
import { newSlug, publicFiles } from "../src/voice/publish.js";
import { FIXTURE_PEOPLE, writeFixtureMeeting } from "./fixtures/shareMeeting.js";

const SHARE = resolve(import.meta.dirname, "..", "share");
const NOW = new Date("2026-12-05T10:05:00Z");

/** A meetings repo: the kit from share/, a stub viewer, one final and one recording meeting. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "site-"));
  mkdirSync(join(root, "site", "assets"), { recursive: true });
  copyFileSync(join(SHARE, "build.mjs"), join(root, "site", "build.mjs"));
  copyFileSync(join(SHARE, "package.json"), join(root, "package.json"));
  copyFileSync(join(SHARE, "vercel.json"), join(root, "vercel.json"));
  writeFileSync(join(root, "site", "viewer.json"), JSON.stringify({ js: "assets/viewer-abc.js", css: ["assets/viewer-abc.css"] }));
  writeFileSync(join(root, "site", "assets", "viewer-abc.js"), "console.log('viewer')\n");
  writeFileSync(join(root, "site", "assets", "viewer-abc.css"), "body{}\n");

  const { manifest, dir } = writeFixtureMeeting(mkdtempSync(join(tmpdir(), "site-m-")));
  // A line that tries to break out of the page's script tag.
  const evil = { t: 126, end: 128, userId: FIXTURE_PEOPLE[1]!.userId, speaker: "Ravi", text: "</script><script>alert(1)</script> & <b>bold</b>", language: "en", audio: null };
  writeFileSync(join(dir, "final/transcript.jsonl"), readFileSync(join(dir, "final/transcript.jsonl"), "utf8") + JSON.stringify(evil) + "\n");
  const read = (rel: string) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : null);
  const info = { docModel: "anthropic/test", asrModel: "large-v3-turbo" };
  const write = (slug: string, files: { path: string; data: string | Buffer }[]) => {
    mkdirSync(join(root, "meetings", slug), { recursive: true });
    for (const f of files) writeFileSync(join(root, "meetings", slug, f.path), f.data);
  };
  const done = manifest.slug!;
  write(done, publicFiles("final", { manifest, read }, info, NOW));
  const live = newSlug(new Date("2026-12-05T11:00:00Z"));
  write(live, publicFiles("started", { manifest: { ...manifest, status: "recording", endedAt: null, title: "Weekly sync" }, read }, info, NOW));
  // Not a slug: never built.
  mkdirSync(join(root, "meetings", "notes"), { recursive: true });
  writeFileSync(join(root, "meetings", "notes", "meta.json"), JSON.stringify({ title: "guessable" }));
  return { root, done, live };
}

function pageData(html: string): ShareData {
  const m = html.match(/<script id="meeting-data" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error("no meeting data");
  return JSON.parse(m[1]!) as ShareData;
}

describe("meetings site build", () => {
  it("npm run build: a page per meeting, a root page that lists nothing, no dependencies", () => {
    const { root, done, live } = repo();
    const out = execFileSync("npm", ["run", "build", "--silent"], { cwd: root, encoding: "utf8" });
    expect(out).toMatch(/built 2 meeting page\(s\)/);
    const dist = join(root, "dist");
    expect(existsSync(join(dist, "m", done, "index.html"))).toBe(true);
    expect(existsSync(join(dist, "m", live, "index.html"))).toBe(true);
    expect(existsSync(join(dist, "m", "notes"))).toBe(false);
    expect(readFileSync(join(dist, "assets", "viewer-abc.js"), "utf8")).toContain("viewer");
    expect(readFileSync(join(dist, "robots.txt"), "utf8")).toBe("User-agent: *\nDisallow: /\n");

    const index = readFileSync(join(dist, "index.html"), "utf8");
    expect(index).toContain("This site hosts notes from team meetings");
    expect(index).not.toContain(done);
    expect(index).not.toContain(live);
    expect(index).not.toContain("Test meeting");
    expect(index).not.toContain("<script");
    expect(readFileSync(join(dist, "404.html"), "utf8")).not.toContain("Test meeting");

    const pkg = JSON.parse(readFileSync(join(SHARE, "package.json"), "utf8"));
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.devDependencies ?? {}).toEqual({});
    expect(pkg.scripts.build).toBe("node site/build.mjs");
  });

  it("the final page: title, date, channel, speakers, duration, doc, transcript, viewer; download files", () => {
    const { root, done } = repo();
    const dist = join(root, "dist-test");
    const r = build({ root, out: dist });
    expect(r.pages.sort()).toHaveLength(2);
    const html = readFileSync(join(dist, "m", done, "index.html"), "utf8");
    expect(html).toContain("<title>Test meeting, safe to delete</title>");
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).toContain('<script type="module" src="/assets/viewer-abc.js"></script>');
    expect(html).toContain('<link rel="stylesheet" href="/assets/viewer-abc.css">');
    // The plain version (before the script runs).
    expect(html).toMatch(/#test-notes · 2026-12-05 10:00 UTC · 2 min · Asha, Ravi, Meera/);
    expect(html).toContain("<time>00:52</time><b>Ravi:</b> Let&#39;s push them to a private GitHub repo");
    expect(html).toContain("Notes storage");
    // The injection attempt is inert in both the plain HTML and the JSON.
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("&lt;/script&gt;&lt;script&gt;alert(1)");
    const data = pageData(html);
    expect(data.meta.title).toBe("Test meeting, safe to delete");
    expect(data.transcript.at(-1)!.text).toBe("</script><script>alert(1)</script> & <b>bold</b>");
    expect((data.state as { components: object }).components).toHaveProperty("cmp-meetings-repo");
    expect(data.events!.length).toBeGreaterThan(5);
    expect(data.doc).toMatch(/^# Test meeting, safe to delete/);
    for (const p of FIXTURE_PEOPLE) expect(html).not.toContain(p.userId);
    expect(readFileSync(join(dist, "m", done, "doc.md"), "utf8")).toMatch(/^# Test meeting/);
    expect(readFileSync(join(dist, "m", done, "transcript.md"), "utf8")).toMatch(/Channel: test-notes\./);
  });

  it("the recording page says so", () => {
    const { root, live } = repo();
    const dist = join(root, "dist-test");
    build({ root, out: dist });
    const html = readFileSync(join(dist, "m", live, "index.html"), "utf8");
    expect(html).toContain("<title>Weekly sync (recording)</title>");
    expect(html).toContain("Recording in progress");
    const meta: PublicMeta = pageData(html).meta;
    expect(meta.status).toBe("recording");
    expect(pageData(html).transcript).toEqual([]);
  });

  it("without the viewer bundle the pages are still complete HTML", () => {
    const { root, done } = repo();
    execFileSync("rm", ["-r", join(root, "site", "viewer.json"), join(root, "site", "assets")]);
    const dist = join(root, "dist-test");
    expect(build({ root, out: dist }).viewer).toBe(false);
    const html = readFileSync(join(dist, "m", done, "index.html"), "utf8");
    expect(html).not.toContain('type="module"');
    expect(html).toContain("Let&#39;s push them");
  });

  it("vercel.json: output directory, clean URLs, noindex on every response", () => {
    const v = JSON.parse(readFileSync(join(SHARE, "vercel.json"), "utf8"));
    expect(v).toMatchObject({ outputDirectory: "dist", buildCommand: "npm run build", cleanUrls: true, trailingSlash: true, framework: null });
    expect(v.headers).toEqual([
      {
        source: "/(.*)",
        headers: expect.arrayContaining([
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ]),
      },
    ]);
  });
});
