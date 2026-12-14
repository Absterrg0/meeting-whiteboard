import { describe, expect, it } from "vitest";
import { checkFacts, checkStatic, policyFromEnv } from "../src/voice/policy.js";

const GUILD = "1454227059818762292";
const facts = { exists: true, voice: true, stage: false, afkChannelId: "900" };

describe("channel policy", () => {
  it("allows every voice channel of the configured guild by default", () => {
    const p = policyFromEnv({ DISCORD_GUILD_ID: GUILD });
    expect(checkStatic(p, GUILD, "100")).toBeNull();
    expect(checkFacts("100", facts)).toBeNull();
  });

  it("refuses another guild", () => {
    expect(checkStatic(policyFromEnv({ DISCORD_GUILD_ID: GUILD }), "1", "100")).toMatch(/not the configured guild/);
    expect(checkStatic(policyFromEnv({}), "1", "100")).toBeNull(); // unset: any guild
  });

  it("skips the AFK channel Discord reports, stage channels and non-voice channels", () => {
    expect(checkFacts("900", facts)).toMatch(/AFK/);
    expect(checkFacts("100", { ...facts, afkChannelId: null })).toBeNull();
    expect(checkFacts("100", { ...facts, stage: true })).toMatch(/stage/);
    expect(checkFacts("100", { ...facts, voice: false })).toMatch(/not a voice channel/);
    expect(checkFacts("100", { ...facts, exists: false })).toMatch(/not found/);
  });

  it("applies the optional allow and deny lists", () => {
    const p = policyFromEnv({ DISCORD_GUILD_ID: GUILD, VOICE_CHANNEL_ALLOW: "100, 200", VOICE_CHANNEL_DENY: "200" });
    expect(checkStatic(p, GUILD, "100")).toBeNull();
    expect(checkStatic(p, GUILD, "200")).toMatch(/DENY/);
    expect(checkStatic(p, GUILD, "300")).toMatch(/ALLOW/);
  });
});
