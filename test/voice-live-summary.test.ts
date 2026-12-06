/**
 * A meeting end to end without Discord or a model: the live view (GET /live/<slug>) while it
 * records, the final pass from the live record, the summary, and the cost per role in the
 * manifest, GET /meetings/:id and meta.json.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { emptyUsage } from "../src/agent/index.js";
import type { SummaryInput, SummaryResult } from "../src/agent/summary.js";
import { createApi } from "../src/voice/api.js";
import { ScriptedVoiceSource } from "../src/voice/fakeSource.js";
import { MeetingManager } from "../src/voice/manager.js";
import { DEFAULT_MEETING_CONFIG } from "../src/voice/meeting.js";
import type { PublicLive, PublicMeta } from "../src/voice/publicTypes.js";
import { publicFiles } from "../src/voice/publish.js";
import { LocalDirSink } from "../src/voice/sink.js";
import { FakeAsr, frame, recordingAgent } from "./voice-helpers.js";

const GUILD = "111111111111111111";
const CHANNEL = "222222222222222222";
const PARV = { userId: "599211376971612173", name: "Parv" };
const SECRET = "meeting-secret-0123456789abcdef";
const LIVE_SECRET = "live-secret-0123456789abcdef0123";

function setup(opts: { summarize?: boolean; summaryFails?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "voice-live-"));
  const clock = { ms: Date.parse("2026-12-05T15:26:44Z") };
  const sink = new LocalDirSink(join(root, "sink"));
  const sources: ScriptedVoiceSource[] = [];
  const summaries: SummaryInput[] = [];
  const agentUsage = { ...emptyUsage(), calls: 1, costUsd: 0.01, inputTokens: 500, outputTokens: 50 };
  const manager = new MeetingManager({
    meetingsDir: join(root, "meetings"),
    sink,
    asr: new FakeAsr(),
    sources: () => {
      const s = new ScriptedVoiceSource([PARV]);
      sources.push(s);
      return s;
    },
    agent: () => {
      const a = recordingAgent();
      // Every scribe turn costs a cent, so the per-role usage has something to add up.
      const step = a.step.bind(a);
      a.step = async (input) => ({ ...(await step(input)), usage: input.mode === "batch" ? agentUsage : emptyUsage() });
      return a;
    },
    agentNote: null,
    // These tests are about the live doc; without this a meeting gets the notes after the call only.
    defaultDoc: "live",
    log: () => {},
    maxConcurrent: 2,
    now: () => clock.ms,
    config: { ...DEFAULT_MEETING_CONFIG, emptyTimeoutMs: 60, finalPollMs: 5, checkpointMs: 3600_000 },
    summarize: opts.summarize
      ? async (input: SummaryInput): Promise<SummaryResult> => {
          summaries.push(input);
          if (opts.summaryFails) throw new Error("model overloaded");
          const summary = { tldr: "Parv described the agent box.", topics: [{ heading: "Agent box", points: ["It runs OpenClaw."] }], decisions: [], actionItems: [], openQuestions: [], nextSteps: [] };
          return { summary, markdown: "# Call\n\n## TL;DR\n\nParv described the agent box.\n", usage: { ...emptyUsage(), calls: 1, costUsd: 0.004, inputTokens: 2000, outputTokens: 300 }, model: "anthropic/claude-sonnet-5-5" };
        }
      : null,
  });
  const app = createApi({ manager, secret: SECRET, sink, ready: () => null, health: async () => ({ ok: true }), liveSecret: LIVE_SECRET });
  const speak = (src: ScriptedVoiceSource, lvl: number, ms: number) => {
    for (let t = 0; t < ms; t += 20) {
      clock.ms += 20;
      src.frame(PARV.userId, frame(lvl));
    }
  };
  const pause = async (ms: number) => {
    clock.ms += ms;
    await new Promise((r) => setTimeout(r, 150));
  };
  const live = (slug: string, headers: Record<string, string> = { "X-Live-Secret": LIVE_SECRET }) => app.request(`/live/${slug}`, { headers });
  return { root, clock, sink, manager, app, sources, speak, pause, live, summaries };
}

describe("live view, summary and cost per meeting", () => {
  it("serves the live doc and transcript while recording, then 404 once done; summary and usage at the end", async () => {
    const env = setup({ summarize: true });
    const r = await env.manager.start(GUILD, CHANNEL, PARV.userId);
    if (r.kind !== "created") throw new Error(r.kind);
    const m = r.meeting;
    const slug = m.manifest.slug!;
    const src = env.sources[0]!;

    // The live view needs its own secret, never the meeting secret.
    expect((await env.live(slug, {})).status).toBe(401);
    expect((await env.live(slug, { "X-Meeting-Secret": SECRET })).status).toBe(401);
    expect((await env.live("2026-12-05-notarealslugbutvalidformat")).status).toBe(404);
    expect((await env.live("not-a-slug")).status).toBe(404);
    // And the meeting routes still need the meeting secret.
    expect((await env.app.request(`/meetings/${m.id}`, { headers: { "X-Live-Secret": LIVE_SECRET } })).status).toBe(401);

    env.speak(src, 1000, 2000);
    await env.pause(1000);
    await vi.waitFor(() => expect(Object.keys(m.session.state.items)).toHaveLength(1), { timeout: 3000 });

    const res = await env.live(slug);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const etag = res.headers.get("etag")!;
    const body = await res.text();
    const data = JSON.parse(body) as PublicLive;
    expect(data.status).toBe("recording");
    expect(data.transcript).toEqual([{ t: 0, end: 2, speaker: "Parv", text: "level 1000 for 2.0 s", language: "en" }]);
    expect(Object.keys((data.state as { items: object }).items)).toEqual(["fact-0"]);
    expect(data.events.map((e) => e.op)).toEqual(["record_item"]);
    expect(etag).toBe(`"${data.version}"`);
    // No user IDs, guild or channel IDs, audio references, server paths or raw operation inputs.
    for (const leak of [PARV.userId, GUILD, CHANNEL, env.root, "audio/", "userId", '"input"']) expect(body).not.toContain(leak);

    // Unchanged: 304. A new line: a new version.
    expect((await env.live(slug, { "X-Live-Secret": LIVE_SECRET, "If-None-Match": etag })).status).toBe(304);
    env.speak(src, 2000, 1000);
    await env.pause(1000);
    await vi.waitFor(() => expect(m.lines).toHaveLength(2));
    const again = await env.live(slug, { "X-Live-Secret": LIVE_SECRET, "If-None-Match": etag });
    expect(again.status).toBe(200);
    expect(((await again.json()) as PublicLive).version).toBeGreaterThan(data.version);

    // The call ends: the final pass corrects the live record, writes the summary, and the live view goes away.
    src.setHumans(0);
    await vi.waitFor(() => expect(m.status).not.toBe("recording"));
    await m.whenFinished();
    expect(m.status).toBe("done");
    expect((await env.live(slug)).status).toBe(404);

    // The final doc started from the live record: the live items are there (the fake scribe
    // records one fact per live line; the final pass adds nothing).
    const finalState = JSON.parse(readFileSync(m.manifest.outputs.state!, "utf8"));
    expect(Object.keys(finalState.items)).toEqual(["fact-0", "fact-1"]);
    expect(finalState.items["fact-0"].detail).toBe("level 1000 for 2.0 s");

    // The summary got the final transcript and the final doc.
    expect(env.summaries).toHaveLength(1);
    expect(env.summaries[0]!.transcript.map((u) => u.text)).toEqual(["final level 1000", "final level 2000"]);
    expect(Object.keys(env.summaries[0]!.state!.items)).toEqual(["fact-0", "fact-1"]);
    expect(readFileSync(m.manifest.outputs.summary!, "utf8")).toContain("Parv described the agent box.");
    expect(JSON.parse(readFileSync(m.manifest.outputs.summaryJson!, "utf8"))).toMatchObject({ model: "anthropic/claude-sonnet-5-5", tldr: "Parv described the agent box." });

    // Cost per role: two scribe turns at a cent, the summary; in the view, the manifest and the sink.
    const usage = m.view().usage;
    expect(usage.byRole.scribe).toMatchObject({ calls: 2, costUsd: 0.02 });
    expect(usage.byRole.summary).toMatchObject({ calls: 1, costUsd: 0.004 });
    expect(usage.total).toMatchObject({ calls: 3, costUsd: 0.024, inputTokens: 3000, outputTokens: 400 });
    expect(Object.keys(usage.byRole)).toEqual(["scribe", "editor", "consolidation", "review", "decider", "summary"]);
    const viaApi = (await (await env.app.request(`/meetings/${m.id}`, { headers: { "X-Meeting-Secret": SECRET } })).json()) as { usage: typeof usage };
    expect(viaApi.usage.total.costUsd).toBe(0.024);
    const files = (await env.sink.get(m.id))!;
    expect(JSON.parse(files.get("meeting.json")!.toString()).usage.total.costUsd).toBe(0.024);
    expect(files.has("final/summary.md")).toBe(true);
    expect(files.has("final/summary.json")).toBe(true);

    // The published final page has the summary and the total cost.
    const read = (rel: string) => (existsSync(join(m.dir, rel)) ? readFileSync(join(m.dir, rel), "utf8") : null);
    const pub = publicFiles("final", { manifest: m.manifest, read }, { docModel: "fake", asrModel: "fake" }, new Date());
    expect(pub.map((f) => f.path)).toEqual(expect.arrayContaining(["summary.md", "summary.json"]));
    const meta = JSON.parse(String(pub.find((f) => f.path === "meta.json")!.data)) as PublicMeta;
    expect(meta.usage?.costUsd).toBe(0.024);
  });

  it("a failed summary does not fail the meeting; the live view is off without LIVE_SECRET", async () => {
    const env = setup({ summarize: true, summaryFails: true });
    const r = await env.manager.start(GUILD, CHANNEL, PARV.userId);
    if (r.kind !== "created") throw new Error(r.kind);
    const m = r.meeting;
    const off = createApi({ manager: env.manager, secret: SECRET, sink: env.sink, ready: () => null, health: async () => ({ ok: true }) });
    expect((await off.request(`/live/${m.manifest.slug}`, { headers: { "X-Live-Secret": "anything" } })).status).toBe(503);
    env.speak(env.sources[0]!, 1000, 1500);
    await env.pause(1000);
    await vi.waitFor(() => expect(m.lines).toHaveLength(1));
    env.sources[0]!.setHumans(0);
    await vi.waitFor(() => expect(m.status).not.toBe("recording"));
    await m.whenFinished();
    expect(m.status).toBe("done");
    expect(env.summaries).toHaveLength(1);
    expect(m.manifest.outputs.summary ?? null).toBeNull();
    expect(m.manifest.outputs.doc).toBeTruthy();
  });

  it("a restored meeting carries the spend from before the restart", async () => {
    const env = setup();
    const r = await env.manager.start(GUILD, CHANNEL, PARV.userId);
    if (r.kind !== "created") throw new Error(r.kind);
    const m = r.meeting;
    env.speak(env.sources[0]!, 1000, 1500);
    await env.pause(1000);
    await vi.waitFor(() => expect(m.view().usage.byRole.scribe.calls).toBe(1), { timeout: 3000 });
    await m.suspend();
    const files = (await env.sink.get(m.id))!;
    const { Meeting } = await import("../src/voice/meeting.js");
    const restored = Meeting.restore(
      { meetingsDir: join(env.root, "meetings2"), sink: env.sink, asr: new FakeAsr(), source: new ScriptedVoiceSource([PARV]), agent: () => null, agentNote: "test", config: DEFAULT_MEETING_CONFIG, log: () => {} },
      files,
    );
    expect(restored.usage().byRole.scribe).toMatchObject({ calls: 1, costUsd: 0.01 });
    restored.session.dispose();
  });
});
