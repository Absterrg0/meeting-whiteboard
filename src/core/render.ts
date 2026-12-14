/**
 * Projections of the doc state. No model calls here: the document and the
 * diagram are deterministic functions of the state and the event log, so a
 * value that was replaced can never linger in the doc.
 */
import { allOpenActions, docCounts, meetingWide, topicViews, type TopicStatus } from "./topics.js";
import type { ChangeEvent, Component, DocState, Edge, Item } from "./types.js";

/**
 * How a component or edge is drawn:
 *  - active: part of the agreed design (a live decision or requirement);
 *  - tbd: agreed that it exists, not yet what it is (an open question in its basis);
 *  - existing: part of today's system that people described (accepted facts only), drawn in
 *    its own style so it does not read as a decision or a proposal;
 *  - proposed: only proposals (hidden unless "show proposals");
 *  - retired: rejected, superseded or removed.
 */
export type ComponentVisibility = "active" | "tbd" | "existing" | "proposed" | "retired";

const LIVE = new Set(["accepted", "tentative"]);

/** Which items can put something in the agreed design. Facts describe today's system instead. */
function isLiveBasis(i: Item): boolean {
  return i.kind !== "fact" && LIVE.has(i.status);
}

/** A fact the team stated about how things work today. */
function isExistingBasis(i: Item): boolean {
  return i.kind === "fact" && i.status === "accepted";
}

/**
 * Visibility from a basis. If the basis contains decisions, only the decisions count:
 * a component that exists because of a decision goes away when that decision is
 * rejected or superseded, even if a requirement it also served is still live. A basis of
 * accepted facts alone (no decisions) is a part of today's system: "existing".
 */
export function basisVisibility(state: DocState, ids: string[]): ComponentVisibility {
  const all = ids.map((b) => state.items[b]).filter((x): x is Item => !!x);
  const decisions = all.filter((i) => i.kind === "decision");
  const basis = decisions.length ? decisions : all;
  // An open question in the basis means "agreed that it exists, not yet what it is".
  const openQuestion = all.some((b) => b.kind === "open_question" && b.status === "open");
  if (basis.some(isLiveBasis)) return openQuestion ? "tbd" : "active";
  // TBD only when nothing decided says otherwise: a rejected/superseded/proposed option
  // with an open question beside it is not part of the agreed design.
  if (openQuestion && decisions.length === 0) return "tbd";
  // Today's system, as described. A proposal about the same part does not hide it: it still
  // exists today. A rejected or replaced decision in the basis does (decisions dominate).
  if (all.some(isExistingBasis) && !decisions.some((d) => d.status === "rejected" || d.status === "superseded")) return "existing";
  if (basis.some((b) => b.status === "proposed")) return "proposed";
  return "retired";
}

export function componentVisibility(state: DocState, c: Component): ComponentVisibility {
  if (c.removed) return "retired";
  return basisVisibility(state, c.basis);
}

export function edgeVisibility(state: DocState, e: Edge): ComponentVisibility {
  if (e.removed) return "retired";
  const a = state.components[e.from];
  const b = state.components[e.to];
  if (!a || !b) return "retired";
  const va = componentVisibility(state, a);
  const vb = componentVisibility(state, b);
  if (va === "retired" || vb === "retired") return "retired";
  const own = basisVisibility(state, e.basis);
  if (own === "retired") return "retired";
  if (va === "proposed" || vb === "proposed" || own === "proposed") return "proposed";
  if (va === "tbd" || vb === "tbd" || own === "tbd") return "tbd";
  // A flow people described as it works today; a decided flow between existing parts is new.
  if (own === "existing") return "existing";
  return "active";
}

function mermaidId(id: string): string {
  // Prefix so an id can never be a Mermaid keyword such as "end".
  return "n_" + id.replace(/[^a-zA-Z0-9_]/g, "_");
}

