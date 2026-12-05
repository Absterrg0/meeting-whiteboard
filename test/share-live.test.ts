/**
 * The site's live view: the Vercel function share/api/live/[slug].js against a local stub of the
 * meeting service (a real HTTP server), the page's polling decisions (web/src/share/live.ts), and
 * the site build with a summary.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain JS without types
import handler, { upstreamUrl } from "../share/api/live/[slug].js";
import type { PublicLive, ShareData } from "../src/voice/publicTypes.js";
import { publicFiles } from "../src/voice/publish.js";
import { delayAfter, initialLive, slugFromPath, step, type LiveState } from "../web/src/share/live.js";
import { writeFixtureMeeting } from "./fixtures/shareMeeting.js";

const SHARE = resolve(import.meta.dirname, "..", "share");
const LIVE_SLUG = "2026-12-05-idaj8iijjhu1ts52e6r7gvep";
const ENDED_SLUG = "2026-12-05-zzzzzzzzzzzzzzzzzzzzzzzz";
const SLOW_SLUG = "2026-12-05-slowslowslowslowslowslow";
const SECRET = "live-secret-for-tests-0123456789";
const TOKEN = "port-token-abcdef";

const liveBody: PublicLive = {
  version: 1764948404075,
  status: "recording",
  title: "Agent box walkthrough",
  channel: "Development Discussion",
  startedAt: "2026-12-05T15:26:44.075Z",
  elapsedSec: 95,
  speakers: ["Parv"],
  state: { meeting: { title: "Agent box walkthrough", context: "", overview: "" }, topics: {}, items: {}, components: {}, edges: {}, order: { topics: [], items: [], components: [], edges: [] } },
  events: [],
  transcript: [{ t: 16, end: 40, speaker: "Parv", text: "So how it works right now is...", language: "en" }],
};

/** The meeting service, as far as /live/<slug> goes. Records what it was asked. */
let stub: Server;
let stubUrl = "";
const seen: { path: string; secret: string | undefined; token: string | null; inm: string | undefined }[] = [];
beforeAll(async () => {
  stub = createServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url!, "http://x");
    seen.push({ path: u.pathname, secret: req.headers["x-live-secret"] as string | undefined, token: u.searchParams.get("token"), inm: req.headers["if-none-match"] as string | undefined });
    if (req.headers["x-live-secret"] !== SECRET || u.searchParams.get("token") !== TOKEN) {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: `wrong secret ${SECRET}` }));
      return;
    }
    if (u.pathname === `/live/${SLOW_SLUG}`) return; // never answers
    if (u.pathname === "/redirect-away") {
      res.writeHead(302, { Location: "http://elsewhere.invalid/steal" }).end();
      return;
    }
    if (u.pathname === `/live/${LIVE_SLUG}`) {
      const etag = `"${liveBody.version}"`;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, { ETag: etag }).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", ETag: etag }).end(JSON.stringify(liveBody));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not live" }));
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", () => r()));
  stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/?token=${TOKEN}`;
});
afterAll(() => stub.close());

/** Calls the function the way Vercel's Node runtime does (req with query and headers, a Node-style res). */
async function call(slug: string, opts: { env?: Record<string, string | undefined>; method?: string; headers?: Record<string, string>; fetchImpl?: typeof fetch } = {}) {
  const req = { method: opts.method ?? "GET", url: `/api/live/${slug}`, query: { slug }, headers: opts.headers ?? {} };
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: "",
    setHeader(k: string, v: string) {
      this.headers[k.toLowerCase()] = v;
    },
    end(b?: string) {
      this.body = b ?? "";
    },
  };
  const env = opts.env ?? { KAKASHI_LIVE_URL: stubUrl, KAKASHI_LIVE_SECRET: SECRET };
  await handler(req, res, env, opts.fetchImpl ?? fetch);
  return res;
}

function noLeak(r: { body: string; headers: Record<string, string> }) {
  const all = r.body + JSON.stringify(r.headers);
  expect(all).not.toContain(SECRET);
  expect(all).not.toContain(TOKEN);
  expect(all).not.toContain("127.0.0.1");
}

describe("the live function (api/live/[slug].js)", () => {
  it("good slug: forwards GET /live/<slug> with the secret and the URL's token; JSON, no-store, ETag", async () => {
    seen.length = 0;
    const r = await call(LIVE_SLUG);
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual(liveBody);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["content-type"]).toMatch(/application\/json/);
    expect(r.headers.etag).toBe(`"${liveBody.version}"`);
    expect(seen).toEqual([{ path: `/live/${LIVE_SLUG}`, secret: SECRET, token: TOKEN, inm: undefined }]);
    noLeak(r);
  });

  it("takes the slug as <slug>.json (what the page asks for) or <slug>, from Vercel's query or the path", async () => {
    seen.length = 0;
    expect((await call(`${LIVE_SLUG}.json`)).statusCode).toBe(200);
    const res = { statusCode: 0, headers: {} as Record<string, string>, body: "", setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; }, end(b?: string) { this.body = b ?? ""; } };
    await handler({ method: "GET", url: `/api/live/${LIVE_SLUG}.json?x=1`, headers: {} }, res, { KAKASHI_LIVE_URL: stubUrl, KAKASHI_LIVE_SECRET: SECRET });
    expect(res.statusCode).toBe(200);
    expect(seen.map((s) => s.path)).toEqual([`/live/${LIVE_SLUG}`, `/live/${LIVE_SLUG}`]);
    expect((await call(`${LIVE_SLUG}.json.json`)).statusCode).toBe(404);
  });

  it("passes If-None-Match through: an unchanged meeting is a 304 with no body", async () => {
    seen.length = 0;
    const r = await call(LIVE_SLUG, { headers: { "if-none-match": `"${liveBody.version}"` } });
    expect(r.statusCode).toBe(304);
    expect(r.body).toBe("");
    expect(seen[0]!.inm).toBe(`"${liveBody.version}"`);
    // Anything else in If-None-Match is not forwarded.
    seen.length = 0;
    await call(LIVE_SLUG, { headers: { "if-none-match": '"1", <script>' } });
    expect(seen[0]!.inm).toBeUndefined();
  });

  it("bad slug: 404 without asking the service", async () => {
    seen.length = 0;
    for (const bad of ["notes", "2026-12-05-short", "2026-12-05-UPPERCASEUPPERCASEUPPER", "..%2f..%2fhealth", "2026-12-05-aaaaaaaaaaaaaaaaaaaaaaaa/../../health"]) {
      const r = await call(bad);
      expect(r.statusCode).toBe(404);
      noLeak(r);
    }
    expect(seen).toHaveLength(0);
  });

  it("ended (or unknown) meeting: 404 'not live'", async () => {
    const r = await call(ENDED_SLUG);
    expect(r.statusCode).toBe(404);
    expect(JSON.parse(r.body)).toEqual({ error: "not live" });
    noLeak(r);
  });

  it("upstream down: 502; upstream refusing the secret: 502 without its body", async () => {
    const down = await call(LIVE_SLUG, { env: { KAKASHI_LIVE_URL: `http://127.0.0.1:1/?token=${TOKEN}`, KAKASHI_LIVE_SECRET: SECRET } });
    expect(down.statusCode).toBe(502);
    expect(JSON.parse(down.body)).toEqual({ error: "live view unavailable" });
    noLeak(down);
    const refused = await call(LIVE_SLUG, { env: { KAKASHI_LIVE_URL: stubUrl, KAKASHI_LIVE_SECRET: "wrong" } });
    expect(refused.statusCode).toBe(502);
    expect(refused.body).not.toContain("wrong secret");
    noLeak(refused);
  });

  it("upstream hangs: 504 after the timeout (20 s; shortened here through an aborting fetch)", async () => {
    const quick: typeof fetch = (url, init) => {
      const ctl = new AbortController();
      setTimeout(() => ctl.abort(), 200);
      init?.signal?.addEventListener("abort", () => ctl.abort());
      return fetch(url, { ...init, signal: ctl.signal });
    };
    const r = await call(SLOW_SLUG, { fetchImpl: quick });
    expect(r.statusCode).toBe(504);
    noLeak(r);
  });

  it("not configured: 503; other methods: 405; redirects to another origin are not followed", async () => {
    expect((await call(LIVE_SLUG, { env: {} })).statusCode).toBe(503);
    expect((await call(LIVE_SLUG, { env: { KAKASHI_LIVE_URL: "not a url", KAKASHI_LIVE_SECRET: SECRET } })).statusCode).toBe(503);
    expect((await call(LIVE_SLUG, { method: "POST" })).statusCode).toBe(405);
    const away: typeof fetch = async () => new Response(null, { status: 302, headers: { Location: "http://elsewhere.invalid/steal" } });
    const r = await call(LIVE_SLUG, { fetchImpl: away });
    expect(r.statusCode).toBe(502);
    expect(upstreamUrl(stubUrl, LIVE_SLUG)!.href).toBe(stubUrl.replace("/?", `/live/${LIVE_SLUG}?`));
  });
});

