# hugo-common

Shared infrastructure for the Feld Hugo-on-Vercel content network
(feld.com, foundry.vc, adventuresinclaude.ai, zeroknowledge.ink, …).

This repo is the **single source of truth** for how every site pins Hugo, builds on
Vercel, auto-updates, and verifies itself — so the version can't drift or be forgotten
(the failure that built zeroknowledge.ink on Hugo 0.58.2 and emptied its byline), and
new sites start consistent.

Each site consumes it two ways: (1) its **Renovate preset** and **reusable smoke
workflow** by GitHub reference — `extends: github>bradfeld/hugo-common` and
`uses: bradfeld/hugo-common/.github/workflows/smoke.yml@main` (active on all four sites
today); and (2) for the **shared partials**, as a **git submodule** at `themes/hugo-common`
listed in the site's `theme` config. (Git submodule, not Hugo Module — Go isn't installed;
the submodule is the proven PaperMod pattern on this Vercel setup.) The submodule/partial
wiring is the next rollout step — see status below.

---

## The standard (every site follows this)

**1. Pin Hugo in-repo, not via Vercel env vars.** The version lives in `package.json`
as `hugo-extended` — version-controlled, auditable in git, matching local dev, and
**watchable by Renovate** (a bot can watch an npm dep; it can't watch a hidden Vercel
env var). The standard version is **0.172.2**, and Renovate automerges each newer minor or patch
once the smoke checks pass. On a PR that changes the Hugo version, `smoke.yml` also rebuilds the site
with the previous Hugo and fails on any file that appears or disappears or any link that changes,
and installs the new version on macOS. A bump that fails either stays open for a human: Hugo 0.171+
moved feld.com's `#` tag pages and turned `\(` in links into `%5C`, and 0.170.x did not install on a
Mac (2026-12-17).

```jsonc
// package.json
{
  "devDependencies": { "hugo-extended": "0.172.2" }
  // Sites with serverless /api functions (e.g. zeroknowledge) ALSO need:
  // "pnpm": { "onlyBuiltDependencies": ["hugo-extended"] }
}
```

**2. Build with the pinned binary, from a script** — explicit `node_modules/.bin/hugo`, never
bare `hugo` (Vercel still installs its own 0.58.2 default on PATH). `vercel.json` only names the
script, because Vercel rejects a `buildCommand` over 256 characters before building anything:

```jsonc
// vercel.json
{
  "framework": "hugo",
  "installCommand": "npm install",          // pnpm install --prod=false for sites with functions
  "buildCommand": "bash scripts/vercel-build.sh",
  "outputDirectory": "public"
}
```

```bash
# scripts/vercel-build.sh
if [ "$VERCEL_ENV" = production ]; then node_modules/.bin/hugo --gc --minify; else node_modules/.bin/hugo --gc --minify -b "https://$VERCEL_URL/"; fi
```

Production builds from `hugo.toml`'s `baseURL`, never `$VERCEL_PROJECT_PRODUCTION_URL` (Vercel sets
that to the shortest production domain, which can be a redirect domain); previews get their own
URL. Add further build steps to the script, joined with `&&` so a failure fails the deploy. A site
whose `.vercelignore` lists `scripts/` must replace that line with `scripts/*` and
`!scripts/vercel-build.sh`: a file inside an excluded directory cannot be re-included. The smoke
workflow fails when a top-level command string or `outputDirectory` is over Vercel's limit, and
when the script named by `bash scripts/<name>.sh` is missing or ignored.

A site with a `middleware.js` must set `"framework": null`: Vercel counts the `hugo` preset as Go
and rejects Node middleware beside it (`proxy_runtime_mismatch`), again before any build.

**3. Package manager.** Pure-static sites: **npm** (simplest; runs hugo-extended's
postinstall). Sites with serverless `/api` functions: **keep their existing manager**
(switching breaks Vercel's function dependency resolution — see zeroknowledge's `@noble`
ENOENT). pnpm needs `pnpm.onlyBuiltDependencies: ["hugo-extended"]` to run the postinstall.

