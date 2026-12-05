/**
 * The team vocabulary (canonical spellings for the doc agents, hotwords for Whisper) and the
 * end-of-meeting summary's grounding and markdown. No network.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { configFromEnv } from "../src/agent/index.js";
import { groundSummary, summaryConfigFromEnv, summaryMarkdown, type MeetingSummary } from "../src/agent/summary.js";
import { loadVocabulary, parseVocabularyEnv, parseVocabularyFile, vocabularyPrompt } from "../src/agent/vocab.js";

const DEFAULT_FILE = resolve(import.meta.dirname, "..", "config", "vocabulary.txt");

describe("team vocabulary", () => {
  it("the default file has the team's names, with the forms the first call misheard", () => {
    const v = parseVocabularyFile(readFileSync(DEFAULT_FILE, "utf8"));
    const terms = v.map((e) => e.term);
    for (const t of ["OpenClaw", "Kurama", "Kakashi", "T3 Code", "Claude Code", "Codex", "Maritime", "hp-2", "hp-3", "hp-4", "hp-5", "KnowIdea", "Discord", "GitHub", "Vercel", "Linear"]) expect(terms).toContain(t);
    // Most important names first: they must fit Whisper's hotword cap (about 300 characters).
    expect(terms.slice(0, 16).join(", ").length).toBeLessThan(300);
    const heard = (t: string) => v.find((e) => e.term === t)!.heard;
    expect(heard("OpenClaw")).toContain("open-claw");
    expect(heard("Claude Code")).toContain("cloud code");
    expect(heard("Codex")).toContain("codec");
    expect(heard("T3 Code")).toContain("T3 codes");
    expect(heard("hp-2")).toContain("HP2");
  });

  it("VOCAB adds entries ahead of the file; the same term merges its misheard forms", () => {
    const dir = mkdtempSync(join(tmpdir(), "vocab-"));
    writeFileSync(join(dir, "v.txt"), "# comment\nprompt: not a term\nOpenClaw = open-claw\nKurama\n");
    const v = loadVocabulary({ ASR_VOCAB_FILE: join(dir, "v.txt"), VOCAB: "Linear, openclaw = open clause; Vercel = Versal | Purcell" });
    expect(v).toEqual([
      { term: "Linear", heard: [] },
      { term: "openclaw", heard: ["open clause", "open-claw"] },
      { term: "Vercel", heard: ["Versal", "Purcell"] },
      { term: "Kurama", heard: [] },
    ]);
    expect(parseVocabularyEnv(undefined)).toEqual([]);
    expect(loadVocabulary({ ASR_VOCAB_FILE: join(dir, "missing.txt") }, join(dir, "missing.txt"))).toEqual([]);
  });

  it("renders a prompt block that names the canonical spelling and the misheard forms", () => {
    const block = vocabularyPrompt([
      { term: "Claude Code", heard: ["cloud code"] },
      { term: "Linear", heard: [] },
    ]);
    expect(block).toContain("## Team vocabulary");
    expect(block).toContain('- Claude Code (may be transcribed as: "cloud code")');
    expect(block).toContain("- Linear");
    expect(vocabularyPrompt([])).toBe("");
  });

  it("is off for the CLI and the eval (configFromEnv), and passed through when the service sets it", () => {
    expect(configFromEnv().vocabulary).toBe("");
    expect(configFromEnv({ vocabulary: "## Team vocabulary\n- Codex" }).vocabulary).toContain("Codex");
  });
});

describe("end-of-meeting summary", () => {
  const transcript = [
    { t: 10, ts: "00:00:10", speaker: "Parv", text: "Kurama runs on the agent box. I'll write the setup doc by Friday." },
    { t: 40, ts: "00:00:40", speaker: "Asha Rao", text: "Ravi can look at the sandbox reliability." },
  ];
  const model: MeetingSummary = {
    tldr: "  Parv described the agent box.  ",
    topics: [
      { heading: "Agent box", points: ["Kurama runs on the agent box.", " "] },
      { heading: "Empty", points: [] },
    ],
    decisions: [],
    actionItems: [
      { task: "Write the setup doc", owner: "Parv", due: "Friday" },
      { task: "Look at sandbox reliability", owner: "Ravi", due: "next week" },
      { task: "Order lunch", owner: "Meera", due: null },
      { task: "Invite Asha", owner: "Asha", due: "" },
    ],
    openQuestions: ["", "Why are the sandboxes unreliable?"],
    nextSteps: [],
  };

  it("keeps owners who spoke or were named and dates that were said; clears the rest", () => {
    const s = groundSummary(model, transcript);
    expect(s.tldr).toBe("Parv described the agent box.");
    expect(s.topics).toEqual([{ heading: "Agent box", points: ["Kurama runs on the agent box."] }]);
    expect(s.actionItems).toEqual([
      { task: "Write the setup doc", owner: "Parv", due: "Friday" },
      // Ravi was named in the call; "next week" was never said.
      { task: "Look at sandbox reliability", owner: "Ravi", due: null },
      // Nobody named Meera: the owner is not invented.
      { task: "Order lunch", owner: null, due: null },
      // "Asha" for the speaker "Asha Rao".
      { task: "Invite Asha", owner: "Asha", due: null },
    ]);
    expect(s.openQuestions).toEqual(["Why are the sandboxes unreliable?"]);
  });

  it("renders the sections that have content, in order", () => {
    const md = summaryMarkdown("Agent box walkthrough", groundSummary(model, transcript));
    expect(md.split("\n").filter((l) => l.startsWith("#"))).toEqual(["# Agent box walkthrough", "## TL;DR", "## Key points", "### Agent box", "## Action items", "## Open questions"]);
    expect(md).toContain("- [ ] **Parv**: Write the setup doc (due Friday)");
    expect(md).toContain("- [ ] Order lunch");
    expect(md).not.toContain("## Decisions");
  });

  it("defaults to Sonnet 5.5 at low effort; SUMMARY_MODEL and SUMMARY_EFFORT override", () => {
    const keep = { m: process.env.SUMMARY_MODEL, e: process.env.SUMMARY_EFFORT };
    try {
      delete process.env.SUMMARY_MODEL;
      delete process.env.SUMMARY_EFFORT;
      expect(summaryConfigFromEnv()).toMatchObject({ model: "anthropic/claude-sonnet-5-5", effort: "low" });
      process.env.SUMMARY_MODEL = "anthropic/claude-haiku-5-5";
      process.env.SUMMARY_EFFORT = "medium";
      expect(summaryConfigFromEnv("v")).toEqual({ model: "anthropic/claude-haiku-5-5", effort: "medium", vocabulary: "v" });
    } finally {
      if (keep.m === undefined) delete process.env.SUMMARY_MODEL;
      else process.env.SUMMARY_MODEL = keep.m;
      if (keep.e === undefined) delete process.env.SUMMARY_EFFORT;
      else process.env.SUMMARY_EFFORT = keep.e;
    }
  });
});
