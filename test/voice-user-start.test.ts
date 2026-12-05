import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApi } from "../src/voice/api.js";
import { ScriptedVoiceSource } from "../src/voice/fakeSource.js";
import { MeetingManager, validStart } from "../src/voice/manager.js";
import { DEFAULT_MEETING_CONFIG } from "../src/voice/meeting.js";
import { checkFacts, checkStatic, findVoiceChannel, policyFromEnv, type GuildVoiceLookup, type UserChannel } from "../src/voice/policy.js";
import { LocalDirSink } from "../src/voice/sink.js";
import { FakeAsr } from "./voice-helpers.js";

const GUILD = "111111111111111111";
const GENERAL = "222222222222222222";
const STANDUP = "333333333333333333";
const AFK = "444444444444444444";
const SECRET_ROOM = "555555555555555555";
const ASHA = "666666666666666666";
const RAVI = "777777777777777777";
const NOBODY = "888888888888888888";
const NAMES: Record<string, string> = { [GENERAL]: "General", [STANDUP]: "Standup", [AFK]: "AFK", [SECRET_ROOM]: "Secret" };

/** A guild where users sit in voice channels; restOnly users are missing from the gateway cache. */
function fakeGuild(where: Record<string, string>, restOnly: Record<string, string> = {}): GuildVoiceLookup & { restCalls: string[] } {
  const restCalls: string[] = [];
  return {
    restCalls,
    voiceStates: {
      cache: { get: (u) => (where[u] ? { channelId: where[u]! } : undefined) },
      fetch: async (u) => {
        restCalls.push(u);
        const c = restOnly[u] ?? where[u];
        if (!c) throw new Error("Unknown Voice State");
        return { channelId: c };
      },
    },
    channels: {
      cache: { get: (id) => (NAMES[id] && id !== STANDUP ? { name: NAMES[id]! } : undefined) },
      fetch: async (id) => (NAMES[id] ? { name: NAMES[id]! } : null),
    },
  };
}

describe("user to voice channel", () => {
  it("finds the channel from the gateway cache, with its name", async () => {
    const g = fakeGuild({ [ASHA]: GENERAL });
    expect(await findVoiceChannel(g, ASHA)).toEqual({ channelId: GENERAL, channelName: "General" });
    expect(g.restCalls).toEqual([]);
  });

  it("asks Discord's REST endpoint when the cache has no voice state, and fetches an uncached channel's name", async () => {
    const g = fakeGuild({}, { [RAVI]: STANDUP });
    expect(await findVoiceChannel(g, RAVI)).toEqual({ channelId: STANDUP, channelName: "Standup" });
    expect(g.restCalls).toEqual([RAVI]);
  });

  it("returns null for a user in no voice channel (REST 404)", async () => {
    expect(await findVoiceChannel(fakeGuild({ [ASHA]: GENERAL }), NOBODY)).toBeNull();
  });
});

describe("start body, user form", () => {
  it("takes userId and a display name; guildId defaults to DISCORD_GUILD_ID", () => {
    expect(validStart({ userId: ASHA, requestedBy: "Asha" }, GUILD)).toEqual({ guildId: GUILD, userId: ASHA, requestedBy: "Asha" });
    expect(validStart({ userId: ASHA, requestedBy: "Asha", guildId: "999999999999999999" }, GUILD)).toEqual({ guildId: "999999999999999999", userId: ASHA, requestedBy: "Asha" });
    expect(validStart({ userId: ASHA, requestedBy: "Asha" }, null)).toMatch(/guildId is required/);
    expect(validStart({ userId: "asha", requestedBy: "Asha" }, GUILD)).toMatch(/userId/);
    expect(validStart({ userId: ASHA, channelId: GENERAL, guildId: GUILD, requestedBy: "Asha" }, GUILD)).toMatch(/not both/);
    expect(validStart({ guildId: GUILD, requestedBy: "Asha" }, GUILD)).toMatch(/channelId .* or userId/);
    expect(validStart({ userId: ASHA, requestedBy: "" }, GUILD)).toMatch(/requestedBy/);
  });
});

