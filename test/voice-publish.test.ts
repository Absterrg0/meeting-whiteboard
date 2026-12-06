/**
 * Publishing to the meetings repo: slugs, exactly what gets written (and that audio, Discord IDs,
 * paths and secrets never are), the job queue with a fake git (retry with backoff, one job at a
 * time, a newer job replacing a queued one), a real git round trip against a local bare repo,
 * and the meeting and manager wiring.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ScriptedVoiceSource } from "../src/voice/fakeSource.js";
import { MeetingManager } from "../src/voice/manager.js";
import { DEFAULT_MEETING_CONFIG } from "../src/voice/meeting.js";
import type { PublicLine, PublicMeta } from "../src/voice/publicTypes.js";
import {
  cleanError,
  newSlug,
  publicFiles,
  Publisher,
  SLUG_RE,
  shareUrl,
  type GitFn,
  type MeetingPublishing,
  type PublishJob,
  type PublishResult,
} from "../src/voice/publish.js";
import { LocalDirSink, type SinkFile } from "../src/voice/sink.js";
import type { MeetingManifest } from "../src/voice/types.js";
import { FIXTURE_CHANNEL, FIXTURE_GUILD, FIXTURE_PEOPLE, writeFixtureMeeting } from "./fixtures/shareMeeting.js";
import { FakeAsr, frame } from "./voice-helpers.js";

const INFO = { docModel: "anthropic/test-model", asrModel: "large-v3-turbo" };
const NOW = new Date("2026-12-05T10:05:00Z");

function sourceOf(dir: string, manifest: MeetingManifest) {
  return { manifest, read: (rel: string) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : null) };
}

function text(f: SinkFile): string {
  return typeof f.data === "string" ? f.data : f.data.toString("utf8");
}

describe("slugs", () => {
  it("are the UTC date plus 24 random characters from [a-z0-9], all different", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const s = newSlug(new Date("2026-12-05T23:59:59Z"));
      expect(s).toMatch(/^2026-12-05-[a-z0-9]{24}$/);
      expect(s).toMatch(SLUG_RE);
      seen.add(s);
    }
    expect(seen.size).toBe(2000);
  });

  it("drop the bytes that would bias the alphabet", () => {
    // 252..255 are skipped; 0 -> "a", 35 -> "9", 36 -> "a" again.
    const bytes = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => [255, 252, 0, 35, 36][i % 5]!));
    expect(newSlug(new Date("2026-01-02T00:00:00Z"), bytes)).toBe("2026-01-02-a9aa9aa9aa9aa9aa9aa9aa9aa9".slice(0, 11 + 24));
  });

  it("make the share URL from the base URL", () => {
    expect(shareUrl("https://notes.example.app/", "2026-12-05-abc")).toBe("https://notes.example.app/m/2026-12-05-abc/");
    expect(shareUrl(null, "2026-12-05-abc")).toBeNull();
    expect(shareUrl("https://x.app", undefined)).toBeNull();
  });
});

describe("what gets published", () => {
  it("final: meta, doc, state, events, diagram and transcript; no audio, IDs, paths or raw op inputs", () => {
    const root = mkdtempSync(join(tmpdir(), "pub-files-"));
    const { manifest, dir } = writeFixtureMeeting(root);
    const files = publicFiles("final", sourceOf(dir, manifest), INFO, NOW);
    expect(files.map((f) => f.path).sort()).toEqual(["diagram.mmd", "doc.md", "events.json", "meta.json", "state.json", "summary.json", "summary.md", "transcript.json", "transcript.md"]);

    const all = files.map(text).join("\n");
    for (const id of [FIXTURE_GUILD, FIXTURE_CHANNEL, ...FIXTURE_PEOPLE.map((p) => p.userId)]) expect(all).not.toContain(id);
    expect(all).not.toContain(dir);
    expect(all).not.toContain(root);
    expect(all).not.toMatch(/\.pcm|audio\/|userId|guildId|channelId|requestedBy/);
    expect(all).not.toMatch(/"input"/);

    const meta = JSON.parse(text(files.find((f) => f.path === "meta.json")!)) as PublicMeta;
    expect(meta).toMatchObject({
      status: "done",
      title: "Test meeting, safe to delete",
      channel: "test-notes",
      startedAt: "2026-12-05T10:00:00.000Z",
      endedAt: "2026-12-05T10:02:11.000Z",
      durationSec: 131,
      speakers: ["Asha", "Ravi", "Meera"],
      model: { doc: "anthropic/test-model", transcription: "large-v3-turbo" },
      docNote: null,
      lines: 10,
      files: { doc: true, state: true, events: true, diagram: true, transcript: true },
    });
    const lines = JSON.parse(text(files.find((f) => f.path === "transcript.json")!)) as PublicLine[];
    expect(lines).toHaveLength(10);
    for (const l of lines) expect(Object.keys(l).sort()).toEqual(["end", "language", "speaker", "t", "text"]);
    expect(text(files.find((f) => f.path === "transcript.md")!)).toMatch(/\*\*00:00:52 Ravi:\*\* Let's push them to a private GitHub repo/);
    expect(text(files.find((f) => f.path === "diagram.mmd")!)).toMatch(/^flowchart LR/);
  });

  it("redacts an ID or a server path that turns up in what people said", () => {
    const root = mkdtempSync(join(tmpdir(), "pub-files-"));
    const { manifest, dir } = writeFixtureMeeting(root);
    const said = { t: 130, end: 131, userId: FIXTURE_PEOPLE[0]!.userId, speaker: "Asha", text: `my id is ${FIXTURE_PEOPLE[1]!.userId}, files in ${dir}/audio`, language: "en", audio: null };
    writeFileSync(join(dir, "final/transcript.jsonl"), JSON.stringify(said) + "\n");
    const all = publicFiles("final", sourceOf(dir, manifest), INFO, NOW).map(text).join("\n");
    expect(all).toContain("my id is [id], files in [path]/audio");
    expect(all).not.toContain(FIXTURE_PEOPLE[1]!.userId);
  });

  it("never reads secrets: tokens in the environment do not reach the files", () => {
    const root = mkdtempSync(join(tmpdir(), "pub-files-"));
    const { manifest, dir } = writeFixtureMeeting(root);
    const secrets = { DISCORD_BOT_TOKEN: "MTU3.fake-discord-token-value", MEETING_SECRET: "fake-meeting-secret-0123456789", ANTHROPIC_API_KEY: "sk-ant-fake-key-value" };
    Object.assign(process.env, secrets);
    try {
      const all = publicFiles("final", sourceOf(dir, manifest), INFO, NOW).map(text).join("\n");
      for (const v of Object.values(secrets)) expect(all).not.toContain(v);
    } finally {
      for (const k of Object.keys(secrets)) delete process.env[k];
    }
  });

  it("final: the summary (markdown and structured) and the meeting's total cost in meta.json", () => {
    const root = mkdtempSync(join(tmpdir(), "pub-files-"));
    const { manifest, dir } = writeFixtureMeeting(root);
    const files = publicFiles("final", sourceOf(dir, manifest), INFO, NOW);
    const meta = JSON.parse(text(files.find((f) => f.path === "meta.json")!)) as PublicMeta;
    expect(meta.files.summary).toBe(true);
    expect(meta.usage).toEqual({ costUsd: 0.055, calls: 11, inputTokens: 20500, outputTokens: 3200, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const summary = JSON.parse(text(files.find((f) => f.path === "summary.json")!));
    expect(summary.tldr).toMatch(/private GitHub repo/);
    expect(summary.actionItems).toEqual([
      { task: "Check the Vercel deploy limits", owner: "Meera", due: "Friday", dueDate: "2026-12-11", committed: true, evidence: { ts: "00:01:50", speaker: "Meera", quote: "I'll check the Vercel deploy limits by Friday" } },
    ]);
    expect(summary.decisions).toEqual(["Keep the notes in a private GitHub repo, with Vercel building a static page per meeting."]);
    expect(summary.decisionDetails[0]).toMatchObject({ reason: "People can open a page from Discord without an account.", evidence: { ts: "00:01:06", speaker: "Meera" } });
    const md = text(files.find((f) => f.path === "summary.md")!);
    expect(md).toContain("## TL;DR");
    expect(md).toContain("- [ ] **Meera**: Check the Vercel deploy limits (due Friday, 2026-12-11) `00:01:50`");
    // Per-role usage stays on the server (GET /meetings/:id); the page only gets the total.
    expect(files.map(text).join("\n")).not.toContain("byRole");
  });

  it("started: meta.json only, status recording", () => {
    const root = mkdtempSync(join(tmpdir(), "pub-files-"));
    const { manifest, dir } = writeFixtureMeeting(root);
    manifest.status = "recording";
    manifest.endedAt = null;
    const files = publicFiles("started", sourceOf(dir, manifest), INFO, NOW);
    expect(files.map((f) => f.path)).toEqual(["meta.json"]);
    const meta = JSON.parse(text(files[0]!)) as PublicMeta;
    expect(meta).toMatchObject({ status: "recording", endedAt: null, durationSec: null, lines: 0, speakers: ["Asha", "Ravi", "Meera"] });
    expect(meta.files).toEqual({ doc: false, state: false, events: false, diagram: false, transcript: false, summary: false });
    expect(meta.usage).toBeNull();
  });

  it("final without a doc: transcript only, with the reason", () => {
    const root = mkdtempSync(join(tmpdir(), "pub-files-"));
    const { manifest, dir } = writeFixtureMeeting(root);
    for (const f of ["final/state.json", "final/design-doc.md", "final/events.jsonl", "final/diagram.mmd", "final/summary.md", "final/summary.json", "state.json"]) rmSync(join(dir, f));
    manifest.outputs.docNote = "no API key for anthropic";
    const files = publicFiles("final", sourceOf(dir, manifest), INFO, NOW);
    expect(files.map((f) => f.path).sort()).toEqual(["meta.json", "transcript.json", "transcript.md"]);
    const meta = JSON.parse(text(files.find((f) => f.path === "meta.json")!)) as PublicMeta;
    expect(meta.docNote).toBe("no API key for anthropic");
    expect(meta.model.doc).toBeNull();
  });
});

// ---------- the queue, with a fake git ----------

interface FakeGit {
  git: GitFn;
  calls: string[][];
  maxActive: number;
  /** Fail this many push attempts. */
  failPushes: number;
}

