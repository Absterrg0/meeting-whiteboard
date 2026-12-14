/**
 * Today's system on the diagram: components whose basis is accepted facts are drawn in an
 * "exists today" style, apart from decisions and proposals; decisions still dominate. And a topic
 * that holds only facts is shown in the doc (it used to be hidden as "closed").
 */
import { describe, expect, it } from "vitest";
import { componentVisibility, edgeVisibility, toMarkdown, toMermaid } from "../src/core/render.js";
import { reconcile, type Plan } from "../src/agent/editor.js";
import { buildDoc } from "../web/src/docModel.js";
import { Harness, decision, utt } from "./helpers.js";

/** The first real call: one person describing how the agent box and the sandboxes work today. */
const CALL = [
  utt(16, "Parv", "So how it works right now is there's an agent box that is set up on Maritime and there are three persistent sandboxes that are connected to it.", 0),
  utt(42, "Parv", "The agent box is essentially just an OpenClaw session which contains a lot of tools and it can also communicate to other bots like Kakashi.", 1),
  utt(69, "Parv", "The sandboxes contain T3 Code instances with Claude Code and Codex signed in, so I can just do @Kurama in Discord.", 2),
  utt(107, "Parv", "What if we added a fourth sandbox for the design work?", 3),
  utt(130, "Parv", "No, let's drop the fourth sandbox, three is enough.", 4),
];

function described() {
  return new Harness(CALL)
    .apply("record_item", {
      id: "fact-agent-box",
      kind: "fact",
      title: "Agent box on Maritime runs OpenClaw",
      detail: "The agent box on Maritime is an OpenClaw session with many tools.",
      status: "accepted",
      topic: "top-current-architecture",
      topic_title: "Current architecture",
      topic_question: "How does the system work today?",
      ts: "00:00:42",
      quote: "just an OpenClaw session which contains a lot of tools",
    })
    .apply("record_item", {
      id: "fact-sandboxes",
      kind: "fact",
      title: "Three persistent sandboxes",
      detail: "Three persistent sandboxes are connected to the agent box.",
      status: "accepted",
      topic: "top-current-architecture",
      ts: "00:00:16",
      quote: "three persistent sandboxes that are connected to it",
    })
    .apply("upsert_component", { id: "cmp-agent-box", name: "Agent box (OpenClaw)", type: "service", description: "OpenClaw session with many tools.", basis: ["fact-agent-box"] }, "editor")
    .apply("upsert_component", { id: "cmp-sandboxes", name: "Sandboxes hp-2, hp-3, hp-4", type: "infra", description: "Run T3 Code with Claude Code and Codex.", basis: ["fact-sandboxes"] }, "editor")
    .apply("upsert_edge", { from: "cmp-agent-box", to: "cmp-sandboxes", label: "dispatch jobs", basis: ["fact-sandboxes"] }, "editor");
}

describe("today's system on the diagram", () => {
  it("draws components and edges whose basis is accepted facts as 'existing', solid and in their own class", () => {
    const h = described();
    expect(componentVisibility(h.state, h.state.components["cmp-agent-box"]!)).toBe("existing");
    expect(edgeVisibility(h.state, h.state.edges["cmp-agent-box->cmp-sandboxes"]!)).toBe("existing");
    const m = toMermaid(h.state);
    expect(m).toContain('n_cmp_agent_box["Agent box (OpenClaw)"]');
    expect(m).toContain("n_cmp_agent_box -->");
    expect(m).toContain("classDef existing");
    expect(m).toContain("class n_cmp_agent_box existing;");
    expect(m).not.toMatch(/\(proposed\)|\(TBD\)/);
    const md = toMarkdown(h.state);
    expect(md).toContain("- **Agent box (OpenClaw)** (exists today): OpenClaw session with many tools.");
  });

  it("keeps a part of today's system when a proposal is about it, and drops it when a decision about it is rejected", () => {
    const h = described()
      .apply("record_item", decision("dec-fourth", "proposed", "00:01:47", "added a fourth sandbox for the design work"))
      .apply("upsert_component", { id: "cmp-sandboxes", name: "Sandboxes hp-2, hp-3, hp-4", type: "infra", description: "Run T3 Code.", basis: ["fact-sandboxes", "dec-fourth"] }, "editor");
    // A proposal does not make an existing part a proposal: it still exists today.
    expect(componentVisibility(h.state, h.state.components["cmp-sandboxes"]!)).toBe("existing");
    h.apply("update_item", { id: "dec-fourth", status: "rejected", reason: "three is enough", ts: "00:02:10", quote: "let's drop the fourth sandbox" });
    // Decisions dominate: a component tied to a rejected decision is not drawn.
    expect(componentVisibility(h.state, h.state.components["cmp-sandboxes"]!)).toBe("retired");
  });

  it("an accepted decision about an existing part makes it part of the agreed design", () => {
    const h = described()
      .apply("record_item", decision("dec-keep", "accepted", "00:02:10", "three is enough"))
      .apply("upsert_component", { id: "cmp-sandboxes", name: "Sandboxes hp-2, hp-3, hp-4", type: "infra", description: "Run T3 Code.", basis: ["fact-sandboxes", "dec-keep"] }, "editor");
    expect(componentVisibility(h.state, h.state.components["cmp-sandboxes"]!)).toBe("active");
    // The edge's own basis is still a fact: a flow that exists today, between an existing part and an agreed one.
    expect(edgeVisibility(h.state, h.state.edges["cmp-agent-box->cmp-sandboxes"]!)).toBe("existing");
  });

  it("the editor's plan may base components on facts; the stability rules still apply", () => {
    const h = described();
    const plan: Plan = {
      components: [
        { id: "openclaw-box", name: "Agent box (OpenClaw)", type: "service", description: "OpenClaw session with many tools.", basis: ["fact-agent-box"] },
        { id: "cmp-sandboxes", name: "Sandboxes hp-2, hp-3, hp-4", type: "infra", description: "Run T3 Code with Claude Code and Codex.", basis: ["fact-sandboxes"] },
      ],
      edges: [{ from: "openclaw-box", to: "cmp-sandboxes", label: "dispatch jobs", basis: ["fact-sandboxes"] }],
      overview: "An OpenClaw agent box on Maritime dispatches jobs to three persistent sandboxes.",
    };
    // Same components under another id keep their ids: nothing to change but the overview.
    expect(reconcile(h.state, plan).map((o) => o.name)).toEqual(["set_overview"]);
  });
});

describe("a topic with only facts", () => {
  it("is shown in the markdown doc with status 'context', not hidden as closed", () => {
    const h = described();
    const md = toMarkdown(h.state);
    expect(md).toContain("### Current architecture · context");
    expect(md).toContain("- Note: The agent box on Maritime is an OpenClaw session with many tools.");
    expect(md).toContain("- Note: Three persistent sandboxes are connected to the agent box.");
    const block = buildDoc(h.state).blocks.find((b) => b.topicId === "top-current-architecture")!;
    expect(block.status).toBe("context");
    expect(block.notes.map((i) => i.id)).toEqual(["fact-agent-box", "fact-sandboxes"]);
  });
});
