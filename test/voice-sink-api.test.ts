import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApi, secretMatches } from "../src/voice/api.js";
import { MeetingManager, validStart } from "../src/voice/manager.js";
import { DEFAULT_MEETING_CONFIG } from "../src/voice/meeting.js";
import { LocalDirSink, safeRelPath } from "../src/voice/sink.js";
import { ScriptedVoiceSource } from "../src/voice/fakeSource.js";
import { FakeAsr } from "./voice-helpers.js";

describe("LocalDirSink", () => {
  it("stores, lists and returns checkpoints; the manifest marks a complete one", async () => {
    const sink = new LocalDirSink(mkdtempSync(join(tmpdir(), "sink-")));
    expect(await sink.list()).toEqual([]);
    expect(await sink.get("m1")).toBeNull();
    await sink.put("m1", [{ path: "audio/1/0000.pcm", data: Buffer.from([1, 2]) }], "first, no manifest");
    expect(await sink.list()).toEqual([]); // no manifest yet: not a checkpoint
    await sink.put("m1", [{ path: "meeting.json", data: JSON.stringify({ id: "m1", status: "recording" }) }, { path: "transcript.jsonl", data: "a\n" }], "cp 0");
    await sink.put("m1", [{ path: "transcript.jsonl", data: "a\nb\n" }, { path: "meeting.json", data: JSON.stringify({ id: "m1", status: "done" }) }], "cp 1");
    const files = await sink.get("m1");
    expect([...files!.keys()].sort()).toEqual(["audio/1/0000.pcm", "meeting.json", "transcript.jsonl"]);
    expect(files!.get("transcript.jsonl")!.toString()).toBe("a\nb\n");
    expect((await sink.list()).map((x) => [x.id, x.manifest.status])).toEqual([["m1", "done"]]);
    expect(readFileSync(join(sink.location, "m1", "checkpoints.log"), "utf8").trim().split("\n")).toHaveLength(3);
  });

  it("refuses paths and ids that escape the meeting directory", async () => {
    const sink = new LocalDirSink(mkdtempSync(join(tmpdir(), "sink-")));
    for (const p of ["../x", "/etc/x", "a/../../x", "a//b", ""]) expect(() => safeRelPath(p)).toThrow();
    await expect(sink.put("../evil", [], "x")).rejects.toThrow(/bad meeting id/);
  });
});

describe("secret check", () => {
  it("compares in constant time over digests, and fails closed", () => {
    expect(secretMatches("s3cret-value", "s3cret-value")).toBe(true);
    expect(secretMatches("s3cret-valuX", "s3cret-value")).toBe(false);
    expect(secretMatches("short", "s3cret-value")).toBe(false);
    expect(secretMatches(undefined, "s3cret-value")).toBe(false);
    expect(secretMatches("", "")).toBe(false);
  });
});

describe("start body", () => {
  it("channel form: guildId and channelId are Discord IDs as strings", () => {
    expect(validStart({ guildId: "123456789012345678", channelId: "223456789012345678", requestedBy: "323456789012345678" })).toEqual({
      guildId: "123456789012345678",
      channelId: "223456789012345678",
      requestedBy: "323456789012345678",
    });
    expect(validStart({ guildId: 123456789012345678, channelId: "2", requestedBy: "3" })).toMatch(/guildId/);
    expect(validStart(null)).toMatch(/JSON object/);
    // A channel-only start uses the default guild, like a user-only start.
    expect(validStart({ channelId: "223456789012345678", requestedBy: "x" }, "123456789012345678")).toEqual({
      guildId: "123456789012345678",
      channelId: "223456789012345678",
      requestedBy: "x",
    });
    expect(validStart({ channelId: "223456789012345678", requestedBy: "x" })).toMatch(/DISCORD_GUILD_ID is not set/);
    expect(validStart({ channelId: "nope", requestedBy: "x" }, "123456789012345678")).toMatch(/channelId must be/);
  });
});

