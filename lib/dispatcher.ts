// Local dispatch registry. lib/agentic-dispatcher.ts spawns the run and
// streams it to .dispatches/<id>.log; this file tracks ownership, status,
// cancellation and log reads, surfaced through /api/dispatches.
//
// Intended for single-node local use. Dispatches do not survive Next.js
// process restarts, but the log files do.

import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { listAll as listSidecars, patch as patchSidecar, persist, read as readSidecar } from "./dispatch-store";
import { ghEnv } from "./child-env";
import { findGitHubPullUrl } from "./github-pull-url";

const DISPATCH_DIR = join(process.cwd(), ".dispatches");

export type DispatchStatus = "running" | "succeeded" | "failed" | "killed";

export type DispatchMode = "target" | "solve" | "hunt" | "agentic";

/** The PR half of a dispatch's lifecycle — tracked independently of the
 *  child-process exit status. A dispatch can exit 0 (Claude wrote a good
 *  response) and still have pr_status=failed (auto-PR hook crashed). */
export type PrStatus =
  | "opened"         // A github.com/<o>/<r>/pull/<n> URL is present in the log
  | "failed"         // `[agentic-pr] skipped: <reason>` appears
  | "pending"        // auto-PR started but hasn't resolved yet
  | "tests_passed"   // crucible sandbox tests passed; PR open path proceeding
  | "tests_failed"   // crucible sandbox tests failed; PR was NOT opened
  | "awaiting_review" // preview frozen; the user publishes it from the run page
  | "blocked"        // preview exists but a guard forbids publishing it
  | "none";          // no auto-PR expected (dry-run, target/hunt mode, or too early)

export type Dispatch = {
  id: string;
  /** Auth0 `sub` of the user who started this dispatch.
   *
   *  Dispatches are per-user resources: the log holds the target repo's
   *  source, the generated diff, the issue body, and for crucible runs all
   *  of that from a PRIVATE repo. Without an owner every authenticated user
   *  could read, and cancel, every other user's runs — /api/dispatches
   *  listed all of them and /api/dispatches/<id> returned the full log.
   *
   *  Optional because dispatches written before this field existed don't
   *  have it. Those are treated as owned by nobody and hidden from every
   *  user rather than shown to all of them — see ownsDispatch(). */
  auth0_user_id?: string;
  repo_url: string;
  mode: DispatchMode;
  dry_run: boolean;
  /** When mode === "solve" and `--issue N` was passed, the issue number. */
  issue_number?: number;
  /** GitHub issue title, fetched lazily via gh and cached on disk. */
  issue_title?: string;
  started_at: string;
  ended_at?: string;
  status: DispatchStatus;
  pid?: number;
  log_path: string;
  exit_code?: number;
  /** PR half of the lifecycle. Computed from the log in listDispatches()
   *  / getDispatch(). Separate from `status` because the Claude child and
   *  the auto-PR post-hook can succeed/fail independently. */
  pr_status?: PrStatus;
  /** Human-readable failure reason from `[agentic-pr] skipped:` when
   *  pr_status === "failed". */
  pr_failure_reason?: string;
  /** Did the repo's own test suite actually run against the patch?
   *
   *  Tracked separately from pr_status because a PR can be opened while
   *  wholly unverified — public flows skip the runner unless
   *  OPENSRCER_RUN_TESTS=all. "Verified" in the UI must mean `passed`
   *  here and nothing else; "skipped" is a repo with no recognized test
   *  suite, "not_run" is us choosing not to execute it. */
  tests?: "passed" | "failed" | "skipped" | "not_run";
  /** Security findings: the CVE/GHSA id the branch is named after. */
  finding_id?: string;
  /** A publish-gate preview (.dispatches/<id>/preview.json) exists. */
  has_preview?: boolean;
  /** When the user published the preview as a PR. */
  published_at?: string;
  /** A follow-up run on the user's own open PR (lib/pr-followups.ts):
   *  publishing pushes one commit to that PR's branch instead of opening a PR. */
  followup_pr?: string;
  /** A lesson's hidden fix (lib/hidden-runs.ts): its log, preview and PR
   *  text are not served until the lesson reveals it. */
  hidden?: boolean;
};

