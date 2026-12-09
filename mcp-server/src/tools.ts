// Tool implementations. Each takes parsed args + the cached repo dir and
// returns a text payload. Tools are kept small and shell out to git/grep
// rather than parsing files themselves — git/grep on a shallow clone is
// fast enough and gives us language-agnostic coverage for free.
//
// Symbol lookup (find_definition / find_references) is the exception: it
// goes through the tree-sitter index in indexer.ts, which handles the
// cases a regex can't — multi-line signatures, decorators above the def,
// `const foo = () => …`, Rust `impl T { fn foo() }`, Go method receivers —
// and labels each hit with a kind. The regex path it replaced is gone.

import { execFile } from "node:child_process";
import { open } from "node:fs/promises";
import { safeRepoPath } from "./safe-path.js";
import { promisify } from "node:util";
import { ensureRepo } from "./repo-cache.js";
import { findByName, getIndex } from "./indexer.js";

const execFileAsync = promisify(execFile);

const MAX_OUTPUT = 60_000; // chars; Sonnet can handle more but we'd rather it call again than drown
const MAX_FILE_BYTES = 400_000;
const MAX_RANGED_FILE_BYTES = 2_000_000;

function truncate(s: string, cap = MAX_OUTPUT): string {
  if (s.length <= cap) return s;
  return s.slice(0, cap) + `\n\n[…truncated, ${s.length - cap} more chars]`;
}

/** git grep's matching lines. No match is no lines (git exits 1); output past
 *  maxBuffer is cut at its last whole line and flagged `more`, not an error:
 *  a common symbol in a big repo is still an answer. */
export async function gitGrep(args: string[], maxBuffer: number): Promise<{ lines: string[]; more: boolean }> {
  try {
    const { stdout } = await execFileAsync("git", args, { timeout: 30_000, windowsHide: true, maxBuffer });
    return { lines: stdout.split("\n").filter(Boolean), more: false };
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    if (e.code === 1 && !e.stderr) return { lines: [], more: false };
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return { lines: String(e.stdout ?? "").split("\n").slice(0, -1).filter(Boolean), more: true };
    }
    throw err;
  }
}

/** list_files — globby-ish via `git ls-files`. Respects .gitignore for free. */
export async function listFiles(args: { repo: string; glob?: string; limit?: number }) {
  const { dir } = await ensureRepo(args.repo);
  const limit = Math.min(Math.max(args.limit ?? 200, 1), 2000);
  const gitArgs = ["-C", dir, "ls-files"];
  if (args.glob) gitArgs.push("--", args.glob);
  const { stdout } = await execFileAsync("git", gitArgs, { timeout: 30_000, windowsHide: true, maxBuffer: 20 * 1024 * 1024 });
  const files = stdout.split("\n").filter(Boolean).slice(0, limit);
  return truncate(
    `# ${files.length} file(s)` +
      (args.glob ? ` matching ${args.glob}` : "") +
      `\n${files.join("\n")}`,
  );
}

/** read_file — returns line-numbered slice of a repo file. */
export async function readFileTool(args: {
  repo: string;
  path: string;
  line_start?: number;
  line_end?: number;
}) {
  const { dir } = await ensureRepo(args.repo);
  const abs = await safeRepoPath(dir, args.path);
  const file = await open(abs, "r");
  let text: string;
  try {
    const s = await file.stat();
    if (!s.isFile()) throw new Error(`not a file: ${args.path}`);
    if (s.size > MAX_RANGED_FILE_BYTES) {
      throw new Error(`File exceeds the 2 MB read limit: ${args.path}. Use grep to locate relevant text.`);
    }
    if (s.size > MAX_FILE_BYTES && !args.line_start) {
      return `# ${args.path} is ${s.size} bytes (> ${MAX_FILE_BYTES}). Call again with line_start/line_end.`;
    }
    text = await file.readFile("utf8");
  } finally {
    await file.close();
  }
  const lines = text.split(/\r?\n/);
  const start = Math.max(1, args.line_start ?? 1);
  const end = Math.min(lines.length, args.line_end ?? lines.length);
  const slice = lines.slice(start - 1, end);
  const width = String(end).length;
  const numbered = slice
    .map((l, i) => `${String(start + i).padStart(width, " ")}│ ${l}`)
    .join("\n");
  return truncate(
    `# ${args.path} (lines ${start}-${end} of ${lines.length})\n${numbered}`,
  );
}