**4. Auto-update** via Renovate (`renovate.json` extends this repo's preset):

```json
{ "extends": ["github>bradfeld/hugo-common"] }
```

Renovate opens a PR on each new Hugo release. The site's **smoke workflow** (below)
verifies the bump RENDERS correctly — a green *build* is not enough (the byline bug
built clean). Automerge minor/patch on green; majors get a look.
**Who runs it:** a self-hosted Renovate in this repo (`.github/workflows/renovate.yml`,
daily), authenticated as the `feld-hugo-renovate` GitHub App. Add a new private site to
that app's installation AND to the workflow's repo lists. Mend's hosted Renovate app
never reliably ran on the private sites and must NOT have them in its repository access —
two bots on one repo fight over the same `renovate/*` branch (aic's Hugo 0.165 bump
stalled 8 days that way). Mend does run this repo itself (`renovate.json`, actions only).
Mend's app is installed on "All repositories", so it auto-onboards every NEW repo (it
opened foundedcolorado.org #1 the day after that repo was created) — turn it off per repo
in the Mend portal (developer.mend.io → repo → Settings → Dependencies → Dependency Updates).

**CVE coverage is a separate control.** The preset ignores every npm dep except
hugo-extended, so runtime libs (zeroknowledge's `/api` ships `@noble/*`) are watched ONLY
by GitHub Dependabot security alerts — which are off by default on a new repo. Each site
must have them on: `gh api -i repos/bradfeld/<repo>/vulnerability-alerts` → 204 = on.

**5. Smoke check** — each site's `.github/workflows/smoke.yml` calls the reusable
workflow here:

```yaml
jobs:
  smoke:
    uses: bradfeld/hugo-common/.github/workflows/smoke.yml@main
```

It builds with the pinned Hugo and asserts render invariants (pages built, no empty
critical elements, no Hugo errors) — catching the silent-render regression class.

**This repo's own PRs** get the same check before they merge: `consumer-build.yml`
builds `bradfeld/hugo-site-template` with `themes/hugo-common` moved to the PR head,
through the PR's own (merge-ref) copy of `smoke.yml`. A hugo-common merge reaches every
site's CI at once (they all call `smoke.yml@main`), so this is where a broken layout or
`smoke.yml` change is caught before it ships. It does not exercise `default.json` or the
other workflows here. `main`'s branch protection requires it, so a red or missing run
blocks the merge. A PR that changes `default.json` or anything under `.github/workflows/`
gets a human review before it merges, because this check cannot vouch for those files
(a workflow PR is judged by its own copy of the check).
It builds the template's `main`, so a red run on an unrelated PR may be the template's.
Merge with a plain `gh pr merge`: `--admin` bypasses the required check, and `--auto` lands it unattended.

---

## Gotchas (learned the hard way)

- **pnpm 11 silently skips the build script.** `corepack` can pull pnpm 11, which
  IGNORES `package.json`'s `pnpm.onlyBuiltDependencies` (`ERR_PNPM_IGNORED_BUILDS`) —
  hugo-extended's postinstall never runs, there's no `node_modules/.bin/hugo`, and the
  build dies. The reusable smoke workflow pins **pnpm@10** to dodge this. For forward-
  compat on a real deploy, move `onlyBuiltDependencies` to `pnpm-workspace.yaml` or pin
  pnpm via `packageManager` in `package.json`.
- **A green build is not a correct render.** The byline bug that started all this BUILT
  clean on the wrong Hugo version. That's why the smoke gate asserts render invariants
  (non-empty critical elements), not just exit 0.
- **PaperMod's accessible card links are intentionally empty `<a>`** — they carry an
  `aria-label` instead of text. The smoke gate only fails on anchors missing BOTH text
  and aria-label (the genuine author-bug class), not these.
- **Don't switch a site's package manager during migration.** zeroknowledge's serverless
  `/api` functions broke when pnpm→npm changed the `node_modules` layout Vercel's
  `@vercel/node` builder expected (`@noble` ENOENT). Sites with functions keep their
  existing manager; pure-static sites can standardize on npm.
- **This repo is public, so its scheduled Renovate run dies after 60 quiet days.** GitHub
  auto-disables `schedule:` workflows in a public repo with no activity for 60 days —
  silently, and the sites stop getting Hugo bumps. `renovate.json` here automerges action
  bumps, which are the commits that keep it alive. If Actions shows `renovate` as
  disabled: `gh workflow enable renovate.yml -R bradfeld/hugo-common`.
- **Verifying a Vercel deploy via the API:** commit messages can carry unescaped control
  chars that break `jq` — pipe through `perl -pe 's/[\x00-\x1f]//g'` first (BSD/macOS
  `tr -d '\000-\037'` and `tr -d '[:cntrl:]'` do NOT reliably strip them). Token:
  `gcloud secrets versions access latest --secret=platform_vercel_token --project=<your-gcp-project>`;
  team id lives in `platform_vercel_team_id`.

---

## Adding a new site

1. Start from `bradfeld/hugo-site-template` (it ships steps 1–5 above).
2. `git submodule add https://github.com/bradfeld/hugo-common themes/hugo-common`
3. `theme = ["hugo-common"]` (or `["YourTheme", "hugo-common"]`) in `hugo.toml`.
4. Wire it into the self-hosted runner: add the repo to the `feld-hugo-renovate` app's
   installation FIRST, then to both repo lists in `.github/workflows/renovate.yml` — order
   matters because the token is minted for the listed repos, so a repo the app can't see
   risks failing the mint for every site (unobserved; don't find out the hard way).
5. Turn Mend's Dependency Updates OFF for the repo in the Mend portal (it auto-onboards
   new repos; see step 4 of the standard).
6. Enable Dependabot security alerts: `gh api -X PUT repos/bradfeld/<repo>/vulnerability-alerts`.

## Partials provided

| partial | purpose |
|---|---|
| `preview-noindex.html` | `<meta noindex>` on any non-production baseURL (set `params.productionHost`) |

_(More infra partials — analytics, shared OG/meta — land here as they're factored out of the bespoke sites.)_

---

## Rebuild cron (scheduled posts and the daily refresh)

A static site is only as fresh as its last build. Two things need a rebuild with no commit: a post
dated in the future (Hugo leaves it out until a build after its time), and data a site reads at
build time, such as a Goodreads shelf. The submodule ships the shared pieces, so a site adds a
one-line function and config, never a copy of the logic.

| file | what it does |
|---|---|
| `lib/rebuild-cron.cjs` | `createRebuildCron({ site, refresh })` returns the Vercel cron handler. It reads `<site>/schedule.json` from the live site and POSTs the deploy hook when a scheduled post is due, or, with nothing due, when the live build is older than `refresh.minAgeHours` (inside the `refresh.hourUtc` window, if one is set). Fails closed on `CRON_SECRET`. |
| `scripts/build-manifest.mjs` | Writes `public/schedule.json`, `{ builtAt, pending }`: the build's start time, and the times of Published posts dated after it (only when given a posts directory). Times only; the file is public. |
| `test/*.test.mjs` | Both, with fetch and the clock stubbed. A site's CI runs them against its pinned copy: `node --test themes/hugo-common/test/*.test.mjs`. |

Consumers (each runs the commit its own `themes/hugo-common` pins): commonplacebook.studio (every
10 minutes, scheduled posts plus a refresh in the 13:00 UTC window) and feld.com (daily at 13:00
UTC, refresh only).

A refresh skips when the live build is younger than `minAgeHours`, so a site whose last build
landed shortly before the cron's run waits for the next day's run: with a daily cron the data can
be up to about a day plus `minAgeHours` old.

**Adding it to a site:**

1. `api/rebuild.js` (any name):
   `module.exports = require("../themes/hugo-common/lib/rebuild-cron.cjs").createRebuildCron({ site: "https://example.com", refresh: { minAgeHours: 6 } });`
   `site` is `hugo.toml`'s `baseURL` without the trailing slash. A cron that runs more often than
   daily MUST set `hourUtc`, with `windowMinutes` (default 10) equal to the cron's interval, so
   exactly one call falls in the window and the refresh fires once a day. Without `hourUtc` it
   rebuilds whenever the build passes `minAgeHours`, and retries a failing build on every call.
2. `scripts/vercel-build.sh`: make `S=$(date +%s)` the first step, and after Hugo run
   `node themes/hugo-common/scripts/build-manifest.mjs public "$S"`, adding `content/posts` as a
   third argument only for a site with scheduled posts that does not build with `--buildFuture`.
3. `vercel.json`: `"crons": [{ "path": "/api/rebuild", "schedule": "0 13 * * *" }]`. Vercel runs
   crons on production deployments only.
4. On the Vercel project, production only: `CRON_SECRET` (`openssl rand -hex 32`) and
   `DEPLOY_HOOK_URL` (Settings > Git > Deploy Hooks, branch `main`; the dashboard is the only way to
   create one, since Vercel's API documents none). Keep both in GCP Secret Manager and record them
   in the site's `docs/auth-registry.md`. Set them BEFORE the push that adds the function: a
   deployment reads its env when it is built.
5. CI: run `node --test themes/hugo-common/test/*.test.mjs`, plus a site test that the function's
   `site` equals `hugo.toml`'s `baseURL` and that `vercel.json` carries the cron.

A 200 that is not the manifest's shape is a 502, so a broken manifest never reads as "nothing
due". Check it after the first cron run: `/schedule.json` on the
live site shows `builtAt`, and the function's log in Vercel shows the JSON it returned.

---

## Rollout status (fleet table updated 2026-11-22; notes below are as of 2026-06-14)

All six sites pin Hugo in-repo in `package.json`, extend the shared Renovate preset, and
call the reusable smoke gate. Only the two newest carry the `hugo-common` submodule so far.

| site | pin + preset + smoke | `hugo-common` submodule |
|---|---|---|
| zeroknowledge.ink (pnpm, has `/api`) | ✓ | not yet |
| foundry.vc | ✓ | not yet |
| adventuresinclaude.ai | ✓ | not yet |
| feld.com | ✓ | not yet |
| foundedcolorado.org | ✓ | ✓ |
| anchorpointfoundation.org | ✓ | ✓ |

**Done 2026-06-14:**

- **Renovate is live.** The Mend/Renovate GitHub App is installed across all `bradfeld`
  repos (Renovate Only, free Community plan) and set to **Enabled** — not the default
  Silent — so bump PRs actually open and the smoke-gated automerge is active. The first
  scheduled job had not run yet at time of writing (no PRs opened), but the engine is on.
- **`bradfeld/hugo-site-template` exists.** Created as a public GitHub template repo
  (pinned `hugo-extended@0.163.0`, the Renovate preset, the smoke gate, the `hugo-common`
  submodule, env-aware `vercel.json`, and a minimal buildable home). Builds clean on
  0.163.0 and its CI smoke run passes. New sites: *Use this template*.

**Still open:**

- **Vercel `HUGO_VERSION` env cleanup** — the old hidden per-project env pins on
  feld/foundry/aic are now redundant (the in-repo pin is authoritative; confirmed still
  present via the Vercel API on all three, zk already has none). Remove them, and fix
  foundry's misconfigured `sensitive`-prod one. Expand-contract: the in-repo pin is proven
  first (it is).
- **zk pnpm-11 forward-compat** — move `onlyBuiltDependencies` to `pnpm-workspace.yaml`
  or pin `packageManager` (see Gotchas).
- **Submodule / partial wiring** — the shared `preview-noindex` partial isn't vendored
  into the existing bespoke sites yet (they still carry inline noindex logic; the template
  wires it from day one). Thin win, deferred.