function mermaidText(s: string): string {
  return s.replace(/"/g, "'").replace(/[<>]/g, "").replace(/[\r\n]+/g, " ");
}

const SHAPES: Record<Component["type"], [string, string]> = {
  service: ["[", "]"],
  worker: ["[[", "]]"],
  queue: ["[/", "/]"],
  datastore: ["[(", ")]"],
  external: ["([", "])"],
  client: ["([", "])"],
  infra: ["{{", "}}"],
  other: ["[", "]"],
};

/**
 * Mermaid flowchart of the current architecture.
 * `includeProposed` also draws things under discussion (dashed, greyed) for the live view;
 * the design doc itself only ever shows what was agreed, plus TBD placeholders and the parts
 * of today's system that people described (class "existing", solid, blue-grey).
 */
export function toMermaid(state: DocState, opts: { includeProposed?: boolean } = {}): string {
  const lines = ["flowchart LR"];
  const shown = new Map<string, ComponentVisibility>();
  for (const id of state.order.components) {
    const c = state.components[id]!;
    const v = componentVisibility(state, c);
    if (v === "retired" || (v === "proposed" && !opts.includeProposed)) continue;
    shown.set(id, v);
    const [l, r] = SHAPES[c.type];
    const suffix = v === "tbd" ? " (TBD)" : v === "proposed" ? " (proposed)" : "";
    lines.push(`  ${mermaidId(id)}${l}"${mermaidText(c.name + suffix)}"${r}`);
  }
  for (const id of state.order.edges) {
    const e = state.edges[id]!;
    const v = edgeVisibility(state, e);
    if (v === "retired" || (v === "proposed" && !opts.includeProposed)) continue;
    if (!shown.has(e.from) || !shown.has(e.to)) continue;
    const arrow = v === "active" || v === "existing" ? "-->" : "-.->";
    const label = e.label ? `|"${mermaidText(e.label)}"|` : "";
    lines.push(`  ${mermaidId(e.from)} ${arrow}${label} ${mermaidId(e.to)}`);
  }
  lines.push("  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;");
  lines.push("  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;");
  if ([...shown.values()].includes("existing")) lines.push("  classDef existing stroke:#5b7083,color:#2f3f4e,fill:#eef2f6;");
  for (const [id, v] of shown) {
    if (v === "tbd") lines.push(`  class ${mermaidId(id)} tbd;`);
    if (v === "proposed") lines.push(`  class ${mermaidId(id)} proposed;`);
    if (v === "existing") lines.push(`  class ${mermaidId(id)} existing;`);
  }
  if (shown.size === 0) return "";
  return lines.join("\n");
}

function itemsOf(state: DocState, pred: (i: Item) => boolean): Item[] {
  return state.order.items.map((id) => state.items[id]!).filter(pred);
}

/** "(00:10:05)" or "(00:04:12, updated 00:07:00)". */
function cite(i: Item): string {
  const first = i.evidence[0]?.ts;
  const last = i.evidence.at(-1)?.ts;
  if (!first) return "";
  return last && last !== first ? ` _(${first}, updated ${last})_` : ` _(${first})_`;
}

function sentence(s: string): string {
  const t = s.trim();
  return /[.!?)]$/.test(t) ? t : `${t}.`;
}

function why(i: Item): string {
  return i.reason ? ` Why: ${sentence(i.reason)}` : "";
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n+/g, " ");
}

export interface RenderOptions {
  /** Include the event log as a changelog section. */
  events?: ChangeEvent[];
}

const STATUS_LABEL: Record<TopicStatus, string> = {
  decided: "decided",
  tentative: "tentative",
  open: "open",
  discussing: "under discussion",
  context: "context",
  closed: "closed",
};

/** Lines in a topic that record history (what was turned down or replaced), not the current design. */
export const HISTORY_LINE = /^- (Considered|Replaced|Settled): /;

/**
 * The design doc, one section per topic. Each topic shows its current answer first;
 * options turned down and answers replaced are listed after it as labelled history
 * lines, and the changelog at the end has every change in order.
 */