describe("the page's polling (web/src/share/live.ts)", () => {
  const data = liveBody;
  it("renders live data, keeps it on 304, stops when the meeting ends", () => {
    let s: LiveState = initialLive;
    let r = step(s, { status: 200, data, etag: '"1"' });
    expect(r).toMatchObject({ again: true, state: { phase: "live", etag: '"1"' } });
    s = r.state;
    r = step(s, { status: 304 });
    expect(r.state.data).toBe(data);
    r = step(s, { status: 502 });
    expect(r).toMatchObject({ again: true, state: { phase: "live", failures: 1 } });
    r = step(s, { status: 404 });
    expect(r).toMatchObject({ again: false, state: { phase: "ended" } });
  });

  it("never live: two 404s end it; 503 (no live view on this site) turns it off", () => {
    const one = step(initialLive, { status: 404 });
    expect(one).toMatchObject({ again: true, state: { phase: "connecting", misses: 1 } });
    expect(step(one.state, { status: 404 })).toMatchObject({ again: false, state: { phase: "ended" } });
    expect(step(initialLive, { status: 503 })).toMatchObject({ again: false, state: { phase: "off" } });
  });

  it("polls every 3 s, slower while the service keeps failing; finds the slug in the page path", () => {
    expect(delayAfter(initialLive)).toBe(3000);
    expect(delayAfter({ ...initialLive, failures: 4 })).toBe(12000);
    expect(delayAfter({ ...initialLive, failures: 9 })).toBe(15000);
    expect(slugFromPath(`/m/${LIVE_SLUG}/`)).toBe(LIVE_SLUG);
    expect(slugFromPath("/m/notes/")).toBeNull();
  });
});

