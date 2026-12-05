/**
 * Guards the voice library choice (docs/discord-voice-plan.md): the installed @discordjs/voice
 * must be the version whose receive path decrypts DAVE per user. Reads the published code
 * without connecting anywhere.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const voiceDir = dirname(dirname(require.resolve("@discordjs/voice")));
const pkg = JSON.parse(readFileSync(join(voiceDir, "package.json"), "utf8")) as { version: string; dependencies: Record<string, string> };
const dist = readFileSync(join(voiceDir, "dist", "index.js"), "utf8");

describe("@discordjs/voice receives under DAVE", () => {
  it("is the pinned 0.19.2 with @snazzah/davey as a dependency", () => {
    expect(pkg.version).toBe("0.19.2");
    expect(pkg.dependencies["@snazzah/davey"]).toBeTruthy();
  });

  it("decrypts each user's packets with the DAVE session on receive", () => {
    expect(dist).toContain("daveSession.decrypt(packet, userId)");
    expect(dist).toMatch(/max_dave_protocol_version: this\.options\.daveEncryption === false \? 0 : getMaxProtocolVersion\(\)/);
  });

  it("uses Node's aes-256-gcm for transport encryption (no sodium package needed)", () => {
    expect(dist).toContain('createDecipheriv("aes-256-gcm"');
  });
});
