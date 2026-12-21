// Tests for lib/rebuild-cron.cjs. Run from this repo: node --test test/*.test.mjs
// A consuming site runs them against its pinned copy: node --test themes/hugo-common/test/*.test.mjs
// Stubs global fetch and Date.now, so nothing here reaches a live site or Vercel.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import cron from "../lib/rebuild-cron.cjs";

const { createRebuildCron, compareSecret, bearerToken, dueTimes, isRefreshDue, MANIFEST_PATH } = cron;
const SITE = "https://example.com";
const HOOK = "https://api.vercel.com/v1/integrations/deploy/prj_test/hook_test";
const SECRET = "test-cron-secret";
const NOW = Date.parse("2026-12-01T12:00:00Z");

const realFetch = globalThis.fetch;
const realEnv = { CRON_SECRET: process.env.CRON_SECRET, DEPLOY_HOOK_URL: process.env.DEPLOY_HOOK_URL };
const realNow = Date.now;
let calls;
let manifestResponse; // { status, body } or an Error to throw
let hookStatus;

beforeEach(() => {
  calls = [];
  manifestResponse = { status: 200, body: { builtAt: "2026-12-01T00:00:00.000Z", pending: [] } };
  hookStatus = 201;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith(HOOK)) return { ok: hookStatus >= 200 && hookStatus < 300, status: hookStatus };
    if (manifestResponse instanceof Error) throw manifestResponse;
    return { ok: manifestResponse.status === 200, status: manifestResponse.status, json: async () => manifestResponse.body };
  };
  Date.now = () => NOW;
  process.env.CRON_SECRET = SECRET;
  process.env.DEPLOY_HOOK_URL = HOOK;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  for (const [k, v] of Object.entries(realEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function mockRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  return res;
}
const call = async (handler, auth = `Bearer ${SECRET}`) => {
  const res = mockRes();
  await handler({ method: "GET", headers: auth === null ? {} : { authorization: auth } }, res);
  return res;
};
const hookCalls = () => calls.filter((c) => c.url.startsWith(HOOK));

// The two shapes sites use: scheduled posts plus a windowed refresh (a 10-minute cron), and a
// refresh alone (a daily cron).
const windowed = createRebuildCron({ site: SITE, refresh: { minAgeHours: 20, hourUtc: 13, windowMinutes: 10 } });
const daily = createRebuildCron({ site: SITE, refresh: { minAgeHours: 6 } });
const noRefresh = createRebuildCron({ site: SITE });

// ---------- config ----------

test("createRebuildCron rejects a bad site or refresh config when it loads", () => {
  for (const site of [undefined, "", "example.com", "http://example.com", "https://example.com/", "https://example.com/x"]) {
    assert.throws(() => createRebuildCron({ site }), /site must be an https origin/, String(site));
  }
  assert.throws(() => createRebuildCron({ site: SITE, refresh: {} }), /minAgeHours/);
  assert.throws(() => createRebuildCron({ site: SITE, refresh: { minAgeHours: 0 } }), /minAgeHours/);
  assert.throws(() => createRebuildCron({ site: SITE, refresh: { minAgeHours: 6, hourUtc: 24 } }), /hourUtc/);
  assert.throws(() => createRebuildCron({ site: SITE, refresh: { minAgeHours: 6, hourUtc: 1.5 } }), /hourUtc/);
  assert.throws(() => createRebuildCron({ site: SITE, refresh: { minAgeHours: 6, hourUtc: 13, windowMinutes: 0 } }), /windowMinutes/);
  assert.equal(windowed.site, SITE);
  assert.deepEqual(daily.refresh, { minAgeHours: 6 });
  assert.equal(noRefresh.refresh, null);
  assert.equal(MANIFEST_PATH, "/schedule.json");
});

// ---------- auth ----------

test("401 without, with a wrong, or with a wrong-length bearer token; nothing fetched", async () => {
  for (const auth of [null, "Bearer nope-nope-nope-nope", "Bearer x", `Basic ${SECRET}`]) {
    assert.equal((await call(daily, auth)).statusCode, 401, String(auth));
  }
  assert.equal(calls.length, 0);
});

test("401 when CRON_SECRET is unset, even for an empty bearer (fails closed)", async () => {
  delete process.env.CRON_SECRET;
  assert.equal((await call(daily, "Bearer ")).statusCode, 401);
  assert.equal((await call(daily, `Bearer ${SECRET}`)).statusCode, 401);
  assert.equal(calls.length, 0);
});

test("a CRON_SECRET with stray whitespace still matches a well-formed request", async () => {
  process.env.CRON_SECRET = `${SECRET}\n`;
  assert.equal((await call(daily)).statusCode, 200);
});

test("compareSecret and bearerToken", () => {
  assert.equal(compareSecret("abc", "abc"), true);
  assert.equal(compareSecret("abd", "abc"), false);
  assert.equal(compareSecret("abcd", "abc"), false);
  assert.equal(compareSecret("", ""), false);
  assert.equal(compareSecret(undefined, "abc"), false);
  assert.equal(bearerToken({ headers: { authorization: "  bearer  tok  " } }), "tok");
  assert.equal(bearerToken({ headers: { authorization: "Basic tok" } }), "");
  assert.equal(bearerToken({}), "");
});

test("503 when DEPLOY_HOOK_URL is unset", async () => {
  delete process.env.DEPLOY_HOOK_URL;
  assert.equal((await call(daily)).statusCode, 503);
  assert.equal(calls.length, 0);
});

// ---------- scheduled posts ----------

test("nothing due: reads the live schedule, does not call the deploy hook", async () => {
  manifestResponse.body = { builtAt: "2026-12-01T10:00:00.000Z", pending: ["2026-12-01T12:00:01.000Z", "2026-12-09T00:00:00.000Z"] };
  const res = await call(windowed);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, due: 0, pending: 2 });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/example\.com\/schedule\.json\?t=\d+$/);
  assert.equal(hookCalls().length, 0);
});

