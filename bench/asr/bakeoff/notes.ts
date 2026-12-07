/**
 * The real notes call on a bake-off transcript, through the meeting service's own flow
 * (scripts/voice-transcript-run.ts: live lines, empty channel, final pass, notes call, publish
 * files). Runs where the API key is; the transcript comes from replay.ts.
 *
 *   pnpm exec tsx bench/asr/bakeoff/notes.ts --transcript final.jsonl --meeting m1-standup --out <dir> [--dry-run]
 *
 * --dry-run makes no model call: the notes call is replaced by one that builds the same request
 * (summaryRequest) and prints its size and estimated cost, then fails, so nothing is written.
 * A real run writes <out>/summary.json, notes.md and usage.json. If the API answers that the
 * usage limit is reached, it writes <out>/USAGE_LIMIT and exits with code 3.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { estimateCostUsd } from "../../../src/agent/llm.js";
import { summaryConfigFromEnv, summaryRequest, type Summarize, type SummaryInput } from "../../../src/agent/summary.js";
import { parseTranscript } from "../../../src/ingest/transcript.js";
import { agentSetup } from "../../../src/voice/setup.js";
import { runTranscriptMeeting } from "../../../scripts/voice-transcript-run.js";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0 || !args[i + 1]) throw new Error(`--${name} is required`);
  return args[i + 1]!;
};
const dry = args.includes("--dry-run");
const out = resolve(opt("out"));
const meeting = opt("meeting");
const here = resolve(new URL(".", import.meta.url).pathname);
const key = JSON.parse(readFileSync(join(here, "keys", `${meeting}.json`), "utf8")) as { date: string; people: string[] };
const people = Object.fromEntries(key.people.map((n, i) => [n, `9100000000000${String(i + 1).padStart(5, "0")}`]));
// 10:00 in India on the day of the call.
const startedAt = `${key.date}T04:30:00Z`;
const LIMIT = /You have reached your specified API usage limits/i;

async function main() {
  mkdirSync(out, { recursive: true });
  const raw = readFileSync(resolve(opt("transcript")), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { t: number; name?: string; speaker: string; text: string })
    .filter((l) => l.text.trim());
  // As the service's transcript.jsonl: speaker name, seconds, text.
  const jsonl = raw.map((l) => JSON.stringify({ speaker: l.name ?? l.speaker, t: l.t, text: l.text })).join("\n");
  const lines = parseTranscript(jsonl);
  let summarize: Summarize;
  let limitHit = false;
  if (dry) {
    const config = summaryConfigFromEnv(process.env);
    summarize = async (input: SummaryInput) => {
      const { system, prompt } = summaryRequest(config, input);
      const inTok = Math.round((system.length + prompt.length) / 4);
      const outTok = 3000;
      console.log(JSON.stringify({ meeting, dryRun: true, model: config.model, effort: config.effort, lines: input.transcript.length, inputTokens: inTok, outputTokensGuess: outTok, estUsd: estimateCostUsd(config.model, inTok, outTok) }));
      throw new Error("dry run: no notes call");
    };
  } else {
    const agent = agentSetup(process.env, (msg) => console.log(`warn  ${msg}`));
    if (!agent.summarize || !agent.summarizer) throw new Error("no notes call: SUMMARY_MODEL has no API key, or is off");
    // --no-retry: one attempt with the main model, no retries and no fallback model, and a
    // usage-limit or billing error stops the process at once (for capped paid tests).
    const once = args.includes("--no-retry");
    const summarizer = agent.summarizer;
    const real: Summarize = once ? (input) => summarizer.run(input) : agent.summarize;
    summarize = async (input) => {
      try {
        return await real(input);
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        if (LIMIT.test(msg) || (once && /usage limit|billing|credit balance/i.test(msg))) {
          limitHit = true;
          if (once) {
            writeFileSync(join(out, "USAGE_LIMIT"), `${msg.slice(0, 300)}\n`);
            console.log("USAGE LIMIT OR BILLING ERROR: stop all paid calls");
            process.exit(3);
          }
        }
        throw e;
      }
    };
  }
  const run = await runTranscriptMeeting({ lines, people, startedAt, root: join(out, "service"), summarize });
  const text = JSON.stringify(run.view);
  if (limitHit || LIMIT.test(text)) {
    writeFileSync(join(out, "USAGE_LIMIT"), "You have reached your specified API usage limits\n");
    console.log("USAGE LIMIT REACHED: stop all paid calls");
    process.exit(3);
  }
  if (dry) return;
  for (const [path, data] of run.published) {
    const name = path.split("/").pop()!;
    if (/summary\.json$|notes\.md$|\.md$/.test(name)) writeFileSync(join(out, name), data);
  }
  writeFileSync(join(out, "usage.json"), JSON.stringify(run.view.usage ?? null, null, 1));
  console.log(JSON.stringify({ meeting, status: run.view.status, published: [...run.published.keys()], usage: (run.view.usage as { total?: unknown } | undefined)?.total ?? null }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
