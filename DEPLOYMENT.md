# Deployment and release checks

## Vercel deployment

The public production deployment is https://opensrced.vercel.app and tracks
`main`. The stable non-production deployment is
https://opensrced-staging.vercel.app; that domain is assigned to the `staging`
Git branch and is protected by Vercel authentication. Both projects are linked
to `rahulp7801/opensrced`.

Promote an exact commit through staging before production:

```sh
git push origin <40-character-commit-sha>:staging
# Verify the stable staging URL, then merge or push that commit to main.
```

The projects already contain separate generated `AUTH0_SECRET` values and the
correct `APP_BASE_URL` for their stable origins. Do not copy the secret between
environments. As of October 6, 2026 the production project has Auth0, a private
Blob store (`opensrced-prod`, Production scope only) and a worker snapshot
(`OPENSRCER_WORKER_SNAPSHOT_ID`, rebuilt December 9 from `659949e`, worker protocol 9). The staging project
still lacks Auth0 credentials, Blob and a snapshot. The Vercel Firewall rule "expensive routes" (Hobby allows one rate-limit
rule) gives every route that costs Blob reads or a sandbox VM a shared budget of
30 requests per minute per IP: `/api/fixes*`, `/fix/`, `/api/graph/*`,
`/api/prs/verify`, `/api/prs/fix`, `/api/run/agentic`,
`/api/crucible/run/agentic` and `/api/explore`.

Worker VMs run behind egress allowlists (`lib/sandbox-egress.ts`). Verified
October 9 from a sandbox on the agent policy: `api.github.com` answers, while
`example.com`, `pastebin.com` and `1.1.1.1` are unreachable. If a job needs a
new host, add it there, or that step fails with a network error.

Vercel serves Next.js; isolated Vercel Sandboxes execute agent jobs. Private Blob
stores run results, cancellation markers, organization connections, and shared
fixes. Shared fixes use owner-scoped, non-enumerable paths, stop resolving after
30 days, and converge to at most 900 records per account through bounded cleanup.
Jobs receive only user provider credentials and two write tokens,
   each scoped to its full run record or compact history summary. Runs, Activity, and
   Pull Requests use summaries without repeatedly downloading full logs. Each account retains its newest
100 run records; bounded cleanup removes older full records, summaries, and cancellation markers after a worker starts. Account-scoped tombstones and a bounded cancellation index prevent a late worker upload from reviving a stopped run in compact history. Blob leases bound agent concurrency across web instances (`OPENSRCER_AGENT_SLOTS`: 3 runs, 2 with the hosted exec VM since each such run holds two VMs).
Workers stop after 40 minutes; abandoned records expire after 45 minutes. A
finished worker's VM is stopped the first time the app reads its run, so a run
nobody opens afterwards still idles until the 40-minute limit.

1. Link the repository to the intended Vercel project. The committed
   `vercel.json` supplies the required install command.
2. Configure the five Auth0 values from `.env.example`, a private Blob store
   (`BLOB_READ_WRITE_TOKEN`), and Vercel Sandbox access through project OIDC.
3. From an authenticated environment, run
   `node scripts/create-worker-snapshot.mjs <full-committed-sha>`.
   Save its output as `OPENSRCER_WORKER_SNAPSHOT_ID` in the project. Sandbox
   access comes from `VERCEL_OIDC_TOKEN` (`vercel env pull`, then
   `node --env-file=.env.local ...`). The default `universal` image clones the
   repository to `/vercel/opensrced`; the script links `/vercel/sandbox` to it,
   and the link is saved in the snapshot, because the worker runs there.
   Rebuild this snapshot whenever agent or MCP code changes. Snapshots are
   created without an expiry, so the saved ID stays valid until replaced; build
   the first one from current `main`, which carries the MCP boundary and graph
   size fixes the worker runs.
4. Deploy, configure Auth0 callback/logout origins, and verify health, login,
   key storage, preview, cancellation, and controlled live PR creation.

The web application is deployed on Vercel, and its public pages, unavailable-auth
behavior, and Sandbox OIDC readiness have been exercised there. The cloud worker
path has passed compilation and automated checks but has not been provisioned
or exercised with live user credentials. Agent runs, exploration, deep fixes, graph generation, and patch pushes use
isolated workers. Quick fixes, replies, and graph questions use bounded API
requests. Activity, PR history, and private repositories' graphs are scoped to
their owners. A public repository's graph is shared by everyone, one per commit
(`graphs/<owner>/<repo>/<sha>.json.gz` plus a `latest.json` pointer; the newest
3 commits are kept), and readers try it before their own copy. Do not treat deployment alone as release
acceptance. Repository code never runs inside the agent worker, because it
could read the user credentials supplied to the agent.