test("a time that has passed (or is exactly now) triggers one deploy-hook POST", async () => {
  manifestResponse.body.pending = ["2026-12-01T11:50:00.000Z", "2026-12-01T12:00:00.000Z", "2026-12-09T00:00:00.000Z", "garbage"];
  const res = await call(windowed);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, due: 2, rebuilt: true });
  assert.equal(hookCalls().length, 1);
  assert.equal(hookCalls()[0].init.method, "POST");
});

test("a due post rebuilds on a site with no refresh configured", async () => {
  manifestResponse.body.pending = ["2026-12-01T11:00:00.000Z"];
  assert.deepEqual((await call(noRefresh)).body, { ok: true, due: 1, rebuilt: true });
});

test("schedule.json missing or unreachable: 502, deploy hook not called", async () => {
  manifestResponse = { status: 404, body: null };
  assert.equal((await call(daily)).statusCode, 502);
  manifestResponse = new Error("network down");
  const res = await call(daily);
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /network down/);
  assert.equal(hookCalls().length, 0);
});

test("a 200 that is not the manifest's shape is a 502, never 'nothing due'", async () => {
  for (const body of [null, {}, { pending: [] }, { builtAt: "garbage", pending: [] }, { builtAt: "2026-12-01T00:00:00Z" }, { builtAt: "2026-12-01T00:00:00Z", pending: "x" }]) {
    manifestResponse.body = body;
    const res = await call(daily);
    assert.equal(res.statusCode, 502, JSON.stringify(body));
    assert.match(res.body.error, /schedule\.json malformed/);
  }
  assert.equal(hookCalls().length, 0);
});

test("deploy hook refusing or unreachable: 502 so the failure shows in the cron log", async () => {
  manifestResponse.body.pending = ["2026-12-01T11:00:00.000Z"];
  hookStatus = 500;
  let res = await call(windowed);
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /deploy hook answered 500/);
  globalThis.fetch = async (url) => {
    if (String(url).startsWith(HOOK)) throw new Error("hook down");
    return { ok: true, status: 200, json: async () => manifestResponse.body };
  };
  res = await call(windowed);
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /deploy hook failed: hook down/);
});

// ---------- the daily refresh ----------

test("isRefreshDue with a window: only in the window, only for a build over the minimum age", () => {
  const r = { minAgeHours: 20, hourUtc: 13 }; // windowMinutes defaults to 10
  const t = Date.parse("2026-12-13T13:05:00Z");
  assert.equal(isRefreshDue("2026-12-12T13:00:00Z", t, r), true);
  assert.equal(isRefreshDue("2026-12-13T00:00:00Z", t, r), false); // 13 h old
  for (const bad of [undefined, "", "garbage"]) assert.equal(isRefreshDue(bad, t, r), false, String(bad));
  const old = "2026-12-10T00:00:00Z";
  assert.equal(isRefreshDue(old, Date.parse("2026-12-13T13:10:00Z"), r), false);
  assert.equal(isRefreshDue(old, Date.parse("2026-12-13T12:59:59Z"), r), false);
  assert.equal(isRefreshDue(old, Date.parse("2026-12-13T14:05:00Z"), r), false);
  assert.equal(isRefreshDue(old, Date.parse("2026-12-13T13:29:00Z"), { ...r, windowMinutes: 30 }), true);
});

