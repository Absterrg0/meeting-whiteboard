/**
 * Which voice channels Kakashi may take notes in.
 *
 *  - only the configured guild (DISCORD_GUILD_ID; any guild when unset);
 *  - any voice channel there, except the guild's AFK channel (read from Discord at runtime,
 *    guild.afkChannelId, so it follows the server settings) and stage channels;
 *  - optional VOICE_CHANNEL_ALLOW (only these) and VOICE_CHANNEL_DENY (never these), both
 *    comma-separated channel IDs, empty by default.
 */

export interface ChannelPolicy {
  guildId: string | null;
  allow: Set<string>;
  deny: Set<string>;
}

const ids = (v: string | undefined) => new Set((v ?? "").split(",").map((s) => s.trim()).filter(Boolean));

export function policyFromEnv(env: Record<string, string | undefined>): ChannelPolicy {
  return { guildId: env.DISCORD_GUILD_ID?.trim() || null, allow: ids(env.VOICE_CHANNEL_ALLOW), deny: ids(env.VOICE_CHANNEL_DENY) };
}

/** The checks that need no Discord call. Returns why not, or null. */
export function checkStatic(p: ChannelPolicy, guildId: string, channelId: string): string | null {
  if (p.guildId && guildId !== p.guildId) return `guild ${guildId} is not the configured guild`;
  if (p.deny.has(channelId)) return `channel ${channelId} is on VOICE_CHANNEL_DENY`;
  if (p.allow.size && !p.allow.has(channelId)) return `channel ${channelId} is not on VOICE_CHANNEL_ALLOW`;
  return null;
}

/** What Discord says about a channel, for the runtime checks. */
export interface ChannelFacts {
  exists: boolean;
  voice: boolean;
  stage: boolean;
  afkChannelId: string | null;
}

/** The parts of a discord.js Guild that findVoiceChannel reads. */
export interface GuildVoiceLookup {
  voiceStates: {
    cache: { get(userId: string): { channelId: string | null } | undefined };
    fetch(userId: string, opts: { force: boolean }): Promise<{ channelId: string | null }>;
  };
  channels: {
    cache: { get(id: string): { name: string } | undefined };
    fetch(id: string): Promise<{ name: string } | null>;
  };
}

export interface UserChannel {
  channelId: string;
  channelName: string | null;
}

/**
 * The voice channel a user is in: the gateway's voice-state cache first, then Discord's REST
 * endpoint (404 when the user is not in voice). Null when they are in no voice channel.
 */
export async function findVoiceChannel(guild: GuildVoiceLookup, userId: string): Promise<UserChannel | null> {
  let channelId = guild.voiceStates.cache.get(userId)?.channelId ?? null;
  if (!channelId) channelId = (await guild.voiceStates.fetch(userId, { force: true }).catch(() => null))?.channelId ?? null;
  if (!channelId) return null;
  const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  return { channelId, channelName: channel?.name ?? null };
}

export function checkFacts(channelId: string, f: ChannelFacts): string | null {
  if (!f.exists) return `channel ${channelId} not found (or Kakashi can't see it)`;
  if (!f.voice) return `channel ${channelId} is not a voice channel`;
  if (f.stage) return "stage channels are not supported";
  if (f.afkChannelId === channelId) return "that is the guild's AFK channel";
  return null;
}
