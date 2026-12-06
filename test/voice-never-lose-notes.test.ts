/**
 * The notes survive the failures that used to lose them: a failed final transcription, a failing
 * notes call, and a meeting that ended without a summary (POST /meetings/:id/summarize).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { summarizeWithRetry, summaryFallbackModel, type SummaryInput } from "../src/agent/summary.js";
import type { PublicMeta } from "../src/voice/publicTypes.js";
import { FakeAsr, fakeNotes } from "./voice-helpers.js";
import { CHANNEL, GUILD, setup } from "./voice-notes-helpers.js";

/** A notes call that fails `failures` times, then answers. */
function flaky(failures: number, model: string) {
  const calls: SummaryInput[] = [];
  const run = async (input: SummaryInput) => {
    calls.push(input);
    if (calls.length <= failures) throw new Error(`overloaded (${model})`);
    return fakeNotes(input, { model });
  };
  return { calls, run };
}

const noWait = { attempts: 3, backoffMs: [0], sleep: async () => {} };

describe("never lose the notes", () => {
  it("a failed final transcription and a failing notes model still end in published notes", async () => {
    const asr = new FakeAsr();
    asr.failFinal = true;
    const main = flaky(Infinity, "anthropic/claude-sonnet-5-5");
    const fallback = flaky(0, "anthropic/claude-haiku-5-5");
    const env = setup({ asr, summarize: summarizeWithRetry(main.run, fallback.run, noWait) });
    const r = await env.manager.start(GUILD, CHANNEL, "Tamsin");
    if (r.kind !== "created") throw new Error(r.kind);
    const m = await env.talkAndLeave(r.meeting.id);

    // The meeting is done, not failed, and says what happened to the transcription.
    expect(m.status).toBe("done");
    expect(m.manifest.error).toBeNull();
    expect(m.manifest.final).toMatchObject({ source: "live", lines: 2, asrError: "final transcription failed: unknown job (worker restarted)" });
    // The final transcript is the live lines.
    const lines = readFileSync(m.manifest.outputs.transcript!, "utf8").trim().split("\n").map((l) => JSON.parse(l).text);
    expect(lines).toEqual(["level 1000 for 1.5 s", "level 2000 for 1.0 s"]);

    // Three tries of the main model, then the fallback wrote the notes from those lines.
    expect(main.calls).toHaveLength(3);
    expect(fallback.calls).toHaveLength(1);
    expect(fallback.calls[0]!.transcript.map((u) => u.text)).toEqual(lines);
    expect(JSON.parse(readFileSync(m.manifest.outputs.summaryJson!, "utf8"))).toMatchObject({ model: "anthropic/claude-haiku-5-5", tldr: "The release moves to Monday." });
    expect(m.manifest.outputs.summaryError).toBeNull();

    // And they were published: the page has the summary, the transcript and status done.
    const page = env.published();
    expect(JSON.parse(page.get("meta.json")!) as PublicMeta).toMatchObject({ status: "done", lines: 2, files: { summary: true, transcript: true } });
    expect(JSON.parse(page.get("summary.json")!)).toMatchObject({ decisions: ["Ship 4.2 on Monday."] });
    expect(page.get("summary.md")).toContain("The release moves to Monday.");
    expect(m.view().published).toMatchObject({ lastError: null });
    expect(m.view().published!.finalAt).toBeTruthy();
  });

  it("a notes call that fails twice and then answers needs no fallback", async () => {
    const main = flaky(2, "anthropic/claude-sonnet-5-5");
    const fallback = flaky(0, "anthropic/claude-haiku-5-5");
    const waits: number[] = [];
    const run = summarizeWithRetry(main.run, fallback.run, { attempts: 3, backoffMs: [3000, 15_000], sleep: async (ms) => void waits.push(ms) });
    const r = await run({ title: "t", transcript: [], state: null });
    expect(r.model).toBe("anthropic/claude-sonnet-5-5");
    expect(main.calls).toHaveLength(3);
    expect(fallback.calls).toHaveLength(0);
    expect(waits).toEqual([3000, 15_000]);
  });

  it("when the main model and the fallback both fail, the error names both; without a fallback, the main error", async () => {
    const main = flaky(Infinity, "main");
    const fallback = flaky(Infinity, "fallback");
    await expect(summarizeWithRetry(main.run, fallback.run, noWait)({ title: "t", transcript: [], state: null })).rejects.toThrow("overloaded (main); fallback: overloaded (fallback)");
    await expect(summarizeWithRetry(flaky(Infinity, "main").run, null, noWait)({ title: "t", transcript: [], state: null })).rejects.toThrow("overloaded (main)");
    // A cancelled call is not retried.
    const aborted = flaky(Infinity, "main");
    const ac = new AbortController();
    ac.abort();
    await expect(summarizeWithRetry(aborted.run, fallback.run, noWait)({ title: "t", transcript: [], state: null, signal: ac.signal })).rejects.toThrow();
    expect(aborted.calls).toHaveLength(1);
  });

  it("the fallback model is the provider's small model unless SUMMARY_FALLBACK_MODEL says otherwise", () => {
    expect(summaryFallbackModel("anthropic/claude-sonnet-5-5", undefined)).toBe("anthropic/claude-haiku-5-5");
    expect(summaryFallbackModel("openai/gpt-6-sol", "")).toBe("openai/gpt-6-luna");
    expect(summaryFallbackModel("anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5")).toBe("anthropic/claude-opus-5-5");
    expect(summaryFallbackModel("anthropic/claude-sonnet-5-5", "off")).toBeNull();
    // Falling back to the same model would only repeat the failure.
    expect(summaryFallbackModel("anthropic/claude-haiku-5-5", undefined)).toBeNull();
  });

  it("with no live lines and a failed final transcription the meeting fails, since there is nothing to write notes from", async () => {
    const asr = new FakeAsr();
    asr.fail = true;
    asr.failFinal = true;
    const env = setup({ asr });
    const r = await env.manager.start(GUILD, CHANNEL, "Tamsin");
    if (r.kind !== "created") throw new Error(r.kind);
    const m = r.meeting;
    env.speak(env.sources[0]!, "910000000000000001", 1000, 1500);
    await env.pause(1000);
    env.sources[0]!.setHumans(0);
    await vi.waitFor(() => expect(m.status).not.toBe("recording"));
    await m.whenFinished();
    expect(m.status).toBe("failed");
    expect(m.manifest.error).toMatch(/final transcription failed.*no live lines/);
    expect(env.summaries).toHaveLength(0);
  }, 15_000);
});

