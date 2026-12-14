// Boat can start Docker before restoring /data, then restart the container.
// Keep both new joins and checkpoint recovery behind the same startup gate.
export function startupBlock(env: NodeJS.ProcessEnv, uptimeMs: number): string | null {
  return uptimeMs < Number(env.VOICE_STARTUP_GRACE_MS ?? 0) ? "Waiting for meeting storage to settle" : null;
}

// Check the configured accounts once per new call. This probe sends no audio.
export async function speechCheck(env: NodeJS.ProcessEnv, probe = fetch): Promise<string | null> {
  if (env.ASR_URL || env.ASR_BACKEND?.trim().toLowerCase() !== "groq" || env.ASR_FALLBACK?.trim().toLowerCase() === "local") return null;
  const keys = new Set(Object.entries(env).filter(([name]) => /^GROQ_API_KEY(?:_\d+)?$/.test(name)).map(([, value]) => value?.trim()).filter(Boolean));
  const models = (env.ASR_GROQ_MODELS || "turbo,large-v3").split(",").map((s) => {
    const m = s.trim();
    return m === "turbo" ? "whisper-large-v3-turbo" : m === "large-v3" ? "whisper-large-v3" : m;
  });
  let unavailable = false;
  let authenticated = false;
  const signal = AbortSignal.timeout(5000);
  for (const key of keys) {
    try {
      const response = await probe("https://api.groq.com/openai/v1/models", {
        headers: { Authorization: `Bearer ${key}` }, redirect: "error", signal,
      });
      if (response.status === 401) continue;
      if (!response.ok) {
        unavailable = true;
        continue;
      }
      const { data } = (await response.json()) as { data: { id: string }[] };
      if (data.some(({ id }) => models.includes(id))) return null;
      authenticated = true;
    } catch {
      unavailable = true;
    }
  }
  if (unavailable) return "Could not verify Groq speech access. Try again shortly.";
  if (authenticated) return "Groq did not list a configured Whisper model. Check the speech model settings.";
  return "Groq rejected the transcription key. Update Kakashi's Groq key before starting a call.";
}
