// Shallow-clone cache for repos the MCP server serves tools against.
//
// Design:
//   - One cache dir per repo at <root>/<owner>__<name>/.
//   - `ensureRepo(repo)` returns the absolute path, (re)cloning on first use
//     or if the clone is older than TTL_MS. `git fetch --depth=1` would be
//     cheaper than a re-clone for refresh, but safer-on-error (a corrupt
//     clone just gets blown away).
//   - In-process locks prevent two parallel tool calls from racing the clone.
//     We serialise by repo but not across processes — the MCP server is a
//     single long-lived stdio process, so that's enough.
//   - Auth: if GITHUB_TOKEN is set in the env (injected by the dispatcher
//     for crucible / private-org flows), it is passed as a one-shot
//     `-c http.extraheader` so private repos clone successfully. It is
//     deliberately NOT baked into the remote URL — that writes the token
//     into .git/config, where it outlives the run in a 24h-lived cache.
//     Public flows leave GITHUB_TOKEN unset and clone anonymously.
//
// Cache root:
//   - $OPENSRCER_CACHE_DIR if set (useful for tests)
//   - else ~/.contribai/repos/ (matches the existing CONTRIBAI_* convention)

import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createHash, randomBytes } from "node:crypto";

const execFileAsync = promisify(execFile);

const TTL_MS = 24 * 60 * 60 * 1000; // 24h before re-clone

// Duplicated from lib/git-auth.ts — the MCP server is a separate package
// with its own tsconfig and cannot import from the Next app. Four lines is
// cheaper than a shared build target.
function gitAuthArgs(token?: string): string[] {
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  // Scoped to github.com; see lib/git-auth.ts.
  return ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
}

/** OPENSRCER_CLONE_TIMEOUT_MS (default 10 min; was a fixed 60 s, too short
 *  for pytorch-sized repositories). Forwarded by the dispatcher. */
