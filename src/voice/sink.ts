/**
 * Checkpoint sinks: where a meeting's checkpoints go so a machine dying mid-call loses at most
 * one checkpoint interval (2 minutes by default).
 *
 * Contract:
 *  - put() replaces the named files of a meeting and leaves the others. `meeting.json` (the
 *    manifest) is written last, so a manifest on disk always describes a complete checkpoint.
 *  - Audio is stored in one file per speaker per checkpoint period (audio/<userId>/<seq>.pcm),
 *    so a checkpoint only ever adds audio files; text files (transcript, events, state) are
 *    rewritten. In git terms: one commit per checkpoint, audio never rewritten.
 *  - get() returns every file of a meeting; list() returns each meeting's manifest.
 *
 * LocalDirSink is the only implementation now. A GitSink (a clone of the KNOWIDEA-Tech
 * `meetings` repo: write files, commit per put(), push in the background with retries) fits
 * the same interface; see docs/discord-voice-plan.md. Nothing here talks to a network.
 */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { MeetingManifest } from "./types.js";

export interface SinkFile {
  /** Path relative to the meeting, with "/" separators. */
  path: string;
  data: Buffer | string;
}

export interface MeetingSink {
  readonly kind: string;
  /** Where it writes, for the status. */
  readonly location: string;
  put(meetingId: string, files: SinkFile[], message: string): Promise<void>;
  get(meetingId: string): Promise<Map<string, Buffer> | null>;
  list(): Promise<{ id: string; manifest: MeetingManifest }[]>;
}

export const MANIFEST = "meeting.json";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A relative path that stays inside the meeting directory. */
export function safeRelPath(p: string): string {
  const parts = p.split("/");
  if (!p || p.startsWith("/") || parts.some((x) => x === "" || x === "." || x === ".." || x.includes("\\"))) {
    throw new Error(`unsafe path in checkpoint: ${p}`);
  }
  return parts.join(sep);
}

export class LocalDirSink implements MeetingSink {
  readonly kind = "local";
  constructor(readonly location: string) {}

  private dir(id: string): string {
    if (!SAFE_ID.test(id)) throw new Error(`bad meeting id: ${id}`);
    return join(resolve(this.location), id);
  }

  async put(meetingId: string, files: SinkFile[], message: string): Promise<void> {
    const dir = this.dir(meetingId);
    const ordered = [...files.filter((f) => f.path !== MANIFEST), ...files.filter((f) => f.path === MANIFEST)];
    for (const f of ordered) {
      const target = join(dir, safeRelPath(f.path));
      await mkdir(dirname(target), { recursive: true });
      const tmp = `${target}.tmp-${process.pid}`;
      await writeFile(tmp, f.data);
      await rename(tmp, target);
    }
    // A one-line log of checkpoints, like a commit history.
    await writeFile(join(dir, "checkpoints.log"), `${new Date().toISOString()} ${message}\n`, { flag: "a" });
  }

  async get(meetingId: string): Promise<Map<string, Buffer> | null> {
    const dir = this.dir(meetingId);
    try {
      await stat(join(dir, MANIFEST));
    } catch {
      return null;
    }
    const out = new Map<string, Buffer>();
    const walk = async (d: string) => {
      for (const e of await readdir(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else if (!e.name.includes(".tmp-") && e.name !== "checkpoints.log") out.set(relative(dir, p).split(sep).join("/"), await readFile(p));
      }
    };
    await walk(dir);
    return out;
  }

  async list(): Promise<{ id: string; manifest: MeetingManifest }[]> {
    const root = resolve(this.location);
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      return [];
    }
    const out: { id: string; manifest: MeetingManifest }[] = [];
    for (const id of names) {
      if (!SAFE_ID.test(id)) continue;
      try {
        out.push({ id, manifest: JSON.parse(await readFile(join(root, id, MANIFEST), "utf8")) as MeetingManifest });
      } catch {
        /* no manifest yet: not a complete checkpoint */
      }
    }
    return out;
  }

  /** Tests only. */
  async remove(meetingId: string): Promise<void> {
    await rm(this.dir(meetingId), { recursive: true, force: true });
  }
}
