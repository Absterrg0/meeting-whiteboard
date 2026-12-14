/**
 * Publish the fixture meeting ("Test meeting, safe to delete") to a real meetings repo, through
 * the same Publisher the service uses: the start page, then the final notes. No model calls.
 *
 *   pnpm share:build
 *   pnpm publish:fixture -- --remote git@github-meetings:<owner>/meetings.git --clone /tmp/meetings-clone [--base https://x.vercel.app]
 *
 * Prints the slug and the share path. Delete meetings/<slug>/ in the repo to remove it.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Publisher, publicFiles, shareUrl } from "../src/voice/publish.js";
import { writeFixtureMeeting } from "../test/fixtures/shareMeeting.js";

const { values } = parseArgs({
  options: {
    remote: { type: "string", default: process.env.PUBLISH_GIT_REMOTE },
    clone: { type: "string" },
    base: { type: "string", default: process.env.PUBLIC_MEETINGS_BASE_URL },
    kit: { type: "string", default: "dist-share/kit" },
  },
});
if (!values.remote || !values.clone) throw new Error("give --remote and --clone");

const kit = resolve(values.kit!);
if (!existsSync(join(kit, "site", "viewer.json"))) throw new Error(`no site kit at ${kit}: run pnpm share:build first`);
const { manifest, dir } = writeFixtureMeeting(mkdtempSync(join(tmpdir(), "fixture-meeting-")), { startedAt: new Date(Date.now() - 131_000) });
const read = (rel: string) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : null);
const info = { docModel: "fixture (no model call)", asrModel: "fixture (no transcription)" };
const publisher = new Publisher({
  remote: values.remote,
  repoDir: resolve(values.clone),
  siteDir: kit,
  baseUrl: values.base ?? null,
  author: { name: process.env.PUBLISH_GIT_NAME || "Kakashi", email: process.env.PUBLISH_GIT_EMAIL || "kakashi@meeting-notes.invalid" },
  log: (level, msg) => console.log(`${level} ${msg}`),
  retryDelaysMs: [2000, 5000],
});
const slug = manifest.slug!;
const started = await publisher.publish({ meetingId: manifest.id, slug, kind: "started", files: publicFiles("started", { manifest: { ...manifest, status: "recording", endedAt: null }, read }, info, new Date()) });
console.log("started:", JSON.stringify(started));
const final = await publisher.publish({ meetingId: manifest.id, slug, kind: "final", files: publicFiles("final", { manifest, read }, info, new Date()) });
console.log("final:", JSON.stringify(final));
console.log(`slug ${slug}\npath /m/${slug}/${values.base ? `\nurl ${shareUrl(values.base, slug)}` : ""}`);
if (!started.ok || !final.ok) process.exit(1);