// In-memory registry. Surviving logs are reconstructed from disk on read.
const registry = new Map<string, Dispatch>();
const children = new Map<string, ChildProcess>();

// Dispatch ids are minted here and nowhere else, so they have a known shape.
// Every function below joins an id onto DISPATCH_DIR to build a filesystem
// path; validating the shape once means none of them can be handed `../..`
// from a route parameter.
const DISPATCH_ID_RE = /^d_[A-Za-z0-9_-]{1,64}$/;
const MACHINE_LOG_BYTES = 512_000;
const MACHINE_LOG_HEAD_BYTES = 8_000;

export function isValidDispatchId(id: string): boolean {
  return DISPATCH_ID_RE.test(id);
}

/** Read only the sections that contain machine-written lifecycle markers.
 * Model output can make a dispatch log many megabytes; list polling must not
 * reload that entire payload for every legacy record. */
function readMachineLog(path: string): string {
  const handle = openSync(path, "r");
  try {
    const size = fstatSync(handle).size;
    const wanted = Math.min(size, MACHINE_LOG_BYTES);
    const buffer = Buffer.alloc(wanted);
    if (size <= MACHINE_LOG_BYTES) {
      const read = readSync(handle, buffer, 0, wanted, 0);
      return buffer.subarray(0, read).toString("utf8");
    }
    const tailBytes = MACHINE_LOG_BYTES - MACHINE_LOG_HEAD_BYTES;
    const headRead = readSync(handle, buffer, 0, MACHINE_LOG_HEAD_BYTES, 0);
    const tailRead = readSync(handle, buffer, MACHINE_LOG_HEAD_BYTES, tailBytes, size - tailBytes);
    return `${buffer.subarray(0, headRead).toString("utf8")}\n[log output omitted]\n${buffer.subarray(MACHINE_LOG_HEAD_BYTES, MACHINE_LOG_HEAD_BYTES + tailRead).toString("utf8")}`;
  } finally {
    closeSync(handle);
  }
}

/** Can `viewerId` see this dispatch? Records with no owner (written before
 *  the field existed) belong to nobody and are visible to nobody — the log
 *  files are still on disk, they just stop being served. Showing them to
 *  everyone instead is the exact leak this field exists to close. */
export function ownsDispatch(d: Dispatch, viewerId: string | null): boolean {
  if (!viewerId) return false;
  return d.auth0_user_id === viewerId;
}

/** Register a dispatch + its child so cancelDispatch() can find them.
 *
 *  The agentic path lives in lib/agentic-dispatcher.ts and used to skip
 *  this entirely, which meant cancelDispatch() found no registry entry, no
 *  child handle and no PID — every cancel on the primary dispatch path
 *  returned "No running process found". Both spawners call this now. */
export function registerDispatch(d: Dispatch, child: ChildProcess): void {
  registry.set(d.id, d);
  children.set(d.id, child);
  persist(d);
  child.on("close", () => {
    children.delete(d.id);
    // The run can stay "running" after its agent exits (verification), and Windows reuses PIDs: a cancel then must
    // not taskkill whatever process holds that number now. Forget it here and in the sidecar (read after an HMR reload).
    delete d.pid;
    patchSidecar(d.id, { pid: undefined });
    // The spawner's own close handler reads a cancel request (consumeCancelRequest), unless the
    // exit signal already said it was killed; one still here after every handler ran is dropped.
    setImmediate(() => cancelRequested.delete(d.id));
  });
}

// ── Issue-title cache ──────────────────────────────────────────────────
// Keyed by "owner/repo#N". Fetched via `gh issue view` the first time a
// dispatch referencing that issue is listed; written back to disk so HMR
// + fresh boots don't re-fetch. TTL'd at 30 days — titles are almost never
// edited, and a stale title is harmless UX anyway.
const TITLE_CACHE_FILE = join(DISPATCH_DIR, "issue-titles.json");
const TITLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type TitleCache = Record<string, { title: string; fetchedAt: number }>;