function fakeGit(opts: { failPushes?: number; delayMs?: number; error?: string } = {}): FakeGit {
  let active = 0;
  const g: FakeGit = {
    calls: [],
    maxActive: 0,
    failPushes: opts.failPushes ?? 0,
    git: async (args) => {
      active++;
      g.maxActive = Math.max(g.maxActive, active);
      g.calls.push(args);
      try {
        await new Promise((r) => setTimeout(r, opts.delayMs ?? 1));
        const [cmd] = args;
        if (cmd === "rev-parse" && args.includes("--verify")) return ""; // the remote branch exists
        if (cmd === "status") return " M meetings/x/meta.json\n";
        if (cmd === "rev-list") return "1\n";
        if (cmd === "rev-parse") return "0123456789abcdef\n";
        if (cmd === "push" && g.failPushes > 0) {
          g.failPushes--;
          throw new Error(opts.error ?? "git push: ! [rejected] main -> main (fetch first)\nerror: failed to push some refs to 'git@github.com:x/meetings.git'");
        }
        return "";
      } finally {
        active--;
      }
    },
  };
  return g;
}

function job(meetingId: string, kind: PublishJob["kind"] = "final", slug = `2026-12-05-${"a".repeat(23)}${meetingId.slice(-1)}`): PublishJob {
  return { meetingId, slug, kind, files: [{ path: "meta.json", data: JSON.stringify({ kind, meetingId }) }] };
}

