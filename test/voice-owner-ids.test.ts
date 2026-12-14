/**
 * Who owns an action item, as a Discord user id: in GET /meetings/:id, in the stored notes and
 * in the published summary.json (the page's embedded data), so a reader can ping the owner
 * without matching names. Everything else that is published stays free of ids.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SummaryInput } from "../src/agent/summary.js";
import { knownSpeakers, ownerIdFor } from "../src/voice/owners.js";
import { publicFiles } from "../src/voice/publish.js";
import { FakeAsr, fakeNotes } from "./voice-helpers.js";
import { CHANNEL, GUILD, OKELLO, setup, TAMSIN } from "./voice-notes-helpers.js";

interface Item {
  task: string;
  owner: string | null;
  ownerId: string | null;
  committed: boolean;
}
interface View {
  id: string;
  status: string;
  speakers: { userId: string; name: string; label: string }[];
  summary: { tldr: string; decisions: string[]; actionItems: Item[] } | null;
}

/** Notes with three action items: one for a speaker, one for someone who was named and not in the call, one for nobody. */
const notes = (input: SummaryInput) => {
  const [tamsin, okello] = input.transcript;
  return fakeNotes(input, {
    draft: {
      actionItems: [
        { task: "Update the release calendar", owner: "Okello", due: null, dueSaid: null, evidence: { ts: okello!.ts, quote: "I'll update the release calendar" } },
        { task: "Add Brigid to the runner dashboard", owner: "Lorcan", due: null, dueSaid: null, evidence: { ts: tamsin!.ts, quote: "Lorcan should add Brigid to the runner dashboard" } },
        { task: "Write the note to support", owner: null, due: null, dueSaid: null, evidence: { ts: tamsin!.ts, quote: "somebody should write to support" } },
      ],
    },
  });
};

async function finishedMeeting(opts: Parameters<typeof setup>[0] = {}) {
  const asr = new FakeAsr();
  asr.finalText = { 1000: "Lorcan should add Brigid to the runner dashboard, and somebody should write to support.", 2000: "I'll update the release calendar." };
  const env = setup({ summarize: async (input) => notes(input), asr, ...opts });
  const started = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Tamsin" } });
  const m = await env.talkAndLeave(((await started.json()) as { id: string }).id);
  return { env, m };
}

describe("owner ids: matching an owner to a speaker", () => {
  const speakers = knownSpeakers({
    "910000000000000001": { name: "Tamsin Hale", firstSec: 0 },
    "910000000000000002": { name: "Okello", firstSec: 4 },
    "910000000000000003": { name: "Sam", firstSec: 9 },
    "910000000000000004": { name: "Sam", firstSec: 12 },
  });

  it("matches the label, the display name, or one word of it", () => {
    expect(ownerIdFor("Okello", speakers)).toBe("910000000000000002");
    expect(ownerIdFor("  okello ", speakers)).toBe("910000000000000002");
    expect(ownerIdFor("Tamsin Hale", speakers)).toBe("910000000000000001");
    expect(ownerIdFor("Tamsin", speakers)).toBe("910000000000000001");
    // The notes used a fuller name than Discord shows.
    expect(ownerIdFor("Okello Obi", speakers)).toBe("910000000000000002");
  });

  it("gives null instead of a guess", () => {
    // Two people share the name: only the label that tells them apart matches.
    expect(ownerIdFor("Sam", speakers)).toBeNull();
    expect(ownerIdFor("Sam (0003)", speakers)).toBe("910000000000000003");
    // Not in the call, no owner, and a name that only starts like a speaker's.
    expect(ownerIdFor("Lorcan", speakers)).toBeNull();
    expect(ownerIdFor(null, speakers)).toBeNull();
    expect(ownerIdFor("Tam", speakers)).toBeNull();
    expect(ownerIdFor("the team", speakers)).toBeNull();
  });
});

