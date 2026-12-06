/**
 * A finished Discord meeting on disk, as Meeting writes it (manifest, live and final transcript,
 * audio, final doc state, events, doc and diagram), built through the real reducer and renderers
 * without any model call. Used by the publish and site tests and by scripts/publish-fixture.ts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Op, OpName, OpInput } from "../../src/core/ops.js";
import { applyOp } from "../../src/core/reducer.js";
import { toMarkdown, toMermaid } from "../../src/core/render.js";
import { emptyState, formatTs, type ChangeEvent, type DocState, type Source, type Utterance } from "../../src/core/types.js";
import { emptyUsage } from "../../src/agent/llm.js";
import { groundSummary, summaryMarkdown, type MeetingSummary, type SummaryDraft } from "../../src/agent/summary.js";
import { newManifest } from "../../src/voice/meeting.js";
import type { LiveLine, MeetingManifest } from "../../src/voice/types.js";

export const FIXTURE_GUILD = "1454227059818762292";
export const FIXTURE_CHANNEL = "1460000000000000001";
export const FIXTURE_PEOPLE = [
  { userId: "1460000000000000101", name: "Asha" },
  { userId: "1460000000000000102", name: "Ravi" },
  { userId: "1460000000000000103", name: "Meera" },
];

const SCRIPT: [number, number, string][] = [
  [4, 0, "This is a test meeting for the notes site, it is safe to delete."],
  [12, 1, "We need somewhere to keep the meeting notes that people can open from Discord."],
  [25, 2, "What if we put them in a Notion workspace?"],
  [38, 0, "Notion needs an account for everyone, so no to Notion."],
  [52, 1, "Let's push them to a private GitHub repo and let Vercel build a static page per meeting."],
  [66, 2, "Agreed, GitHub repo plus Vercel."],
  [80, 0, "Each page gets a long random link, that is the only protection for now."],
  [95, 1, "Do we need a login later? Not deciding that today."],
  [110, 2, "I'll check the Vercel deploy limits by Friday."],
  [124, 0, "Good, that's it for the test."],
];

export function fixtureUtterances(): Utterance[] {
  return SCRIPT.map(([t, who, text], idx) => ({ t, ts: formatTs(t), speaker: FIXTURE_PEOPLE[who]!.name, text, idx }));
}

export function fixtureState(): { state: DocState; events: ChangeEvent[] } {
  const transcript = fixtureUtterances();
  let state = emptyState();
  const events: ChangeEvent[] = [];
  const apply = <N extends OpName>(name: N, input: OpInput<N>, source: Source = "agent") => {
    const r = applyOp(state, { name, input } as Op, { source, transcript, meetingTime: 130, seq: events.length + 1, now: () => "2026-12-05T10:02:10.000Z" });
    if (!r.ok) throw new Error(`${name}: ${r.error}`);
    state = r.state;
    events.push(r.event);
  };
  apply("set_meeting_info", { title: "Test meeting, safe to delete", context: "A test of the meeting notes site: where notes live and how people open them.", ts: "00:00:04", quote: "a test meeting for the notes site" });
  apply("record_item", { id: "req-open-from-discord", kind: "requirement", title: "Notes open from Discord", detail: "People can open a meeting's notes from a link in Discord.", status: "accepted", ts: "00:00:12", quote: "people can open from Discord" });
  apply("record_item", { id: "dec-notion", kind: "decision", title: "Notes storage: Notion", detail: "Keep the notes in a Notion workspace.", status: "proposed", topic_title: "Notes storage", topic_question: "Where do meeting notes live?", ts: "00:00:25", quote: "put them in a Notion workspace" });
  apply("update_item", { id: "dec-notion", status: "rejected", reason: "Notion needs an account for everyone", ts: "00:00:38", quote: "Notion needs an account for everyone" });
  apply("record_item", { id: "dec-github-vercel", kind: "decision", title: "Notes storage: GitHub repo and Vercel", detail: "Push the notes to a private GitHub repo; Vercel builds a static page per meeting.", status: "accepted", topic: "top-notes-storage", reason: "No accounts needed to read a page", ts: "00:01:06", quote: "Agreed, GitHub repo plus Vercel" });
  apply("record_item", { id: "fact-random-link", kind: "fact", title: "Random links", detail: "Each page has a long random link, the only protection for now.", status: "accepted", ts: "00:01:20", quote: "Each page gets a long random link" });
  apply("record_item", { id: "q-login", kind: "open_question", title: "Login for the notes site", detail: "Whether the notes site needs a login later.", status: "open", ts: "00:01:35", quote: "Do we need a login later?" });
  apply("record_item", { id: "act-deploy-limits", kind: "action_item", title: "Check the Vercel deploy limits", detail: "Check the Vercel deploy limits.", status: "open", owner: "Meera", due: "Friday", ts: "00:01:50", quote: "check the Vercel deploy limits by Friday" });
  const basis = ["dec-github-vercel"];
  apply("upsert_component", { id: "cmp-kakashi", name: "Kakashi", type: "service", description: "Records the call and writes the notes.", basis }, "editor");
  apply("upsert_component", { id: "cmp-meetings-repo", name: "Meetings repo", type: "datastore", description: "Private GitHub repo with one folder per meeting.", basis }, "editor");
  apply("upsert_component", { id: "cmp-vercel", name: "Vercel", type: "external", description: "Builds and serves the static pages.", basis }, "editor");
  apply("upsert_component", { id: "cmp-reader", name: "Reader", type: "client", description: "Opens a meeting's page from Discord.", basis: ["req-open-from-discord"] }, "editor");
  apply("upsert_edge", { from: "cmp-kakashi", to: "cmp-meetings-repo", label: "push notes", basis }, "editor");
  apply("upsert_edge", { from: "cmp-meetings-repo", to: "cmp-vercel", label: "deploy", basis }, "editor");
  apply("upsert_edge", { from: "cmp-reader", to: "cmp-vercel", label: "open page", basis: ["req-open-from-discord"] }, "editor");
  apply("set_overview", { overview: "Notes go to a private GitHub repo and Vercel serves one static page per meeting, behind a long random link. A login may come later." }, "editor");
  return { state, events };
}

/** What the notes model would write for the fixture meeting. */
export const FIXTURE_DRAFT: SummaryDraft = {
  kind: "design",
  topics: [
    { heading: "Notes storage", points: ["Notion was turned down: it needs an account for everyone.", "Notes go to a private GitHub repo and Vercel builds a static page per meeting."] },
    { heading: "Access", points: ["Each page has a long random link, the only protection for now."] },
  ],
  decisions: [
    {
      text: "Keep the notes in a private GitHub repo, with Vercel building a static page per meeting.",
      reason: { text: "People can open a page from Discord without an account.", evidence: { ts: "00:00:12", quote: "that people can open from Discord" } },
      status: "firm",
      rejected: ["Notion: it needs an account for everyone"],
      evidence: { ts: "00:01:06", quote: "Agreed, GitHub repo plus Vercel" },
    },
  ],
  actionItems: [{ task: "Check the Vercel deploy limits", owner: "Meera", due: "Friday", dueSaid: "by Friday", evidence: { ts: "00:01:50", quote: "I'll check the Vercel deploy limits by Friday" } }],
  declined: [],
  openQuestions: ["Whether the notes site needs a login later."],
  tldr: "A test of where meeting notes should live. The team chose a private GitHub repo with one Vercel page per meeting behind a long random link, and turned down Notion because everyone would need an account.",
};

