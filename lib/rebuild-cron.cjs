// lib/rebuild-cron.cjs — the shared Vercel cron that rebuilds a Hugo site through its deploy hook.
//
// A site's api/<name>.js is one line:
//
//   module.exports = require("../themes/hugo-common/lib/rebuild-cron.cjs").createRebuildCron({ site: "https://example.com", refresh: { minAgeHours: 6 } });
//
// and its build writes /schedule.json with scripts/build-manifest.mjs (this repo). Each call reads
// `${site}/schedule.json` from the LIVE site — `{ builtAt, pending }` — and POSTs the deploy hook when
//   - a scheduled post is due: a time in `pending` has passed (it retries every call until a build
//     drops the time from the list), or
//   - the daily refresh is due (only when nothing is): the live build is older than
//     `refresh.minAgeHours` and, if `refresh.hourUtc` is set, the call falls in the window of
//     `refresh.windowMinutes` (default 10) starting at that UTC hour.
// Data a site reads at build time (a Goodreads shelf) is only as fresh as its last build; the
// refresh is what keeps it current on days nothing is published.
//
// A cron that runs more often than daily (every 10 minutes for scheduled posts) MUST set hourUtc, or
// it rebuilds whenever the build passes minAgeHours, and a failing build is retried on every call.
// Set windowMinutes to the cron's interval: then exactly one call lands in the window, so the refresh
// fires at most once a day (a wider window lets several calls fire before the new build is live).
// A once-a-day cron needs no window.
//
// FAILS CLOSED: an absent, empty, or wrong CRON_SECRET is a 401, never "open". Vercel's cron runner
// sends `Authorization: Bearer $CRON_SECRET`. Same contract as zeroknowledge.ink's lib/cron-auth.mjs.
//
// Env (the site's Vercel project, production; never committed):
//   CRON_SECRET       random string; Vercel's cron runner presents it
//   DEPLOY_HOOK_URL   the project's deploy hook for `main` (Settings > Git > Deploy Hooks)
// Both are read on every call, not at load.
//
// CommonJS with a .cjs extension so it loads the same way from a site with or without
// "type": "module" in its package.json. Tests: test/rebuild-cron.test.mjs.
"use strict";
const { timingSafeEqual } = require("node:crypto");

const MANIFEST_PATH = "/schedule.json";

/** The token from an `Authorization: Bearer <token>` header, or "". */
function bearerToken(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String((req && req.headers && req.headers.authorization) || "").trim());
  return m ? m[1].trim() : "";
}

/**
 * Constant-time string comparison. The length guard is required: timingSafeEqual THROWS on
 * different lengths, which would turn a wrong-length token into a 500 instead of a 401.
 */