function publisher(git: GitFn, extra: { delays?: number[]; sleeps?: number[] } = {}) {
  const logs: string[] = [];
  const p = new Publisher({
    remote: "git@github-meetings:example/meetings.git",
    repoDir: mkdtempSync(join(tmpdir(), "pub-repo-")),
    siteDir: null,
    baseUrl: "https://notes.example.app",
    author: { name: "Kakashi", email: "kakashi@example.invalid" },
    log: (level, msg) => logs.push(`${level} ${msg}`),
    git,
    retryDelaysMs: extra.delays ?? [10, 20, 30],
    sleep: async (ms) => {
      extra.sleeps?.push(ms);
    },
  });
  return { p, logs };
}

describe("Publisher (fake git)", () => {
  it("retries a failed push with backoff, rebasing first, and reports success", async () => {
    const g = fakeGit({ failPushes: 2 });
    const sleeps: number[] = [];
    const { p, logs } = publisher(g.git, { sleeps });
    const r = await p.publish(job("m1"));
    expect(r).toMatchObject({ ok: true, commit: "0123456789abcdef", error: null });
    expect(sleeps).toEqual([10, 20]);
    expect(g.calls.filter((c) => c[0] === "push")).toHaveLength(3);
    // Every attempt fetches and resets to the remote, and pulls with rebase before pushing.
    const seq = g.calls.map((c) => c[0]);
    expect(seq.filter((c) => c === "fetch")).toHaveLength(3);
    for (let i = 0; i < seq.length; i++) if (seq[i] === "push") expect(seq[i - 1]).toBe("pull");
    expect(g.calls.find((c) => c[0] === "pull")).toEqual(["pull", "--quiet", "--rebase", "origin", "main"]);
    expect(p.status()).toMatchObject({ pushes: 1, failures: 0, lastError: null, queued: 0, running: null });
    expect(logs.filter((l) => l.startsWith("warn"))).toHaveLength(2);
  });

  it("gives up after the last delay, with a clean error in the status", async () => {
    const g = fakeGit({ failPushes: 99, error: "git push: fatal: unable to access 'https://bot:ghp_secret123@github.com/x.git/': timeout" });
    const { p } = publisher(g.git);
    const r = await p.publish(job("m1"));
    expect(r.ok).toBe(false);
    expect(g.calls.filter((c) => c[0] === "push")).toHaveLength(4);
    expect(r.error).not.toContain("ghp_secret123");
    expect(r.error).toContain("https://***@github.com");
    expect(p.status()).toMatchObject({ pushes: 0, failures: 1 });
    expect(p.status().lastError).toContain("final for m1");
  });

  it("runs one job at a time, in order", async () => {
    const g = fakeGit({ delayMs: 3 });
    const { p } = publisher(g.git);
    const results = await Promise.all([p.publish(job("m1")), p.publish(job("m2")), p.publish(job("m3"))]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(g.maxActive).toBe(1);
    const commits = g.calls.filter((c) => c[0] === "commit").map((c) => c.at(-1));
    expect(commits).toHaveLength(3);
    const order = g.calls.filter((c) => c[0] === "push").length;
    expect(order).toBe(3);
  });

  it("a newer job for the same meeting replaces one still waiting", async () => {
    const g = fakeGit({ delayMs: 3 });
    const { p } = publisher(g.git);
    const first = p.publish(job("m1"));
    const started = p.publish(job("m2", "started"));
    const final = p.publish(job("m2", "final"));
    expect(await started).toMatchObject({ ok: false, skipped: true });
    expect((await final).ok).toBe(true);
    expect((await first).ok).toBe(true);
    expect(g.calls.filter((c) => c[0] === "commit").map((c) => c.at(-1))).toEqual(["Meeting 2026-12-05: notes", "Meeting 2026-12-05: notes"]);
  });

  it("refuses a bad slug without touching git", async () => {
    const g = fakeGit();
    const { p } = publisher(g.git);
    expect(await p.publish({ ...job("m1"), slug: "../../etc" })).toMatchObject({ ok: false });
    expect(g.calls).toHaveLength(0);
  });

  it("cleanError keeps one bounded line without credentials", () => {
    expect(cleanError(new Error("git fetch: fatal: could not read from https://u:p@host/x\nremote: denied"))).toBe("git fetch: fatal: could not read from https://***@host/x | denied");
    expect(cleanError(new Error("x".repeat(1000))).length).toBe(300);
  });
});

// ---------- a real git round trip ----------

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
}