### Hosted exec VM (`OPENSRCER_HOSTED_EXEC=1`, off by default)

With the gate on, every issue run gets a second, credential-free Sandbox VM
(`<run VM name>-exec`, `lib/cloud-exec.ts`) where the agent edits files and
runs the repository's installs and tests, and where the host re-runs them on
the final patch (with the fail-before check) before the preview is frozen.
The exec VM holds only its own bearer token: no GitHub token, provider key or
Blob token. It exposes port 7070 on its `*.vercel.run` route; the agent VM's
egress gains exactly that host. The exec VM's egress is package registries and
git hosts only (`EXEC_EGRESS` in `lib/sandbox-egress.ts`). Both VMs share the
run's capacity slot, the same 40-minute lifetime, and every stop path
(cancel, first read after finish, slot reclaim, failed start). With the gate
off, hosted runs keep the unverified text-diff path. Needs a snapshot built
from this release (protocol 7). Time caps, all inside the 40-minute VM:
`OPENSRCER_HOSTED_EXEC_SETUP_MS` (install before the agent, default 8 min),
`OPENSRCER_HOSTED_EXEC_AGENT_MS` (agent wall clock and command budget, 20 min),
`OPENSRCER_HOSTED_EXEC_CMD_TIMEOUT_MS` (one command, 5 min).

### Database (Neon Postgres, not provisioned yet)

The teacher plan's data (lessons, the issue index, records) lives in Postgres
through Drizzle (`lib/db/`). Nothing reads it yet, and no Neon database exists
yet. To provision it:

1. Add Neon from the Vercel Marketplace to the project (free tier). It sets
   `DATABASE_URL`; use the **pooled** connection string (host contains
   `-pooler`).
2. `vercel env pull`, then `npm run db:migrate`. It applies `drizzle/` to
   `DATABASE_URL` from `.env.local`, including `CREATE EXTENSION vector`.
   Run it again before deploying any commit that adds a migration.

Hosted, `getDb()` throws unless `DATABASE_URL` is a `postgres://` URL. Locally,
`DATABASE_URL` unset means an in-memory PGlite database (Postgres in WASM,
pgvector included) that is migrated on first use and lost on restart;
`DATABASE_URL=pglite:./.pglite` keeps it on disk. Tests use PGlite, so no
Postgres server is needed anywhere but production. After changing
`lib/db/schema.ts`, run `npx drizzle-kit generate` and commit the new migration.

### Teacher-plan feature flags

The plan's phases ship dark. Each flag is off unless set to exactly `1`:
`OPENSRCER_LESSONS`, `OPENSRCER_ENV_RECIPES`, `OPENSRCER_FORK_CI`,
`OPENSRCER_IDE`, `OPENSRCER_LEVELS`, `OPENSRCER_RECS` (read only in `lib/flags.ts`).

### Recommendations (`OPENSRCER_RECS=1`, off by default)

`lib/recs/` indexes the catalog's issues in Postgres: difficulty v2 with
reasons, worked examples (similar solved issues and their merged PRs), repo
health, and the `/api/recs` feeds. With the flag on, the existing issue lists
also show difficulty v2, "testable here" and a worked-examples drawer for
issues in the index; with it off they are unchanged.

- **Catalog:** `npm run catalog:add -- owner/name [--ingest]` (needs
  `DATABASE_URL` and `OPENSRCER_INGEST_GITHUB_TOKEN` or `GITHUB_TOKEN`;
  read-only on GitHub). `--remove` takes a repo out.
- **Nightly ingest:** `vercel.json` schedules `/api/cron/ingest`. Set
  `CRON_SECRET` (≥ 16 characters; Vercel sends it as a bearer token) and
  `OPENSRCER_INGEST_GITHUB_TOKEN`. Without the secret the route refuses
  every call.
- **Embeddings:** `VOYAGE_API_KEY` turns on Voyage `voyage-3.5`; without it
  similarity uses full text and code-graph overlap only.
- **Calibration:** `npm run calibrate:difficulty [-- owner/name]` prints
  Spearman ρ between difficulty and real fix sizes. Weights live in
  `lib/recs/weights.ts`.

### PR follow-ups