let titleCacheMem: TitleCache | null = null;
function loadTitleCache(): TitleCache {
  if (titleCacheMem) return titleCacheMem;
  try {
    titleCacheMem = JSON.parse(readFileSync(TITLE_CACHE_FILE, "utf8")) as TitleCache;
  } catch {
    titleCacheMem = {};
  }
  return titleCacheMem;
}
function saveTitleCache(c: TitleCache) {
  const temporary = `${TITLE_CACHE_FILE}.${randomUUID()}.tmp`;
  try {
    ensureDir();
    // Sync write — the file is tiny (hundreds of short entries). Async
    // would need plumbing through the otherwise-sync lookup path.
    writeFileSync(temporary, JSON.stringify(c), { flag: "wx", mode: 0o600 });
    renameSync(temporary, TITLE_CACHE_FILE);
  } catch {
    /* best effort */
  } finally {
    try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
  }
}

function completeDispatch(d: Partial<Dispatch>): d is Dispatch {
  return isValidDispatchId(d.id ?? "")
    && typeof d.auth0_user_id === "string"
    && typeof d.repo_url === "string"
    && ["target", "solve", "hunt", "agentic"].includes(d.mode ?? "")
    && typeof d.dry_run === "boolean"
    && typeof d.started_at === "string"
    && Number.isFinite(Date.parse(d.started_at))
    && ["running", "succeeded", "failed", "killed"].includes(d.status ?? "")
    && typeof d.log_path === "string";
}

function titleCacheKey(repoFull: string, issueNumber: number): string {
  return `${repoFull}#${issueNumber}`;
}

// Best-effort async title fetch. Never throws — title is optional UX.
// Kicks off a gh subprocess; on completion updates the on-disk cache so
// the next poll cycle picks it up.
const inflight = new Set<string>();
function fetchIssueTitleAsync(repoFull: string, issueNumber: number): void {
  const key = titleCacheKey(repoFull, issueNumber);
  const cache = loadTitleCache();
  const hit = cache[key];
  if (hit && Date.now() - hit.fetchedAt < TITLE_TTL_MS) return;
  if (inflight.has(key)) return;
  inflight.add(key);

  const gh = process.env.GH_CLI && existsSync(process.env.GH_CLI) ? process.env.GH_CLI : "gh";
  execFile(
    gh,
    ["issue", "view", String(issueNumber), "--repo", repoFull, "--json", "title"],
    // Title lookup for the dashboard: a public read, with no inherited
    // environment for gh to find the host credential in.
    { windowsHide: true, env: ghEnv(null), timeout: 15_000, maxBuffer: 32_000 },
    (error, stdout) => {
      inflight.delete(key);
      if (error) return;
      try {
        const parsed = JSON.parse(stdout) as { title?: string };
        if (parsed.title) {
          const c = loadTitleCache();
          c[key] = { title: parsed.title, fetchedAt: Date.now() };
          saveTitleCache(c);
        }
      } catch {
        /* failed gh call: leave cache alone; retry on next poll */
      }
    },
  );
}

/** Pull title from cache (never blocks); trigger a background fetch if
 *  missing/stale. UI sees `issue_title` appear on a later poll. */
function lookupTitle(repoFull: string, issueNumber: number): string | undefined {
  const key = titleCacheKey(repoFull, issueNumber);
  const cache = loadTitleCache();
  const hit = cache[key];
  if (hit && Date.now() - hit.fetchedAt < TITLE_TTL_MS) return hit.title;
  fetchIssueTitleAsync(repoFull, issueNumber);
  return hit?.title; // return stale if expired — better than nothing
}

