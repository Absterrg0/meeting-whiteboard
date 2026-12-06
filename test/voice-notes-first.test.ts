/**
 * Notes after the call (the default): a meeting without the live doc still ends with a summary
 * and never calls the scribe; a start request can ask for the live doc.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validStart } from "../src/voice/manager.js";
import { DOC_OFF_NOTE } from "../src/voice/meeting.js";
import type { PublicMeta } from "../src/voice/publicTypes.js";
import { publicFiles } from "../src/voice/publish.js";
import { agentSetup, defaultDocMode } from "../src/voice/setup.js";
import { CHANNEL, GUILD, setup, TAMSIN } from "./voice-notes-helpers.js";

describe("notes after the call", () => {
  it("a meeting without the live doc ends with a summary and makes no scribe call", async () => {
    const env = setup();
    const started = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Tamsin" } });
    expect(started.status).toBe(201);
    const view = (await started.json()) as { id: string; doc: string };
    expect(view.doc).toBe("off");
    const m = await env.talkAndLeave(view.id);

    expect(m.status).toBe("done");
    // No doc agent was ever made, so no scribe, editor or review call was paid for.
    expect(env.agents).toHaveLength(0);
    const usage = m.view().usage;
    for (const role of ["scribe", "editor", "consolidation", "review", "decider"] as const) expect(usage.byRole[role].calls, role).toBe(0);
    expect(usage.total).toMatchObject({ calls: 1, costUsd: 0.02 });

    // One summary call, from the transcript alone.
    expect(env.summaries).toHaveLength(1);
    expect(env.summaries[0]!.state).toBeNull();
    expect(env.summaries[0]!.transcript.map((u) => `${u.speaker}: ${u.text}`)).toEqual(["Tamsin: final level 1000", "Okello: final level 2000"]);
    expect(JSON.parse(readFileSync(m.manifest.outputs.summaryJson!, "utf8"))).toMatchObject({ tldr: "The release moves to Monday.", decisions: ["Ship 4.2 on Monday."] });
    expect(m.manifest.outputs.doc).toBeNull();
    expect(m.manifest.outputs.docNote).toBe(DOC_OFF_NOTE);

    // What Kurama reads as "the notes" is the summary.
    const doc = await env.call(`/meetings/${m.id}/doc`);
    expect(await doc.text()).toContain("The release moves to Monday.");
    // The published page has the summary and the transcript, and no doc.
    const pub = publicFiles("final", { manifest: m.manifest, read: (rel) => (existsSync(join(m.dir, rel)) ? readFileSync(join(m.dir, rel), "utf8") : null) }, { docModel: "fake", asrModel: "fake" }, new Date());
    const meta = JSON.parse(String(pub.find((f) => f.path === "meta.json")!.data)) as PublicMeta;
    expect(meta).toMatchObject({ status: "done", lines: 2, docNote: DOC_OFF_NOTE, files: { doc: false, state: false, summary: true, transcript: true } });
    expect(pub.map((f) => f.path)).toEqual(expect.arrayContaining(["summary.json", "summary.md", "transcript.json"]));
  });

  it('a start with doc: "live" turns the live doc on for that meeting only', async () => {
    const env = setup();
    const started = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Tamsin", doc: "live" } });
    expect(started.status).toBe(201);
    const view = (await started.json()) as { id: string; doc: string };
    expect(view.doc).toBe("live");
    // Asking again for the same channel returns the running meeting as it is.
    const again = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Okello", doc: "off" } });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { doc: string }).doc).toBe("live");

    const m = await env.talkAndLeave(view.id);
    expect(m.status).toBe("done");
    // The scribe ran (two lines, in one or two turns depending on timing).
    expect(env.agents.reduce((n, a) => n + a.calls, 0)).toBeGreaterThan(0);
    expect(m.manifest.outputs.doc).toBeTruthy();
    expect(Object.keys(JSON.parse(readFileSync(m.manifest.outputs.state!, "utf8")).items)).toEqual(["fact-0", "fact-1"]);
    // The summary still runs, now with the doc beside the transcript.
    expect(env.summaries).toHaveLength(1);
    expect(env.summaries[0]!.state).not.toBeNull();

    // The next meeting, started without the flag, is back to notes only.
    const next = await env.manager.start(GUILD, CHANNEL, "Tamsin");
    if (next.kind !== "created") throw new Error(next.kind);
    expect(next.meeting.view().doc).toBe("off");
    await next.meeting.suspend();
  });

  it("VOICE_DOC=live keeps the live doc as the default; a start can still turn it off", async () => {
    const env = setup({ defaultDoc: "live" });
    const a = await env.manager.start(GUILD, CHANNEL, "Tamsin");
    if (a.kind !== "created") throw new Error(a.kind);
    expect(a.meeting.view().doc).toBe("live");
    await a.meeting.suspend();
    const off = await env.call("/meetings/start", { method: "POST", body: { guildId: "333333333333333333", channelId: "444444444444444444", requestedBy: "Tamsin", doc: "off" } });
    expect(((await off.json()) as { doc: string }).doc).toBe("off");
    await env.manager.shutdown();
  });

  it("the start request takes doc in both forms and refuses other values", () => {
    expect(validStart({ guildId: GUILD, channelId: CHANNEL, requestedBy: "x", doc: "live" })).toEqual({ guildId: GUILD, channelId: CHANNEL, requestedBy: "x", doc: "live" });
    expect(validStart({ userId: TAMSIN.userId, requestedBy: "x", doc: "off" }, GUILD)).toEqual({ guildId: GUILD, userId: TAMSIN.userId, requestedBy: "x", doc: "off" });
    expect(validStart({ guildId: GUILD, channelId: CHANNEL, requestedBy: "x" })).toEqual({ guildId: GUILD, channelId: CHANNEL, requestedBy: "x" });
    for (const bad of ["on", "yes", true, 1, null]) expect(validStart({ guildId: GUILD, channelId: CHANNEL, requestedBy: "x", doc: bad })).toBe('doc must be "live" or "off"');
  });
});

describe("service setup from the environment", () => {
  const KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "VOICE_DOC", "SUMMARY_MODEL", "MODEL", "EDITOR_MODEL", "REVIEW_MODEL"] as const;
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const env = (set: Partial<Record<(typeof KEYS)[number], string>>) => {
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, set);
  };
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("builds the summarizer whenever its model has a key, also with the live doc off", () => {
    env({ ANTHROPIC_API_KEY: "test-key", VOICE_DOC: "off" });
    const off = agentSetup();
    expect(off.summarizer?.config.model).toBe("anthropic/claude-sonnet-5-5");
    expect(off.defaultDoc).toBe("off");
    // The live doc can still be asked for per meeting.
    expect(off.note).toBeNull();

    env({ ANTHROPIC_API_KEY: "test-key" });
    expect(agentSetup()).toMatchObject({ defaultDoc: "off", note: null });
    expect(agentSetup().summarizer).not.toBeNull();
  });

  it("without a key there is no summarizer and no doc agent; SUMMARY_MODEL=off turns the summary off", () => {
    env({});
    const none = agentSetup();
    expect(none.summarizer).toBeNull();
    expect(none.note).toMatch(/no API key for anthropic/);
    expect(none.make()).toBeNull();
    // .env.example's placeholder is not a key.
    env({ ANTHROPIC_API_KEY: "sk-ant-..." });
    expect(agentSetup().summarizer).toBeNull();
    env({ ANTHROPIC_API_KEY: "test-key", SUMMARY_MODEL: "off" });
    expect(agentSetup()).toMatchObject({ summarizer: null, note: null });
    // A summary model from another provider needs that provider's key, whatever the doc models use.
    env({ ANTHROPIC_API_KEY: "test-key", SUMMARY_MODEL: "openai/gpt-6-luna" });
    expect(agentSetup().summarizer).toBeNull();
  });

  it("reads the default doc mode from VOICE_DOC", () => {
    expect(defaultDocMode(undefined)).toBe("off");
    expect(defaultDocMode("")).toBe("off");
    expect(defaultDocMode("off")).toBe("off");
    expect(defaultDocMode("live")).toBe("live");
    // The value older .env files used for "the doc agent runs".
    expect(defaultDocMode("on")).toBe("live");
  });
});