On the page of a PR one of the user's runs opened, each view polls GitHub
(read-only) and lists CI failures, review comments and conflicts. "Help me with
follow-ups" is a per-PR opt-in; with it, "Fix CI failure" / "Address review"
start an ordinary run pinned to the PR head. It ends at the same publish gate,
where publishing pushes one commit to the PR's branch (re-read from GitHub,
only the user's own open PR) instead of opening a PR. Nothing posts comments;
replies stay drafts. State lives in `.dispatches/lifecycle/` locally and in the
owner's Blob prefix when hosted.

## How runs are paid for

Runs prefer the user's own subscription, with their Anthropic API key as an
opt-in fallback (Settings → How runs are paid for). See `lib/run-payment.ts`.

- **Local mode** (`AUTH_DISABLED=1`, development) uses the Claude Code and Codex
  logins already on the machine (`claude auth login`, `codex login`). On
  Windows set `OPENSRCER_CODEX_BIN` to `codex.exe`; the npm `codex.cmd` shim
  cannot be spawned without a shell.
- **Self-hosted, one operator**: set `OPENSRCER_LOCAL_SUBSCRIPTION=1` to use the
  host's logins. Never set it on an instance other people sign in to: their
  runs would bill the operator's plan, which Anthropic's terms forbid.
- **Hosted (Vercel)**: `OPENSRCER_HOSTED_SUBSCRIPTION=1` lets a user sign in to
  Claude inside their own run's worker VM, in a web terminal attached to
  Claude Code's own `claude auth login` (the app forwards the terminal's bytes
  untouched); the login lives only in that VM and is discarded with it;
  opensrcer never reads or stores it. Off by default; it needs a worker
  snapshot built from this release or later (protocol 8 or later) and Anthropic's Commercial
  Terms. ChatGPT plans are not offered hosted (OpenAI requires approval for
  remotely hosted apps).
- Subscription runs are capped by `--max-turns` (`OPENSRCER_AGENTIC_MAX_TURNS`,
  default 60; `OPENSRCER_AGENTIC_LEAF_MAX_TURNS`, 15;
  `OPENSRCER_AGENTIC_EXEC_MAX_TURNS`, 120) plus the wall-clock timeout; API-key
  runs also keep `--max-budget-usd`.
- The agent CLI waits up to `OPENSRCER_MCP_CONNECT_TIMEOUT_MS` (default 5 min)
  for the repository tools to connect. A run that still starts without them
  fails instead of answering from imagination.

## Local single-instance alternative

The Docker path needs one long-lived Node process, persistent disk, and CLI
tools. Its local dispatch ownership and capacity remain process-local. It allows
three simultaneous runs, including PR post-processing; excess submissions get
HTTP 429. Local runs do not survive process restarts.

## Start a single instance

1. Copy `.env.example` to `.env.local` and set the five required Auth0 values.
   Generate a unique `AUTH0_SECRET` with `openssl rand -hex 32`. Keep this file
   outside source control. Set `APP_BASE_URL` to the public HTTPS origin.
2. In Auth0, allow `<origin>/auth/callback` and the same origin for logout. Enable
   the GitHub connection and the token-to-session Action described in README.
3. Run `docker compose --env-file .env.local up --build -d`.
4. Put an HTTPS reverse proxy in front of `127.0.0.1:3000`. Preserve cookies and
   streaming responses. Configure the proxy for the long-running SSE requests.
5. Visit `/api/health`. `status: degraded` identifies missing runtime tools;
   HTTP 200 means the server is alive, not that GitHub or Anthropic works.
6. Sign in with GitHub, enter an Anthropic key in Settings, and preview a small
   issue in a repository you own. Confirm the log reaches a terminal state and
   that preview creates no PR. Then test a live run on that controlled repository.

The Compose configuration persists dispatch history, shared fixes, cloned
repositories, and generated graphs. Back up all four volumes and keep `AUTH0_SECRET` stable. Drain
active runs before restarting. There is no durable job queue or restart recovery
yet, so a rolling deployment is not safe while jobs are running.

Target-repository test execution is **off** by default (`OPENSRCER_RUN_TESTS`
unset), in Compose, the image, and local runs alike. Those tests execute
repository-controlled commands on the host as the server's own user, which can
read the server's process environment; a worktree and a non-root user are not a
security sandbox. Keep this off until execution runs in isolated workers
without the web server's secrets or filesystem. Such runs must remain unverified
in the UI. The current container is suitable for controlled staging, not an
unrestricted public multi-tenant execution service.

