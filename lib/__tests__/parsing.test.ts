// The regex-heavy pure functions, which is where a silent break costs a
// bad PR on somebody else's repo.
//
//   node --test           (Node 24 strips types natively — no framework)
//
// Deliberately not a suite per function. These are the five places where
// the code parses text it did not write: LLM output, dispatch logs, and
// issue prose. Everything else in the app is I/O around them.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, describe } from "node:test";

import { extractFirstDiff, buildPrContent, parseGeminiVerdict } from "../agentic-pr";
import { normalizeDiff, diffTouchedFiles, applyDiff } from "../apply-diff";
import { gitAuthArgs } from "../git-auth";
import { classifyScope } from "../scope";
import { sanitizeLogValue } from "../sanitize";

test("log values cannot forge another structured line", () => {
  assert.equal(sanitizeLogValue("failed\n[agentic-pr] opened fake\u0000", 20), "failed [agentic-pr]");
});
import {
  enrichWithPrStatus,
  isValidDispatchId,
  ownsDispatch,
  type Dispatch,
} from "../dispatcher";
import { sanitizeFilePath, sanitizeGitHubName } from "../sanitize";
import { parseSplitHunks } from "../diff-view";
import { sseEvents } from "../sse";
import { parseMarkdownBlocks, generateFollowUps } from "../graph-view";

const SAMPLE_DIFF = `--- a/src/util.ts
+++ b/src/util.ts
@@ -1,3 +1,3 @@
 const a = 1;
-const b = 2;
+const b = 3;
 const c = 4;
`;

describe("extractFirstDiff", () => {
  test("pulls a ```diff fenced block", () => {
    const log = `blah\n\n\`\`\`diff\n${SAMPLE_DIFF}\`\`\`\n\nmore`;
    assert.equal(extractFirstDiff(log), SAMPLE_DIFF);
  });

  test("accepts ```patch and bare ``` fences", () => {
    for (const fence of ["patch", ""]) {
      const log = `\`\`\`${fence}\n${SAMPLE_DIFF}\`\`\``;
      assert.equal(extractFirstDiff(log), SAMPLE_DIFF, `fence=${fence || "(bare)"}`);
    }
  });

  test("always returns a trailing newline (git apply rejects input without one)", () => {
    const noNewline = SAMPLE_DIFF.trimEnd();
    const got = extractFirstDiff(`\`\`\`diff\n${noNewline}\n\`\`\``);
    assert.ok(got?.endsWith("\n"));
  });

  test("skips fenced blocks that are not diffs", () => {
    const log = "```js\nconst x = 1;\n```\n" + "```diff\n" + SAMPLE_DIFF + "```";
    assert.equal(extractFirstDiff(log), SAMPLE_DIFF);
  });

  test("returns null when there is no diff", () => {
    assert.equal(extractFirstDiff("I could not find the bug.\n"), null);
    // +++ without --- is not a diff
    assert.equal(extractFirstDiff("```diff\n+++ b/x.ts\n+foo\n```"), null);
  });

  test("handles /dev/null (new file) headers", () => {
    const newFile = "--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+export const x = 1;\n";
    assert.equal(extractFirstDiff("```diff\n" + newFile + "```"), newFile);
  });

  test("an opener in mid-line and a longer fence both work, and a shorter fence does not close", () => {
    assert.equal(extractFirstDiff("Here it is: ```diff\n" + SAMPLE_DIFF + "```"), SAMPLE_DIFF);
    assert.equal(extractFirstDiff("````diff\n" + SAMPLE_DIFF + "```\n````"), SAMPLE_DIFF + "```\n");
  });

  test("stays fast on a hostile log of thousands of unclosed fences", () => {
    for (const junk of ["````x\n".repeat(40_000), "`".repeat(5_000) + "x".repeat(200_000) + "\n"]) {
      const started = Date.now();
      assert.equal(extractFirstDiff(junk + "```diff\n" + SAMPLE_DIFF + "```"), SAMPLE_DIFF);
      assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
    }
  });
});

