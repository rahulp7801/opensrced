// After an agentic dispatch exits 0, pull the fenced diff out of the log,
// apply it in a scratch git worktree off the cached shallow clone, push
// to the user's fork, and open a draft PR upstream. Return the URL so
// the caller can surface it in the dispatch log / UI.
//
// Why worktree (not a fresh clone): the cached clone at
// ~/.contribai/repos/<owner>__<name>/ is on the same SHA the MCP tools
// served to Claude during exploration. Applying the diff there is the
// most likely to succeed — a fresh clone off main could have drifted.
// A worktree gives us an isolated checkout on a throwaway branch while
// leaving the shared clone untouched for concurrent MCP calls.
//
// All shelling is done via execFile (no shell interpolation). The fork
// is made through the REST API (lib/fork-ci.ts), the PR with gh CLI, and
// git does the local mechanics. Any step that
// fails returns a diagnostic string instead of throwing — the dispatch
// already succeeded, we just couldn't ship the PR.

import { execFile } from "node:child_process";
import { testsMode } from "./crucible/test-runner";
import { appendFile, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gitAuthArgs, redactGitCredentials } from "./git-auth";
import { GEMINI_API_BASE, GEMINI_REVIEW_MODEL } from "./models";
import { applyDiff, diffTouchedFiles } from "./apply-diff";
import { childEnv } from "./child-env";
import { parseGitHubPullUrl } from "./github-pull-url";
import { sanitizeLogValue } from "./sanitize";
import { sensitiveTextKind } from "./sensitive-text";
import { readJsonBody } from "./request-body";
import type { PrPreview } from "./pr-preview";
import { testOutcome } from "./verify";
import { outOfScopePaths } from "./contrib-profile";
import { ensureFork } from "./fork-ci";

const execFileAsync = promisify(execFile);

function ghBin(): string {
  if (process.env.GH_CLI && existsSync(process.env.GH_CLI)) return process.env.GH_CLI;
  return "gh";
}

function cacheRoot(): string {
  if (process.env.OPENSRCER_CACHE_DIR) return process.env.OPENSRCER_CACHE_DIR;
  return path.join(homedir(), ".contribai", "repos");
}

function cloneDir(owner: string, name: string): string {
  return path.join(cacheRoot(), `${owner}__${name}`);
}

/** Pull the first fenced block that actually contains a unified diff.
 *
 *  Scans EVERY fenced block regardless of its language tag, then keeps the
 *  first whose body has diff headers. The old version only matched fences
 *  labelled `diff`, `patch`, or nothing — which meant a preceding ```bash
 *  or ```js block (Claude emits these constantly: a repro command, the
 *  offending snippet) desynchronized the fence pairing and the real diff
 *  was never found. The dispatch then failed with "no fenced diff block
 *  found in dispatch output" despite the diff being right there. */
// Shared with the run page so the patch shown is the patch applied.
import { extractFirstDiff } from "./diff-view";

/** The branch a run's PR is pushed from: one per run, so a retry reuses it. */
export function runBranch(dispatchId: string, issueNumber: number, findingId?: string | null): string {
  const slug = findingId ? findingId.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40) : `issue-${issueNumber}`;
  return `opensrcer/${slug}-${dispatchId.slice(-12)}`;
}
export { extractFirstDiff };

async function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? childEnv(),
      maxBuffer: 20 * 1024 * 1024,
      timeout: opts.timeout ?? 60_000,
      windowsHide: true,
    });
    return { stdout: stdout.toString(), stderr: stderr.toString() };
  } catch (error) {
    throw new Error(redactGitCredentials(error instanceof Error ? error.message : String(error)));
  }
}

/** gh's "a pull request for branch "me:b" into branch "main" already exists: https://github.com/o/r/pull/12" (on two
 *  lines). A retried publish (a killed function, a record write that failed after the PR opened) pushes the run's own branch again and
 *  finds its PR: that is the PR, not a failure. Only the URL right after "already exists:", since the failed command
 *  line in the message also carries the PR body and whatever links it has. Exported for tests. */
export function existingPrUrl(ghError: string): string | null {
  return /already exists:\s*(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)/.exec(ghError)?.[1] ?? null;
}