export function toMarkdown(state: DocState, opts: RenderOptions = {}): string {
  const out: string[] = [];
  out.push(`# ${state.meeting.title || "Design doc (in progress)"}`, "");
  if (state.meeting.context) out.push(state.meeting.context, "");

  const c = docCounts(state);
  const lastTs = opts.events?.length ? opts.events.at(-1)!.ts : null;
  if (state.order.items.length) {
    const parts = [
      `${c.decided + c.tentative} decision${c.decided + c.tentative === 1 ? "" : "s"}${c.tentative ? ` (${c.tentative} tentative)` : ""}`,
      `${c.open} open question${c.open === 1 ? "" : "s"}`,
      `${c.actions} action item${c.actions === 1 ? "" : "s"}`,
      ...(c.needsReview ? [`${c.needsReview} to confirm`] : []),
    ];
    out.push(`> **Status${lastTs ? ` at ${lastTs}` : ""}:** ${parts.join(" · ")}`, "");
  }

  if (state.meeting.overview) out.push("## Summary", "", state.meeting.overview, "");

  const wide = meetingWide(state);
  if (wide.requirements.length || wide.nonGoals.length || wide.facts.length) {
    out.push("## Requirements and constraints", "");
    const line = (i: Item, tag = "") => `- ${tag}${sentence(i.detail)}${unsure(i)}${cite(i)}`;
    if (wide.requirements.length) out.push("**Goals**", "", ...wide.requirements.map((i) => line(i, i.status === "tentative" ? "(Tentative) " : "")), "");
    if (wide.nonGoals.length) out.push("**Non-goals**", "", ...wide.nonGoals.map((i) => line(i)), "");
    if (wide.facts.length) out.push("**Context**", "", ...wide.facts.map((i) => line(i)), "");
  }

  const mermaid = toMermaid(state);
  const comps = state.order.components
    .map((id) => state.components[id]!)
    .map((cp) => ({ cp, v: componentVisibility(state, cp) }))
    .filter(({ v }) => v === "active" || v === "tbd" || v === "existing");
  if (mermaid || comps.length) {
    out.push("## Architecture", "");
    if (mermaid) out.push("```mermaid", mermaid, "```", "");
    for (const { cp, v } of comps) out.push(`- **${cp.name}**${v === "tbd" ? " (TBD)" : v === "existing" ? " (exists today)" : ""}: ${sentence(cp.description)}`);
    out.push("");
  }

  // A topic with only context in it (facts, requirements, actions) is shown too: its status is
  // "context", not "closed", and hiding it would hide what people described.
  const topics = topicViews(state).filter(
    (t) => (t.status !== "closed" || t.rejected.length || t.replaced.length || t.resolved.length || t.notes.length || t.actions.length) && hasItems(state, t.topic.id),
  );
  const wideHistory = [...wide.rejected, ...wide.replaced];
  if (topics.length || wide.decisions.length || wide.proposals.length || wideHistory.length) {
    out.push("## Decisions", "");
    for (const t of topics) {
      out.push(`### ${t.topic.title} · ${STATUS_LABEL[t.status]}`, "");
      if (t.decision) {
        const d = t.decision;
        out.push(`**${d.title}.** ${sentence(d.detail)}${why(d)}${unsure(d)}${cite(d)}`, "");
      } else if (t.topic.question) {
        out.push(`_${sentence(t.topic.question)}_`, "");
      }
      const lines: string[] = [];
      for (const d of t.extraDecisions) lines.push(`- Also decided: **${d.title}**: ${sentence(d.detail)}${unsure(d)}${cite(d)}`);
      for (const q of t.questions) lines.push(`- Open: ${sentence(q.detail)}${cite(q)}`);
      for (const p of t.proposals) lines.push(`- Proposed: **${p.title}**: ${sentence(p.detail)}${unsure(p)}${cite(p)}`);
      for (const n of t.notes) lines.push(`- Note: ${sentence(n.detail)}${cite(n)}`);
      for (const a of t.actions) lines.push(`- Action: **${a.owner ?? "Unassigned"}**: ${sentence(a.detail)}${a.due ? ` (due ${a.due})` : ""}`);
      for (const r of t.resolved) lines.push(`- Settled: ${sentence(r.detail)}${cite(r)}`);
      for (const r of t.rejected) lines.push(`- Considered: ~~${r.title}~~, rejected at ${statusTs(r)}${r.reason ? `: ${sentence(r.reason)}` : "."}`);
      for (const r of t.replaced) {
        const by = r.supersededBy ? state.items[r.supersededBy]?.title : null;
        lines.push(`- Replaced: ~~${r.title}~~${by ? ` by "${by}"` : ""} at ${statusTs(r)}${r.reason ? `: ${sentence(r.reason)}` : "."}`);
      }
      if (lines.length) out.push(...lines, "");
    }
    if (wide.decisions.length || wide.proposals.length || wideHistory.length) {
      out.push(topics.length ? "### Other decisions" : "", "");
      for (const d of wide.decisions) out.push(`- **${d.title}**${d.status === "tentative" ? " _(tentative)_" : ""}: ${sentence(d.detail)}${why(d)}${unsure(d)}${cite(d)}`);
      for (const p of wide.proposals) out.push(`- Proposed: **${p.title}**: ${sentence(p.detail)}${cite(p)}`);
      for (const r of wide.rejected) out.push(`- Considered: ~~${r.title}~~, rejected at ${statusTs(r)}${r.reason ? `: ${sentence(r.reason)}` : "."}`);
      for (const r of wide.replaced) {
        const by = r.supersededBy ? state.items[r.supersededBy]?.title : null;
        out.push(`- Replaced: ~~${r.title}~~${by ? ` by "${by}"` : ""} at ${statusTs(r)}${r.reason ? `: ${sentence(r.reason)}` : "."}`);
      }
      out.push("");
    }
  }

  const openQs = state.order.items.map((id) => state.items[id]!).filter((i) => i.kind === "open_question" && i.status === "open");
  if (openQs.length) {
    out.push("## Open questions", "");
    for (const q of openQs) {
      const topic = q.topic ? state.topics[q.topic]?.title : null;
      out.push(`- **${q.title}**${topic ? ` (${topic})` : ""}: ${sentence(q.detail)}${cite(q)}`);
    }
    out.push("");
  }

  const actions = allOpenActions(state);
  if (actions.length) {
    out.push("## Action items", "", "| Owner | Action | Due | Raised |", "|---|---|---|---|");
    for (const a of actions) {
      out.push(`| ${cell(a.owner ?? "Unassigned")} | ${cell(sentence(a.detail))}${a.confidence === "low" ? " (to confirm)" : ""} | ${cell(a.due ?? "—")} | ${a.evidence[0]?.ts ?? ""} |`);
    }
    out.push("");
  }

  const log = (opts.events ?? []).filter(isNotable);
  if (log.length) {
    out.push("## Changelog", "");
    for (const e of log) out.push(`- \`${e.ts}\`${e.source === "human" ? " (edited in UI)" : ""} ${e.summary}`);
    out.push("");
  }
  return out.join("\n");
}

function hasItems(state: DocState, topicId: string): boolean {
  return Object.values(state.items).some((i) => i.topic === topicId);
}

function unsure(i: Item): string {
  return i.confidence === "low" ? " _(to confirm)_" : "";
}

function statusTs(i: Item): string {
  return i.history.findLast((h) => h.field === "status")?.ts ?? i.evidence.at(-1)?.ts ?? "";
}

/**
 * Changes worth a changelog line: how items moved (status changes, revisions,
 * supersessions, values revised during the discussion) and every human edit.
 * New items and diagram churn are visible in the doc itself.
 */
export function isNotable(e: ChangeEvent): boolean {
  if (e.reverted) return false;
  if (e.source === "editor") return false;
  if (e.source === "human") return true;
  if (e.op === "update_item" || e.op === "supersede_item" || e.op === "confirm_item") return true;
  return e.op === "record_item" && /Revised during the discussion/.test(e.summary);
}