function cloneTimeoutMs(): number {
  const v = Number(process.env.OPENSRCER_CLONE_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 10 * 60_000;
}

/** Extra `git clone` flags. core.longpaths is persisted into the clone so
 *  Git for Windows can check out (and later worktree) repositories with
 *  paths past MAX_PATH; vllm's fused_moe config names failed the whole
 *  clone without it. A no-op elsewhere. */
function cloneFlags(): string[] {
  return ["--config", "core.longpaths=true"];
}

/** OPENSRCER_CLONE_SPARSE: space-separated directories for a partial,
 *  sparse (cone) clone; empty means a full shallow clone. The dispatcher
 *  sets it from the built-in profile (pytorch). Exported for tests. */
export function sparseDirs(): string[] {
  return (process.env.OPENSRCER_CLONE_SPARSE ?? "").split(/\s+/)
    .filter((d) => /^[A-Za-z0-9_.][A-Za-z0-9_./-]*$/.test(d) && !d.split("/").includes(".."));
}

function cacheRoot(): string {
  if (process.env.OPENSRCER_CACHE_DIR) return process.env.OPENSRCER_CACHE_DIR;
  return path.join(homedir(), ".contribai", "repos");
}

export type RepoRef = { owner: string; name: string; full: string };

export function parseRepo(repo: string): RepoRef {
  // Accept "owner/name", "https://github.com/owner/name", "git@github.com:owner/name.git"
  if (typeof repo !== "string") throw new Error("Invalid repository");
  const trimmed = repo.trim().replace(/\.git$/i, "");
  const m =
    /^(?:https?:\/\/github\.com\/|git@github\.com:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/i.exec(
      trimmed,
    );
  if (!m || m[1].includes("..") || m[2].includes("..") || m[1] === "." || m[2] === ".") throw new Error("Invalid GitHub repository");
  const full = `${m[1]}/${m[2]}`;
  if (process.env.OPENSRCER_ALLOWED_REPO && full.toLowerCase() !== process.env.OPENSRCER_ALLOWED_REPO.toLowerCase()) throw new Error("This worker can only read the requested repository.");
  return { owner: m[1], name: m[2], full };
}

function pinnedRef(): string | undefined {
  const ref = process.env.OPENSRCER_REPO_REF;
  if (ref && !/^[a-f0-9]{40}$/i.test(ref)) throw new Error("Invalid pinned revision");
  return ref;
}

function repoDir(r: RepoRef): string {
  const ref = pinnedRef();
  return path.join(cacheRoot(), `${r.owner}__${r.name}${ref ? `__${ref}` : ""}`);
}

const locks = new Map<string, Promise<string>>();
/** Clones this process has handed out. */
const served = new Set<string>();
const accessChecks = new Map<string, { expiresAt: number; check: Promise<void> }>();

/** Cached files never confer access. Recheck using this worker's credential. */
export async function authorizeRepo(repo: string): Promise<RepoRef> {
  const ref = parseRepo(repo);
  const token = process.env.GITHUB_TOKEN;
  const key = createHash("sha256").update(`${ref.full.toLowerCase()}\0${token ?? ""}`).digest("hex");
  let entry = accessChecks.get(key);
  if (!entry || entry.expiresAt <= Date.now()) {
    entry = { expiresAt: Date.now() + 60_000, check: Promise.resolve().then(async () => {
      const response = await fetch(`https://api.github.com/repos/${ref.full}`, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "opensrcer-mcp", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error("Repository access denied");
    }).catch(() => {
      if (accessChecks.get(key) === entry) accessChecks.delete(key);
      throw new Error("Repository is not accessible with this worker's GitHub credentials.");
    }) };
    if (accessChecks.size >= 100) accessChecks.delete(accessChecks.keys().next().value!);
    accessChecks.set(key, entry);
  }
  await entry.check;
  return ref;
}

export async function ensureRepo(repo: string): Promise<{ ref: RepoRef; dir: string }> {
  const ref = await authorizeRepo(repo);
  const allowed = process.env.OPENSRCER_ALLOWED_REPO;
  if (allowed && ref.full.toLowerCase() !== parseRepo(allowed).full.toLowerCase()) throw new Error("This worker can only read the requested repository.");
  const dir = repoDir(ref);
  const inflight = locks.get(dir);
  if (inflight) return { ref, dir: await inflight };

  const job = (async () => {
    const gitDir = path.join(dir, ".git");
    let needsClone = !existsSync(gitDir) || Boolean(pinnedRef() && !existsSync(path.join(dir, ".opensrcer-cloned-at")));
    // Age only matters on a process's first use of a clone: refreshing one this
    // run already read from would delete it under the run. A pinned clone is
    // one commit, so it never goes stale.
    if (!needsClone && !served.has(dir) && !pinnedRef()) {
      try {
        // Age is read from the clone stamp, NOT from .git's mtime — git
        // touches .git on every read operation, so an actively used cache
        // entry never looked stale and never refreshed.
        const stampPath = path.join(dir, ".opensrcer-cloned-at");
        const s = await stat(existsSync(stampPath) ? stampPath : gitDir);
        if (Date.now() - s.mtimeMs > TTL_MS) needsClone = true;
      } catch {
        needsClone = true;
      }
    }
    if (needsClone) {
      // Another process may be mid-dispatch against this clone — the MCP
      // server and agentic-pr's worktree can share this
      // directory, and the in-process `locks` map above only serialises
      // callers inside THIS process. Blowing the directory away underneath
      // a live worktree corrupts that run, so take a cross-process lock
      // and skip the refresh rather than fight over it.
      const lock = await acquireDirLock(dir);
      if (!lock) {
        // Someone else holds it. A slightly stale clone is strictly better
        // than a deleted one.
        if (existsSync(gitDir)) return dir;
        // Nothing usable on disk — wait for the holder to finish cloning.
        await waitForLock(dir);
        if (existsSync(gitDir)) return dir;
        throw new Error(`clone of ${ref.full} is locked by another process and no cached copy exists`);
      }
      try {
        return await doClone(ref, dir);
      } finally {
        await releaseDirLock(dir, lock);
      }
    }
    return dir;
  })();
  locks.set(dir, job);
  try {
    const d = await job;
    served.add(d);
    return { ref, dir: d };
  } finally {
    locks.delete(dir);
  }
}

// ── Cross-process clone lock ──────────────────────────────────────────
// An O_EXCL lockfile: atomic to create, and holding a pid + timestamp so
// a crashed holder can be reaped instead of wedging the cache forever.

const LOCK_STALE_MS = 10 * 60 * 1000;

function lockPath(dir: string): string {
  return `${dir}.lock`;
}

type LockRecord = { token: string; pid: number; at: number };

function newLock(): LockRecord {
  return { token: randomBytes(16).toString("hex"), pid: process.pid, at: Date.now() };
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

async function acquireDirLock(dir: string): Promise<string | null> {
  const p = lockPath(dir);
  await mkdir(path.dirname(p), { recursive: true });
  const lock = newLock();
  try {
    // wx = fail if it already exists. Atomic on every platform we target.
    await writeFile(p, JSON.stringify(lock), { flag: "wx" });
    return lock.token;
  } catch {
    try {
      const current = JSON.parse(await readFile(p, "utf8")) as Partial<LockRecord>;
      if (typeof current.at !== "number" || Date.now() - current.at <= LOCK_STALE_MS || processIsAlive(current.pid ?? 0)) return null;
      // Renaming claims the stale file atomically. Only one competing reaper
      // can succeed, and a normal acquirer may still win the following wx.
      const claimed = `${p}.stale-${randomBytes(8).toString("hex")}`;
      await rename(p, claimed);
      await rm(claimed, { force: true });
      await writeFile(p, JSON.stringify(lock), { flag: "wx" });
      return lock.token;
    } catch {
      /* lost the race to another reaper */
    }
    return null;
  }
}

async function releaseDirLock(dir: string, token: string): Promise<void> {
  const p = lockPath(dir);
  try {
    const current = JSON.parse(await readFile(p, "utf8")) as Partial<LockRecord>;
    if (current.token === token) await rm(p, { force: true });
  } catch { /* already released or replaced */ }
}

/** Poll until the lock clears or we give up (~30s). */
async function waitForLock(dir: string): Promise<void> {
  const p = lockPath(dir);
  for (let i = 0; i < 60; i++) {
    if (!existsSync(p)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function doClone(ref: RepoRef, dir: string): Promise<string> {
  const relative = path.relative(path.resolve(cacheRoot()), path.resolve(dir));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Unsafe repository cache path");
  // Blow away anything stale so a half-broken clone can't poison the cache
  // indefinitely. Re-clone is slow (~1–30s on a small repo) but deterministic.
  if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
  await mkdir(cacheRoot(), { recursive: true });
  // Auth via a one-shot header, never a tokenized remote URL — the latter
  // lands in .git/config and persists in the cache long after the run that
  // needed it. See lib/git-auth.ts in the parent app.
  const url = `https://github.com/${ref.full}.git`;
  const auth = gitAuthArgs(process.env.GITHUB_TOKEN);
  const sparse = sparseDirs();
  try {
    await execFileAsync(
      "git",
      [...auth, "clone", "--depth=1", "--single-branch", ...cloneFlags(),
        // Partial + sparse: only the listed directories (and root files) are
        // fetched and checked out. pytorch: ~150 s for a full shallow clone.
        ...(sparse.length ? ["--filter=blob:none", "--sparse"] : []), url, dir],
      { maxBuffer: 50 * 1024 * 1024, timeout: cloneTimeoutMs(), windowsHide: true },
    );
    if (sparse.length) {
      await execFileAsync("git", [...auth, "-C", dir, "sparse-checkout", "set", "--", ...sparse], { timeout: cloneTimeoutMs(), windowsHide: true });
    }
    const revision = pinnedRef();
    if (revision) {
      await execFileAsync("git", [...auth, "-C", dir, "fetch", "--depth=1", "origin", revision], { timeout: cloneTimeoutMs(), windowsHide: true });
      await execFileAsync("git", [...auth, "-C", dir, "checkout", "--detach", revision], { timeout: cloneTimeoutMs(), windowsHide: true });
    }
  } catch {
    // execFile errors include argv, which contains the encoded authorization header.
    throw new Error("Could not prepare repository. Check GitHub access and retry.");
  }
  // Freshness stamp — see the TTL check in ensureRepo for why .git's mtime
  // can't be used.
  const stamp = path.join(dir, ".opensrcer-cloned-at");
  // A repository can commit a link at this path. Remove it before exclusive creation.
  await rm(stamp, { force: true });
  await writeFile(stamp, new Date().toISOString(), { flag: "wx" });
  return dir;
}
