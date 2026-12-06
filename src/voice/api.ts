/**
 * The meeting service API (port 8790). Every route except /health and /live/* needs the shared
 * secret in X-Meeting-Secret. /live/<slug> is the read-only live view for the meetings site; it
 * needs a different secret, LIVE_SECRET, in X-Live-Secret. Contract: docs/discord-voice-plan.md.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import type { MeetingSink } from "./sink.js";
import { readFile } from "node:fs/promises";
import { MANIFEST } from "./sink.js";
import { validStart, type MeetingManager } from "./manager.js";
import { SUMMARY_FILES, storedView, transcriptMarkdown } from "./meeting.js";
import { SLUG_RE } from "./publish.js";
import type { MeetingManifest } from "./types.js";

/**
 * Constant-time comparison of the presented secret with the configured one. Both are hashed
 * first, so the comparison is over equal-length digests and neither the content nor the length
 * of the secret leaks through timing.
 */
export function secretMatches(presented: string | undefined, expected: string): boolean {
  if (!expected) return false;
  const a = createHash("sha256").update(presented ?? "", "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b) && presented !== undefined;
}

export function requireSecret(secret: string): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.path === "/health" || c.req.path.startsWith("/live/")) return next();
    if (!secret) return c.json({ error: "MEETING_SECRET is not configured; the service refuses all requests" }, 503);
    if (!secretMatches(c.req.header("x-meeting-secret"), secret)) return c.json({ error: "missing or wrong X-Meeting-Secret" }, 401);
    await next();
  };
}

export interface HealthInfo {
  (): Promise<Record<string, unknown>>;
}

export interface ApiOptions {
  manager: MeetingManager;
  secret: string;
  health: HealthInfo;
  sink: MeetingSink;
  /** Why a start can't run now (Discord or the ASR not ready), or null. */
  ready: () => string | null;
  /** Waits (up to ~30 s) for a confirmed live Discord gateway, e.g. right after a wake; returns why not, or null. */
  waitLive?: () => Promise<string | null>;
  /** guildId for the {userId} start form when the body has none (DISCORD_GUILD_ID). */
  defaultGuildId?: string | null;
  /** LIVE_SECRET for GET /live/<slug>; empty or absent = the live view is off. */
  liveSecret?: string;
}