describe("HTTP API", () => {
  const SECRET = "test-secret-0123456789abcdef";
  const ids = { guildId: "111111111111111111", channelId: "222222222222222222", requestedBy: "333333333333333333" };
  function setup(opts: { secret?: string; ready?: string | null; refuse?: string } = {}) {
    const root = mkdtempSync(join(tmpdir(), "api-"));
    const sink = new LocalDirSink(join(root, "sink"));
    const sources: ScriptedVoiceSource[] = [];
    const manager = new MeetingManager({
      meetingsDir: join(root, "meetings"),
      sink,
      asr: new FakeAsr(),
      sources: () => {
        const s = new ScriptedVoiceSource([{ userId: "444444444444444444", name: "Asha" }]);
        sources.push(s);
        return s;
      },
      agent: () => null,
      agentNote: "test",
      defaultDoc: "live",
      log: () => {},
      maxConcurrent: 2,
      config: { ...DEFAULT_MEETING_CONFIG, finalPollMs: 5 },
      checkChannel: async () => opts.refuse ?? null,
    });
    const app = createApi({ manager, secret: opts.secret ?? SECRET, sink, ready: () => opts.ready ?? null, health: async () => ({ ok: true }) });
    const req = (method: string, path: string, body?: unknown, secret: string | null = SECRET) =>
      app.request(path, {
        method,
        headers: { ...(secret !== null ? { "X-Meeting-Secret": secret } : {}), "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { req, manager, sources };
  }

  it("/health needs no secret; everything else does", async () => {
    const { req } = setup();
    expect((await req("GET", "/health", undefined, null)).status).toBe(200);
    expect((await req("GET", "/meetings/x", undefined, null)).status).toBe(401);
    expect((await req("POST", "/meetings/start", ids, "wrong")).status).toBe(401);
    expect((await req("GET", "/meetings/nope")).status).toBe(404);
  });

  it("answers 503 to everything but /health when no secret is configured", async () => {
    const { req } = setup({ secret: "" });
    expect((await req("POST", "/meetings/start", ids, "")).status).toBe(503);
    expect((await req("GET", "/health", undefined, null)).status).toBe(200);
  });

  it("start, start again (same answer), conflict, status, stop", async () => {
    const { req, manager } = setup();
    expect((await req("POST", "/meetings/start", { ...ids, guildId: "x" })).status).toBe(400);
    const r1 = await req("POST", "/meetings/start", ids);
    expect(r1.status).toBe(201);
    const m = (await r1.json()) as { id: string; status: string; speakers: { name: string }[] };
    expect(m.status).toBe("recording");
    expect(m.speakers.map((s) => s.name)).toEqual(["Asha"]);
    const r2 = await req("POST", "/meetings/start", ids);
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as { id: string }).id).toBe(m.id);
    const r3 = await req("POST", "/meetings/start", { ...ids, channelId: "555555555555555555" });
    expect(r3.status).toBe(409);
    const st = await req("GET", `/meetings/${m.id}`);
    expect(((await st.json()) as { status: string }).status).toBe("recording");
    const stop = await req("POST", `/meetings/${m.id}/stop`);
    expect(stop.status).toBe(202);
    expect(((await stop.json()) as { status: string }).status).toBe("finalizing");
    await manager.get(m.id)!.whenFinished();
    const done = (await (await req("GET", `/meetings/${m.id}`)).json()) as { status: string; outputs: { transcript: string; docNote: string } };
    expect(done.status).toBe("done");
    expect(done.outputs.transcript).toMatch(/final\/transcript\.jsonl$/);
    expect(done.outputs.docNote).toBe("test");
    expect((await req("GET", "/meetings")).status).toBe(200);
  });

  it("answers 403 for a channel the policy refuses (e.g. the AFK channel), without creating a meeting", async () => {
    const { req, manager } = setup({ refuse: "that is the guild's AFK channel" });
    const r = await req("POST", "/meetings/start", ids);
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toMatch(/AFK/);
    expect(manager.meetings.size).toBe(0);
  });

  it("refuses to start when Discord or the ASR is not ready", async () => {
    const { req } = setup({ ready: "Discord is not connected yet" });
    const r = await req("POST", "/meetings/start", ids);
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: string }).error).toMatch(/Discord/);
  });
});
