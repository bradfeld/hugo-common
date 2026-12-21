#!/usr/bin/env node
// Writes <outDir>/schedule.json, `{ builtAt, pending }`, which lib/rebuild-cron.cjs reads from the
// live site to decide whether to rebuild it:
//   builtAt  when this build started, so the cron can tell how old the live build is (daily refresh)
//   pending  the publish times of posts that are Published (`draft` not true) but dated after the
//            build started, which Hugo therefore left out; the cron rebuilds once one has passed
//
//   node themes/hugo-common/scripts/build-manifest.mjs <outDir> <buildStartEpochSeconds> [postsDir]
//
// Run it from the site root AFTER Hugo, with the time captured BEFORE Hugo started
// (`S=$(date +%s)` as the build script's first step). A post dated between that moment and Hugo's
// own clock is both built and listed, which costs one extra rebuild; the other order could miss a
// post that is neither built nor listed.
//
// Without postsDir, pending is always []. Omit it on a site that builds with --buildFuture (its
// future-dated posts are already live) or has no scheduled posts.
//
// Posts must use YAML (---) front matter with `date` / `publishDate` keys; a TOML or JSON one fails
// the build rather than being skipped. Only times are written, never titles or URLs, because the
// file is public.
// "Future" follows Hugo: publishDate when set, else date. Tests: test/build-manifest.test.mjs.
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

const frontMatter = (text) => (text.match(/^---\r?\n([\s\S]*?)\r?\n---/) || [])[1] || "";
// One top-level YAML scalar: a quoted value (anything after the closing quote, such as a comment,
// is dropped), or a plain value with any ` # comment` removed, as YAML reads them.
const scalar = (fm, key) => {
  const m = fm.match(new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*$`, "m"));
  if (!m) return null;
  const q = m[1].match(/^(["'])(.*?)\1/);
  return q ? q[2] : m[1].replace(/[ \t]+#.*$/, "");
};

/** ISO times (sorted) of Published posts under postsDir whose publish time is after sinceMs. */
export function scheduledTimes(postsDir, sinceMs) {
  const times = [];
  for (const file of walk(postsDir)) {
    if (!/\.md$/.test(file)) continue;
    const text = readFileSync(file, "utf8");
    // Only YAML front matter (---) is read. A post in TOML (+++) or JSON ({) front matter would be
    // skipped, and if it is scheduled it would never go live, silently. Fail the build instead.
    if (/^(\+\+\+|\{)\s*\r?\n/.test(text)) throw new Error(`build-manifest: only YAML (---) front matter is supported, in ${file}`);
    const fm = frontMatter(text);
    if (!fm || scalar(fm, "draft") === "true") continue;
    const raw = scalar(fm, "publishDate") || scalar(fm, "date");
    if (!raw) continue;
    const ms = Date.parse(raw);
    // A Published post whose date cannot be read could be a scheduled post that never goes
    // live, silently. Fail the build instead.
    if (!Number.isFinite(ms)) throw new Error(`build-manifest: unreadable date "${raw}" in ${file}`);
    if (ms > sinceMs) times.push(new Date(ms).toISOString());
  }
  return times.sort();
}

/** The manifest object for a build that started at sinceMs. postsDir is optional. */
export function buildManifest(sinceMs, postsDir) {
  return { builtAt: new Date(sinceMs).toISOString(), pending: postsDir ? scheduledTimes(postsDir, sinceMs) : [] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [outDir, startSeconds, postsDir] = process.argv.slice(2);
  const since = Number(startSeconds) * 1000;
  if (!outDir || !Number.isFinite(since) || since <= 0) {
    console.error("usage: node build-manifest.mjs <outDir> <buildStartEpochSeconds> [postsDir]");
    process.exit(2);
  }
  const m = buildManifest(since, postsDir ? resolve(postsDir) : undefined);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "schedule.json"), JSON.stringify(m) + "\n");
  console.log(`schedule.json: built ${m.builtAt}, ${m.pending.length} scheduled post(s)${m.pending.length ? ` (next ${m.pending[0]})` : ""}`);
}