export function createApi(opts: ApiOptions) {
  const { manager } = opts;
  const app = new Hono();
  app.use("*", requireSecret(opts.secret));

  app.get("/health", async (c) => c.json(await opts.health()));

  app.post("/meetings/start", async (c) => {
    const body = await c.req.json().catch(() => null);
    const v = validStart(body, opts.defaultGuildId ?? null);
    if (typeof v === "string") return c.json({ error: v }, 400);
    const notLive = await opts.waitLive?.();
    if (notLive) return c.json({ error: notLive }, 503);
    const notReady = opts.ready();
    if (notReady) return c.json({ error: notReady }, 503);
    const r = v.userId !== undefined ? await manager.startForUser(v.guildId, v.userId, v.requestedBy, v.doc) : await manager.start(v.guildId, v.channelId, v.requestedBy, undefined, v.doc);
    switch (r.kind) {
      case "not-in-voice":
        return c.json({ error: r.error, userId: v.userId, guildId: v.guildId }, 404);
      case "created":
        return c.json(r.meeting.view(), 201);
      case "existing":
        return c.json(r.meeting.view(), 200);
      case "conflict":
        return c.json({ error: `this guild already has a meeting in channel ${r.meeting.manifest.channelId}`, id: r.meeting.id, channelId: r.meeting.manifest.channelId }, 409);
      case "busy":
        return c.json({ error: r.error }, 503);
      case "refused":
        return c.json({ error: r.error }, 403);
      case "failed":
        return c.json({ error: r.error, id: r.meeting.id, status: r.meeting.status }, 502);
    }
  });

  app.post("/meetings/:id/stop", async (c) => {
    const m = manager.get(c.req.param("id"));
    if (!m) return c.json({ error: "no such meeting (or it is not loaded in this process)" }, 404);
    void manager.stop(m.id);
    // stop() flips the status synchronously before its first await.
    return c.json({ id: m.id, status: m.status === "recording" || m.status === "joining" ? "finalizing" : m.status }, 202);
  });

  // Write a finished meeting's summary again from its stored files and push its page again.
  // Answers when the notes call is over (it can take a minute).
  app.post("/meetings/:id/summarize", async (c) => {
    const r = await manager.resummarize(c.req.param("id"));
    switch (r.kind) {
      case "ok":
        return c.json({ id: r.id, model: r.result.model, usage: r.result.usage, publishing: r.publishing, summary: r.result.summary });
      case "not-found":
        return c.json({ error: "no such meeting" }, 404);
      case "busy":
        return c.json({ error: `the meeting is ${r.status}; its summary is written when it ends`, status: r.status }, 409);
      case "off":
        return c.json({ error: "no summarizer: SUMMARY_MODEL has no API key, or SUMMARY_MODEL=off" }, 503);
      case "empty":
        return c.json({ error: "nothing was said in this meeting" }, 422);
      case "failed":
        return c.json({ error: `the summary call failed: ${r.error}` }, 502);
    }
  });

  app.get("/meetings/:id", async (c) => {
    const id = c.req.param("id");
    const m = manager.get(id);
    if (m) return c.json(m.view());
    // A meeting from before a restart that is already finished: its manifest from the sink.
    const files = /^[A-Za-z0-9._-]{1,128}$/.test(id) ? await opts.sink.get(id).catch(() => null) : null;
    const manifest = files?.get(MANIFEST);
    if (!manifest) return c.json({ error: "no such meeting" }, 404);
    const parsed = JSON.parse(manifest.toString("utf8")) as MeetingManifest;
    return c.json(storedView(parsed, files?.get(SUMMARY_FILES.json)?.toString("utf8"), manager.shareUrl(parsed.slug)));
  });

  app.get("/meetings", async (c) => c.json({ meetings: await manager.list() }));

  // The live view for the meetings site: only while the meeting is joining, recording or
  // finalizing; 404 otherwise, and for slugs it does not know. Never IDs, audio or paths.
  app.get("/live/:slug", (c) => {
    const noStore = { "Cache-Control": "no-store" };
    if (!opts.liveSecret) return c.json({ error: "the live view is off (LIVE_SECRET is not set)" }, 503, noStore);
    if (!secretMatches(c.req.header("x-live-secret"), opts.liveSecret)) return c.json({ error: "missing or wrong X-Live-Secret" }, 401, noStore);
    const slug = c.req.param("slug");
    const live = SLUG_RE.test(slug) ? manager.bySlug(slug)?.live() : null;
    if (!live) return c.json({ error: "not live" }, 404, noStore);
    const etag = `"${live.version}"`;
    const inm = c.req.header("if-none-match");
    if (inm && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) return c.body(null, 304, { ...noStore, ETag: etag });
    return c.json(live, 200, { ...noStore, ETag: etag });
  });

  // The notes as markdown, for a quick look: the final doc, else the summary (a meeting without
  // the live doc has only that), else the live doc so far. Paths are in GET /meetings/:id.
  app.get("/meetings/:id/doc", async (c) => {
    const id = c.req.param("id");
    const md = { "Content-Type": "text/markdown; charset=utf-8" };
    const m = manager.get(id);
    if (m) {
      const path = m.manifest.outputs.doc ?? m.manifest.outputs.summary ?? m.manifest.outputs.live.doc;
      return c.text(await readFile(path, "utf8").catch(() => ""), 200, md);
    }
    // A meeting from before a restart: the same choice, from its stored files.
    const files = /^[A-Za-z0-9._-]{1,128}$/.test(id) ? await opts.sink.get(id).catch(() => null) : null;
    if (!files?.get(MANIFEST)) return c.json({ error: "no such meeting" }, 404);
    const text = (files.get("final/design-doc.md") ?? files.get(SUMMARY_FILES.md) ?? files.get("design-doc.md"))?.toString("utf8");
    if (text == null) return c.json({ error: "no notes stored for this meeting" }, 404);
    return c.text(text, 200, md);
  });

  // The transcript as markdown: the final one when it exists, else the live lines so far.
  app.get("/meetings/:id/transcript", async (c) => {
    const id = c.req.param("id");
    const md = { "Content-Type": "text/markdown; charset=utf-8" };
    const m = manager.get(id);
    if (m) {
      const p = m.manifest.outputs.transcriptText;
      const text = p ? await readFile(p, "utf8").catch(() => null) : null;
      return c.text(text ?? transcriptMarkdown(m.manifest, m.lines), 200, md);
    }
    const files = /^[A-Za-z0-9._-]{1,128}$/.test(id) ? await opts.sink.get(id).catch(() => null) : null;
    const manifest = files?.get(MANIFEST);
    if (!manifest) return c.json({ error: "no such meeting" }, 404);
    const p = JSON.parse(manifest.toString("utf8"))?.outputs?.transcriptText;
    const text = p ? await readFile(p, "utf8").catch(() => null) : null;
    if (text == null) return c.json({ error: "no transcript stored for this meeting" }, 404);
    return c.text(text, 200, md);
  });

  app.notFound((c) => c.json({ error: "not found" }, 404));
  return app;
}