Agentic runs can instead execute in an **exec box** (`OPENSRCER_EXEC`, default
`auto`): a throwaway Docker container from `opensrcer-exec:2` (build it once with
`docker build -t opensrcer-exec:2 -f scripts/exec-image.Dockerfile scripts`), non-root,
no capabilities, loopback-only port, no host bind mounts (`scripts/exec-server.cjs`
is copied in with `docker create` + `docker cp`; per-repository named volumes
hold package caches and installed environments), and no credential in its environment. The agent edits
files and runs the repository's own tests there; the host re-runs the declared
checks on the final patch before a run can be published. Without a Docker daemon,
`auto` logs that the run is unverified and uses the text-diff path; `host` is an
explicit single-user opt-in that is not an isolation boundary. Runs never publish
on their own: a run ends at a preview, and the owner publishes it from the run
page after confirming. Knobs are listed in `lib/limits.ts`.

## Repeatable checks

```sh
npm ci
npm test
npm run typecheck
npm audit --omit=dev --audit-level=high
npm --prefix mcp-server ci
npm --prefix mcp-server run build
npm --prefix mcp-server audit --audit-level=high
npm run build
node scripts/smoke-graph.mjs
# In another terminal, with Auth0 configured:
npm start -- --port 3100
node scripts/smoke-production.mjs
npx playwright install chromium
node scripts/smoke-browser.mjs
# Against a deployment without Auth0 configuration:
SMOKE_BASE_URL=https://opensrced.vercel.app node scripts/smoke-unconfigured.mjs
SMOKE_BASE_URL=https://opensrced.vercel.app node scripts/smoke-unconfigured-browser.mjs
```

The HTTP smoke script checks six pages, anonymous authorization including
middleware-bypass headers, and 200 health requests with 20 concurrent clients.
It does not call an AI provider, open a PR, or prove authenticated workflows.
The browser smoke test covers public pages at desktop/mobile widths, demo tabs,
login prompts, and authentication-link prefetching. Mocked API interactions check
preview retries, both issue actions, and failed cancellation recovery without
starting real jobs.
The unconfigured browser smoke covers public pages and protected-page redirects
at both widths, unavailable sign-in messaging, usable demo navigation, client
errors, overflow, and serious/critical accessibility findings.
Set `SMOKE_BASE_URL` to test a staging deployment. CI runs the same checks.

Next.js stays on the patched 15.x line. Its pinned PostCSS dependency is
overridden to 8.5.28 for security fixes; remove the override when the framework
ships a safe dependency. Both package lockfiles must remain committed.

## Acceptance evidence

### Automated and local checks (September 12, 2026)

The production acceptance evidence on the current main branch includes:

- 158 application tests, MCP tests, app/worker type checks, dependency audits,
  the real restricted Claude CLI, and the optimized production build.
- The production Docker image built on a Linux runner, booted as its non-root
  user, reported every required runtime dependency healthy, and passed the HTTP
  production smoke suite from inside the container.
- Browser checks across 16 public and authenticated page states at desktop and
  mobile widths: login prompts, settings recovery, repository pagination/retry,
  issue previews, PR review, graph interactions, demo transitions, and
  cancellation error recovery. Serious and critical Axe findings are gated.
- PR checks include the actual head repository as the push target, no automatic
  write retries, recoverable diff errors, single comment submission, and fresh
  follow-up state for each generated fix. Browser mutations use mocked APIs.
- Local encrypted-session tests verify private profile fields, settings round
  trips, and isolation between accounts. These use an isolated fake Auth0
  configuration; they do not exercise an OAuth callback against a real tenant.
- Local no-Auth0 mode passed middleware and private-API requests, encrypted key
  round trips, and desktop/mobile browser rendering. The development CSP allows
  Next.js evaluation only outside production; the production smoke test rejects
  any deployed policy containing `unsafe-eval`.
- A separate production server with Auth0 deliberately unconfigured kept the
  landing, demo, and login pages available, reported degraded health, and returned
  cache-disabled 503 responses from protected APIs instead of throwing in middleware.
- Read-only GitHub integration through the production app returned 200 for owned
  and contributed repositories, cursor pagination, PR lists, issue scans, PR
  comments, and diffs. The PR head repository matched GitHub's source metadata.
  This used the existing local GitHub credential in memory and a local session
  fixture, with no GitHub writes or paid provider requests.
- 200 health requests at concurrency 20 completed with p95 63 ms on the CI app
  server and 37 ms in the production container. This is a smoke result, not an
  authenticated workload or production capacity estimate.