/** grep — ripgrep-over-git-grep. Returns file:line:match triples. */
export async function grepTool(args: {
  repo: string;
  pattern: string;
  glob?: string;
  case_insensitive?: boolean;
  max_matches?: number;
}) {
  const { dir } = await ensureRepo(args.repo);
  const max = Math.min(Math.max(args.max_matches ?? 200, 1), 1000);
  // git grep gives us .gitignore-aware search without a ripgrep dep. -n for
  // line numbers, -I to skip binaries, --no-color to keep output clean.
  // -E: the tool is advertised as extended regex; git grep defaults to basic,
  // where `a|b` and `(x)` silently match nothing.
  const gitArgs = ["-C", dir, "grep", "-n", "-I", "--no-color", "-E"];
  if (args.case_insensitive) gitArgs.push("-i");
  gitArgs.push("-e", args.pattern);
  if (args.glob) gitArgs.push("--", args.glob);
  const found = await gitGrep(gitArgs, 30 * 1024 * 1024);
  if (found.lines.length === 0) {
    return `# 0 matches for /${args.pattern}/${args.glob ? ` in ${args.glob}` : ""}`;
  }
  const lines = found.lines.slice(0, max);
  return truncate(
    `# ${lines.length} match(es) for /${args.pattern}/${found.more ? " (more not shown: narrow the pattern or glob)" : ""}\n${lines.join("\n")}`,
  );
}

/** find_definition — tree-sitter index for supported languages, with a
 *  regex-over-git-grep fallback for everything else (C-family, Java,
 *  shell, etc.) and when indexing fails. The index catches things the
 *  regex misses: multi-line signatures, decorators above the def, JS
 *  `const foo = () => …`, Rust impl-methods, Go receiver methods. */
export async function findDefinition(args: { repo: string; symbol: string }) {
  const { dir } = await ensureRepo(args.repo);
  const sym = args.symbol.trim();
  if (!/^[A-Za-z_][\w$.]*$/.test(sym)) {
    throw new Error(`symbol contains disallowed chars: ${sym}`);
  }

  // 1) tree-sitter AST index. Covers py/js/ts/tsx/rs/go with kind labels
  //    (function/class/method/struct/…). Exact name match, structurally
  //    correct, includes definitions the regex would miss.
  let indexHits: string[] = [];
  try {
    const index = await getIndex(dir);
    const syms = findByName(index, sym);
    indexHits = syms.map(
      (s) => `${s.file}:${s.line}:${s.col}  [${s.lang} ${s.kind}]`,
    );
  } catch (e) {
    process.stderr.write(
      `find_definition: index unavailable, falling back to grep: ${e instanceof Error ? e.message : String(e)}\n`,
    );
  }

  // 2) regex fallback via git grep. Still useful for C/C++/Java/shell or
  //    when the AST lookup returned nothing for a symbol that exists in a
  //    non-indexed language. Also acts as a safety net if a grammar
  //    misses a declaration form we didn't anticipate.
  // Regex uses PCRE constructs (\s, (?:…), \b) — git grep needs -P, not -E.
  // PCRE is compiled into Git-for-Windows by default; if an exotic build
  // lacks it we'll get a different error below and still return what the
  // index found.
  const kw =
    "(?:def|class|fn|func|function|struct|enum|trait|interface|type|const|let|var|pub\\s+(?:fn|struct|enum|trait|const|type)|impl)";
  const pattern = String.raw`^\s*(?:export\s+|pub\s+|async\s+|public\s+|private\s+|protected\s+|static\s+)*${kw}\s+${escapeRe(sym)}\b`;
  let grepHits: string[] = [];
  try {
    grepHits = (await gitGrep(["-C", dir, "grep", "-n", "-P", "-I", "--no-color", "-e", pattern], 10 * 1024 * 1024)).lines;
  } catch (err: unknown) {
    // A real failure is swallowed when the AST index gave us hits; otherwise
    // re-throw so the caller sees it.
    if (indexHits.length === 0) throw err;
  }

  // Dedupe grep hits against index hits by file:line. If a definition is
  // already in the index, skipping the regex version keeps the output
  // clean and leaves the kind label as the authoritative answer.
  const indexKeys = new Set<string>();
  for (const line of indexHits) {
    const m = /^([^:]+):(\d+):/.exec(line);
    if (m) indexKeys.add(`${m[1]}:${m[2]}`);
  }
  const extraGrep = grepHits.filter((h) => {
    const m = /^([^:]+):(\d+):/.exec(h);
    return m ? !indexKeys.has(`${m[1]}:${m[2]}`) : true;
  });

  if (indexHits.length === 0 && extraGrep.length === 0) {
    return `# No definition found for '${sym}'. Try grep with a broader pattern, or read_file on a suspected location.`;
  }

  const parts: string[] = [];
  if (indexHits.length > 0) {
    parts.push(
      `## AST-indexed definitions (${indexHits.length})\n${indexHits.slice(0, 50).join("\n")}`,
    );
  }
  if (extraGrep.length > 0) {
    parts.push(
      `## Regex-only matches (${extraGrep.length}, non-indexed languages or unusual forms)\n${extraGrep.slice(0, 30).join("\n")}`,
    );
  }
  return truncate(`# Definition sites for '${sym}'\n\n${parts.join("\n\n")}`);
}

