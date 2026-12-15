/**
 * The Discord meeting service: `pnpm voice` (or the Docker image's entry point).
 *
 *   ASR worker (Python child) ── Discord gateway (Kakashi) ── API on :8790
 *
 * Configuration is environment only (.env); see .env.example, section "Discord voice notes".
 */
import "dotenv/config";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { configFromEnv } from "../agent/index.js";
import { speechCheck, startupBlock } from "./startup.js";
import { createApi } from "./api.js";
import { AsrSupervisor, HttpAsr } from "./asrClient.js";
import { clipPolicyFromEnv } from "./clipper.js";
import { DiscordGateway } from "./discord.js";
import { KeepAlive } from "./keepalive.js";
import { MeetingManager } from "./manager.js";
import { DEFAULT_MEETING_CONFIG, finalAsrMode, finalCorrectionMode, type Logger } from "./meeting.js";
import { checkFacts, checkStatic, policyFromEnv } from "./policy.js";
import { Publisher, shareUrl, type MeetingPublishing } from "./publish.js";
import { agentSetup, liveSchedule } from "./setup.js";
import { LocalDirSink } from "./sink.js";

const env = process.env;
const num = (k: string, d: number) => (env[k] !== undefined && env[k] !== "" ? Number(env[k]) : d);

const log: Logger = (level, msg) => {
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}`;
  if (level === "error") console.error(line);
  else console.log(line);
};

/**
 * Publishing to the meetings repo (src/voice/publish.ts), on when PUBLISH_GIT_REMOTE is set.
 * The remote is an SSH URL; the deploy key is reached through PUBLISH_SSH_CONFIG in Docker, or
 * the user's own ssh config outside it.
 */
function publishingSetup(dataDir: string, docModel: string | null): { publishing: MeetingPublishing | null; publisher: Publisher | null; baseUrl: string | null } {
  const remote = env.PUBLISH_GIT_REMOTE?.trim();
  const baseUrl = env.PUBLIC_MEETINGS_BASE_URL?.trim().replace(/\/+$/, "") || null;
  if (!remote) return { publishing: null, publisher: null, baseUrl };
  const sshConfig = env.PUBLISH_SSH_CONFIG?.trim();
  const publisher = new Publisher({
    remote,
    branch: env.PUBLISH_GIT_BRANCH?.trim() || "main",
    repoDir: resolve(env.PUBLISH_REPO_DIR ?? resolve(dataDir, "publish", "meetings")),
    siteDir: resolve(env.PUBLISH_SITE_DIR ?? "dist-share/kit"),
    baseUrl,
    author: { name: env.PUBLISH_GIT_NAME?.trim() || "Kakashi", email: env.PUBLISH_GIT_EMAIL?.trim() || "kakashi@meeting-notes.invalid" },
    sshCommand: sshConfig ? `ssh -F ${sshConfig}` : null,
    log,
  });
  return {
    publisher,
    baseUrl,
    publishing: { publisher, shareUrl: (slug) => shareUrl(baseUrl, slug), info: { docModel, asrModel: env.ASR_MODEL?.trim() || "large-v3-turbo", ownerIds: !/^(off|0|false|no)$/i.test(env.PUBLISH_OWNER_IDS?.trim() ?? "") } },
  };
}

async function main() {
  const port = num("VOICE_PORT", 8790);
  if (port === 8787) throw new Error("port 8787 belongs to kurama-jobs on hp-4; use VOICE_PORT=8790");
  const dataDir = resolve(env.DATA_DIR ?? "data");
  const meetingsDir = resolve(dataDir, "meetings");
  const sinkDir = resolve(env.SINK_DIR ?? resolve(dataDir, "checkpoints"));
  if (sinkDir === meetingsDir) throw new Error("SINK_DIR must differ from DATA_DIR/meetings");
  const secret = env.MEETING_SECRET ?? "";
  if (!secret) log("warn", "MEETING_SECRET is not set: every route except /health answers 503");
  else if (secret.length < 24) log("warn", "MEETING_SECRET is short; use 32+ random characters (openssl rand -hex 32)");

  const asrPort = num("ASR_PORT", 8791);
  const asrToken = env.ASR_TOKEN ?? (await import("node:crypto")).randomBytes(16).toString("hex");
  const asr = new HttpAsr(env.ASR_URL ?? `http://127.0.0.1:${asrPort}`, asrToken);
  let supervisor: AsrSupervisor | null = null;
  if (!env.ASR_URL) {
    supervisor = new AsrSupervisor({
      python: env.ASR_PYTHON ?? "python3",
      cwd: resolve(env.ASR_DIR ?? "asr"),
      api: asr,
      log: (m) => log("info", m.startsWith("[asr]") ? m : `[asr] ${m}`),
      env: {
        ASR_PORT: String(asrPort),
        ASR_HOST: "127.0.0.1",
        ASR_TOKEN: asrToken,
        ASR_DATA_ROOT: meetingsDir,
        ASR_THREADS: env.ASR_THREADS ?? "6",
        OMP_NUM_THREADS: env.ASR_THREADS ?? "6",
        ASR_VOCAB_FILE: resolve(env.ASR_VOCAB_FILE ?? "config/vocabulary.txt"),
        // ASR_BACKEND=groq: the free budget is kept here, so a restart does not forget what was used
        ASR_GROQ_LEDGER: resolve(env.ASR_GROQ_LEDGER ?? resolve(dataDir, "groq-ledger.json")),
        MALLOC_ARENA_MAX: "2",
      },
    });
    supervisor.start();
  }

  const token = env.DISCORD_BOT_TOKEN?.trim() ?? "";
  const ignore = new Set((env.IGNORE_USER_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  const gateway = token ? new DiscordGateway({ token, ignoreUserIds: ignore, log }) : null;
  if (gateway) gateway.login().catch((e: Error) => log("error", `discord login failed: ${e.message}`));
  else log("error", "DISCORD_BOT_TOKEN is not set: Kakashi cannot join calls. /health reports not ready and /meetings/start answers 503 until it is set (in the gitignored .env) and the service restarts");
  const clip = clipPolicyFromEnv(env);
  const backend = env.ASR_BACKEND?.trim().toLowerCase() === "groq" ? `Groq (${env.ASR_GROQ_MODELS ?? "turbo,large-v3"}, fallback ${env.ASR_FALLBACK ?? "local"})` : "local";
  log("info", `speech-to-text: ${backend}; live ${clip ? `clips (${clip.mode}, ${clip.waitSec} s wait, ${clip.maxSec} s max${clip.pauseSec !== null ? `, close at a ${clip.pauseSec} s pause` : ""})` : "one request per utterance"}; after the call ${finalAsrMode(env.FINAL_ASR)}`);
  if (backend !== "local" && !clip) log("warn", "ASR_BACKEND=groq without LIVE_CLIP: one request per utterance uses Groq's free day up within the first call; set LIVE_CLIP=pack");
  const policy = policyFromEnv(env);
  if (!policy.guildId) log("warn", "DISCORD_GUILD_ID is not set: any guild Kakashi is in can be recorded");

  const agent = agentSetup(env, (m) => log("warn", m));
  log(agent.summarizer ? "info" : "warn", agent.summarizer ? `notes after the call: ${agent.summarizer.config.model} (${agent.summarizer.config.effort}), fallback ${agent.summaryFallback ?? "none"}; vocabulary ${agent.vocabTerms} terms` : "notes after the call are off: no API key for SUMMARY_MODEL, or SUMMARY_MODEL=off. Transcripts are still recorded.");
  if (agent.note) log(agent.defaultDoc === "live" ? "warn" : "info", `live doc unavailable: ${agent.note}`);
  else log("info", `live doc: ${agent.defaultDoc === "live" ? "on for every meeting (VOICE_DOC=live)" : 'only for meetings started with doc: "live"'}; scribe ${configFromEnv().model}, editor ${configFromEnv().editorModel}`);
  const liveSecret = env.LIVE_SECRET?.trim() ?? "";
  if (liveSecret && liveSecret.length < 24) log("warn", "LIVE_SECRET is short; use 32+ random characters (openssl rand -hex 32)");
  if (liveSecret && liveSecret === secret) log("warn", "LIVE_SECRET equals MEETING_SECRET; use a separate secret so the site cannot start or stop meetings");
  const sink = new LocalDirSink(sinkDir);
  const pub = publishingSetup(dataDir, agent.note ? null : configFromEnv().model);
  if (pub.publisher) log("info", `publishing on: start page and final notes go to ${env.PUBLISH_GIT_REMOTE?.trim()}${pub.baseUrl ? "" : " (PUBLIC_MEETINGS_BASE_URL is not set: no share links)"}`);
  else log("info", "publishing off (PUBLISH_GIT_REMOTE not set)");
  // KEEPALIVE_URL holds a token: never log it.
  const keepalive = new KeepAlive({ url: env.KEEPALIVE_URL, busy: () => manager.busy(), log });
  if (keepalive.enabled) log("info", "keepalive on: pings its own /health every 60 s while a meeting is active or finalizing");
  else if (!env.KEEPALIVE_URL?.trim()) log("info", "keepalive off (KEEPALIVE_URL not set)");
  const manager = new MeetingManager({
    meetingsDir,
    sink,
    asr,
    sources: (g, c) => {
      if (!gateway) throw new Error("no Discord token");
      return gateway.source(g, c);
    },
    agent: agent.make,
    agentNote: agent.note,
    defaultDoc: agent.defaultDoc,
    summarize: agent.summarize,
    checkChannel: async (guildId, channelId) => {
      const why = checkStatic(policy, guildId, channelId);
      if (why || !gateway) return why;
      return checkFacts(channelId, await gateway.channelFacts(guildId, channelId));
    },
    findUserChannel: gateway ? (guildId, userId) => gateway.userVoiceChannel(guildId, userId) : undefined,
    channelName: (guildId, channelId) => gateway?.channelName(guildId, channelId) ?? null,
    onActivity: () => keepalive.kick(),
    publishing: pub.publishing,
    log,
    maxConcurrent: num("MAX_CONCURRENT_MEETINGS", 2),
    config: {
      ...DEFAULT_MEETING_CONFIG,
      checkpointMs: num("CHECKPOINT_SECONDS", 120) * 1000,
      emptyTimeoutMs: num("EMPTY_TIMEOUT_SECONDS", 120) * 1000,
      maxDurationMs: num("MAX_MEETING_HOURS", 4) * 3600_000,
      sinkAudio: env.SINK_AUDIO !== "0",
      finalAsr: finalAsrMode(env.FINAL_ASR),
      finalCorrection: finalCorrectionMode(env.FINAL_CORRECTION),
      schedule: liveSchedule(env),
      clip: clipPolicyFromEnv(env),
      clipContext: ["1", "on", "true"].includes(env.LIVE_CLIP_CONTEXT?.trim().toLowerCase() ?? ""),
    },
  });

  const ready = (): string | null => {
    const storage = startupBlock(env, process.uptime() * 1000);
    if (storage) return storage;
    if (!gateway) return "DISCORD_BOT_TOKEN is not set";
    if (!gateway.ready) return `Discord is not connected${gateway.lastError ? `: ${gateway.lastError}` : " yet"}`;
    if (supervisor && !supervisor.ready) return `the ASR worker is not ready${supervisor.lastError ? `: ${supervisor.lastError}` : " yet (loading the model)"}`;
    return null;
  };

  const iso = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null);
  const app = createApi({
    manager,
    secret,
    sink,
    ready,
    defaultGuildId: policy.guildId,
    // The same secret must not open both doors.
    liveSecret: liveSecret && liveSecret !== secret ? liveSecret : "",
    // A start right after a wake waits for the gateway instead of failing.
    waitLive: async () => {
      if (!gateway) return null;
      const problem = await speechCheck(env);
      if (problem) return problem;
      return gateway.ensureLive(30_000).then(
        () => null,
        (e: Error) => e.message,
      );
    },
    health: async () => {
      const a = await asr.health().catch((e: Error) => ({ ok: false, error: e.message }));
      return {
        ok: ready() === null,
        notReady: ready(),
        asr: a,
        discord: {
          ready: gateway?.ready ?? false,
          user: gateway?.userTag ?? null,
          guild: policy.guildId,
          tokenSet: !!gateway,
          lastEventAt: iso(gateway?.liveness.lastEventAt),
          resumedAt: iso(gateway?.liveness.resumedAt),
        },
        keepalive: keepalive.status(),
        // enabled: a meeting can get the live doc. default: what a meeting gets when its start request does not say.
        doc: agent.note
          ? { enabled: false, default: agent.defaultDoc, note: agent.note, summaryModel: agent.summarizer?.config.model ?? null, vocabularyTerms: agent.vocabTerms }
          : { enabled: true, default: agent.defaultDoc, model: configFromEnv().model, editorModel: configFromEnv().editorModel, summaryModel: agent.summarizer?.config.model ?? null, vocabularyTerms: agent.vocabTerms },
        live: { enabled: !!liveSecret && liveSecret !== secret },
        meetings: manager.active().map((m) => ({ id: m.id, status: m.status })),
        sink: { kind: sink.kind, location: sink.location },
        publish: pub.publisher ? pub.publisher.status() : { enabled: false, note: "PUBLISH_GIT_REMOTE is not set" },
        rssMb: Math.round(process.memoryUsage().rss / 2 ** 20),
      };
    },
  });

  const host = env.VOICE_HOST ?? "0.0.0.0";
  const server = serve({ fetch: app.fetch, port, hostname: host });
  log("info", `Kakashi meeting service on http://${host}:${port} (data ${dataDir}, sink ${sink.kind}:${sinkDir})`);

  // Resume once the dependencies are up (rejoining needs Discord; finalizing needs the ASR).
  void (async () => {
    const deadline = Date.now() + 20 * 60_000;
    while (ready() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2000));
    const resumed = await manager.resumeAll();
    if (resumed.length) log("info", `resumed ${resumed.length} meeting(s): ${resumed.join(", ")}`);
    const republished = await manager.republishPending().catch((e: Error) => (log("warn", `republish: ${e.message}`), []));
    if (republished.length) log("info", `pushing the final notes of ${republished.length} meeting(s) that were not published yet`);
  })();

  let closing = false;
  const shutdown = async (sig: string) => {
    if (closing) return;
    closing = true;
    log("info", `${sig}: checkpointing and leaving`);
    server.close();
    keepalive.stop();
    await manager.shutdown();
    // A push in flight gets a few seconds; anything unfinished is pushed again after the restart.
    if (pub.publisher) await Promise.race([pub.publisher.idle(), new Promise((r) => setTimeout(r, 10_000))]);
    await gateway?.destroy().catch(() => {});
    await supervisor?.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
  log("error", (e as Error).message);
  process.exit(1);
});