- Full-history secret scanning passed; GitHub reported zero secret-scanning
  alerts. The real pinned Claude CLI exposed nine read-only MCP tools and no
  built-in tools in its restricted worker configuration.
- The landing, settings, discovery, suggested-issue, and repository-scan journeys were reviewed at desktop and
  mobile sizes using the existing Geist and Phosphor design stack. The browser
  gate covers the discovery controls, help-dialog focus, issue filtering and actions, and the mobile
  onboarding prompt. The local optimized build reported an LCP of 1,428 ms and
  CLS below 0.001; CI repeats the browser behavior and accessibility gates.
- Hosted worker jobs use explicit input allowlists. Target-controlled install
  and test commands cannot receive the PR workflow's GitHub or provider tokens
  through their process environment. Repository tests remain disabled in the
  hosted worker until the execution itself is isolated from the worker host.
- Hosted run history uses compact owner-scoped summaries, including derived spend,
  patch, and PR-title metadata. A one-time fallback backfills recent legacy records,
  and the worker protocol prevents an older snapshot from starting without the current summary writer. Per-account retention keeps
  the newest 100 runs and prunes older state in bounded batches.

CI runs `smoke-session.mjs`, `smoke-browser.mjs`, `smoke-review.mjs`,
`smoke-lists.mjs`, `smoke-graph-ui.mjs`, and the HTTP/graph/runtime checks.
Use the isolated environment defined in `.github/workflows/ci.yml` for the
session fixtures; never use its fake credentials for a deployment.

The Vercel projects, Git connections, stable domains, and environment separation
are provisioned. The gates below remain open before authenticated agent work can
be released.

### Hosted beta checkpoint (September 17, 2026)

The beta release records the deployed web application and production-hardening
work since `v1`. It does not close the outstanding authenticated release gates.
The release is published only after CI, CodeQL, and both Vercel deployment
checks pass for its exact commit. CI includes the unconfigured browser smoke;
the same script can be run against the public production endpoint without
credentials. Staging retains Vercel authentication.

### Pre-release review (September 28, 2026)

The hosted run path, authentication, anonymous surfaces, and the repository
tool boundary were reviewed before any live credential exists. Fixes include:
OIDC logout no longer carries the ID token (which holds the GitHub token
claim); org admin status is re-checked on use; VMs are stopped after a run
finishes, after a timed-out create, and on cancel (an unconfirmed stop is
stated in the run log); public PR pushes carry the user's token in the
Sandbox; git credentials are scoped to github.com; paths with static-file
suffixes no longer skip middleware; and unconfigured deployments use a random
session secret. Unit, MCP, browser, HTTP, secret-gate, graph, and restricted
CLI checks passed locally on Node 22; the container image was not rebuilt.

## Outstanding release gates