/** find_references — every non-definition line mentioning the symbol. */
export async function findReferences(args: {
  repo: string;
  symbol: string;
  max_matches?: number;
}) {
  const { dir } = await ensureRepo(args.repo);
  const sym = args.symbol.trim();
  if (!/^[A-Za-z_][\w$.]*$/.test(sym)) {
    throw new Error(`symbol contains disallowed chars: ${sym}`);
  }
  const max = Math.min(Math.max(args.max_matches ?? 300, 1), 1500);
  const pattern = String.raw`\b${escapeRe(sym)}\b`;
  const found = await gitGrep(["-C", dir, "grep", "-n", "-E", "-I", "--no-color", "-e", pattern], 40 * 1024 * 1024);
  const all = found.lines;
  if (all.length === 0) return `# 0 references to '${sym}'`;
  const hits = all.slice(0, max);
  const byFile = new Map<string, number>();
  for (const h of all) {
    const file = h.split(":", 1)[0];
    byFile.set(file, (byFile.get(file) ?? 0) + 1);
  }
  const summary = [...byFile.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([f, n]) => `  ${n.toString().padStart(4, " ")}  ${f}`)
    .join("\n");
  const more = found.more ? "more than " : "";
  return truncate(
    `# ${more}${all.length} reference(s) to '${sym}' across ${more}${byFile.size} file(s)\n\n` +
      `## Top files by reference count:\n${summary}\n\n` +
      `## Hits (first ${hits.length}):\n${hits.join("\n")}`,
  );
}

/** repo_info — metadata + a shallow file-tree peek. */
export async function repoInfo(args: { repo: string }) {
  const { ref, dir } = await ensureRepo(args.repo);
  const { stdout: headSha } = await execFileAsync(
    "git",
    ["-C", dir, "rev-parse", "HEAD"],
    { timeout: 30_000, windowsHide: true, maxBuffer: 1 * 1024 * 1024 },
  );
  const { stdout: headMsg } = await execFileAsync(
    "git",
    ["-C", dir, "log", "-1", "--pretty=%s"],
    { timeout: 30_000, windowsHide: true, maxBuffer: 1 * 1024 * 1024 },
  );
  const { stdout: topFiles } = await execFileAsync("git", ["-C", dir, "ls-files"], {
    timeout: 30_000, windowsHide: true, maxBuffer: 20 * 1024 * 1024,
  });
  const files = topFiles.split("\n").filter(Boolean);
  const topLevel = new Set<string>();
  for (const f of files) topLevel.add(f.split("/")[0]);
  return (
    `# ${ref.full}\n` +
    `HEAD: ${headSha.trim()}  (${headMsg.trim()})\n` +
    `Files: ${files.length}\n` +
    `Top-level entries: ${[...topLevel].sort().join(", ")}`
  );
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
