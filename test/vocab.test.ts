/**
 * The team vocabulary (canonical spellings for the doc agents, hotwords for Whisper). No network.
 * The notes written after the call are tested in notes-summary.test.ts.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { configFromEnv } from "../src/agent/index.js";
import { loadVocabulary, parseVocabularyEnv, parseVocabularyFile, vocabularyPrompt } from "../src/agent/vocab.js";

const DEFAULT_FILE = resolve(import.meta.dirname, "..", "config", "vocabulary.txt");

describe("team vocabulary", () => {
  it("the default file has the team's people and products, with the forms the 2026-12-14 call misheard", () => {
    const text = readFileSync(DEFAULT_FILE, "utf8");
    const v = parseVocabularyFile(text);
    const terms = v.map((e) => e.term);
    const people = ["Parv", "Gurneesh", "Yatharth", "Brian"];
    for (const t of [...people, "Knowy", "KnowIdea", "Kurama", "Kakashi", "MCP", "OpenClaw", "T3 Code", "Claude Code", "Codex", "Discord", "GitHub", "Vercel", "Linear"]) expect(terms).toContain(t);
    // People and products first: they must fit Whisper's hotword cap (about 300 characters).
    const first = terms.slice(0, 16);
    expect(first.join(", ").length).toBeLessThan(300);
    for (const t of [...people, "Knowy", "KnowIdea", "Kurama", "Kakashi"]) expect(first).toContain(t);
    // Groq gets only the prompt line, so it must name the people and the products they discuss.
    const prompt = text.split("\n").find((l) => l.startsWith("prompt:"))!;
    for (const t of [...people, "Knowy", "Kurama", "Kakashi"]) expect(prompt).toContain(t);
    const heard = (t: string) => v.find((e) => e.term === t)!.heard;
    expect(heard("Knowy")).toContain("Novi");
    expect(heard("Gurneesh")).toContain("Garnish");
    expect(heard("MCP")).toContain("NSE");
    expect(heard("Kakashi")).toContain("Pekashi");
    expect(heard("OpenClaw")).toContain("open-claw");
    expect(heard("Claude Code")).toContain("cloud code");
    expect(heard("Codex")).toContain("codec");
    expect(heard("T3 Code")).toContain("T3 codes");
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
