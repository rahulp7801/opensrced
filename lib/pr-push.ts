import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { childEnv } from "./child-env";
import { gitAuthArgs } from "./git-auth";
import { applyDiff } from "./apply-diff";
import { changeForScan, scanSecrets } from "./gitleaks-scanner";
import { githubApi } from "./github-api";

const exec = promisify(execFile);
/** `author` is required when `token` is a GitHub App installation token,
 *  which cannot read /user. */
export type PushPatch = {
  repo: string; branch: string; diff: string; commit_message: string; author?: { login: string; id: number };
  /** A box patch (preview.executed): apply it exactly, no fuzz (lib/apply-diff.ts). */
  exact?: boolean;
  /** The project asks for a DCO sign-off (preview.signoff): `git commit -s`. */
  signoff?: boolean;
};

/** Shared by the local runner and the disposable Vercel worker. */
export async function pushPrPatch(input: PushPatch, token: string) {
  const root = await mkdtemp(join(tmpdir(), "opensrcer-push-"));
  const repo = join(root, "repo");
  const hooks = join(root, "hooks");
  const config = join(root, "gitconfig");
  try {
    await mkdir(hooks);
    await writeFile(config, "");
    const env = childEnv({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" });
    const git = async (args: string[]) => (await exec("git", ["-c", `core.hooksPath=${hooks}`, ...args], { env, timeout: 60_000, maxBuffer: 5_000_000, windowsHide: true })).stdout.trim();
    const user = input.author ?? await githubApi<{ login: string; id: number }>("/user", token);
    await git([...gitAuthArgs(token), "clone", "--depth=50", "--single-branch", "--branch", input.branch, `https://github.com/${input.repo}.git`, repo]);
    const applied = await applyDiff(repo, input.diff, join(root, "fix.patch"), { env, exact: input.exact });
    if (!applied.ok) throw new Error("The patch could not be applied. Regenerate it against the current PR head.");
    if (!await git(["-C", repo, "diff", "--cached", "--name-only"])) throw new Error("No changes to push; this patch may already be applied.");
    // The change only (the patch and the files it touches): see changeForScan.
    const scan = await scanSecrets(await changeForScan(join(root, "scan"), input.diff, repo, applied.files));
    if (scan.status !== "clean") throw new Error(`Secret scan did not pass (${scan.status}). Push blocked.`);
    await git(["-C", repo, "-c", `user.name=${user.login}`, "-c", `user.email=${user.id}+${user.login}@users.noreply.github.com`, "commit", ...(input.signoff ? ["-s"] : []), "-m", input.commit_message]);
    // A normal push rejects concurrent changes instead of overwriting them.
    await git([...gitAuthArgs(token), "-C", repo, "push", "origin", `HEAD:refs/heads/${input.branch}`]);
    const sha = await git(["-C", repo, "rev-parse", "HEAD"]);
    return { ok: true, commit: sha.slice(0, 8), message: `Pushed commit ${sha.slice(0, 8)} to ${input.repo}/${input.branch}` };
  } finally {
    // root is the concrete directory returned by mkdtemp, never client input.
    await rm(root, { recursive: true, force: true });
  }
}
