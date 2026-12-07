/**
 * Grades a live-doc replay (livedoc.ts) of the README's eval meetings in code, with no judge.
 *
 *   pnpm exec tsx bench/asr/bakeoff/livedoc_eval_grade.ts ~/bake/livedoc/runs/<run> [...]
 *
 * For each <run>/<meeting>/state.json whose meeting has an expected/<meeting>.json:
 *  - the expected file's deterministic checks (doc and diagram regexes), graded exactly as
 *    `pnpm eval` grades them (gradeDeterministic over design-doc.md and the agreed diagram);
 *  - the structured checks in keys/eval/<meeting>.json (see its README), read against the items.
 * The `llm` checks are not graded. Writes <meeting>/grade-eval.json and prints one JSON line each.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gradeDeterministic } from "../../../src/eval.js";
import { toMermaid } from "../../../src/core/render.js";
import type { DocState, Item } from "../../../src/core/types.js";

const HERE = resolve(import.meta.dirname);
const REPO = resolve(HERE, "../../..");
const DECLINE = "declin|turned (it )?down|turn(s|ed)? down|refus|said no|can'?t take|won'?t take|will not take|cannot take|not take|pass(ed)? on|instead of";

type KeyCheck =
  | { id: string; type: "action"; task: string; owner: string; due?: string }
  | { id: string; type: "declined"; task: string; by: string }
  | { id: string; type: "decision" | "no_decision" | "open" | "no_item"; all: string[]; unless?: string }
  | { id: string; type: "no_action"; task: string };

const rx = (p: string, s: string) => new RegExp(p, "i").test(s ?? "");
const LIVE = (i: Item) => !["proposed", "rejected", "superseded", "dropped"].includes(i.status);

function itemText(i: Item, s: DocState): string {
  const t = i.topic ? s.topics[i.topic] : undefined;
  return [i.title, i.detail, i.reason ?? "", i.owner ?? "", i.due ?? "", t?.title ?? "", t?.question ?? ""].join(" ");
}
const historyText = (i: Item) => i.history.map((h) => `${h.from ?? ""} ${h.to ?? ""} ${h.reason ?? ""}`).join(" ");

export function keyCheck(c: KeyCheck, s: DocState): boolean {
  const items = s.order.items.map((id) => s.items[id]!);
  const td = (i: Item) => `${i.title} ${i.detail}`;
  const tdr = (i: Item) => `${i.title} ${i.detail} ${i.reason ?? ""}`;
  switch (c.type) {
    case "action":
      return items.some(
        (i) => i.kind === "action_item" && ["open", "done"].includes(i.status) && rx(c.task, td(i)) && (i.owner ?? "").trim().toLowerCase() === c.owner.toLowerCase() && (!c.due || rx(c.due, i.due ?? "")),
      );
    case "declined": {
      const by = c.by.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`\\b${by}\\b[^.]*(${DECLINE})|(${DECLINE})[^.]*\\b${by}\\b`, "i");
      return items.some((i) => rx(c.task, td(i)) && re.test(`${itemText(i, s)} ${historyText(i)}`));
    }
    case "decision":
      return items.some((i) => LIVE(i) && c.all.every((p) => rx(p, tdr(i))));
    case "no_decision":
      return !items.some((i) => i.kind === "decision" && ["accepted", "tentative"].includes(i.status) && c.all.every((p) => rx(p, td(i))) && !rx(c.unless ?? "$^", td(i)));
    case "open":
      return items.some((i) => i.kind === "open_question" && i.status === "open" && c.all.every((p) => rx(p, td(i))));
    case "no_item":
      return !items.some((i) => LIVE(i) && c.all.every((p) => rx(p, td(i))));
    case "no_action":
      return !items.some((i) => i.kind === "action_item" && ["open", "done"].includes(i.status) && rx(c.task, td(i)));
  }
}

export function gradeEval(meeting: string, state: DocState, markdown: string) {
  const expected = JSON.parse(readFileSync(join(REPO, "expected", `${meeting}.json`), "utf8")) as { checks: { type: string; id: string }[] };
  const mermaid = toMermaid(state);
  const det = expected.checks.filter((c) => c.type !== "llm").map((c) => gradeDeterministic(c as Parameters<typeof gradeDeterministic>[0], markdown, mermaid));
  const keyPath = join(HERE, "keys", "eval", `${meeting}.json`);
  const keys = existsSync(keyPath) ? (JSON.parse(readFileSync(keyPath, "utf8")) as { checks: KeyCheck[] }).checks : [];
  const key = keys.map((c) => ({ id: c.id, pass: keyCheck(c, state) }));
  return {
    det: det.filter((r) => r.pass).length,
    det_of: det.length,
    key: key.filter((r) => r.pass).length,
    key_of: key.length,
    checks: det.filter((r) => r.pass).length + key.filter((r) => r.pass).length,
    checks_of: det.length + key.length,
    failed: [...det.filter((r) => !r.pass).map((r) => `${r.id}: ${r.reason}`), ...key.filter((r) => !r.pass).map((r) => r.id)],
    items: state.order.items.length,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  for (const run of process.argv.slice(2)) {
    for (const d of readdirSync(run).sort()) {
      const dir = join(run, d);
      if (!existsSync(join(dir, "state.json")) || !existsSync(join(REPO, "expected", `${d}.json`))) continue;
      const g = gradeEval(d, JSON.parse(readFileSync(join(dir, "state.json"), "utf8")), readFileSync(join(dir, "design-doc.md"), "utf8"));
      writeFileSync(join(dir, "grade-eval.json"), JSON.stringify(g, null, 1));
      console.log(JSON.stringify({ run: run.split("/").filter(Boolean).at(-1), call: d, ...g }));
    }
  }
}