describe("buildPrContent", () => {
  test("prefers the model's explicit PR title/body sections", () => {
    const log = [
      "## Diagnosis",
      "The parser drops the last token.",
      "",
      "## PR title",
      "fix: keep the final token when the buffer is empty",
      "",
      "## PR body",
      "This restores the trailing token. It was lost because the flush ran before the append. Fixes #42",
    ].join("\n");
    const { title, body } = buildPrContent(42, "d_x", log, SAMPLE_DIFF);
    assert.equal(title, "fix: keep the final token when the buffer is empty");
    assert.match(body, /restores the trailing token/);
  });

  test("keeps a multi-paragraph PR body whole, up to the dispatcher footer", () => {
    const log = [
      "## PR title", "fix: trim edge dashes", "",
      "## PR body", "Fix `slugify` so runs collapse.", "", "**Root cause**", "", "No `+` quantifier.",
      "", "### Test plan", "", "- npm test", "", "Fixes #1",
      "[agentic-dispatcher] total_cost_usd=0.19",
    ].join("\n");
    const { title, body } = buildPrContent(1, "d_x", log, SAMPLE_DIFF);
    assert.equal(title, "fix: trim edge dashes");
    assert.match(body, /^Fix `slugify`[\s\S]*Root cause[\s\S]*### Test plan[\s\S]*Fixes #1$/);
    assert.doesNotMatch(body, /agentic-dispatcher/);
    // A tool call logged after the body ends it too.
    const withTool = buildPrContent(1, "d_x", log.replace("[agentic-dispatcher]", "[tool] read_file src/a.ts\n[agentic-dispatcher]"), SAMPLE_DIFF);
    assert.doesNotMatch(withTool.body, /\[tool\]/);
  });

  test("unlinks @mentions in prose but leaves code and email addresses alone", () => {
    const log = [
      "## PR title", "fix: thanks @octocat", "",
      "## PR body",
      "Thanks @maintainer and @acme/core. Mail a@b.co. Use `@pytest.fixture` here.",
      "```py", "@decorator", "def f(): pass", "```",
      "Fixes #3",
    ].join("\n");
    const { title, body } = buildPrContent(3, "d_x", log, SAMPLE_DIFF);
    assert.equal(title, "fix: thanks @​octocat");
    assert.match(body, /Thanks @​maintainer and @​acme\/core\./);
    assert.match(body, / a@b\.co\./);
    assert.match(body, /`@pytest\.fixture`/);
    assert.match(body, /\n@decorator\n/);
  });

  test("injects a close keyword when the body omits one", () => {
    const log = [
      "## PR body",
      "A sufficiently long body that clears the forty character minimum for section reuse.",
    ].join("\n");
    const { body } = buildPrContent(7, "d_x", log, SAMPLE_DIFF);
    assert.match(body, /Fixes #7/);
  });

  test("does not double up an existing close keyword", () => {
    const log = [
      "## PR body",
      "Closes #7 — a sufficiently long body that clears the forty character minimum.",
    ].join("\n");
    const { body } = buildPrContent(7, "d_x", log, SAMPLE_DIFF);
    assert.equal(body.match(/#7/g)?.length, 1);
  });

  test("truncates a runaway title at a sentence boundary", () => {
    const runaway =
      "fix: the parser drops tokens. " + "And then a great deal more prose that should not be here at all, ".repeat(3);
    const { title } = buildPrContent(1, "d_x", `## PR title\n${runaway}`, SAMPLE_DIFF);
    assert.ok(title.length <= 90, `title was ${title.length} chars`);
    assert.equal(title, "fix: the parser drops tokens.");
  });

  test("synthesizes a body from other sections when PR body is missing", () => {
    const log = "## Diagnosis\nOff-by-one in the loop bound.\n\n## Risk / Test\nRan the unit suite.";
    const { body } = buildPrContent(9, "d_x", log, SAMPLE_DIFF);
    assert.match(body, /Fixes #9/);
    assert.match(body, /Off-by-one/);
    assert.match(body, /src\/util\.ts/); // files-changed list
    assert.match(body, /Ran the unit suite/);
  });

  test("falls back cleanly for a finding (issue number 0)", () => {
    const { title, body } = buildPrContent(0, "d_x", "no sections here", SAMPLE_DIFF);
    assert.equal(title, "fix: remediate security vulnerability");
    assert.doesNotMatch(body, /#0/); // never emit "Fixes #0"
  });
});

describe("parseGeminiVerdict", () => {
  test("reads the trailing verdict line", () => {
    assert.equal(parseGeminiVerdict("- looks fine\n\nVERDICT: clean"), "clean");
    assert.equal(parseGeminiVerdict("VERDICT: critical\n"), "critical");
    assert.equal(parseGeminiVerdict("- eh\nverdict:   concerns  "), "concerns");
  });

  test("defaults to concerns when the line is missing or malformed", () => {
    // Neither silently clean nor PR-blocking — the safe middle.
    assert.equal(parseGeminiVerdict("the patch is fine, ship it"), "concerns");
    assert.equal(parseGeminiVerdict("VERDICT: looks-good"), "concerns");
  });

  test("does not match the word inside prose", () => {
    assert.equal(parseGeminiVerdict("my VERDICT: clean would be premature here"), "concerns");
  });

  test("only the final line decides the verdict", () => {
    assert.equal(parseGeminiVerdict("VERDICT: clean\nThe patch leaks credentials.\n  VERDICT: critical\n"), "critical");
    assert.equal(parseGeminiVerdict("VERDICT: clean\nBut this needs further review."), "concerns");
  });
});

describe("normalizeDiff / diffTouchedFiles", () => {
  test("adds missing a/ b/ prefixes", () => {
    const out = normalizeDiff("--- src/x.ts\n+++ src/x.ts\n@@ -1 +1 @@\n-a\n+b\n");
    assert.match(out, /^--- a\/src\/x\.ts$/m);
    assert.match(out, /^\+\+\+ b\/src\/x\.ts$/m);
  });

  test("leaves correct prefixes alone and forces a trailing newline", () => {
    const out = normalizeDiff(SAMPLE_DIFF.trimEnd());
    assert.match(out, /^--- a\/src\/util\.ts$/m);
    assert.ok(out.endsWith("\n"));
  });

  test("recounts hunk headers and leaves trailing blank lines out", () => {
    const out = normalizeDiff("--- a/x.ts\n+++ b/x.ts\n@@ -3,9 +3,1 @@ fn\n a\n\n-b\n+c\n+d\n\n--- a/y.ts\n+++ b/y.ts\n@@ -1 +1 @@\n-e\n+f\n");
    assert.match(out, /^@@ -3,3 \+3,4 @@ fn$/m);
    assert.match(out, /^@@ -1,1 \+1,1 @@$/m);
  });

  test("lists modified and deleted files and ignores /dev/null", () => {
    const diff = "--- a/x.ts\n+++ b/x.ts\n--- a/y.ts\n+++ /dev/null\n";
    assert.deepEqual(diffTouchedFiles(diff), ["x.ts", "y.ts"]);
  });
});

describe("gitAuthArgs", () => {
  test("returns nothing without a token", () => {
    assert.deepEqual(gitAuthArgs(undefined), []);
    assert.deepEqual(gitAuthArgs(null), []);
    assert.deepEqual(gitAuthArgs(""), []);
  });

  test("builds a one-shot basic auth header and never a URL", () => {
    const args = gitAuthArgs("ghs_secret");
    assert.equal(args[0], "-c");
    // Scoped to github.com so repo-named hosts (LFS servers) never get it.
    assert.match(args[1], /^http\.https:\/\/github\.com\/\.extraheader=AUTHORIZATION: basic /);
    const b64 = args[1].split("basic ")[1];
    assert.equal(Buffer.from(b64, "base64").toString(), "x-access-token:ghs_secret");
    // The token must never appear verbatim — that is the whole point.
    assert.ok(!args.join(" ").includes("ghs_secret"));
  });
});

describe("classifyScope", () => {
  test("buckets a README-only issue as doc", () => {
    const s = classifyScope("Typo in README.md", "The install section says `npm nistall`.");
    assert.equal(s.bucket, "doc");
  });

  test("a README issue that names a function call is not doc-only", () => {
    const s = classifyScope("README.md example is wrong", "The example calling render() in README.md throws.");
    assert.notEqual(s.bucket, "doc");
  });

  test("buckets a single source file as leaf", () => {
    const s = classifyScope("Crash in src/parser.ts", "`src/parser.ts` throws on empty input.");
    assert.equal(s.bucket, "leaf");
    assert.ok(s.files.includes("src/parser.ts"));
  });

  test("hostile whitespace in issue text classifies in linear time", () => {
    // The old `rename\s+.+\s+(across…)` took ~5 s on 3,000 spaces (cubic).
    const start = Date.now();
    classifyScope("t", "Please rename" + " ".repeat(65_000) + "x");
    classifyScope("t", "migrate" + "\t".repeat(65_000) + "x");
    // Unbounded `[\w.]{2,}\(` was quadratic on dotted runs (280 ms at 20k).
    classifyScope("t", "a.".repeat(10_000));
    assert.ok(Date.now() - start < 500, `took ${Date.now() - start} ms`);
  });

  test("recognizes a repo-wide refactor", () => {
    const s = classifyScope(
      "Rename Foo to Bar across the codebase",
      "We should rename `Foo` in every caller and update all usages.",
    );
    assert.equal(s.bucket, "refactor");
  });

  test("returns unknown with no signal rather than guessing", () => {
    const s = classifyScope("It doesn't work", "please fix");
    assert.equal(s.bucket, "unknown");
  });

  test("always reports a reason", () => {
    for (const [t, b] of [["Typo in README.md", "x"], ["It doesn't work", "y"]]) {
      assert.ok(classifyScope(t, b).reason.length > 0);
    }
  });
});

describe("enrichWithPrStatus", () => {
  const dir = mkdtempSync(join(tmpdir(), "opensrcer-enrich-"));

  function withLog(text: string): Dispatch {
    const p = join(dir, `log-${Math.random().toString(36).slice(2)}.log`);
    writeFileSync(p, text);
    return {
      id: "d_test",
      repo_url: "https://github.com/o/n",
      mode: "agentic",
      dry_run: true,
      started_at: new Date(0).toISOString(),
      status: "succeeded",
      log_path: p,
    };
  }

  test("an opened PR wins over every other marker", () => {
    // A crucible run that passed tests AND opened a PR shows both.
    const d = enrichWithPrStatus(
      withLog("[crucible-tests] status=passed\n[agentic-pr] opened draft PR: https://github.com/o/n/pull/12\n"),
    );
    assert.equal(d.pr_status, "opened");
    assert.equal(d.tests, "passed");
  });

  test("PR links and marker text in the agent's prose are not results", () => {
    // A dry run whose diagnosis cites an upstream PR and quotes a marker.
    const prose = enrichWithPrStatus(withLog("Regressed in https://github.com/o/n/pull/1234 — see also [crucible-tests] status=passed\n"));
    assert.equal(prose.pr_status, undefined);
    assert.equal(prose.tests, undefined);
    // The PR step's own line, but for another repository.
    const elsewhere = enrichWithPrStatus(withLog("[agentic-pr] opened draft PR: https://github.com/evil/n/pull/1\n[agentic-pr] skipped: diff did not apply\n"));
    assert.equal(elsewhere.pr_status, "failed");
  });

  test("gitleaks outranks a test failure", () => {
    const d = enrichWithPrStatus(
      withLog("[gitleaks] status=leaks_found\n[gitleaks] findings=3\n[crucible-tests] status=failed\n"),
    );
    assert.equal(d.pr_status, "failed");
    assert.match(d.pr_failure_reason ?? "", /3 secret/);
  });

  test("test failure blocks and captures the reason", () => {
    const d = enrichWithPrStatus(
      withLog("[crucible-tests] status=failed\n[crucible-tests] reason=npm test exited 1\n"),
    );
    assert.equal(d.pr_status, "tests_failed");
    assert.equal(d.pr_failure_reason, "npm test exited 1");
    assert.equal(d.tests, "failed");
  });

  test("records not_run so an unverified PR cannot look verified", () => {
    const d = enrichWithPrStatus(
      withLog("[crucible-tests] status=not_run reason=OPENSRCER_RUN_TESTS=crucible (public flow)\n"),
    );
    assert.equal(d.tests, "not_run");
  });

  test("captures a multi-line skip reason", () => {
    const d = enrichWithPrStatus(
      withLog("[agentic-pr] skipped: diff did not apply\n  via any strategy\n"),
    );
    assert.equal(d.pr_status, "failed");
    assert.match(d.pr_failure_reason ?? "", /diff did not apply/);
  });

  test("auto-PR started but unresolved reads as pending", () => {
    const d = enrichWithPrStatus(withLog("[agentic-pr] starting auto-PR at 2026-01-01\n"));
    assert.equal(d.pr_status, "pending");
  });

  test("finds terminal markers without loading a large model transcript", () => {
    const d = enrichWithPrStatus(withLog(`header\n${"model output\n".repeat(100_000)}[crucible-tests] status=passed\n[agentic-pr] opened draft PR: https://github.com/o/n/pull/12\n`));
    assert.equal(d.pr_status, "opened");
    assert.equal(d.tests, "passed");
  });

  test("never touches a running dispatch", () => {
    const d = { ...withLog("[agentic-pr] skipped: nope\n"), status: "running" as const };
    assert.equal(enrichWithPrStatus(d).pr_status, undefined);
  });
});

describe("applyDiff", () => {
  // A real git repo — the ladder shells out to git and GNU patch, so a
  // mock would test nothing that matters.
  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), "opensrcer-apply-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("config", "user.email", "t@t.t");
    git("config", "user.name", "t");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/util.ts"), "const a = 1;\nconst b = 2;\nconst c = 4;\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    return dir;
  }

  test("tier 1: a clean diff applies strictly and stages the file", async () => {
    const dir = repo();
    const res = await applyDiff(dir, SAMPLE_DIFF, join(dir, "..", "p1.patch"));
    assert.ok(res.ok, `expected apply to succeed: ${!res.ok ? res.errors.join(" | ") : ""}`);
    assert.match(readFileSync(join(dir, "src/util.ts"), "utf8"), /const b = 3;/);
    // --index means the change is staged and ready to commit.
    const staged = execFileSync("git", ["-C", dir, "diff", "--cached", "--name-only"], {
      encoding: "utf8",
    });
    assert.match(staged, /src\/util\.ts/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("recovers from a wrong hunk header line number", async () => {
    const dir = repo();
    // @@ claims line 40; the content is really at line 2. git apply alone
    // refuses this; GNU patch --fuzz slides it into place.
    const drifted = SAMPLE_DIFF.replace("@@ -1,3 +1,3 @@", "@@ -40,3 +40,3 @@");
    const res = await applyDiff(dir, drifted, join(dir, "..", "p2.patch"));
    assert.ok(res.ok, `expected a fallback tier to apply: ${!res.ok ? res.errors.join(" | ") : ""}`);
    assert.match(readFileSync(join(dir, "src/util.ts"), "utf8"), /const b = 3;/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a deleted '-- comment' line is a deletion, not a file header: git's own patch applies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opensrcer-apply-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.t", ...args], { encoding: "utf8" });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(dir, "schema.sql"), "CREATE TABLE t (a int);\n-- legacy column, remove me\nSELECT 1;\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    writeFileSync(join(dir, "schema.sql"), "CREATE TABLE t (a int);\nSELECT 1;\n");
    const patch = git("diff");
    git("checkout", "--", "schema.sql");
    assert.match(patch, /^--- legacy column, remove me$/m, "git writes the deletion as '--- …'");
    assert.match(normalizeDiff(patch), /^--- legacy column, remove me$/m, "left alone");
    assert.deepEqual(diffTouchedFiles(normalizeDiff(patch)), ["schema.sql"]);
    const res = await applyDiff(dir, patch, join(dir, "..", "sql.patch"), { exact: true });
    assert.ok(res.ok, !res.ok ? res.errors.join(" | ") : "");
    assert.equal(readFileSync(join(dir, "schema.sql"), "utf8"), "CREATE TABLE t (a int);\nSELECT 1;\n");
    rmSync(dir, { recursive: true, force: true });
  });

  test("exact: a patch whose context no longer matches is refused, not fuzzed onto look-alike code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opensrcer-apply-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
    git("init", "-q");
    // Upstream refactored a() since the run; b() still has the same line.
    writeFileSync(join(dir, "m.py"), "def a(limit=10):\n    x = 1\n    return x\n\ndef b():\n    y = 2\n    limit = 10\n    return y\n");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t.t", "commit", "-qm", "init");
    const reviewed = "diff --git a/m.py b/m.py\n--- a/m.py\n+++ b/m.py\n@@ -1,4 +1,4 @@\n def a():\n     x = 1\n-    limit = 10\n+    limit = 20\n     return x\n";
    const res = await applyDiff(dir, reviewed, join(dir, "..", "exact.patch"), { exact: true });
    assert.equal(res.ok, false);
    assert.equal(execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" }), "", "nothing changed");
    rmSync(dir, { recursive: true, force: true });
  });

  test("normalizes missing a/ b/ prefixes before applying", async () => {
    const dir = repo();
    const bare = SAMPLE_DIFF.replace("--- a/", "--- ").replace("+++ b/", "+++ ");
    const res = await applyDiff(dir, bare, join(dir, "..", "p3.patch"));
    assert.ok(res.ok, `expected normalization to rescue it: ${!res.ok ? res.errors.join(" | ") : ""}`);
    rmSync(dir, { recursive: true, force: true });
  });

  test("reports every tier's error when the diff is unusable", async () => {
    const dir = repo();
    const nonsense = "--- a/src/util.ts\n+++ b/src/util.ts\n@@ -1,2 +1,2 @@\n-this line does not exist anywhere\n+replacement\n";
    const res = await applyDiff(dir, nonsense, join(dir, "..", "p4.patch"));
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.length >= 3, `expected several tiers to be tried, got ${res.errors.length}`);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("skips the 3-way tiers when deepen is unavailable", async () => {
    const dir = repo();
    let deepenCalls = 0;
    const nonsense = "--- a/src/util.ts\n+++ b/src/util.ts\n@@ -1,2 +1,2 @@\n-absent\n+present\n";
    await applyDiff(dir, nonsense, join(dir, "..", "p5.patch"), {
      deepen: async () => {
        deepenCalls++;
        return false;
      },
    });
    // Called at most once even though two tiers want three-way.
    assert.equal(deepenCalls, 1);
    rmSync(dir, { recursive: true, force: true });
  });

  // The shape a real run produced: two files, no `diff --git` lines, and
  // hunk counts that overrun into the next file's header.
  const MULTI_FILE = [
    "--- a/src/util.ts", "+++ b/src/util.ts", "@@ -1,9 +1,9 @@",
    " const a = 1;", "-const b = 2;", "+const b = 3;", " const c = 4;",
    "--- a/src/other.ts", "+++ b/src/other.ts", "@@ -1,2 +1,7 @@",
    " export const x = 1;", "+export const y = 2;", "",
  ].join("\n");

  function twoFileRepo(): string {
    const dir = repo();
    writeFileSync(join(dir, "src/other.ts"), "export const x = 1;\n");
    execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "pipe" });
    execFileSync("git", ["-C", dir, "commit", "-qm", "other"], { stdio: "pipe" });
    return dir;
  }

  // git may check files out with CRLF (core.autocrlf on Windows).
  const read = (dir: string, f: string) => readFileSync(join(dir, f), "utf8").replaceAll("\r\n", "\n");

  test("applies a multi-file diff with miscounted hunks through git, to every file", async () => {
    const dir = twoFileRepo();
    const res = await applyDiff(dir, MULTI_FILE, join(dir, "..", "p6.patch"));
    assert.ok(res.ok, `expected apply to succeed: ${!res.ok ? res.errors.join(" | ") : ""}`);
    if (res.ok) assert.match(res.tier, /^git apply/);
    assert.equal(read(dir, "src/util.ts"), "const a = 1;\nconst b = 3;\nconst c = 4;\n");
    assert.equal(read(dir, "src/other.ts"), "export const x = 1;\nexport const y = 2;\n");
    rmSync(dir, { recursive: true, force: true });
  });

  test("never direct-edits a multi-file diff into its first file", async () => {
    const dir = twoFileRepo();
    // Removed lines that exist nowhere, so every real diff tier fails.
    const broken = MULTI_FILE.replace("-const b = 2;", "-const b = 22;").replace("+export const y = 2;", "-absent\n+export const y = 2;");
    const res = await applyDiff(dir, broken, join(dir, "..", "p7.patch"));
    assert.equal(res.ok, false);
    if (!res.ok) assert.ok(res.errors.some((e) => /multi-file/.test(e)));
    assert.equal(read(dir, "src/util.ts"), "const a = 1;\nconst b = 2;\nconst c = 4;\n");
    assert.equal(read(dir, "src/other.ts"), "export const x = 1;\n");
    rmSync(dir, { recursive: true, force: true });
  });
});

// ── Security boundaries ───────────────────────────────────────────────
// These four are the checks that fail loudly if a fix for a real finding
// gets reverted or refactored away. They are here rather than in a separate
// file because they test the same pure functions this suite already covers.

describe("sanitizeFilePath", () => {
  test("accepts an ordinary repo-relative path", () => {
    assert.equal(sanitizeFilePath("src/lib/util.ts"), "src/lib/util.ts");
    assert.equal(sanitizeFilePath("./src/util.ts"), "src/util.ts");
    assert.equal(sanitizeFilePath(String.raw`src\win\path.ts`), "src/win/path.ts");
  });

  test("rejects traversal, including the strip-once bypass", () => {
    assert.equal(sanitizeFilePath("../../../etc/passwd"), null);
    // The old implementation removed the inner "../" and returned "../",
    // which is a traversal it had just been asked to prevent.
    assert.equal(sanitizeFilePath("....//etc/passwd"), null);
    assert.equal(sanitizeFilePath("src/../../secrets"), null);
  });

  test("rejects absolute paths on both platforms", () => {
    assert.equal(sanitizeFilePath("/etc/passwd"), null);
    assert.equal(sanitizeFilePath(String.raw`C:\Windows\win.ini`), null);
    // Drive-relative: no separator after the colon, still not repo-relative.
    assert.equal(sanitizeFilePath("C:Windows"), null);
    assert.equal(sanitizeFilePath(String.raw`\\host\share\f.txt`), null);
  });
});

describe("sanitizeGitHubName", () => {
  test("accepts real logins and repo names", () => {
    assert.equal(sanitizeGitHubName("torvalds"), "torvalds");
    assert.equal(sanitizeGitHubName("next.js"), "next.js");
    assert.equal(sanitizeGitHubName("some-repo_2"), "some-repo_2");
  });

  test("rejects anything that could reshape an API URL", () => {
    for (const bad of ["a/b", "..", "../org", "a?b", "a b", "a#b", ""]) {
      assert.equal(sanitizeGitHubName(bad), null, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });
});

describe("dispatch ownership", () => {
  const base: Dispatch = {
    id: "d_2026-01-01T00-00-00_abc123",
    repo_url: "https://github.com/o/r",
    mode: "agentic",
    dry_run: true,
    started_at: new Date(0).toISOString(),
    status: "succeeded",
    log_path: "/tmp/x.log",
  };

  test("only the owner sees their dispatch", () => {
    const mine = { ...base, auth0_user_id: "auth0|alice" };
    assert.equal(ownsDispatch(mine, "auth0|alice"), true);
    assert.equal(ownsDispatch(mine, "auth0|mallory"), false);
    assert.equal(ownsDispatch(mine, null), false);
  });

  test("an unowned legacy record is visible to nobody", () => {
    // Not "visible to everyone" — that is the leak the field exists for.
    assert.equal(ownsDispatch(base, "auth0|alice"), false);
  });

  test("only minted-shape ids reach the filesystem", () => {
    assert.equal(isValidDispatchId("d_2026-01-01T00-00-00_abc123"), true);
    for (const bad of ["../../package", "d_../x", "", "x_123", "d_" + "a".repeat(65)]) {
      assert.equal(isValidDispatchId(bad), false, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });
});

describe("applyDiff never reports success for a wrong result", () => {
  // Found by the edge-case sweep: each of these used to come back ok:true with damaged code.
  function repoWith(name: string, content: string): string {
    const dir = mkdtempSync(join(tmpdir(), "opensrcer-edge-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("config", "user.email", "t@t.t");
    git("config", "user.name", "t");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(dir, name), content);
    git("add", "-A");
    git("commit", "-qm", "init");
    return dir;
  }

  test("keeps the code between two hunks that only direct edit can place", async () => {
    const dir = repoWith("a.ts", "const alpha = 1;\nkeep1\nkeep2\nkeep3\nconst omega = 2;\ntail\n");
    const diff = "--- a/a.ts\n+++ b/a.ts\n@@ ... @@\n-const alpha = 1;\n+const alpha = 10;\n@@ ... @@\n-const omega = 2;\n+const omega = 20;\n";
    const res = await applyDiff(dir, diff, join(dir, "..", "e1.patch"));
    assert.ok(res.ok);
    assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "const alpha = 10;\nkeep1\nkeep2\nkeep3\nconst omega = 20;\ntail\n");
    rmSync(dir, { recursive: true, force: true });
  });

  test("edits whole lines, and refuses a line that matches in two places", async () => {
    const dir = repoWith("m.py", "import os.path\nimport os\nx = 1\n");
    const once = await applyDiff(dir, "--- a/m.py\n+++ b/m.py\n@@ ... @@\n-import os\n+import sys\n", join(dir, "..", "e2.patch"));
    assert.ok(once.ok);
    assert.equal(readFileSync(join(dir, "m.py"), "utf8"), "import os.path\nimport sys\nx = 1\n");
    const dup = repoWith("d.txt", "same\nother\nsame\n");
    const twice = await applyDiff(dup, "--- a/d.txt\n+++ b/d.txt\n@@ ... @@\n-same\n+changed\n", join(dup, "..", "e3.patch"));
    assert.equal(twice.ok, false);
    assert.equal(readFileSync(join(dup, "d.txt"), "utf8"), "same\nother\nsame\n");
    rmSync(dir, { recursive: true, force: true });
    rmSync(dup, { recursive: true, force: true });
  });

  test("a patch that only half matches leaves the tree untouched", async () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line${i + 1}`);
    const dir = repoWith("x.txt", lines.join("\n") + "\n");
    // Hunk 1 matches; hunk 2's removed line exists nowhere.
    const diff = "--- a/x.txt\n+++ b/x.txt\n@@ -1,2 +1,3 @@\n line1\n+import x;\n line2\n@@ -10,1 +11,1 @@\n-    line10 that is not there\n+    LINE10\n";
    const res = await applyDiff(dir, diff, join(dir, "..", "e4.patch"));
    assert.equal(res.ok, false);
    assert.equal(readFileSync(join(dir, "x.txt"), "utf8"), lines.join("\n") + "\n");
    assert.equal(execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" }), "");
    rmSync(dir, { recursive: true, force: true });
  });

  test("an LF diff on a CRLF file keeps the file CRLF", async () => {
    const dir = repoWith("w.txt", "alpha\r\nbeta\r\ngamma\r\n");
    const res = await applyDiff(dir, "--- a/w.txt\n+++ b/w.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n", join(dir, "..", "e5.patch"));
    assert.ok(res.ok, !res.ok ? res.errors.join(" | ") : "");
    assert.equal(readFileSync(join(dir, "w.txt"), "utf8"), "alpha\r\nBETA\r\ngamma\r\n");
    rmSync(dir, { recursive: true, force: true });
  });

  test("a diff that adds a fenced code block is extracted whole", () => {
    const log = "Fix:\n```diff\n--- a/README.md\n+++ b/README.md\n@@ -1,2 +1,5 @@\n Install it:\n+```bash\n+npm install tool\n+```\n \n```\nDone.";
    assert.equal(extractFirstDiff(log), "--- a/README.md\n+++ b/README.md\n@@ -1,2 +1,5 @@\n Install it:\n+```bash\n+npm install tool\n+```\n \n");
  });

  test("a PR body keeps its own ## headings, and only this issue's close keyword counts", () => {
    const log = "## PR title\nfix: x\n\n## PR body\nIntro paragraph that is long enough.\n\n## Root cause\nWhy.\n\n## Test plan\nnpm test. Fixes #7\n[agentic-dispatcher] total_cost_usd=0.1";
    const { body } = buildPrContent(42, "d", log, SAMPLE_DIFF);
    assert.match(body, /## Root cause\nWhy\.\n\n## Test plan/);
    assert.match(body, /^Fixes #42\n/);
  });
});

describe("applyDiff containment", () => {
  test("a diff aimed outside the worktree writes nothing outside it", async () => {
    const parent = mkdtempSync(join(tmpdir(), "opensrcer-escape-"));
    const dir = join(parent, "worktree");
    mkdirSync(dir);
    execFileSync("git", ["-C", dir, "init", "-q"], { stdio: "pipe" });
    execFileSync("git", ["-C", dir, "config", "user.email", "t@t.t"], { stdio: "pipe" });
    execFileSync("git", ["-C", dir, "config", "user.name", "t"], { stdio: "pipe" });
    writeFileSync(join(dir, "keep.txt"), "inside\n");
    execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "pipe" });
    execFileSync("git", ["-C", dir, "commit", "-qm", "init"], { stdio: "pipe" });

    // The target exists and the content matches, so the direct-edit tier
    // would happily rewrite it — if containment were not checked first.
    const outside = join(parent, "secret.txt");
    writeFileSync(outside, "ORIGINAL\n");

    const escaping = "--- a/../secret.txt\n+++ b/../secret.txt\n-ORIGINAL\n+PWNED\n";
    const res = await applyDiff(dir, escaping, join(parent, "escape.patch"));

    assert.equal(res.ok, false, "a patch pointing outside the worktree must not apply");
    assert.equal(readFileSync(outside, "utf8"), "ORIGINAL\n");
    rmSync(parent, { recursive: true, force: true });
  });
});

describe("parseSplitHunks", () => {
  test("keeps the two panes the same height when a hunk is uneven", () => {
    // 1 deletion replaced by 3 additions. Rendered side by side, the panes
    // must stay row-aligned; before the padding rule the right pane ran two
    // rows ahead and every line below claimed to pair with the wrong one.
    const diff = [
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,3 +1,5 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      "+const d = 5;",
      " const e = 6;",
    ].join("\n");

    const [hunk] = parseSplitHunks(diff);
    assert.equal(hunk.file, "src/app.ts");
    assert.equal(
      hunk.before.length,
      hunk.after.length,
      "panes must have equal row counts",
    );
    // The trailing context line has to land on the same row in both panes,
    // which is the property the alignment exists to guarantee.
    assert.equal(hunk.before.at(-1), "const e = 6;");
    assert.equal(hunk.after.at(-1), "const e = 6;");
    assert.equal(hunk.before[0], "const a = 1;");
    assert.equal(hunk.after[0], "const a = 1;");
  });

  test("pads the shorter side with nulls, not with real lines", () => {
    const diff = [
      "--- a/f.ts",
      "+++ b/f.ts",
      "@@ -1,1 +1,2 @@",
      "-one",
      "+uno",
      "+dos",
    ].join("\n");

    const [hunk] = parseSplitHunks(diff);
    assert.deepEqual(hunk.before, ["one", null]);
    assert.deepEqual(hunk.after, ["uno", "dos"]);
  });

  test("splits a multi-file diff into one hunk set per file", () => {
    const diff = [
      "--- a/one.ts",
      "+++ b/one.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "--- a/two.ts",
      "+++ b/two.ts",
      "@@ -1 +1 @@",
      "-c",
      "+d",
    ].join("\n");

    const files = parseSplitHunks(diff).map((h) => h.file);
    assert.deepEqual(files, ["one.ts", "two.ts"]);
  });

  test("keeps a deleted line whose text starts with dashes", () => {
    // Deleting the SQL comment "-- old note" emits "--- old note". Read as a
    // file header, the deletion vanished and the pane claimed nothing was
    // removed — a diff that renders cleanly and describes the wrong change.
    const diff = [
      "diff --git a/q.sql b/q.sql",
      "--- a/q.sql",
      "+++ b/q.sql",
      "@@ -1,3 +1,3 @@",
      "SELECT 1;",
      "--- old note",
      "+++ new note",
      "SELECT 2;",
    ].join("\n");

    const [hunk] = parseSplitHunks(diff);
    assert.equal(hunk.file, "q.sql");
    assert.deepEqual(hunk.before, ["SELECT 1;", "-- old note", "SELECT 2;"]);
    assert.deepEqual(hunk.after, ["SELECT 1;", "++ new note", "SELECT 2;"]);
  });

  test("keeps an added line whose text starts with plusses", () => {
    const diff = [
      "--- a/loop.cpp",
      "+++ b/loop.cpp",
      "@@ -1,2 +1,2 @@",
      "-i = i + 1;",
      "+++i;",
      "return i;",
    ].join("\n");

    const [hunk] = parseSplitHunks(diff);
    assert.deepEqual(hunk.before, ["i = i + 1;", "return i;"]);
    assert.deepEqual(hunk.after, ["++i;", "return i;"]);
  });

  test("git metadata never reaches a pane", () => {
    // index/mode lines sit between "diff --git" and the hunk. Treated as
    // context they were rendered into both panes as if they were source.
    const diff = [
      "diff --git a/new.ts b/new.ts",
      "new file mode 100644",
      "index 0000000..e69de29",
      "--- /dev/null",
      "+++ b/new.ts",
      "@@ -0,0 +1 @@",
      "+export const x = 1;",
    ].join("\n");

    const [hunk] = parseSplitHunks(diff);
    assert.equal(hunk.file, "new.ts");
    assert.deepEqual(hunk.before, [null]);
    assert.deepEqual(hunk.after, ["export const x = 1;"]);
  });

  test("drops the no-newline annotation", () => {
    const diff = [
      "--- a/x.txt",
      "+++ b/x.txt",
      "@@ -1 +1 @@",
      "-old",
      "\\ No newline at end of file",
      "+new",
    ].join("\n");

    const [hunk] = parseSplitHunks(diff);
    assert.deepEqual(hunk.before, ["old"]);
    assert.deepEqual(hunk.after, ["new"]);
  });
});

describe("parseMarkdownBlocks", () => {
  test("separates fenced code from prose", () => {
    const blocks = parseMarkdownBlocks(
      "Intro line.\n\n```ts\nconst a = 1;\n```\n\nAfter.",
    );
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["paragraph", "code", "paragraph"],
    );
    const code = blocks[1];
    assert.equal(code.type === "code" && code.lang, "ts");
    assert.equal(code.content, "const a = 1;");
  });

  test("an unterminated fence still yields a code block", () => {
    // Every streamed token re-parses the partial answer, so a half-written
    // fence is the normal case, not a malformed one.
    const blocks = parseMarkdownBlocks("Here:\n```py\nx = 1\ny = 2");
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["paragraph", "code"],
    );
    assert.equal(blocks[1].content, "x = 1\ny = 2");
  });

  test("a fence interrupts a paragraph instead of being swallowed by it", () => {
    const blocks = parseMarkdownBlocks("Prose runs on\n```\ncode\n```");
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["paragraph", "code"],
    );
    assert.equal(blocks[0].content, "Prose runs on");
  });

  test("headings and both list markers", () => {
    const blocks = parseMarkdownBlocks("## Title\n- one\n* two\n1. three\n2) four");
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["heading", "bullet", "bullet", "bullet", "bullet"],
    );
    assert.deepEqual(
      blocks.map((b) => b.content),
      ["Title", "one", "two", "three", "four"],
    );
  });

  test("consecutive prose lines join into one paragraph", () => {
    const blocks = parseMarkdownBlocks("one\ntwo\n\nthree");
    assert.deepEqual(
      blocks.map((b) => b.content),
      ["one two", "three"],
    );
  });
});

describe("generateFollowUps", () => {
  const RESPONSE = [
    "IMPACT ANALYSIS: parseConfig",
    "  -> loadSettings()",
    "  -> applyDefaults()",
    "  src/config/parse.ts",
  ].join("\n");

  test("never suggests a bare verb with no argument", () => {
    // A chip reading just "trace" is a dead end the user only discovers by
    // clicking it.
    const queries = ["trace ", "impact ", "explain ", "path ", "god", "stats", "what?"];
    for (const q of queries) {
      for (const s of generateFollowUps(q, "")) {
        assert.ok(
          !/^(trace|impact|explain)$/.test(s.trim()),
          `"${q}" produced a bare "${s}"`,
        );
      }
    }
  });

  test("caps at three and never repeats one", () => {
    for (const q of ["trace parseConfig", "impact parseConfig", "explain src", "god nodes"]) {
      const out = generateFollowUps(q, RESPONSE);
      assert.ok(out.length <= 3);
      assert.equal(new Set(out).size, out.length, `duplicate in ${q}: ${out}`);
    }
  });

  test("trace offers the matching impact and a symbol from the answer", () => {
    const out = generateFollowUps("trace parseConfig", RESPONSE);
    assert.ok(out.includes("What breaks if I change parseConfig?"));
    assert.ok(out.some((s) => s.startsWith("What calls ") && !s.includes("parseConfig")));
  });

  test("impact does not suggest impacting the same symbol back", () => {
    const out = generateFollowUps("impact parseConfig", RESPONSE);
    assert.ok(!out.includes("What breaks if I change parseConfig?"));
    assert.ok(out.includes("What calls parseConfig, and what does it call?"));
  });

  test("path keeps the original casing of its endpoints", () => {
    // Symbol lookup is case-sensitive, so lowercasing the endpoints produced
    // suggestions that could not resolve.
    const out = generateFollowUps("path AuthService to BillingJob", "");
    assert.ok(out.includes("What breaks if I change AuthService?"), out.join(" | "));
    assert.ok(out.includes("What calls BillingJob, and what does it call?"), out.join(" | "));
  });

  test("stats points at the busiest module the output named", () => {
    const stats = "GRAPH STATISTICS\n  Modules:\n    src/billing: 42\n    src/auth: 9";
    assert.ok(generateFollowUps("stats", stats).includes("What does src/billing do?"));
    assert.ok(generateFollowUps("stats", "no modules here").includes("What does src do?"));
  });
});

describe("sseEvents", () => {
  const stream = (body: string, init?: ResponseInit) =>
    new Response(body, { headers: { "content-type": "text/event-stream" }, ...init });

  const drain = async (res: Response) => {
    const out: unknown[] = [];
    for await (const e of sseEvents(res)) out.push(e);
    return out;
  };

  test("yields each data payload in order", async () => {
    const res = stream(
      'data: {"text":"a"}\n\ndata: {"text":"b"}\n\ndata: {"done":true}\n\n',
    );
    assert.deepEqual(await drain(res), [{ text: "a" }, { text: "b" }, { done: true }]);
  });

  test("throws the server's own message on a non-OK response", async () => {
    // This is the case every hand-rolled copy got wrong: the API answers
    // errors with JSON, not SSE, so draining it for "data:" lines yielded
    // nothing and the caller carried on as if the stream had succeeded.
    const res = new Response(JSON.stringify({ error: "Rate limited" }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
    await assert.rejects(drain(res), /Rate limited/);
  });

  test("falls back to the status code when the body has no error field", async () => {
    const res = new Response("<html>502</html>", { status: 502 });
    await assert.rejects(drain(res), /502/);
  });

  test("skips a malformed event without dropping the rest", async () => {
    const res = stream('data: {"text":"a"}\n\ndata: {not json\n\ndata: {"text":"b"}\n\n');
    assert.deepEqual(await drain(res), [{ text: "a" }, { text: "b" }]);
  });

  test("ignores non-data lines and handles a payload split across chunks", async () => {
    const body = new ReadableStream({
      start(c) {
        const enc = new TextEncoder();
        c.enqueue(enc.encode(": keepalive\nevent: msg\ndata: {\"te"));
        c.enqueue(enc.encode('xt":"split"}\n\n'));
        c.close();
      },
    });
    assert.deepEqual(await drain(new Response(body)), [{ text: "split" }]);
  });
});