/** The notes of the fixture meeting, as src/agent/summary.ts stores them: the draft checked against the transcript. */
export const FIXTURE_SUMMARY: MeetingSummary = groundSummary(FIXTURE_DRAFT, fixtureUtterances(), {
  date: "2026-12-05",
  attendees: FIXTURE_PEOPLE.map((p) => p.name),
  durationSec: 131,
  coverage: { lines: SCRIPT.length, failedUtterances: 0, transcript: "final" },
});

/** Writes the meeting into meetingsDir/<id>/ and returns its manifest. Title: "Test meeting, safe to delete". */
export function writeFixtureMeeting(meetingsDir: string, opts: { id?: string; startedAt?: Date } = {}): { manifest: MeetingManifest; dir: string } {
  const startedAt = opts.startedAt ?? new Date("2026-12-05T10:00:00Z");
  const id = opts.id ?? "20261205-100000-f1x7ur";
  const dir = join(meetingsDir, id);
  const manifest = newManifest(id, FIXTURE_GUILD, FIXTURE_CHANNEL, FIXTURE_PEOPLE[0]!.userId, startedAt, dir);
  manifest.title = "Test meeting, safe to delete";
  manifest.channelName = "test-notes";
  manifest.status = "done";
  manifest.endedAt = new Date(startedAt.getTime() + 131_000).toISOString();
  manifest.stopReason = "api";
  FIXTURE_PEOPLE.forEach((p, i) => (manifest.speakers[p.userId] = { name: p.name, firstSec: 4 + i * 10 }));

  const lines: LiveLine[] = SCRIPT.map(([t, who, text], i) => {
    const p = FIXTURE_PEOPLE[who]!;
    return { t, end: t + 5, userId: p.userId, speaker: p.name, text, language: "en", audio: { file: `audio/${p.userId}/0000.pcm`, offset: i * 1000, bytes: 1000 } };
  });
  const { state, events } = fixtureState();
  const files: Record<string, string | Buffer> = {
    "transcript.jsonl": lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "events.jsonl": events.map((e) => JSON.stringify(e)).join("\n") + "\n",
    "state.json": JSON.stringify(state, null, 2),
    "design-doc.md": toMarkdown(state, { events }),
    "final/transcript.jsonl": lines.map((l) => JSON.stringify({ ...l, audio: null })).join("\n") + "\n",
    "final/transcript.md": `# ${manifest.title}\n\nGuild ${FIXTURE_GUILD}, channel ${FIXTURE_CHANNEL}.\n`,
    "final/state.json": JSON.stringify(state, null, 2),
    "final/events.jsonl": events.map((e) => JSON.stringify(e)).join("\n") + "\n",
    "final/design-doc.md": toMarkdown(state, { events }),
    "final/diagram.mmd": toMermaid(state),
    "final/summary.md": summaryMarkdown(manifest.title, FIXTURE_SUMMARY),
    "final/summary.json": JSON.stringify({ model: "anthropic/claude-sonnet-5-5", ...FIXTURE_SUMMARY }, null, 2),
  };
  for (const p of FIXTURE_PEOPLE) {
    files[`audio/${p.userId}/0000.pcm`] = Buffer.alloc(4000, 7);
    files[`audio/${p.userId}/0000.jsonl`] = JSON.stringify({ start: 4, end: 9, offset: 0, bytes: 4000 }) + "\n";
    manifest.audioFiles.push(`audio/${p.userId}/0000.pcm`, `audio/${p.userId}/0000.jsonl`);
  }
  manifest.final = { progress: 1, startedAt: manifest.endedAt, finishedAt: manifest.endedAt, lines: lines.length };
  Object.assign(manifest.outputs, {
    transcript: join(dir, "final/transcript.jsonl"),
    transcriptText: join(dir, "final/transcript.md"),
    doc: join(dir, "final/design-doc.md"),
    state: join(dir, "final/state.json"),
    events: join(dir, "final/events.jsonl"),
    diagram: join(dir, "final/diagram.mmd"),
    summary: join(dir, "final/summary.md"),
    summaryJson: join(dir, "final/summary.json"),
  });
  const u = (inputTokens: number, outputTokens: number, costUsd: number, calls: number) => ({ ...emptyUsage(), inputTokens, outputTokens, costUsd, calls });
  manifest.usage = {
    byRole: { scribe: u(9000, 1200, 0.03, 6), editor: u(5000, 900, 0.001, 3), consolidation: emptyUsage(), review: u(4000, 600, 0.014, 1), decider: emptyUsage(), summary: u(2500, 500, 0.01, 1) },
    total: u(20500, 3200, 0.055, 11),
  };
  files["meeting.json"] = JSON.stringify(manifest, null, 2);
  for (const [rel, data] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), data);
  }
  return { manifest, dir };
}
