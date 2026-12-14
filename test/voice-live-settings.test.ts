/**
 * The settings for a meeting that asks for the live doc: LIVE_BATCH_SECONDS makes the scribe
 * take several lines per turn (fewer paid turns), LIVE_CONSOLIDATE_SECONDS sets or stops the
 * periodic re-read. A meeting without the live doc makes no such calls either way.
 */
import { describe, expect, it } from "vitest";
import { liveSchedule } from "../src/voice/setup.js";
import { CHANNEL, GUILD, setup } from "./voice-notes-helpers.js";

async function scribeTurns(debounceMs: number | undefined, doc: "live" | "off" = "live") {
  const env = setup({ config: debounceMs === undefined ? {} : { schedule: { debounceMs } } });
  const started = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Tamsin", doc } });
  const m = await env.talkAndLeave(((await started.json()) as { id: string }).id);
  expect(m.status).toBe("done");
  return { turns: env.agents.reduce((n, a) => n + a.calls, 0), m };
}

describe("live doc settings", () => {
  it("reads LIVE_BATCH_SECONDS and LIVE_CONSOLIDATE_SECONDS; unset or invalid values leave the defaults", () => {
    expect(liveSchedule({})).toEqual({});
    expect(liveSchedule({ LIVE_BATCH_SECONDS: "20", LIVE_CONSOLIDATE_SECONDS: "0" })).toEqual({ debounceMs: 20_000, consolidateEverySec: 0 });
    expect(liveSchedule({ LIVE_BATCH_SECONDS: "0.5" })).toEqual({ debounceMs: 500 });
    expect(liveSchedule({ LIVE_BATCH_SECONDS: "soon", LIVE_CONSOLIDATE_SECONDS: "-5" })).toEqual({});
    expect(liveSchedule({ LIVE_BATCH_SECONDS: " ", LIVE_CONSOLIDATE_SECONDS: "900" })).toEqual({ consolidateEverySec: 900 });
  });

  it("a longer batch puts lines said close together into one scribe turn", async () => {
    // Two people speak a moment apart. Without a wait each line gets its own turn.
    const each = await scribeTurns(0);
    expect(each.turns).toBe(2);
    // With a wait longer than the gap, one turn takes both lines; nothing is lost.
    const batched = await scribeTurns(5000);
    expect(batched.turns).toBe(1);
    expect(batched.m.view().live.docItems).toBe(each.m.view().live.docItems);
    expect(batched.m.view().live.docItems).toBe(2);
  });

  it("the setting makes no call for a meeting without the live doc", async () => {
    expect((await scribeTurns(0, "off")).turns).toBe(0);
  });
});
