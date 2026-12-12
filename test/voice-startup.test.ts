import { expect, it, vi } from "vitest";
import { speechCheck, startupBlock } from "../src/voice/startup.js";

const env = { ASR_BACKEND: "groq", GROQ_API_KEY: "first" };

it("blocks only the configured disk restore interval, including after a restart", () => {
  expect(startupBlock({}, 0)).toBeNull();
  expect(startupBlock({ VOICE_STARTUP_GRACE_MS: "10000" }, 3400)).toMatch(/storage/);
  expect(startupBlock({ VOICE_STARTUP_GRACE_MS: "10000" }, 10001)).toBeNull();
});

it("prevents a join with an invalid key and never echoes credentials", async () => {
  const probe = vi.fn(async () => new Response("first", { status: 401 }));
  const result = await speechCheck(env, probe);
  expect(result).toMatch(/Groq rejected/);
  expect(result).not.toMatch(/first/);
  expect(probe).toHaveBeenCalledTimes(1);
});

it("accepts a working second account, skips local and external workers and distinguishes outages", async () => {
  const probe = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ data: [{ id: "whisper-large-v3-turbo" }] }));
  expect(await speechCheck({ ...env, GROQ_API_KEY_2: "second" }, probe)).toBeNull();
  expect(await speechCheck({ ...env, ASR_URL: "http://asr" }, probe)).toBeNull();
  expect(await speechCheck({ ASR_BACKEND: "local" }, probe)).toBeNull();
  expect(probe).toHaveBeenCalledTimes(2);
  expect(await speechCheck(env, async () => { throw Error("network"); })).toMatch(/verify/);
  expect(await speechCheck(env, async () => Response.json({ data: [] }))).toMatch(/Whisper/);
});