// ── PR-status resolver ──────────────────────────────────────────────────
// Reads the dispatch log and decides what happened on the auto-PR side.
// Called on every listDispatches() / getDispatch() so that any dispatch
// whose auto-PR resolved between polls updates its status naturally.
//
// Log signals:
//   "github.com/<o>/<r>/pull/<n>"      -> opened
//   "[agentic-pr] skipped: <reason>"   -> failed, reason captured
//   "[agentic-pr] starting auto-PR"    -> pending (started, not done)
//   (none of the above, status=succeeded) -> undefined (dry-run / target
//                                            / hunt; no PR expected)
// Exported for tests — marker precedence here decides what the dashboard
// reports for every pre-sidecar dispatch, and it is pure regex.
export function enrichWithPrStatus(input: Dispatch): Dispatch {
  let d = input;
  if (d.status === "running") return d;
  try {
    const text = readMachineLog(d.log_path);
    // Order matters: a crucible run that passes tests AND opens a PR
    // shows both markers in the log. Surface the opened PR as the
    // terminal state, annotated with `tests_passed` only when the
    // PR isn't yet opened.
    // Markers count only at the start of a line, and "opened" only from the
    // PR step's own line for this run's repository: the agent's prose may cite
    // other PRs or quote marker text.
    const openedLine = /^\[agentic-pr\] opened draft PR: (\S+)/m.exec(text);
    const opened = openedLine ? findGitHubPullUrl(openedLine[1]) : null;
    const prOpened = Boolean(opened && `https://github.com/${opened.repoFull}`.toLowerCase() === d.repo_url?.toLowerCase());
    const testsPassed = /^\[crucible-tests\] status=passed/m.test(text);
    const testsFailed = /^\[crucible-tests\] status=(?:failed|error)/m.test(text);
    const gitleaksFailed = /^\[gitleaks\] status=leaks_found/m.test(text);

    // Independent of pr_status: a PR can be opened AND unverified.
    const testsM = /^\[crucible-tests\] status=(passed|failed|error|skipped|not_run)/m.exec(text);
    const tests: Dispatch["tests"] | undefined = testsM
      ? testsM[1] === "error"
        ? "failed"
        : (testsM[1] as Dispatch["tests"])
      : undefined;
    d = tests ? { ...d, tests } : d;

    if (prOpened) return { ...d, pr_status: "opened" };
    if (gitleaksFailed) {
      const countM = /\[gitleaks\] findings=(\d+)/.exec(text);
      const reason = `gitleaks blocked PR: ${countM?.[1] ?? "?"} secret(s) found in generated code`;
      return { ...d, pr_status: "failed", pr_failure_reason: reason };
    }
    if (testsFailed) {
      const reasonM = /\[crucible-tests\] reason=([^\n]+)/.exec(text);
      const reason = reasonM ? reasonM[1].trim().slice(0, 500) : "sandbox tests failed";
      return { ...d, pr_status: "tests_failed", pr_failure_reason: reason };
    }
    const skipM = /^\[agentic-pr\] skipped:\s*([^\n]+(?:\n(?![\[\n])[^\n]+)*)/m.exec(text);
    if (skipM) {
      const reason = skipM[1].replace(/\s+/g, " ").trim().slice(0, 500);
      return { ...d, pr_status: "failed", pr_failure_reason: reason };
    }
    if (testsPassed) return { ...d, pr_status: "tests_passed" };
    if (/^\[agentic-pr\] starting auto-PR/m.test(text)) {
      return { ...d, pr_status: "pending" };
    }
  } catch {
    /* log unreadable — leave pr_status undefined */
  }
  return d;
}

/** Parse "owner/name" from a repo URL or bare slug. */
function parseRepoFull(s: string): string | null {
  const t = s.trim().replace(/\.git$/i, "");
  const m = /github\.com[:/]+([^/]+)\/([^/?#\s]+)/.exec(t);
  if (m) return `${m[1]}/${m[2]}`;
  const b = /^([^/\s]+)\/([^/\s]+)$/.exec(t);
  if (b) return `${b[1]}/${b[2]}`;
  return null;
}

function ensureDir() {
  if (!existsSync(DISPATCH_DIR)) mkdirSync(DISPATCH_DIR, { recursive: true });
}

const cancelRequested = new Set<string>();

/** True once if the user cancelled this dispatch. The spawner's close handler
 *  calls it to report "killed" rather than "failed". */
export function consumeCancelRequest(id: string): boolean {
  return cancelRequested.delete(id);
}

/** Cancel a running dispatch. Kills the child process tree on Windows.
 *
 *  Scoped to the viewer: killing someone else's run is a destructive action,
 *  and this used to accept any id from any authenticated caller. */
export function cancelDispatch(
  id: string,
  viewerId: string | null,
): { ok: boolean; message: string } {
  if (!isValidDispatchId(id)) {
    return { ok: false, message: `No running process found for dispatch ${id}` };
  }
  const d = registry.get(id) ?? readSidecar(id) ?? undefined;
  if (!d || !ownsDispatch(d, viewerId)) {
    // Same message as a genuine miss — don't confirm the id exists.
    return { ok: false, message: `No running process found for dispatch ${id}` };
  }
  const child = children.get(id);

  if (child && !child.killed) {
    cancelRequested.add(id);
    // Windows: ChildProcess.kill() sends CTRL_C_EVENT which is ignored by
    // many CLIs. Use taskkill /T to kill the whole process tree.
    if (process.platform === "win32" && child.pid) {
      try {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
          stdio: "pipe",
        });
      } catch {
        child.kill("SIGKILL");
      }
    } else {
      child.kill("SIGKILL");
    }
    return { ok: true, message: `Cancel requested for ${id}` };
  }

  // Fallback: look up the PID from the registry and taskkill it (useful if
  // the child-process handle was lost to an HMR reload). Only for a run still
  // marked running: a finished run's PID may already belong to another process.
  if (d.status === "running" && d.pid && process.platform === "win32") {
    try {
      // No cancel request is left behind: without the child handle (an HMR reload) the close
      // handler that would read it belongs to the old module, so it would never be cleared.
      execFileSync("taskkill", ["/F", "/T", "/PID", String(d.pid)], {
        stdio: "pipe",
      });
      return { ok: true, message: `Killed pid ${d.pid} (via taskkill)` };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  return { ok: false, message: `No running process found for dispatch ${id}` };
}

/** Drop a finished run's in-memory record so its sidecar, which the publish
 *  gate updates later, is what lists and detail views show. */
export function forgetFinished(id: string): void {
  if (registry.get(id)?.status !== "running") registry.delete(id);
}

export function listDispatches(viewerId: string | null, limit = Number.POSITIVE_INFINITY): Dispatch[] {
  const cappedLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : Number.POSITIVE_INFINITY;
  if (cappedLimit === 0) return [];
  // Sidecars are the source of truth: one small JSON per dispatch, written
  // at each state transition. Ownerless logs from before sidecars cannot be
  // shown because there is no safe way to establish who owns them.
  const fromSidecars = listSidecars(viewerId ?? undefined, cappedLimit).filter(completeDispatch);
  // In-memory records win over their own sidecar — a live dispatch has a
  // pid and an up-to-the-moment status the file can lag behind by one
  // transition.
  const inMemory = new Set(registry.keys());
  const merged: Dispatch[] = [
    ...registry.values(),
    ...fromSidecars.filter((d) => !inMemory.has(d.id)),
  ];

  // Ownership filter runs BEFORE the enrichment below — enrichWithPrStatus
  // and lookupTitle both do I/O (log reads, background `gh` calls) that
  // there's no reason to spend on records the caller can't see anyway.
  const visible = merged.filter((d) => ownsDispatch(d, viewerId));

  // Backfill issue titles from the cache, and only fall back to reading
  // the log for records whose PR outcome isn't already recorded.
  const list = visible.map((d) => {
    let out = d;
    if (!out.issue_title && out.issue_number !== undefined) {
      const repoFull = parseRepoFull(out.repo_url);
      const t = repoFull ? lookupTitle(repoFull, out.issue_number) : undefined;
      if (t) out = { ...out, issue_title: t };
    }
    return out.pr_status ? out : enrichWithPrStatus(out);
  });
  list.sort((a, b) => b.started_at.localeCompare(a.started_at));
  return list.slice(0, cappedLimit);
}

/** Fetch a dispatch, or undefined when it doesn't exist OR isn't the
 *  viewer's. Both cases return the same "not found" to the caller — telling
 *  an unauthorized viewer that an id exists is itself a small leak. */
export function getDispatch(id: string, viewerId: string | null): Dispatch | undefined {
  if (!isValidDispatchId(id)) return undefined;

  const found = ((): Dispatch | undefined => {
    const fromRegistry = registry.get(id);
    // A finished run's sidecar is newer than its registry entry: the
    // publish gate updates the sidecar (pr_status, pr_url) after the fact.
    if (fromRegistry && fromRegistry.status !== "running") {
      const finished = readSidecar(id);
      if (finished && completeDispatch(finished) && finished.pr_status) return finished;
    }
    if (fromRegistry) {
      return fromRegistry.pr_status ? fromRegistry : enrichWithPrStatus(fromRegistry);
    }
    const sidecar = readSidecar(id);
    if (sidecar && completeDispatch(sidecar)) return sidecar.pr_status ? sidecar : enrichWithPrStatus(sidecar);
    return undefined;
  })();

  if (!found || !ownsDispatch(found, viewerId)) return undefined;
  return found;
}

/** Read the log from a byte offset — the incremental path used by polling.
 *
 *  The dashboard polls a running dispatch every 1.5s. Re-sending the whole
 *  log each time meant up to 200KB per poll for content the client already
 *  had; now it asks for what arrived since `since` and appends.
 *
 *  `size` is the new offset to pass next time. A `size` smaller than
 *  `since` means the log was truncated or replaced, so the caller gets the
 *  whole thing back with reset=true instead of a nonsense slice. */
export function readLogSince(
  id: string,
  since: number,
  maxBytes = 200_000,
): { chunk: string; size: number; reset: boolean } {
  if (!isValidDispatchId(id)) return { chunk: "", size: 0, reset: false };
  const logPath = join(DISPATCH_DIR, `${id}.log`);
  let handle: number | undefined;
  try {
    handle = openSync(logPath, "r");
    const size = fstatSync(handle).size;
    const incremental = since > 0 && since <= size;
    const available = incremental ? size - since : size;
    const length = Math.min(available, maxBytes);
    const start = incremental && available <= maxBytes ? since : size - length;
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = length > 0 ? readSync(handle, buffer, 0, length, start) : 0;
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    if (incremental && available <= maxBytes) return { chunk: text, size, reset: false };
    const skipped = available - length;
    const prefix = skipped > 0
      ? incremental ? `…(skipped ${skipped} bytes)…\n` : `…(truncated — showing last ${maxBytes} bytes)…\n`
      : "";
    return { chunk: prefix + text, size, reset: true };
  } catch {
    return { chunk: "", size: 0, reset: false };
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

/** The last `maxBytes` of a log as an exact suffix of the file, for the
 *  cloud worker's stored record. Unlike readLogSince there is no truncation
 *  marker, and both ends are cut on UTF-8 character boundaries, so the
 *  chunk's byte length matches the file range it came from. `size` is the
 *  file offset where the chunk ends; a character still being written at the
 *  tail is picked up by the next read. */
export function readLogTail(id: string, maxBytes = 200_000): { chunk: string; size: number } {
  if (!isValidDispatchId(id)) return { chunk: "", size: 0 };
  let handle: number | undefined;
  try {
    handle = openSync(join(DISPATCH_DIR, `${id}.log`), "r");
    const fileSize = fstatSync(handle).size;
    const length = Math.min(fileSize, maxBytes);
    const buffer = Buffer.alloc(length);
    const read = readSync(handle, buffer, 0, length, fileSize - length);
    let start = 0;
    while (start < read && (buffer[start] & 0xc0) === 0x80) start++;
    let end = read;
    for (let i = read - 1; i >= Math.max(start, read - 4); i--) {
      const byte = buffer[i];
      if ((byte & 0xc0) === 0x80) continue;
      const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
      if (read - i < width) end = i;
      break;
    }
    return { chunk: buffer.subarray(start, end).toString("utf8"), size: fileSize - length + end };
  } catch {
    return { chunk: "", size: 0 };
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

export function readLog(id: string, maxBytes = 200_000): string {
  return readLogSince(id, 0, maxBytes).chunk;
}
