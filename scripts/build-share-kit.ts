/**
 * Assembles the site kit that the publisher copies into the meetings repo (src/voice/publish.ts):
 *
 *   dist-share/kit/package.json, vercel.json, README.md, .gitignore   from share/
 *   dist-share/kit/site/build.mjs                                     from share/build.mjs
 *   dist-share/kit/site/assets/*, site/viewer.json                    from the Vite build of web/src/share
 *   dist-share/kit/api/live/[slug].js                                 from share/api (a Vercel function)
 *
 * Run by `pnpm share:build`, after `vite build --config web/vite.share.config.ts`.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const vite = join(root, "dist-share", "vite");
const kit = join(root, "dist-share", "kit");

const manifestPath = join(vite, ".vite", "manifest.json");
if (!existsSync(manifestPath)) throw new Error(`no Vite manifest at ${manifestPath}: run vite build --config web/vite.share.config.ts first`);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, { file: string; isEntry?: boolean; css?: string[] }>;
const entry = Object.values(manifest).find((e) => e.isEntry);
if (!entry) throw new Error("the Vite manifest has no entry");

rmSync(kit, { recursive: true, force: true });
mkdirSync(join(kit, "site"), { recursive: true });
for (const f of ["package.json", "vercel.json", "README.md"]) cpSync(join(root, "share", f), join(kit, f));
cpSync(join(root, "share", "gitignore"), join(kit, ".gitignore"));
cpSync(join(root, "share", "build.mjs"), join(kit, "site", "build.mjs"));
cpSync(join(root, "share", "api"), join(kit, "api"), { recursive: true });
cpSync(join(vite, "assets"), join(kit, "site", "assets"), { recursive: true });
writeFileSync(join(kit, "site", "viewer.json"), JSON.stringify({ js: entry.file, css: entry.css ?? [] }, null, 2) + "\n");
console.log(`site kit in ${kit}: viewer ${entry.file}${entry.css?.length ? ` + ${entry.css.join(", ")}` : ""}`);