The provider-disclosure checkpoint adds a real Gitleaks regression gate to
container CI and worker snapshot creation. It checks deleted patch credentials,
inline allow comments, and target scan configuration/ignore files using synthetic
fixtures. Worker protocol **5** (gzip graph handoff) requires rebuilding snapshots from a commit with
these controls before hosted jobs can start. Direct Anthropic text requests block
recognized prompt credentials; incomplete Gemini reviews are recorded as
unavailable rather than clean. The open CodeQL flows are documented in
[SECURITY.md](SECURITY.md#reviewed-external-data-flows) and remain visible.

### Private preview

The app can run as an invite-only preview (`OPENSRCER_ACCESS=invite`, see
`lib/access.ts`; production was open, not invite-only, on October 25, 2026). The public sees a short "coming soon" page, the privacy page,
sign-in and shared fix links; the app, the demo and every API need a signed-in
GitHub account whose numeric id is in `OPENSRCER_INVITED_GITHUB_IDS`. Anyone
else who signs in is sent back to the preview page with an "invite-only" note.

- Invite someone: add their id (`gh api users/<login> --jq .id`) to
  `OPENSRCER_INVITED_GITHUB_IDS` (comma-separated) and redeploy.
- Or let people ask: `/join` (public) collects name, email and GitHub username;
  admins in `OPENSRCER_ADMIN_GITHUB_IDS` approve them at `/admin/access`, which
  admits that account within about 30 seconds, without a redeploy.
- Open to everyone: remove `OPENSRCER_ACCESS` and redeploy; the full landing
  page and demo return.
- `scripts/smoke-invite.mjs` (also in CI) checks all three kinds of visitor.

Done as of October 13, 2026:

- Production has Auth0, a private Blob store and a worker snapshot; GitHub
  sign-in and sign-out work on the deployed project.
- The hosted path was driven end to end from a local server in sandbox mode
  (`AUTH_DISABLED=1 OPENSRCER_EXECUTION=sandbox`) against a dev-only private Blob
  store: graph builds, a preview run on a public issue (snapshot boot, worker
  start, triage, Claude Code with the MCP tools, a provider 401 from a
  deliberately invalid key, failure recorded, log streamed), exploration, and
  cancellation (`killed`, VM stopped), with every VM confirmed stopped after.
  These were repeated on each rebuilt snapshot and with the egress allowlists on.
- `.github/workflows/uptime.yml` checks production every 30 minutes; a failed
  run emails the repository owner.

Still open:

- A run with a valid provider key and a live draft PR on a controlled test
  repository, then private-organization access. Everything else on the hosted
  path is verified; these need a real key and the owner's GitHub account.
- The staging project still lacks Auth0 credentials, Blob and a snapshot.
- Private-org connections need `GITHUB_APP_SLUG`; there is no default app. Grant
  the App exactly: Contents read/write, Pull requests read/write, Issues read,
  Metadata read. Do not grant Workflows: run tokens request only these
  permissions, and an App without Workflows cannot be used to change CI in a
  connected repository.
- Vercel dashboard: Bot Protection (Challenge), AI bots (Deny), and spend
  alerts on Functions and Sandbox usage.
- If the local alternative is used, exercise the CI-verified Linux image on its
  target host with the real reverse proxy and persistent volumes.
- Isolate repository code execution before enabling it for untrusted users.
- Load-test authenticated scans and real jobs against an agreed workload and
  provider budget; health endpoint concurrency is only a smoke test.

Code maps (archify, `harness/codemap.mjs`) were built on the production
worker snapshot through the site's own hosted path (`lib/cloud-graph.ts`) on
December 14–15, 2026: pallets/itsdangerous 179 nodes in 5 s, vitejs/vite 7,069
in 18 s, facebook/react 33,599 in 40 s, django/django 46,701 in 36 s,
babel/babel 22,556 in 181 s. microsoft/vscode's TypeScript runs out of memory on
the 4 GB worker, so its map shows those files only and says so. The generate
route stops a build at 260 s; the gzipped graph is capped at 32 MB.

## Publishing a harness release

The plugin, the npm package and the VS Code extension ship the same server
(`harness/`), at one version.

1. Bump the version in `harness/.claude-plugin/plugin.json`,
   `harness/server.mjs` (`VERSION`), `harness/package.json` and
   `vscode/package.json` (`lib/__tests__/harness-plugin.test.ts` keeps them
   equal). Push to `main`: Claude Code users get it from the marketplace with
   `/plugin update`.
2. npm (`opensrcer-mcp`, not yet published): `cd harness && npm publish`
   after `npm login`. To try the package first, `npm pack`, install the
   tarball in an empty folder and run `node_modules/opensrcer-mcp/server.mjs`.
3. VS Code Marketplace (publisher `opensrcer`): `cd vscode && npm run package`
   builds `opensrcer-<version>.vsix` (about 3 MB, archify included). Check the
   packaged files alone with `EXT_PATH=<the unzipped .vsix's extension/ folder>
   node test/vscode/run.mjs`, then `npx -y @vscode/vsce@3 login opensrcer` (an
   Azure DevOps token with Marketplace › Manage) and
   `npx -y @vscode/vsce@3 publish --packagePath opensrcer-<version>.vsix`.
4. Once both are out, drop the "not published yet" lines from `README.md` and
   `harness/README.md`.

## Public repository secret review

The September 11, 2026 review scanned all fetched Git history with Gitleaks
8.30.1. Three findings were verified false positives: two demo log strings with
only a token prefix, and one historical Slack URL-format test containing fake
markers in every token segment. `.gitleaksignore` exempts only those exact
commit/file/line fingerprints. The complete history scan then passed.

CI repeats the full-history scan and dependency audits. Environment files,
private key files, scanner reports, and runtime caches are excluded from Git and
the container build where applicable. No actual credential was identified in
this scan; automated scanning cannot establish that every possible secret or
sensitive value is absent. If one is later identified, revoke it first and
coordinate history removal rather than merely deleting the current file.

API-key cookie upgrade: saved provider keys are now cryptographically bound to the signed-in account and expire after 30 days. Users with an older cookie must enter their keys again; an unbound legacy cookie is deliberately rejected. Logout deletes the key cookie.
