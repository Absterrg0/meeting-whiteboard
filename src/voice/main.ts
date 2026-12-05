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
import { configFromEnv, MeetingAgent } from "../agent/index.js";
import { hasKey, parseModel } from "../agent/llm.js";
import { createApi } from "./api.js";
import { AsrSupervisor, HttpAsr } from "./asrClient.js";
import { DiscordGateway } from "./discord.js";
import { KeepAlive } from "./keepalive.js";
import { MeetingManager } from "./manager.js";
import { DEFAULT_MEETING_CONFIG, type Logger } from "./meeting.js";
import { checkFacts, checkStatic, policyFromEnv } from "./policy.js";
import { LocalDirSink } from "./sink.js";

const env = process.env;
const num = (k: string, d: number) => (env[k] !== undefined && env[k] !== "" ? Number(env[k]) : d);

const log: Logger = (level, msg) => {
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}`;
  if (level === "error") console.error(line);
  else console.log(line);
};

/** The agent for the doc, or why there is none (the service then keeps transcripts only). */
function agentSetup(): { make: () => MeetingAgent | null; note: string | null } {
  if (env.VOICE_DOC === "off") return { make: () => null, note: "VOICE_DOC=off" };
  // .env.example's placeholder ("sk-ant-...") is not a key.
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) if (env[k]?.endsWith("...")) delete env[k];
  const config = configFromEnv();
  const missing = [config.model, config.editorModel, config.reviewModel].map((m) => parseModel(m)).filter((m) => !hasKey(m));
  if (missing.length) return { make: () => null, note: `no API key for ${[...new Set(missing.map((m) => m.provider))].join(", ")} (set ANTHROPIC_API_KEY or choose MODEL)` };
  return { make: () => new MeetingAgent(configFromEnv()), note: null };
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
  const policy = policyFromEnv(env);
  if (!policy.guildId) log("warn", "DISCORD_GUILD_ID is not set: any guild Kakashi is in can be recorded");

  const agent = agentSetup();
  if (agent.note) log("warn", `doc agent off: ${agent.note}. Transcripts are still recorded.`);
  const sink = new LocalDirSink(sinkDir);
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
    checkChannel: async (guildId, channelId) => {
      const why = checkStatic(policy, guildId, channelId);
      if (why || !gateway) return why;
      return checkFacts(channelId, await gateway.channelFacts(guildId, channelId));
    },
    findUserChannel: gateway ? (guildId, userId) => gateway.userVoiceChannel(guildId, userId) : undefined,
    channelName: (guildId, channelId) => gateway?.channelName(guildId, channelId) ?? null,
    onActivity: () => keepalive.kick(),
    log,
    maxConcurrent: num("MAX_CONCURRENT_MEETINGS", 2),
    config: {
      ...DEFAULT_MEETING_CONFIG,
      checkpointMs: num("CHECKPOINT_SECONDS", 120) * 1000,
      emptyTimeoutMs: num("EMPTY_TIMEOUT_SECONDS", 120) * 1000,
      maxDurationMs: num("MAX_MEETING_HOURS", 4) * 3600_000,
      sinkAudio: env.SINK_AUDIO !== "0",
    },
  });

  const ready = (): string | null => {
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
    // A start right after a wake waits for the gateway instead of failing.
    waitLive: async () => {
      if (!gateway) return null;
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
        doc: agent.note ? { enabled: false, note: agent.note } : { enabled: true, model: configFromEnv().model },
        meetings: manager.active().map((m) => ({ id: m.id, status: m.status })),
        sink: { kind: sink.kind, location: sink.location },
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
  })();

  let closing = false;
  const shutdown = async (sig: string) => {
    if (closing) return;
    closing = true;
    log("info", `${sig}: checkpointing and leaving`);
    server.close();
    keepalive.stop();
    await manager.shutdown();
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
