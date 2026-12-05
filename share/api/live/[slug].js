/**
 * GET /api/live/<slug>.json: the meeting while it is recording, from the Kakashi meeting service.
 * A Vercel function (Node.js runtime), plain Node with no dependencies.
 *
 * The page asks for <slug>.json, not <slug>: with trailingSlash in vercel.json, Vercel redirects
 * an extensionless path to "<path>/", and its route for this function does not match a trailing
 * slash. A path with an extension is not redirected. Both forms are accepted here.
 *
 * Environment (Vercel project settings, never in the repo):
 *   KAKASHI_LIVE_URL     the service's private port URL with its token, e.g. https://8790-sbx-<id>.sb.mtm.sh/?token=<token>
 *   KAKASHI_LIVE_SECRET  the service's LIVE_SECRET (sent as X-Live-Secret)
 *
 * It forwards only GET /live/<slug> (a valid slug) and If-None-Match, waits at most 20 s, and
 * answers with the service's JSON and Cache-Control: no-store. Errors are generic: the URL, its
 * token and the secret never appear in a response or a log line.
 *
 * This file is generated: meeting-whiteboard's share/api/live/[slug].js is copied here on every publish.
 */

export const SLUG = /^\d{4}-\d{2}-\d{2}-[a-z0-9]{16,64}$/;
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 8 << 20;

function send(res, status, body, extra = {}) {
  res.statusCode = status;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  if (body === null) {
    res.end();
    return;
  }
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

/** The slug from Vercel's dynamic segment, or from the path (local runs), without ".json". */
export function slugOf(req) {
  const q = req.query && typeof req.query.slug === "string" ? req.query.slug : null;
  let raw = q;
  if (!raw) {
    const path = String(req.url || "").split("?")[0].replace(/\/+$/, "");
    try {
      raw = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
    } catch {
      return "";
    }
  }
  return raw.replace(/\.json$/, "");
}

/** The upstream URL: the configured origin and query (its token), path /live/<slug>. Null if unusable. */
export function upstreamUrl(base, slug) {
  try {
    const u = new URL(base);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    u.pathname = `/live/${slug}`;
    u.hash = "";
    return u;
  } catch {
    return null;
  }
}

export default async function handler(req, res, env = process.env, fetchImpl = globalThis.fetch) {
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method not allowed" }, { Allow: "GET, HEAD" });
  const slug = slugOf(req);
  if (!SLUG.test(slug)) return send(res, 404, { error: "not found" });
  const base = env.KAKASHI_LIVE_URL;
  const secret = env.KAKASHI_LIVE_SECRET;
  const url = base && secret ? upstreamUrl(base, slug) : null;
  if (!url) return send(res, 503, { error: "live view not configured" });

  const headers = { "X-Live-Secret": secret, Accept: "application/json" };
  const inm = req.headers?.["if-none-match"];
  if (typeof inm === "string" && /^(W\/)?"\d{1,20}"$/.test(inm.trim())) headers["If-None-Match"] = inm.trim();

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  let upstream;
  try {
    // Redirects are followed only within the same origin, so the secret never goes elsewhere.
    let target = url;
    for (let hop = 0; ; hop++) {
      upstream = await fetchImpl(target, { method: "GET", headers, signal: ctl.signal, redirect: "manual" });
      const loc = upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304 ? upstream.headers.get("location") : null;
      if (!loc) break;
      const next = new URL(loc, target);
      if (next.origin !== url.origin || hop >= 2) {
        upstream = { status: 502, headers: new Headers() };
        break;
      }
      target = next;
    }
  } catch (e) {
    clearTimeout(timer);
    const timedOut = e && e.name === "AbortError";
    // No detail: a fetch error message can carry the URL.
    console.error(`live ${slug}: upstream ${timedOut ? "timed out" : "unreachable"}`);
    return send(res, timedOut ? 504 : 502, { error: timedOut ? "live view timed out" : "live view unavailable" });
  }
  try {
    if (upstream.status === 304) return send(res, 304, null, upstream.headers.get("etag") ? { ETag: upstream.headers.get("etag") } : {});
    if (upstream.status === 404) return send(res, 404, { error: "not live" });
    if (upstream.status !== 200) {
      console.error(`live ${slug}: upstream answered ${upstream.status}`);
      return send(res, 502, { error: "live view unavailable" });
    }
    const text = await upstream.text();
    if (text.length > MAX_BYTES) return send(res, 502, { error: "live view unavailable" });
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return send(res, 502, { error: "live view unavailable" });
    }
    if (!data || typeof data !== "object" || typeof data.version !== "number") return send(res, 502, { error: "live view unavailable" });
    const etag = upstream.headers.get("etag");
    return send(res, 200, req.method === "HEAD" ? "" : JSON.stringify(data), etag && /^"\d{1,20}"$/.test(etag) ? { ETag: etag } : {});
  } catch {
    console.error(`live ${slug}: reading the upstream answer failed`);
    return send(res, 502, { error: "live view unavailable" });
  } finally {
    clearTimeout(timer);
  }
}