async function currentGithubUser(env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { stdout } = await run(ghBin(), ["api", "user", "--jq", ".login"], { env });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

// ── Base-branch resolver ────────────────────────────────────────────────
// Picks the branch to pass to `gh pr create --base` instead of relying
// on gh's implicit fallback (= repo default branch), which is wrong for
// GitFlow-style repos where the default branch receives releases while
// new PRs target `develop`.
//
// Strategy (validated empirically across trunk and GitFlow repos):
//   1. Pull recent merged PRs via gh. If ≥80% agree on one base branch,
//      that's the answer — "the repo is literally telling us where PRs
//      go here." Catches GitFlow cleanly: e.g. CodeIgniter4 has
//      default=develop and 18/20 merged PRs target develop, both agree.
//      And a GitFlow repo with default=main but 95% PRs to develop
//      would also resolve to develop.
//   2. Else fall back to the repo's default branch. Handles multi-
//      version repos (cakephp/cakephp, symfony/symfony) where PRs
//      split across 3+ release branches — pick the default because
//      the maintainer will backport / rebase if needed.
//   3. Ultimate fallback: 'main'. Only for brand-new empty repos or
//      API failures.

export type BaseBranchResolution = {
  branch: string;
  confidence: "high" | "medium" | "low";
  reason: string;
};

async function resolveBaseBranch(
  repoFull: string,
  env: NodeJS.ProcessEnv,
): Promise<BaseBranchResolution> {
  // 1. Empirical: where do merged PRs actually go?
  try {
    const { stdout } = await run(
      ghBin(),
      ["pr", "list", "--repo", repoFull, "--state", "merged",
       "--limit", "30", "--json", "baseRefName"],
      { env, timeout: 15_000 },
    );
    const prs = JSON.parse(stdout) as Array<{ baseRefName: string }>;
    // Need at least 5 data points for the percentage to be meaningful.
    // On a 4-PR sample, "3/4 = 75%" is well within noise.
    if (prs.length >= 5) {
      const counts = new Map<string, number>();
      for (const p of prs) {
        if (p.baseRefName) counts.set(p.baseRefName, (counts.get(p.baseRefName) ?? 0) + 1);
      }
      const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
      if (sorted.length > 0) {
        const [top, topCount] = sorted[0];
        const pct = topCount / prs.length;
        if (pct >= 0.8) {
          return {
            branch: top,
            confidence: "high",
            reason: `${topCount}/${prs.length} recent merged PRs (${Math.round(pct * 100)}%) targeted '${top}'`,
          };
        }
      }
    }
  } catch {
    /* fall through — network hiccup or repo has no merged PRs */
  }

  // 2. Repo's default branch.
  try {
    const { stdout } = await run(
      ghBin(),
      ["api", `repos/${repoFull}`, "--jq", ".default_branch"],
      { env, timeout: 10_000 },
    );
    const def = stdout.trim();
    if (def) {
      return {
        branch: def,
        confidence: "medium",
        reason: "no dominant base branch in merged PR history; using repo default",
      };
    }
  } catch {
    /* fall through */
  }

  // 3. Last-ditch default.
  return { branch: "main", confidence: "low", reason: "could not query GitHub; defaulting to 'main'" };
}

/** Did the target repo's own suite run, and what did it say? Carried on
 *  the result so the caller can record it without re-parsing the log. */
export type TestOutcome = "passed" | "failed" | "skipped" | "not_run";

export type PrResult =
  | { ok: true; url: string; branch: string; base: BaseBranchResolution; tests: TestOutcome }
  | { ok: false; reason: string; tests?: TestOutcome };

export type CreatePrArgs = {
  repoFull: string;      // "owner/name" of upstream
  issueNumber: number;
  logPath: string;       // absolute path to the dispatch log
  dispatchId: string;    // used to namespace branch + worktree
  // Crucible flows: resolve a fresh installation token for this
  // (user, org) pair so the gh/git push subprocesses authenticate
  // with the right scope. Public flows omit this and gh/git pick up
  // the user's own PAT or gh-CLI keychain.
  orgCtx?: { auth0UserId: string; githubOrg: string };
  // Server-only: freshly minted token in a VM capped below its one-hour TTL.
  installationToken?: boolean;
  // For security findings (advisory/dependabot), the finding ID
  // (CVE or GHSA) is used instead of issue_number for branch naming.
  findingId?: string;
  // Public flows: the requesting user's GitHub OAuth token, captured when
  // the dispatch started. Required — see the env construction below.
  token?: string;
  // The requesting user's Gemini key, for the self-review gate. Passed
  // explicitly rather than read from process.env: with an allowlisted child
  // env there is no ambient GEMINI_API_KEY, and the deployer's key should
  // not be spent on a user's review anyway.
  geminiKey?: string;
  // The requesting user's GitHub identity, resolved when the run started.
  author?: { login: string; id: number };
  // The frozen preview the user reviewed and confirmed (lib/pr-preview.ts):
  // the PR is opened from exactly this patch and text.
  stored: { preview: PrPreview; diff: string };
};

/** `git commit` arguments for a published preview: committed as the user,
 *  signed off when the repository requires a DCO, with the preview's
 *  message (title + AI attribution trailer). Exported for tests. */
export function commitArgs(dir: string, who: { name: string; email: string }, preview: Pick<PrPreview, "signoff" | "commit_message">): string[] {
  return [
    "-C", dir,
    "-c", `user.name=${who.name}`,
    "-c", `user.email=${who.email}`,
    "commit",
    ...(preview.signoff ? ["--signoff"] : []),
    "-m", preview.commit_message,
  ];
}

/** Paths a published patch may never touch. A workflow file pushed to the
 *  user's fork would run in their account's Actions. Exported for tests. */
export function refusedPaths(diff: string, repoFull = ""): string[] {
  const files = diffTouchedFiles(diff);
  return [
    ...files.filter((f) => /^\.github\/workflows\//i.test(f.replace(/\\/g, "/"))),
    // Compiled code in repos where only Python-only fixes are in scope.
    ...outOfScopePaths(repoFull, files),
  ];
}

export async function createDraftPrFromLog(args: CreatePrArgs): Promise<PrResult> {
  const [owner, name] = args.repoFull.split("/");
  if (!owner || !name) return { ok: false, reason: `invalid repo: ${args.repoFull}` };

  // Exactly the patch and text the user reviewed; nothing is regenerated.
  const { preview, diff } = args.stored;
  if (!diff.trim()) return { ok: false, reason: "the stored preview has no patch" };
  if (preview.blockers.length) return { ok: false, reason: `publishing is blocked: ${preview.blockers.join("; ")}` };
  const refused = refusedPaths(diff, args.repoFull);
  if (refused.length) {
    return { ok: false, reason: `the patch touches paths opensrcer does not publish (CI workflows, or compiled code where only Python fixes are in scope): ${refused.slice(0, 3).join(", ")}` };
  }

  const clone = cloneDir(owner, name);
  if (!existsSync(clone)) {
    return { ok: false, reason: `shallow clone missing at ${clone} (agentic run did not touch MCP tools)` };
  }

  // Allowlisted environment with exactly the credentials this run is
  // entitled to. Two things changed here:
  //
  //   1. It was `{ ...process.env }`, so every git/gh subprocess — and the
  //      repo's own `npm install && npm test`, which runs a few steps below
  //      under OPENSRCER_RUN_TESTS — saw AUTH0_SECRET, GITHUB_APP_PRIVATE_KEY
  //      and GITHUB_APP_WEBHOOK_SECRET. A postinstall script in a target repo
  //      only had to read its environment.
  //   2. gh no longer falls back to "GITHUB_TOKEN or its own keychain". On a
  //      deployed instance that keychain is the DEPLOYER's, so public-flow
  //      forks and PRs were opened from the operator's account regardless of
  //      who asked. The token is now passed in explicitly by the caller.
  //
  // GIT_TERMINAL_PROMPT=0 (set by childEnv) stops git from hanging on a
  // credential prompt in headless mode.
  const env: NodeJS.ProcessEnv = childEnv({
    GITHUB_TOKEN: args.token,
    GH_TOKEN: args.token,
    OPENSRCER_CACHE_DIR: process.env.OPENSRCER_CACHE_DIR,
  });

  // Crucible: swap in a fresh installation token if the caller passed
  // an org context. Done at PR-open time (not dispatch-start time) so a
  // long agentic run can't fail the push with an expired token.
  if (args.orgCtx) {
    const { resolveGithubToken } = await import("./crucible/tokens");
    // Fresh and limited to this repository: the git/gh steps below never
    // hold access to the rest of the installation.
    const resolved = await resolveGithubToken(args.orgCtx, name);
    if (!resolved.token) {
      await appendFile(
        args.logPath,
        `[agentic-pr] token: orgCtx=${args.orgCtx.githubOrg} source=none (mapping missing)\n`,
      ).catch(() => {});
      return {
        ok: false,
        reason: `no installation token for ${args.orgCtx.githubOrg} (user not connected?)`,
      };
    }
    env.GITHUB_TOKEN = resolved.token;
    env.GH_TOKEN = resolved.token;
    // Record the credential source without writing any part of the token.
    await appendFile(
      args.logPath,
      `[agentic-pr] token: orgCtx=${sanitizeLogValue(args.orgCtx.githubOrg, 100)} source=${sanitizeLogValue(resolved.source, 40)}\n`,
    ).catch(() => {});
  }

  // Crucible (private-org) flows push directly to the upstream repo
  // using the installation token — no fork needed, no user identity
  // required. The "push remote" name differs so the commit/push/PR
  // steps below can branch on it.
  const isCrucible = Boolean(args.orgCtx || args.installationToken);
  let ghUser: string | null = null;
  let pushRemote = isCrucible ? "origin" : "fork";

  // Crucible pushes authenticate with a one-shot header rather than a
  // tokenized origin URL. The old approach wrote the installation token
  // into the shared clone's .git/config and only restored the clean URL on
  // the success path — every failure between here and the push (worktree,
  // diff apply, gitleaks, tests, commit, push) left the credential on disk.
  // Public flows push to the user's fork with the user's own token the same
  // way. Relying on a host credential helper failed in the Sandbox and Docker
  // (none configured) and elsewhere pushed as the machine's git user.
  const pushAuth = gitAuthArgs(env.GITHUB_TOKEN);

  if (!isCrucible) {
    // No inherited credential to fall back on: without the requesting
    // user's token there is nobody to attribute the fork and PR to, and
    // proceeding would mean opening it as the deployer.
    if (!args.token) {
      return {
        ok: false,
        reason:
          "no GitHub token for this dispatch — log in with GitHub so the PR " +
          "is opened from your account",
      };
    }
    ghUser = await currentGithubUser(env);
    if (!ghUser) {
      return { ok: false, reason: "gh api user failed with the session's GitHub token" };
    }

    // 1. Ensure a fork exists on the user's account. GitHub refuses to fork
    //    a repository into the account that owns it, so the owner's branch
    //    goes straight to origin instead.
    if (ghUser.toLowerCase() === owner.toLowerCase()) {
      pushRemote = "origin";
    } else {
      // Through the REST API (lib/fork-ci.ts, shared with fork CI): it waits
      // until a new fork is ready, and names an existing fork whatever it is
      // called (a renamed fork is not <user>/<name>).
      let forkFull: string;
      try {
        forkFull = await ensureFork(args.token, args.repoFull);
      } catch (e) {
        return {
          ok: false,
          reason: `fork failed: ${e instanceof Error ? e.message : String(e)}`,
        };
      }

      // 2. In the shared shallow clone, ensure a `fork` remote.
      const forkUrl = `https://github.com/${forkFull}.git`;
      try {
        await run("git", ["-C", clone, "remote", "set-url", "fork", forkUrl], { env });
      } catch {
        await run("git", ["-C", clone, "remote", "add", "fork", forkUrl], { env });
      }
    }
  }

  // 3. Worktree + branch: isolated checkout so we don't disturb the
  //    shared clone HEAD that the MCP server keeps indexing from.
  const branch = runBranch(args.dispatchId, args.issueNumber, args.findingId);
  const worktreeDir = path.resolve(
    process.cwd(),
    ".dispatches",
    args.dispatchId,
    "worktree",
  );
  await mkdir(path.dirname(worktreeDir), { recursive: true });
  if (existsSync(worktreeDir)) {
    // Stale worktree from a previous attempt on the same id. Purge.
    try {
      await run("git", ["-C", clone, "worktree", "remove", worktreeDir, "--force"], { env });
    } catch { /* not registered, fall through */ }
    await rm(worktreeDir, { recursive: true, force: true }).catch(() => {});
  }
  try {
    await run(
      "git",
      // -B: a failed earlier attempt of this run left the branch behind; reset it.
      ["-C", clone, "worktree", "add", "-B", branch, worktreeDir],
      { env, timeout: 30_000 },
    );
  } catch (e) {
    return {
      ok: false,
      reason: `git worktree add failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const cleanupWorktree = async () => {
    try {
      await run("git", ["-C", clone, "worktree", "remove", worktreeDir, "--force"], { env });
    } catch { /* best effort */ }
    await rm(worktreeDir, { recursive: true, force: true }).catch(() => {});
  };

  // 4. Write the diff to disk and `git apply` it. Using --index so the
  //    changes land in both the working tree and the index, ready for
  //    commit without a separate `git add`.
  const patchPath = path.join(path.dirname(worktreeDir), "agentic.patch");
  const applied = await applyDiff(worktreeDir, diff, patchPath, {
    env,
    // A box patch is a real git diff: publish it exactly or not at all.
    exact: args.stored.preview.executed,
    // Fetch recent history into the shared shallow clone so --3way can
    // reach blob parents. 50 commits covers recent-drift cases and is much
    // cheaper than --unshallow on a large repo. pushAuth carries the
    // crucible installation token when the clone is private.
    deepen: async () => {
      await run("git", [...pushAuth, "-C", clone, "fetch", "--depth=50", "origin"], {
        env,
        timeout: 60_000,
      });
      return true;
    },
  });
  if (!applied.ok) {
    await cleanupWorktree();
    return {
      ok: false,
      reason: `diff did not apply via any strategy. ${applied.errors.join(" | ").slice(0, 600)}`,
    };
  }
  await appendFile(args.logPath, `[agentic-pr] diff applied via: ${applied.tier}\n`).catch(() => {});

  // 4.4 Gitleaks secret scan. Runs on every flow (public and Crucible)
  //      to prevent the agent from accidentally pushing hardcoded secrets
  //      in AI-generated code. It runs before Gemini so generated content
  //      cannot leave this worker until the scan completes cleanly.
  {
    const { changeForScan, scanSecrets, formatLogBlock: fmtGitleaks } = await import("./gitleaks-scanner");
    // The change only (the patch and the files it touches), in an
    // application-owned directory: see changeForScan.
    const scanDir = await changeForScan(path.join(path.dirname(worktreeDir), "scan"), diff, worktreeDir, applied.files);
    const scanResult = await scanSecrets(scanDir).finally(() => rm(scanDir, { recursive: true, force: true }).catch(() => {}));
    await appendFile(args.logPath, fmtGitleaks(scanResult)).catch(() => {});
    if (scanResult.status !== "clean") {
      await cleanupWorktree();
      return {
        ok: false,
        reason: `Secret scan did not pass (${scanResult.status}; ${scanResult.findingCount} findings) in generated code — PR blocked`,
      };
    }
    // Only a completed, clean scan permits publishing.
  }

  // 4.45 Gemini self-review. Ask Gemini to review the patch only after the
  //      disclosure gate above. A `critical` verdict blocks the PR;
  //      `concerns` proceeds because the PR remains a draft for human review.
  //      Set OPENSRCER_GEMINI_GATE=0 to make the verdict advisory-only.
  if (args.geminiKey) {
    const review = await geminiReviewDiff(diff, args.geminiKey);
    if (review) {
      const verdict = review.verdict === "clean"
        ? "clean"
        : review.verdict === "critical" ? "critical" : "concerns";
      await appendFile(
        args.logPath,
        `\n[gemini-review] ─────────────────────────────\n` +
          `[gemini-review] ${new Date().toISOString()}\n` +
          `[gemini-review] verdict=${verdict}\n`,
      ).catch(() => {});
      if (verdict === "critical" && process.env.OPENSRCER_GEMINI_GATE !== "0") {
        await cleanupWorktree();
        return {
          ok: false,
          reason: `gemini review returned a critical verdict — PR blocked. See [gemini-review] in the dispatch log.`,
        };
      }
    } else {
      await appendFile(args.logPath, "[gemini-review] status=unavailable; no completed review obtained; human review required\n").catch(() => {});
    }
  }

  // 4.5 Test runner — the thing that makes "Verified" mean something.
  //
  //   OPENSRCER_RUN_TESTS=off       (default) never
  //   OPENSRCER_RUN_TESTS=crucible            private-org flows only
  //   OPENSRCER_RUN_TESTS=all                 every flow, public included
  //
  // Off by default: the tests run as the server's own OS user, which can read
  // the server's process environment (AUTH0_SECRET, the GitHub App key, other
  // users' child processes) through /proc. Opt in only on a single-user host.
  //
  // Why "all" is not the default despite the README's pitch: the runner
  // executes the TARGET repo's own `npm ci && npm test` / `pytest` / etc.
  // directly on the host with no container isolation (see the header of
  // crucible/test-runner.ts). For a private repo your org already trusts
  // that's fine. For an arbitrary public repo picked off a discover scan
  // it is remote code execution by design — one malicious postinstall
  // script and the agent has handed over the box. Opt in per deployment,
  // ideally alongside CRUCIBLE_SANDBOX_DOCKER when that lands.
  //
  // Either way we ALWAYS write a [crucible-tests] marker, so the dispatch
  // record can distinguish "tests passed" from "tests never ran" instead
  // of silently showing both as success.
  let tests: TestOutcome = "not_run";
  if (preview.executed) {
    // Already verified (or not) in the exec box by the dispatcher; the host
    // never runs target code here.
    tests = testOutcome(preview.verification);
  } else {
    const mode = testsMode();
    const shouldRun = mode === "all" || (mode === "crucible" && Boolean(args.orgCtx));

    if (shouldRun) {
      const { runTests, formatLogBlock } = await import("./crucible/test-runner");
      // The target repository controls install/test scripts. runTests builds
      // its own credential-free environment instead of receiving this PR
      // workflow's GitHub or provider tokens.
      const result = await runTests(worktreeDir);
      await appendFile(args.logPath, formatLogBlock(result)).catch(() => {});
      if (result.status === "failed" || result.status === "error") {
        await cleanupWorktree();
        return {
          ok: false,
          tests: "failed",
          reason: `tests ${result.status}: ${result.reason ?? result.command ?? "unknown"}`,
        };
      }
      tests = result.status === "passed" ? "passed" : "skipped";
    } else {
      await appendFile(
        args.logPath,
        `\n[crucible-tests] status=not_run reason=OPENSRCER_RUN_TESTS=${mode}` +
          `${args.orgCtx ? "" : " (public flow)"} — patch is UNVERIFIED\n`,
      ).catch(() => {});
    }
  }

  // 5. Commit as the user who requested the run. OPENSRCER_COMMIT_NAME and
  //    OPENSRCER_COMMIT_EMAIL override it for single-user local setups; there is
  //    no deployer fallback, so a missing identity stops before the commit.
  //
  // The commit message comes from the preview: the PR title plus the AI
  // attribution trailer (the key the repository prescribes, else
  // Assisted-by). DCO repositories get `-s`, a Signed-off-by line for the
  // committing user, who confirmed the change on the publish gate.
  const author = args.author && /^[A-Za-z0-9-]{1,39}$/.test(args.author.login) && Number.isSafeInteger(args.author.id) && args.author.id > 0
    ? args.author : undefined;
  const authorName = process.env.OPENSRCER_COMMIT_NAME ?? author?.login;
  const authorEmail = process.env.OPENSRCER_COMMIT_EMAIL
    ?? (author ? `${author.id}+${author.login}@users.noreply.github.com` : undefined);
  if (!authorName || !authorEmail) {
    await cleanupWorktree();
    return { ok: false, tests, reason: "no commit identity for the requesting user - sign in again" };
  }
  // Use Claude's extracted PR title as the commit message when available —
  // much more descriptive than the old generic `Fix #N: path`. Build it
  // early so the commit step below can use it.
  const prTitle = preview.title;
  const prBody = preview.body;
  const sensitivePrContent = sensitiveTextKind([prTitle, prBody]);
  if (sensitivePrContent) {
    await cleanupWorktree();
    return {
      ok: false,
      tests,
      reason: `PR title or description appears to contain a ${sensitivePrContent} - publication blocked`,
    };
  }
  try {
    await run("git", commitArgs(worktreeDir, { name: authorName, email: authorEmail }, preview), { env });
  } catch (e) {
    await cleanupWorktree();
    return {
      ok: false,
      reason: `git commit failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  // 6. Push branch with a one-shot auth header (user token or installation token).
  //    --force: the branch is this run's own (its name carries the run id), and
  //    publishing is only retried while no PR exists, so anything already there
  //    is a failed earlier attempt of this same publish, never someone's work.
  try {
    await run("git", [...pushAuth, "-C", worktreeDir, "push", "--force", "-u", pushRemote, branch], {
      env,
      timeout: 90_000,
    });
  } catch (e) {
    await cleanupWorktree();
    return {
      ok: false,
      reason: `git push to ${pushRemote} failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  // Resolve the PR target branch BEFORE opening the PR. Passing an
  // explicit --base avoids gh's implicit "inherit repo default" which
  // is wrong for GitFlow-style repos.
  const baseRes = await resolveBaseBranch(args.repoFull, env);

  let prUrl: string;
  if (isCrucible) {
    // Crucible: open PR via GitHub API with the installation token.
    // head is just the branch name (same repo, not a fork).
    try {
      const res = await fetch(
        `https://api.github.com/repos/${args.repoFull}/pulls`,
        {
          method: "POST",
          signal: AbortSignal.timeout(30_000),
          redirect: "error",
          headers: {
            Authorization: `Bearer ${env.GITHUB_TOKEN}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            title: prTitle,
            body: prBody,
            head: branch,
            base: baseRes.branch,
            draft: true,
          }),
        },
      );
      if (!res.ok) {
        const errBody = await res.text();
        await cleanupWorktree();
        return {
          ok: false,
          reason: `GitHub API PR create failed: ${res.status} ${errBody.slice(0, 300)}`,
        };
      }
      const prJson = (await res.json()) as { html_url: string };
      prUrl = prJson.html_url;
    } catch (e) {
      await cleanupWorktree();
      return {
        ok: false,
        reason: `GitHub API PR create failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  } else {
    try {
      const { stdout } = await run(
        ghBin(),
        [
          "pr", "create",
          "--repo", args.repoFull,
          "--head", `${ghUser}:${branch}`,
          "--base", baseRes.branch,
          "--title", prTitle,
          "--body", prBody,
          "--draft",
        ],
        { env, timeout: 30_000 },
      );
      prUrl = stdout.trim().split("\n").pop() || "";
    } catch (e) {
      const existing = existingPrUrl(e instanceof Error ? e.message : "");
      if (!existing) {
        await cleanupWorktree();
        return {
          ok: false,
          reason: `gh pr create failed: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
      prUrl = existing;
    }
  }

  // 7. Worktree cleanup on success too — the branch lives on the fork now.
  await cleanupWorktree();
  const parsedPr = parseGitHubPullUrl(prUrl);
  if (!parsedPr || parsedPr.repoFull.toLowerCase() !== args.repoFull.toLowerCase()) {
    return { ok: false, reason: "Pull request creation returned an invalid URL" };
  }
  return { ok: true, url: parsedPr.url, branch, base: baseRes, tests };
}

// ── PR title/body assembly ─────────────────────────────────────────────
// The dispatch log contains Claude's structured response with sections
// (## Diagnosis, ## Risk / Test, ## PR title, ## PR body). Pull them out
// and use them directly as the PR title/body instead of the old static
// "generated by opensrcer" boilerplate. Fall back to sensible defaults
// when sections are missing (older logs, partial responses, etc.).

function extractSection(log: string, headingAlt: string, stopAt = "\\S"): string | null {
  // headingAlt is a regex alternation like 'Diagnosis|Analysis'.
  // Section ends at the next ## heading matching stopAt (any, by default), a
  // fenced block, the dispatcher separator or tool-call lines, or end-of-string.
  // Not `$`: under the `m` flag it matches every line end, which cut each
  // section to its first line. `[ \t]*` rather than `\s*` after the heading, so
  // an empty section cannot reach across lines into the next heading.
  const re = new RegExp(
    `^##[ \\t]+(?:${headingAlt})[ \\t]*\\r?\\n([\\s\\S]*?)(?=\\n##[ \\t]+(?:${stopAt})|\\n\\[agentic-dispatcher\\]|\\n\\[agentic-pr\\]|\\n\\[tool\\]|\\n\`\`\`(?:diff|patch)|(?![\\s\\S]))`,
    "im",
  );
  return re.exec(log)?.[1].trim() || null;
}

/** The agent's own top-level sections. A PR body ends only at one of these, so
 *  its own "## Root cause" or "## Test plan" headings stay in it. */
const AGENT_SECTIONS = "PR title|Suggested PR title|Suggested title|Diagnosis|Conventions|Contribution guide|Risk\\s*/\\s*Test";

const WRAPPERS: Record<string, string> = { "**": "**", "__": "__", "`": "`", "\"": "\"", "'": "'", "“": "”" };

/** The opening wrapper around all of `t`, if it is closed at the end too. */
function wrapperOf(t: string): string | undefined {
  return Object.keys(WRAPPERS).find((o) => t.length > o.length + WRAPPERS[o].length && t.startsWith(o) && t.endsWith(WRAPPERS[o]));
}

function firstNonEmptyLine(s: string | null): string | null {
  if (!s) return null;
  for (const line of s.split(/\r?\n/)) {
    // Heading, quote and list markers, then wrappers only when they close too:
    // "**fix: x**" -> "fix: x", while "--dry-run is ignored" keeps its dashes.
    let t = line.trim().replace(/^(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+)/, "").trim();
    for (let open = wrapperOf(t); open; open = wrapperOf(t)) {
      t = t.slice(open.length, -WRAPPERS[open].length).trim();
    }
    if (/[\p{L}\p{N}]/u.test(t)) return t; // a lone "#" or "**" is not a title
  }
  return null;
}

type PrContent = { title: string; body: string };

/** The agent's `## Diagnosis` section, for drafted issue comments. */
export function extractDiagnosis(logText: string): string | null {
  return extractSection(logText.replace(/\r\n/g, "\n"), "Diagnosis|Analysis|Root cause|Problem");
}

export function buildPrContent(
  issueNumber: number,
  dispatchId: string,
  logText: string,
  diff: string,
): PrContent {
  logText = logText.replace(/\r\n/g, "\n");
  const titleSection = extractSection(logText, "PR title|Suggested PR title|Suggested title|Title");
  const bodySection = extractSection(logText, "PR body|PR description|Description", AGENT_SECTIONS);
  const diagnosis = extractSection(logText, "Diagnosis|Analysis|Root cause|Problem");
  const risk = extractSection(logText, "Risk\\s*/\\s*Test|Risk / test|Risk and test|Risk & test|Testing|Test notes|Risk / Testing");
  const conventions = extractSection(logText, "Conventions|Contribution guide|Contributing");

  // ── Title ────
  // Prefer Claude's explicit "## PR title" line. Fall back to a concise
  // default. Strip any markdown the model may have wrapped it in.
  let title = firstNonEmptyLine(titleSection) ?? (issueNumber > 0 ? `fix: resolve #${issueNumber}` : `fix: remediate security vulnerability`);
  // Safety: titles over ~90 chars are usually a sign Claude wrote the
  // whole first paragraph on one line. Truncate at the first period or
  // at 85 chars.
  if (title.length > 90) {
    const firstSentence = title.split(/(?<=\.)\s/)[0];
    title = firstSentence.length <= 90 ? firstSentence : title.slice(0, 85).replace(/\s\S*$/, "") + "…";
  }

  // ── Body ────
  // Prefer Claude's full "## PR body". If missing, assemble from the
  // other sections. Either way, ensure "Fixes #N" is present so the
  // issue auto-closes on merge.
  let body: string;
  if (bodySection && bodySection.length > 40) {
    body = bodySection;
    // Only a keyword that closes THIS issue counts ("fixes #7" in a body for #42 does not).
    if (issueNumber > 0 && !new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${issueNumber}\\b`, "i").test(body)) {
      body = `Fixes #${issueNumber}\n\n${body}`;
    }
  } else {
    const files = diffTouchedFiles(diff); // deleted files too, which have no +++ b/ name
    const parts: string[] = issueNumber > 0 ? [`Fixes #${issueNumber}.`] : [`Security vulnerability remediation.`];
    if (diagnosis) parts.push(`## Summary\n\n${diagnosis}`);
    if (files.length > 0) {
      parts.push(
        `## Files changed\n\n${files.map((f) => `- \`${f}\``).join("\n")}`,
      );
    }
    if (risk) parts.push(`## Test plan\n\n${risk}`);
    if (conventions && !/^no contribution guide/i.test(conventions)) {
      parts.push(
        `<details><summary>Contribution guide notes</summary>\n\n${conventions}\n\n</details>`,
      );
    }
    body = parts.join("\n\n");
  }

  return { title: neutralizeMentions(title), body: neutralizeMentions(body) };
}

/** Model-written PR text is posted under the user's account, so an @mention in
 *  it (planted by a hostile issue, say) would ping people the user never chose
 *  to. A zero-width space after the @ keeps it readable but unlinked. Code spans
 *  and fenced blocks are left alone: GitHub doesn't link mentions there, and
 *  decorators like `@pytest.fixture` must survive copy and paste. */
export function neutralizeMentions(text: string): string {
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
    .map((part, i) => (i % 2 ? part : part.replace(/(^|[^\w@])@(?=[A-Za-z0-9])/g, "$1@​")))
    .join("");
}

// ── Gemini self-review ────────────────────────────────────────────────
// Calls Gemini to review a diff for correctness and security issues.
// Uses the REST API directly to avoid adding an SDK dependency.
//
// Returns null on any transport failure (rate limit, quota, network). A
// review we could not obtain must never block a PR — only a review that
// actually came back and said "critical" does.

export type GeminiVerdict = "clean" | "concerns" | "critical";

export type GeminiReview = { verdict: GeminiVerdict; text: string };

/** Pull the trailing `VERDICT: x` line out of the model's response.
 *  Defaults to "concerns" when the line is missing or unparseable —
 *  neither silently clean nor a PR-blocking critical. */
export function parseGeminiVerdict(text: string): GeminiVerdict {
  const m = /^VERDICT:\s*(clean|concerns|critical)\s*$/i.exec(text.trim().split(/\r?\n/).at(-1)?.trim() ?? "");
  return (m?.[1].toLowerCase() as GeminiVerdict) ?? "concerns";
}

export async function geminiReviewDiff(diff: string, apiKey: string): Promise<GeminiReview | null> {
  // Truncate very large diffs to stay within Gemini's context window.
  const truncated = diff.length > 30_000 ? diff.slice(0, 30_000) + "\n\n... (truncated)" : diff;

  const prompt = [
    "You are a senior security engineer reviewing a patch. The patch was generated by an AI agent to fix a bug or remediate a vulnerability.",
    "",
    "Review the diff below for:",
    "1. **Correctness** — does it actually fix what it claims to fix?",
    "2. **Security** — does it introduce any new vulnerabilities (injection, auth bypass, etc.)?",
    "3. **Completeness** — are there obvious gaps (missing null checks, untested edge cases)?",
    "",
    "Be concise. 3-8 bullet points max. If the patch looks clean, say so in one line.",
    "",
    "Then end your response with exactly one final line, nothing after it:",
    "  VERDICT: clean      — safe to open as a draft PR",
    "  VERDICT: concerns   — worth a human look, but not dangerous",
    "  VERDICT: critical   — actively wrong or insecure; must not be opened",
    "Reserve `critical` for patches that are broken or introduce a vulnerability.",
    "Style nits and missing tests are `concerns`, not `critical`.",
    "",
    "```diff",
    truncated,
    "```",
  ].join("\n");

  try {
    // Key goes in a header, not the query string. A `?key=` lands in proxy
    // access logs, browser-style referrer chains and any intermediary that
    // records URLs; the header does not.
    const res = await fetch(
      `${GEMINI_API_BASE}/models/${GEMINI_REVIEW_MODEL}:generateContent`,
      {
        method: "POST",
        signal: AbortSignal.timeout(30_000),
        redirect: "error",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 1024 },
        }),
      },
    );
    if (!res.ok) {
      // Rate limit or quota — skip silently, don't block the PR flow.
      return null;
    }
    const json = await readJsonBody<{
      candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    }>(res, 100_000);
    const candidate = json?.candidates?.[0];
    if (candidate?.finishReason !== "STOP" || !Array.isArray(candidate.content?.parts)) return null;
    const text = candidate.content.parts
      .filter(part => !part.thought && typeof part.text === "string")
      .map(part => part.text).join("").trim();
    if (!text) return null;
    return { verdict: parseGeminiVerdict(text), text };
  } catch {
    // Network error, timeout, etc. — a review we couldn't get is not a veto.
    return null;
  }
}