function compareSecret(presented, actual) {
  if (!actual || typeof presented !== "string" || !presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(actual);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** The listed times that have passed. Unreadable entries are ignored. */
function dueTimes(pending, nowMs) {
  return (Array.isArray(pending) ? pending : []).filter((t) => {
    const ms = Date.parse(t);
    return Number.isFinite(ms) && ms <= nowMs;
  });
}

/** Checks and fills in a refresh config. null or undefined means no daily refresh. */
function normalizeRefresh(refresh) {
  if (refresh == null) return null;
  const { minAgeHours, hourUtc, windowMinutes = 10 } = refresh;
  if (!(Number.isFinite(minAgeHours) && minAgeHours > 0)) throw new Error("rebuild-cron: refresh.minAgeHours must be a positive number");
  if (hourUtc !== undefined && !(Number.isInteger(hourUtc) && hourUtc >= 0 && hourUtc <= 23)) {
    throw new Error("rebuild-cron: refresh.hourUtc must be an integer from 0 to 23");
  }
  if (!(Number.isInteger(windowMinutes) && windowMinutes > 0 && windowMinutes <= 60)) {
    throw new Error("rebuild-cron: refresh.windowMinutes must be an integer from 1 to 60");
  }
  return { minAgeMs: minAgeHours * 60 * 60 * 1000, hourUtc, windowMinutes };
}

/** True when the live build (builtAt) is older than the minimum age and, with an hourUtc, the call is in the window. */
function isRefreshDue(builtAt, nowMs, refresh) {
  const r = normalizeRefresh(refresh);
  if (!r) return false;
  const ms = Date.parse(builtAt);
  if (!Number.isFinite(ms) || nowMs - ms <= r.minAgeMs) return false;
  if (r.hourUtc === undefined) return true;
  const now = new Date(nowMs);
  return now.getUTCHours() === r.hourUtc && now.getUTCMinutes() < r.windowMinutes;
}

const errMsg = (e) => (e instanceof Error ? e.message : String(e));

/** True for the shape build-manifest.mjs writes: a readable builtAt and a pending array. */
function isManifest(m) {
  return !!m && typeof m === "object" && Number.isFinite(Date.parse(m.builtAt)) && Array.isArray(m.pending);
}

/**
 * The cron handler for one site.
 *   site     production origin, equal to hugo.toml's baseURL without the trailing slash
 *   refresh  optional { minAgeHours, hourUtc?, windowMinutes? } (see the header)
 * Responses: 401 unauthorized; 503 no DEPLOY_HOOK_URL; 502 schedule.json unreadable or malformed,
 * or the hook refused; 200 { ok, due, pending } when nothing fired, { ok, due, rebuilt }
 * for due posts, and { ok, due: 0, refresh: true, rebuilt } for the daily refresh.
 */
function createRebuildCron({ site, refresh } = {}) {
  if (typeof site !== "string" || !/^https:\/\/[^/]+$/.test(site)) {
    throw new Error("rebuild-cron: site must be an https origin with no trailing slash, like https://example.com");
  }
  normalizeRefresh(refresh); // a bad config fails when the function loads, not at 13:00

  async function handler(req, res) {
    const secret = (process.env.CRON_SECRET || "").trim();
    if (!compareSecret(bearerToken(req), secret)) return res.status(401).json({ ok: false, error: "unauthorized" });
    const hook = (process.env.DEPLOY_HOOK_URL || "").trim();
    if (!hook) return res.status(503).json({ ok: false, error: "DEPLOY_HOOK_URL is not configured" });

    let manifest;
    try {
      const r = await fetch(`${site}${MANIFEST_PATH}?t=${Date.now()}`, { headers: { "cache-control": "no-cache" } });
      if (!r.ok) return res.status(502).json({ ok: false, error: `schedule.json answered ${r.status}` });
      manifest = await r.json();
    } catch (e) {
      return res.status(502).json({ ok: false, error: `schedule.json unreadable: ${errMsg(e)}` });
    }
    // A 200 that is not the manifest's shape would otherwise read as "nothing due" forever, a broken
    // site indistinguishable from a quiet one. Make it a 502 so it shows in the cron log.
    if (!isManifest(manifest)) {
      return res.status(502).json({ ok: false, error: "schedule.json malformed: expected { builtAt: <ISO time>, pending: [] }" });
    }

    const now = Date.now();
    const pending = manifest.pending;
    const due = dueTimes(pending, now);
    const refreshDue = due.length === 0 && isRefreshDue(manifest.builtAt, now, refresh);
    if (due.length === 0 && !refreshDue) {
      return res.status(200).json({ ok: true, due: 0, pending: pending.length });
    }

    try {
      const h = await fetch(hook, { method: "POST" });
      if (!h.ok) return res.status(502).json({ ok: false, due: due.length, error: `deploy hook answered ${h.status}` });
    } catch (e) {
      return res.status(502).json({ ok: false, due: due.length, error: `deploy hook failed: ${errMsg(e)}` });
    }
    if (refreshDue) return res.status(200).json({ ok: true, due: 0, refresh: true, rebuilt: true });
    return res.status(200).json({ ok: true, due: due.length, rebuilt: true });
  }

  handler.site = site;
  handler.refresh = refresh == null ? null : { ...refresh };
  return handler;
}

module.exports = { createRebuildCron, bearerToken, compareSecret, dueTimes, isRefreshDue, isManifest, MANIFEST_PATH };