test("isRefreshDue without a window: any time, once the build is over the minimum age", () => {
  const r = { minAgeHours: 6 };
  const t = Date.parse("2026-12-13T13:47:00Z");
  assert.equal(isRefreshDue("2026-12-13T07:46:00Z", t, r), true); // 6 h 1 min
  assert.equal(isRefreshDue("2026-12-13T07:47:00Z", t, r), false); // exactly 6 h
  assert.equal(isRefreshDue("2026-12-13T12:00:00Z", t, r), false);
  assert.equal(isRefreshDue("2026-12-01T00:00:00Z", t, null), false);
  assert.equal(isRefreshDue("2026-12-01T00:00:00Z", t, undefined), false);
});

test("windowed: in the window, an old build triggers one refresh POST", async () => {
  Date.now = () => Date.parse("2026-12-13T13:05:00Z");
  manifestResponse.body = { builtAt: "2026-12-12T13:00:00.000Z", pending: [] };
  const res = await call(windowed);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, due: 0, refresh: true, rebuilt: true });
  assert.equal(hookCalls().length, 1);
  assert.equal(hookCalls()[0].init.method, "POST");
});

test("windowed: a recent build in the window, or an old build outside it, does not refresh", async () => {
  Date.now = () => Date.parse("2026-12-13T13:05:00Z");
  manifestResponse.body = { builtAt: "2026-12-13T10:00:00.000Z", pending: [] };
  assert.deepEqual((await call(windowed)).body, { ok: true, due: 0, pending: 0 });
  Date.now = () => Date.parse("2026-12-13T14:05:00Z");
  manifestResponse.body = { builtAt: "2026-12-11T13:00:00.000Z", pending: [] };
  assert.deepEqual((await call(windowed)).body, { ok: true, due: 0, pending: 0 });
  assert.equal(hookCalls().length, 0);
});

test("daily: an old build refreshes whenever the cron calls; a recent one does not", async () => {
  Date.now = () => Date.parse("2026-12-13T13:47:00Z");
  manifestResponse.body = { builtAt: "2026-12-12T20:00:00.000Z", pending: [] };
  assert.deepEqual((await call(daily)).body, { ok: true, due: 0, refresh: true, rebuilt: true });
  manifestResponse.body = { builtAt: "2026-12-13T09:00:00.000Z", pending: [] };
  assert.deepEqual((await call(daily)).body, { ok: true, due: 0, pending: 0 });
  assert.equal(hookCalls().length, 1);
});

test("no refresh configured: an old build alone never rebuilds", async () => {
  manifestResponse.body = { builtAt: "2025-01-01T00:00:00.000Z", pending: [] };
  assert.deepEqual((await call(noRefresh)).body, { ok: true, due: 0, pending: 0 });
  assert.equal(hookCalls().length, 0);
});

test("a due post wins over a refresh: one POST, reported as due", async () => {
  Date.now = () => Date.parse("2026-12-13T13:05:00Z");
  manifestResponse.body = { builtAt: "2026-12-12T13:00:00.000Z", pending: ["2026-12-13T13:00:00.000Z"] };
  assert.deepEqual((await call(windowed)).body, { ok: true, due: 1, rebuilt: true });
  assert.equal(hookCalls().length, 1);
});

test("a refresh POST that the hook refuses is a 502", async () => {
  manifestResponse.body = { builtAt: "2026-11-30T00:00:00.000Z", pending: [] };
  hookStatus = 500;
  const res = await call(daily);
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /deploy hook answered 500/);
  assert.equal(hookCalls().length, 1);
});

test("dueTimes ignores unreadable entries and a missing list", () => {
  assert.deepEqual(dueTimes(["2026-12-01T11:00:00Z", "x", null, "2026-12-02T00:00:00Z"], NOW), ["2026-12-01T11:00:00Z"]);
  assert.deepEqual(dueTimes(undefined, NOW), []);
});
