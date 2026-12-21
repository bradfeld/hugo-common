// Tests for scripts/build-manifest.mjs. Run from this repo: node --test test/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scheduledTimes, buildManifest } from "../scripts/build-manifest.mjs";

const script = fileURLToPath(new URL("../scripts/build-manifest.mjs", import.meta.url));
const NOW = Date.parse("2026-12-01T12:00:00Z");

function postsDir(posts) {
  const dir = mkdtempSync(join(tmpdir(), "hc-manifest-"));
  for (const [rel, fm] of Object.entries(posts)) {
    mkdirSync(join(dir, rel), { recursive: true });
    writeFileSync(join(dir, rel, "index.md"), `---\n${fm}\n---\n\nBody.\n`);
  }
  return dir;
}

test("lists only Published posts dated after the build started, as sorted ISO times", () => {
  const dir = postsDir({
    "2026/12/03/later": "title: Later\ndate: 2026-12-03T09:00:00-07:00\ndraft: false",
    "2026/12/02/sooner": "title: Sooner\ndate: '2026-12-02T09:00:00-07:00'\ndraft: false",
    "2026/12/05/draft": "title: Draft\ndate: 2026-12-05T09:00:00-07:00\ndraft: true",
    "2026/11/30/past": "title: Past\ndate: 2026-11-30T09:00:00-07:00\ndraft: false",
    "2026/11/29/pubdate": "title: PublishDate wins\ndate: 2026-11-29T09:00:00-07:00\npublishDate: 2026-12-04T08:00:00-07:00\ndraft: false",
    "2026/12/06/no-draft-key": "title: No draft key (Hugo treats as published)\ndate: 2026-12-06T09:00:00-07:00",
  });
  try {
    assert.deepEqual(scheduledTimes(dir, NOW), [
      "2026-12-02T16:00:00.000Z",
      "2026-12-03T16:00:00.000Z",
      "2026-12-04T15:00:00.000Z",
      "2026-12-06T16:00:00.000Z",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a trailing YAML comment on a date or draft line is not part of the value", () => {
  const dir = postsDir({
    "2026/12/02/quoted": "title: Q\ndate: \"2026-12-02T09:00:00-07:00\" # launch day\ndraft: false",
    "2026/12/03/plain": "title: P\ndate: 2026-12-03T09:00:00-07:00 # plain\ndraft: false # live",
    "2026/12/04/draft": "title: D\ndate: 2026-12-04T09:00:00-07:00\ndraft: true # not yet",
    "2026/12/05/hash-in-quotes": "title: H\ndate: '2026-12-05T09:00:00-07:00'\ndraft: false",
  });
  try {
    assert.deepEqual(scheduledTimes(dir, NOW), ["2026-12-02T16:00:00.000Z", "2026-12-03T16:00:00.000Z", "2026-12-05T16:00:00.000Z"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a post in TOML or JSON front matter fails loudly instead of being skipped", () => {
  for (const body of ['+++\ntitle = "T"\ndate = 2099-01-01T00:00:00Z\n+++\n\nBody.\n', '{\n"title": "T"\n}\n\nBody.\n']) {
    const dir = mkdtempSync(join(tmpdir(), "hc-manifest-fm-"));
    try {
      mkdirSync(join(dir, "p"));
      writeFileSync(join(dir, "p", "index.md"), body);
      assert.throws(() => scheduledTimes(dir, NOW), /only YAML \(---\) front matter/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("an unreadable date on a Published post fails loudly instead of never publishing", () => {
  const dir = postsDir({ "2026/12/02/bad": "title: Bad\ndate: next tuesday\ndraft: false" });
  try {
    assert.throws(() => scheduledTimes(dir, NOW), /unreadable date "next tuesday"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildManifest: builtAt is the start time; no postsDir means nothing pending", () => {
  assert.deepEqual(buildManifest(NOW), { builtAt: "2026-12-01T12:00:00.000Z", pending: [] });
});

test("the CLI writes schedule.json with times only, with and without a posts dir", () => {
  const out = mkdtempSync(join(tmpdir(), "hc-manifest-out-"));
  const dir = postsDir({ "2099/01/01/future": "title: Future\ndate: 2099-01-01T00:00:00Z\ndraft: false" });
  try {
    const start = String(Math.floor(Date.now() / 1000));
    let log = execFileSync("node", [script, out, start], { encoding: "utf8" });
    assert.match(log, /schedule\.json: built \S+, 0 scheduled post/);
    let m = JSON.parse(readFileSync(join(out, "schedule.json"), "utf8"));
    assert.deepEqual(Object.keys(m).sort(), ["builtAt", "pending"]);
    assert.equal(m.builtAt, new Date(Number(start) * 1000).toISOString());
    assert.deepEqual(m.pending, []);

    log = execFileSync("node", [script, out, start, dir], { encoding: "utf8" });
    assert.match(log, /1 scheduled post\(s\) \(next 2099-01-01T00:00:00\.000Z\)/);
    m = JSON.parse(readFileSync(join(out, "schedule.json"), "utf8"));
    assert.deepEqual(m.pending, ["2099-01-01T00:00:00.000Z"]);
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI refuses a missing or bad start time with exit 2", () => {
  for (const args of [[], ["public"], ["public", "0"], ["public", "soon"]]) {
    assert.equal(spawnSync("node", [script, ...args]).status, 2, args.join(" "));
  }
});