describe("POST /meetings/:id/summarize", () => {
  it("writes the summary of a meeting that ended without one, and publishes the page again", async () => {
    let down = true;
    const calls: SummaryInput[] = [];
    const env = setup({
      summarize: async (input) => {
        calls.push(input);
        if (down) throw new Error("model overloaded");
        return fakeNotes(input);
      },
    });
    const r = await env.manager.start(GUILD, CHANNEL, "Tamsin");
    if (r.kind !== "created") throw new Error(r.kind);
    // While the call is running there is nothing to summarize yet.
    expect((await env.call(`/meetings/${r.meeting.id}/summarize`, { method: "POST" })).status).toBe(409);
    const m = await env.talkAndLeave(r.meeting.id);

    // The notes call failed: the meeting is done, the transcript is published, the reason is on the status.
    expect(m.status).toBe("done");
    expect(m.view().outputs).toMatchObject({ summary: null, summaryError: "model overloaded" });
    expect(env.published().has("summary.json")).toBe(false);
    expect(env.published().has("transcript.json")).toBe(true);

    // Still failing: 502, nothing changes.
    const failed = await env.call(`/meetings/${m.id}/summarize`, { method: "POST" });
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as { error: string }).error).toContain("model overloaded");

    down = false;
    const pushes = env.jobs.length;
    const ok = await env.call(`/meetings/${m.id}/summarize`, { method: "POST" });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { id: string; model: string; publishing: boolean; summary: { tldr: string }; usage: { costUsd: number } };
    expect(body).toMatchObject({ id: m.id, model: "anthropic/claude-sonnet-5-5", publishing: true, summary: { tldr: "The release moves to Monday." }, usage: { costUsd: 0.02 } });
    // The same transcript as the final pass used.
    expect(calls.at(-1)!.transcript.map((u) => u.text)).toEqual(["final level 1000", "final level 2000"]);
    await m.publishing;
    expect(env.jobs.length).toBe(pushes + 1);
    expect(JSON.parse(env.published().get("summary.json")!)).toMatchObject({ tldr: "The release moves to Monday." });
    expect(m.view().outputs).toMatchObject({ summaryError: null });
    expect(m.view().usage.byRole.summary).toMatchObject({ calls: 1, costUsd: 0.02 });
    // The checkpoint has it too, so a restart does not lose it.
    expect((await env.sink.get(m.id))!.has("final/summary.json")).toBe(true);
  });

  it("works after a restart, from the checkpoint alone", async () => {
    const first = setup({ summarize: async () => Promise.reject(new Error("model overloaded")) });
    const r = await first.manager.start(GUILD, CHANNEL, "Tamsin");
    if (r.kind !== "created") throw new Error(r.kind);
    const m = await first.talkAndLeave(r.meeting.id);
    expect(m.manifest.outputs.summary ?? null).toBeNull();

    // A new process: the meeting is not in memory, only in the sink.
    const second = setup({ root: first.root });
    expect(second.manager.get(m.id)).toBeUndefined();
    const ok = await second.call(`/meetings/${m.id}/summarize`, { method: "POST" });
    expect(ok.status).toBe(200);
    expect(second.summaries[0]!.transcript.map((u) => `${u.speaker}: ${u.text}`)).toEqual(["Tamsin: final level 1000", "Okello: final level 2000"]);
    const stored = (await second.sink.get(m.id))!;
    expect(JSON.parse(stored.get("final/summary.json")!.toString())).toMatchObject({ tldr: "The release moves to Monday." });
    const manifest = JSON.parse(stored.get("meeting.json")!.toString());
    expect(manifest.outputs.summaryError).toBeNull();
    expect(manifest.usage.byRole.summary).toMatchObject({ calls: 1, costUsd: 0.02 });
    expect(readFileSync(manifest.outputs.summary, "utf8")).toContain("The release moves to Monday.");
    // The page was pushed again with the summary, under the same slug.
    expect(second.jobs).toHaveLength(1);
    expect(second.jobs[0]).toMatchObject({ kind: "final", slug: m.manifest.slug, meetingId: m.id });
    expect(second.published().has("summary.json")).toBe(true);
  });

  it("answers 404 for an unknown meeting, 503 without a summarizer, 422 when nothing was said", async () => {
    const env = setup({ summarize: null });
    expect((await env.call("/meetings/20261117-090000-nosuch/summarize", { method: "POST" })).status).toBe(404);
    expect((await env.call("/meetings/..%2F..%2Fetc/summarize", { method: "POST" })).status).toBe(404);
    const r = await env.manager.start(GUILD, CHANNEL, "Tamsin");
    if (r.kind !== "created") throw new Error(r.kind);
    const m = await env.talkAndLeave(r.meeting.id);
    expect((await env.call(`/meetings/${m.id}/summarize`, { method: "POST" })).status).toBe(503);

    const quiet = setup();
    const q = await quiet.manager.start(GUILD, CHANNEL, "Tamsin");
    if (q.kind !== "created") throw new Error(q.kind);
    quiet.sources[0]!.setHumans(0);
    await vi.waitFor(() => expect(q.meeting.status).not.toBe("recording"));
    await q.meeting.whenFinished();
    expect(q.meeting.status).toBe("done");
    expect((await quiet.call(`/meetings/${q.meeting.id}/summarize`, { method: "POST" })).status).toBe(422);
  });
});