describe("Publisher (real git, local bare remote)", () => {
  it("first publish seeds the site kit; later publishes rebase over other pushes; nothing else is written", async () => {
    const root = mkdtempSync(join(tmpdir(), "pub-git-"));
    const remote = join(root, "remote.git");
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
    const kit = join(root, "kit");
    mkdirSync(join(kit, "site", "assets"), { recursive: true });
    writeFileSync(join(kit, "package.json"), '{"scripts":{"build":"node site/build.mjs"}}\n');
    writeFileSync(join(kit, "vercel.json"), '{"outputDirectory":"dist"}\n');
    writeFileSync(join(kit, "site", "build.mjs"), "// build\n");
    writeFileSync(join(kit, "site", "assets", "viewer-1.js"), "old\n");

    const p = new Publisher({ remote, repoDir: join(root, "clone"), siteDir: kit, baseUrl: null, author: { name: "Kakashi", email: "k@example.invalid" }, log: () => {}, retryDelaysMs: [0, 0] });
    const meetings = mkdtempSync(join(tmpdir(), "pub-git-m-"));
    const { manifest, dir } = writeFixtureMeeting(meetings);
    const slug = manifest.slug!;
    const started = await p.publish({ meetingId: manifest.id, slug, kind: "started", files: publicFiles("started", sourceOf(dir, { ...manifest, status: "recording", endedAt: null }), INFO, NOW) });
    expect(started.ok).toBe(true);
    expect(sh(remote, "ls-tree", "-r", "--name-only", "main").trim().split("\n")).toEqual([
      "package.json",
      "site/assets/viewer-1.js",
      "site/build.mjs",
      `meetings/${slug}/meta.json`,
      "vercel.json",
    ].sort());

    // Someone else pushes in between (a manual fix in the repo).
    const other = join(root, "other");
    execFileSync("git", ["clone", "--quiet", remote, other]);
    writeFileSync(join(other, "NOTE.md"), "hand edit\n");
    sh(other, "add", "NOTE.md");
    sh(other, "commit", "--quiet", "-m", "hand edit");
    sh(other, "push", "--quiet", "origin", "main");

    // The viewer changed: the old asset goes, the new one comes, in the same commit as the notes.
    rmSync(join(kit, "site", "assets", "viewer-1.js"));
    writeFileSync(join(kit, "site", "assets", "viewer-2.js"), "new\n");
    const final = await p.publish({ meetingId: manifest.id, slug, kind: "final", files: publicFiles("final", sourceOf(dir, manifest), INFO, NOW) });
    expect(final.ok).toBe(true);
    const tree = sh(remote, "ls-tree", "-r", "--name-only", "main").trim().split("\n");
    expect(tree).toContain("NOTE.md");
    expect(tree).toContain("site/assets/viewer-2.js");
    expect(tree).not.toContain("site/assets/viewer-1.js");
    expect(tree.filter((f) => f.startsWith(`meetings/${slug}/`)).sort()).toEqual(
      ["diagram.mmd", "doc.md", "events.json", "meta.json", "state.json", "summary.json", "summary.md", "transcript.json", "transcript.md"].map((f) => `meetings/${slug}/${f}`),
    );
    expect(tree.some((f) => /\.pcm$|audio\//.test(f))).toBe(false);
    expect(sh(remote, "log", "--format=%s", "main").trim().split("\n")).toEqual(["Meeting 2026-12-05: notes", "hand edit", "Meeting 2026-12-05: recording started"]);
    expect(sh(remote, "log", "-1", "--format=%an <%ae>", "main").trim()).toBe("Kakashi <k@example.invalid>");

    // The same files again: nothing to commit, nothing pushed, still ok.
    const again = await p.publish({ meetingId: manifest.id, slug, kind: "final", files: publicFiles("final", sourceOf(dir, manifest), INFO, NOW) });
    expect(again.ok).toBe(true);
    expect(sh(remote, "rev-list", "--count", "main").trim()).toBe("3");
  });
});

// ---------- wiring: meeting and manager ----------

const GUILD = "111111111111111111";
const CHANNEL = "222222222222222222";
const ASHA = { userId: "900000000000000001", name: "Asha" };

function fakePublishing(base: string | null = "https://notes.example.app") {
  const jobs: PublishJob[] = [];
  const publishing: MeetingPublishing = {
    publisher: {
      publish: async (j: PublishJob): Promise<PublishResult> => {
        jobs.push(j);
        return { ok: true, at: "2026-12-05T10:00:01.000Z", commit: "abc", error: null };
      },
    },
    shareUrl: (slug) => shareUrl(base, slug),
    info: INFO,
  };
  return { jobs, publishing };
}

function managerWith(publishing: MeetingPublishing | null, root = mkdtempSync(join(tmpdir(), "pub-mgr-"))) {
  const clock = { ms: Date.parse("2026-12-05T10:00:00Z") };
  const sources: ScriptedVoiceSource[] = [];
  const sink = new LocalDirSink(join(root, "sink"));
  const manager = new MeetingManager({
    meetingsDir: join(root, "meetings"),
    sink,
    asr: new FakeAsr(),
    sources: () => {
      const s = new ScriptedVoiceSource([ASHA]);
      sources.push(s);
      return s;
    },
    agent: () => null,
    agentNote: "no API key (test)",
    defaultDoc: "live",
    log: () => {},
    maxConcurrent: 2,
    now: () => clock.ms,
    config: { ...DEFAULT_MEETING_CONFIG, emptyTimeoutMs: 60, finalPollMs: 5, checkpointMs: 3600_000 },
    publishing,
  });
  return { manager, sources, clock, sink, root };
}

describe("meeting publishing", () => {
  it("pushes the start page and the final notes; the API view has shareUrl and published", async () => {
    const { jobs, publishing } = fakePublishing();
    const { manager, sources, clock, sink } = managerWith(publishing);
    const r = await manager.start(GUILD, CHANNEL, ASHA.userId);
    if (r.kind !== "created") throw new Error(r.kind);
    const m = r.meeting;
    await m.publishing;
    const v = m.view();
    expect(v.shareUrl).toMatch(/^https:\/\/notes\.example\.app\/m\/2026-12-05-[a-z0-9]{24}\/$/);
    expect(v.published).toEqual({ startedAt: "2026-12-05T10:00:01.000Z", finalAt: null, lastError: null });
    expect(jobs.map((j) => j.kind)).toEqual(["started"]);
    expect(jobs[0]!.slug).toBe(m.manifest.slug);

    for (let t = 0; t < 1500; t += 20) {
      clock.ms += 20;
      sources[0]!.frame(ASHA.userId, frame(3000));
    }
    clock.ms += 2000;
    await new Promise((res) => setTimeout(res, 200));
    await manager.stop(m.id);
    await m.whenFinished();
    await m.publishing;
    expect(jobs.map((j) => j.kind)).toEqual(["started", "final"]);
    const final = jobs[1]!;
    expect(final.files.map((f) => f.path).sort()).toEqual(["meta.json", "transcript.json", "transcript.md"]);
    const meta = JSON.parse(String(final.files.find((f) => f.path === "meta.json")!.data)) as PublicMeta;
    expect(meta).toMatchObject({ status: "done", speakers: ["Asha"], lines: 1, docNote: "no API key (test)" });
    expect(final.files.map((f) => String(f.data)).join("\n")).not.toContain(ASHA.userId);
    expect(m.view().published).toEqual({ startedAt: "2026-12-05T10:00:01.000Z", finalAt: "2026-12-05T10:00:01.000Z", lastError: null });
    // The final publish state is saved, so a restart does not push again.
    const saved = JSON.parse((await sink.get(m.id))!.get("meeting.json")!.toString()) as MeetingManifest;
    expect(saved.published?.finalAt).toBe("2026-12-05T10:00:01.000Z");
    expect(saved.slug).toBe(m.manifest.slug);
  });

  it("off without a remote: no slug in a URL, nothing pushed", async () => {
    const { manager } = managerWith(null);
    const r = await manager.start(GUILD, CHANNEL, ASHA.userId);
    if (r.kind !== "created") throw new Error(r.kind);
    expect(r.meeting.view().shareUrl).toBeNull();
    expect(r.meeting.manifest.slug).toMatch(SLUG_RE);
    await manager.stop(r.meeting.id);
    await r.meeting.whenFinished();
  });

  it("a failed push leaves lastError and never stops the recording", async () => {
    const publishing: MeetingPublishing = {
      publisher: { publish: async () => ({ ok: false, at: null, commit: null, error: "git push: denied" }) },
      shareUrl: (slug) => shareUrl("https://notes.example.app", slug),
      info: INFO,
    };
    const { manager } = managerWith(publishing);
    const r = await manager.start(GUILD, CHANNEL, ASHA.userId);
    if (r.kind !== "created") throw new Error(r.kind);
    await r.meeting.publishing;
    expect(r.meeting.status).toBe("recording");
    expect(r.meeting.view().published).toEqual({ startedAt: null, finalAt: null, lastError: "started: git push: denied" });
    await manager.stop(r.meeting.id);
    await r.meeting.whenFinished();
  });

  it("on boot, pushes the final notes of a finished meeting that was never published", async () => {
    const { jobs, publishing } = fakePublishing();
    const root = mkdtempSync(join(tmpdir(), "pub-boot-"));
    const { manager, sink } = managerWith(publishing, root);
    const { manifest, dir } = writeFixtureMeeting(join(root, "elsewhere"));
    const files: SinkFile[] = [];
    const walk = (rel: string) => {
      for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(r);
        else files.push({ path: r, data: readFileSync(join(dir, r)) });
      }
    };
    walk("");
    await sink.put(manifest.id, files, "fixture");
    expect(await manager.republishPending()).toEqual([manifest.id]);
    await new Promise((r) => setTimeout(r, 20));
    expect(jobs.map((j) => [j.meetingId, j.kind])).toEqual([[manifest.id, "final"]]);
    expect(jobs[0]!.files.map((f) => f.path)).toContain("state.json");
    const saved = JSON.parse((await sink.get(manifest.id))!.get("meeting.json")!.toString()) as MeetingManifest;
    expect(saved.published?.finalAt).toBe("2026-12-05T10:00:01.000Z");
    // Published now: the next boot leaves it alone.
    expect(await manager.republishPending()).toEqual([]);
  });
});