describe("POST /meetings/start with userId", () => {
  const SECRET = "test-secret-0123456789abcdef";
  // Asha is in General, Ravi in the AFK channel, Mira in a denied channel, Dev in Standup.
  const MIRA = "121212121212121212";
  const DEV = "131313131313131313";
  const seats: Record<string, string> = { [ASHA]: GENERAL, [RAVI]: AFK, [MIRA]: SECRET_ROOM, [DEV]: STANDUP };

  function setup(opts: { findFails?: string; waitLive?: () => Promise<string | null> } = {}) {
    const root = mkdtempSync(join(tmpdir(), "user-start-"));
    const sink = new LocalDirSink(join(root, "sink"));
    const policy = policyFromEnv({ DISCORD_GUILD_ID: GUILD, VOICE_CHANNEL_DENY: SECRET_ROOM });
    const joined: string[] = [];
    const lookups: string[] = [];
    const manager = new MeetingManager({
      meetingsDir: join(root, "meetings"),
      sink,
      asr: new FakeAsr(),
      sources: (_g, channelId) => {
        joined.push(channelId);
        return new ScriptedVoiceSource([{ userId: ASHA, name: "Asha" }]);
      },
      agent: () => null,
      agentNote: "test",
      log: () => {},
      maxConcurrent: 2,
      config: { ...DEFAULT_MEETING_CONFIG, finalPollMs: 5 },
      // The real policy, with what Discord would say about each channel.
      checkChannel: async (guildId, channelId) => checkStatic(policy, guildId, channelId) ?? checkFacts(channelId, { exists: true, voice: true, stage: false, afkChannelId: AFK }),
      findUserChannel: async (guildId, userId): Promise<UserChannel | null> => {
        lookups.push(`${guildId}/${userId}`);
        if (opts.findFails) throw new Error(opts.findFails);
        return findVoiceChannel(fakeGuild(seats), userId);
      },
    });
    const app = createApi({ manager, secret: SECRET, sink, ready: () => null, health: async () => ({ ok: true }), defaultGuildId: GUILD, waitLive: opts.waitLive });
    const req = (body: unknown) => app.request("/meetings/start", { method: "POST", headers: { "X-Meeting-Secret": SECRET, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { req, manager, joined, lookups };
  }

  it("starts in the user's channel: 201 with the meeting id and the channel id and name; again 200", async () => {
    const { req, joined, lookups, manager } = setup();
    const r = await req({ userId: ASHA, requestedBy: "Asha" });
    expect(r.status).toBe(201);
    const m = (await r.json()) as { id: string; status: string; guildId: string; channelId: string; channelName: string; requestedBy: string };
    expect(m).toMatchObject({ status: "recording", guildId: GUILD, channelId: GENERAL, channelName: "General", requestedBy: "Asha" });
    expect(m.id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{6}$/);
    expect(joined).toEqual([GENERAL]);
    expect(lookups).toEqual([`${GUILD}/${ASHA}`]);
    const again = await req({ userId: ASHA, requestedBy: "Asha" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { id: string }).id).toBe(m.id);
    // Someone in another channel of the same guild: the guild already has a meeting.
    const other = await req({ userId: DEV, requestedBy: "Dev" });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ id: m.id, channelId: GENERAL });
    await manager.stop(m.id);
  });

  it("answers 404 when the user is not in a voice channel there", async () => {
    const { req, manager } = setup();
    const r = await req({ userId: NOBODY, requestedBy: "Nobody" });
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: `user ${NOBODY} is not in a voice channel in guild ${GUILD}`, userId: NOBODY, guildId: GUILD });
    expect(manager.meetings.size).toBe(0);
  });

  it("answers 403 for a user in the AFK channel or a denied channel, without joining", async () => {
    const { req, joined, manager } = setup();
    const afk = await req({ userId: RAVI, requestedBy: "Ravi" });
    expect(afk.status).toBe(403);
    expect(((await afk.json()) as { error: string }).error).toMatch(/AFK/);
    const denied = await req({ userId: MIRA, requestedBy: "Mira" });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: string }).error).toMatch(/VOICE_CHANNEL_DENY/);
    expect(joined).toEqual([]);
    expect(manager.meetings.size).toBe(0);
  });

  it("answers 503 when voice states can't be read (gateway not live)", async () => {
    const { req } = setup({ findFails: "Discord gateway is not live (waited 30 s)" });
    const r = await req({ userId: ASHA, requestedBy: "Asha" });
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: string }).error).toMatch(/not live/);
  });

  it("waits for a live gateway before resolving, and answers 503 if it never comes", async () => {
    const order: string[] = [];
    const ok = setup({
      waitLive: async () => {
        order.push("waitLive");
        await new Promise((r) => setTimeout(r, 20));
        order.push("live");
        return null;
      },
    });
    const r = await ok.req({ userId: ASHA, requestedBy: "Asha" });
    expect(r.status).toBe(201);
    expect(order).toEqual(["waitLive", "live"]);
    expect(ok.lookups).toHaveLength(1);
    const m = (await r.json()) as { id: string };
    await ok.manager.stop(m.id);

    const dead = setup({ waitLive: async () => "Discord gateway is not live (waited 30 s)" });
    const r2 = await dead.req({ userId: ASHA, requestedBy: "Asha" });
    expect(r2.status).toBe(503);
    expect(dead.lookups).toEqual([]);
  });

  it("the channelId form still works and reports the channel name", async () => {
    const { req, manager } = setup();
    const r = await req({ guildId: GUILD, channelId: STANDUP, requestedBy: "Dev" });
    expect(r.status).toBe(201);
    const m = (await r.json()) as { id: string; channelId: string; channelName: string | null };
    expect(m.channelId).toBe(STANDUP);
    expect(m.channelName).toBeNull(); // no channelName lookup in this setup
    await manager.stop(m.id);
  });
});