describe("the site with a summary and the live function", () => {
  it("embeds the summary in the page, adds it to the plain version and the downloads; the function sits in api/", () => {
    const root = mkdtempSync(join(tmpdir(), "site-sum-"));
    mkdirSync(join(root, "site", "assets"), { recursive: true });
    copyFileSync(join(SHARE, "build.mjs"), join(root, "site", "build.mjs"));
    copyFileSync(join(SHARE, "package.json"), join(root, "package.json"));
    copyFileSync(join(SHARE, "vercel.json"), join(root, "vercel.json"));
    cpSync(join(SHARE, "api"), join(root, "api"), { recursive: true });
    writeFileSync(join(root, "site", "viewer.json"), JSON.stringify({ js: "assets/v.js", css: [] }));
    writeFileSync(join(root, "site", "assets", "v.js"), "");
    const { manifest, dir } = writeFixtureMeeting(mkdtempSync(join(tmpdir(), "site-sum-m-")));
    const read = (rel: string) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : null);
    mkdirSync(join(root, "meetings", manifest.slug!), { recursive: true });
    for (const f of publicFiles("final", { manifest, read }, { docModel: "m", asrModel: "a" }, new Date())) writeFileSync(join(root, "meetings", manifest.slug!, f.path), f.data);

    execFileSync("npm", ["run", "build", "--silent"], { cwd: root, encoding: "utf8" });
    const page = readFileSync(join(root, "dist", "m", manifest.slug!, "index.html"), "utf8");
    const json = page.match(/<script id="meeting-data" type="application\/json">([\s\S]*?)<\/script>/)![1]!;
    const data = JSON.parse(json) as ShareData;
    expect(data.summary?.tldr).toMatch(/private GitHub repo/);
    expect(data.summaryMd).toContain("## TL;DR");
    expect(data.meta.files.summary).toBe(true);
    expect(page).toContain("<h2>Summary</h2>");
    expect(existsSync(join(root, "dist", "m", manifest.slug!, "summary.md"))).toBe(true);
    // The function is not part of the static output, and the build did not touch it.
    expect(existsSync(join(root, "dist", "api"))).toBe(false);
    expect(readFileSync(join(root, "api", "live", "[slug].js"), "utf8")).toBe(readFileSync(join(SHARE, "api", "live", "[slug].js"), "utf8"));
    // vercel.json still builds dist/ with npm run build.
    const vercel = JSON.parse(readFileSync(join(root, "vercel.json"), "utf8"));
    expect(vercel).toMatchObject({ buildCommand: "npm run build", outputDirectory: "dist", framework: null });
  });
});