describe("owner ids: what a reader gets", () => {
  it("GET /meetings/:id returns the notes with each owner's Discord id when the owner spoke", async () => {
    const { env, m } = await finishedMeeting();
    const view = (await (await env.call(`/meetings/${m.id}`)).json()) as View;
    expect(view.status).toBe("done");
    expect(view.summary).toMatchObject({ tldr: "The release moves to Monday.", decisions: ["Ship 4.2 on Monday."] });
    expect(view.summary!.actionItems.map((a) => [a.owner, a.ownerId, a.committed])).toEqual([
      ["Okello", OKELLO.userId, true],
      // Lorcan was named and never spoke: the name stays, there is no id to give.
      ["Lorcan", null, false],
      [null, null, false],
    ]);
    // The stored notes carry the same.
    expect((JSON.parse(readFileSync(m.manifest.outputs.summaryJson!, "utf8")) as View["summary"])!.actionItems[0]).toMatchObject({ owner: "Okello", ownerId: OKELLO.userId });
    // While a meeting has no notes the field is null, not missing.
    const env2 = setup();
    const started = (await (await env2.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Tamsin" } })).json()) as View;
    expect(started.summary).toBeNull();
    await env2.manager.shutdown();
  });

  it("after a restart the same request answers from the stored files, in the same shape", async () => {
    const { env, m } = await finishedMeeting();
    const before = (await (await env.call(`/meetings/${m.id}`)).json()) as View;
    // A new service over the same storage: the meeting is not in memory any more.
    const restarted = setup({ root: env.root });
    expect(restarted.manager.get(m.id)).toBeUndefined();
    const res = await restarted.call(`/meetings/${m.id}`);
    expect(res.status).toBe(200);
    const after = (await res.json()) as View & { shareUrl: string | null };
    expect(after.status).toBe("done");
    // Speakers are a list here too (a reader that maps over them must not break after a restart).
    expect(after.speakers).toEqual(before.speakers);
    expect(after.speakers).toEqual([
      { userId: TAMSIN.userId, name: "Tamsin", label: "Tamsin" },
      { userId: OKELLO.userId, name: "Okello", label: "Okello" },
    ]);
    expect(after.summary).toEqual(before.summary);
    expect(after.shareUrl).toMatch(/^https:\/\/notes\.example\.app\/m\//);
    // The notes as text are there too (it was a 404 for a meeting that is not in memory).
    const doc = await restarted.call(`/meetings/${m.id}/doc`);
    expect(doc.status).toBe(200);
    expect(await doc.text()).toBe(await (await env.call(`/meetings/${m.id}/doc`)).text());
    expect((await restarted.call("/meetings/nope/doc")).status).toBe(404);
  });

  it("the published summary.json carries the owner's id, and no other id is published anywhere", async () => {
    const { env, m } = await finishedMeeting();
    const files = env.published();
    const summary = JSON.parse(files.get("summary.json")!) as View["summary"];
    expect(summary!.actionItems.map((a) => a.ownerId)).toEqual([OKELLO.userId, null, null]);
    // What Kurama parses is still there, with its types.
    expect(summary!.actionItems[0]).toMatchObject({ task: "Update the release calendar", owner: "Okello" });
    for (const [path, data] of files) {
      const text = path === "summary.json" ? data.replace(`"ownerId":"${OKELLO.userId}"`, "") : data;
      for (const id of [GUILD, CHANNEL, TAMSIN.userId, OKELLO.userId]) expect(text, `${path} has ${id}`).not.toContain(id);
    }

    // An id that turns up in the text of the notes is still redacted, and an ownerId that is not a speaker's is dropped.
    const stored = JSON.parse(readFileSync(m.manifest.outputs.summaryJson!, "utf8")) as { actionItems: Item[] };
    stored.actionItems[0]!.task = `Ping <@${OKELLO.userId}> about the calendar`;
    stored.actionItems[1]!.ownerId = "999999999999999999";
    const read = (rel: string) => (rel === "final/summary.json" ? JSON.stringify(stored) : rel === "final/summary.md" ? "# Notes" : null);
    const out = publicFiles("final", { manifest: m.manifest, read }, { docModel: null, asrModel: null }, new Date());
    const tampered = JSON.parse(String(out.find((f) => f.path === "summary.json")!.data)) as { actionItems: Item[] };
    expect(tampered.actionItems[0]).toMatchObject({ task: "Ping <@[id]> about the calendar", ownerId: OKELLO.userId });
    expect(tampered.actionItems[1]!.ownerId).toBeNull();
  });

  it("PUBLISH_OWNER_IDS=off publishes no id; the API still returns them", async () => {
    const { env, m } = await finishedMeeting({ ownerIds: false });
    const summary = JSON.parse(env.published().get("summary.json")!) as View["summary"];
    expect(summary!.actionItems.map((a) => [a.owner, a.ownerId])).toEqual([
      ["Okello", null],
      ["Lorcan", null],
      [null, null],
    ]);
    for (const [path, data] of env.published()) expect(data, path).not.toContain(OKELLO.userId);
    const view = (await (await env.call(`/meetings/${m.id}`)).json()) as View;
    expect(view.summary!.actionItems[0]!.ownerId).toBe(OKELLO.userId);
  });
});
