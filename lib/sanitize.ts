// Input hygiene for untrusted values: strip control characters, cap lengths,
// and reduce repo ids, file paths, branch names and PR numbers to safe shapes
// (or reject them).
//
// This is NOT a prompt-injection defense, and no string filter can be one.
// Injection is contained by design elsewhere:
//  - lib/claude-tools.ts: Claude runs with --tools "" (no built-ins),
//    --strict-mcp-config and an --allowed-tools list of our repo-scoped MCP
//    tools: read-only, plus write/run tools only when an exec box exists,
//    acting inside that credential-free box, never on the host.
//  - lib/sandbox-egress.ts: worker VMs can reach only an allowlist of hosts,
//    so a hijacked run can't send keys or tokens anywhere else.
//  - lib/verify.ts: the host re-runs the declared tests itself; the PR's
//    "Tests run" comes from that, never from the model's account.

/**
 * Clean text that will be interpolated into an LLM prompt: normalize newlines,
 * strip control characters (except newline and tab), collapse long blank runs,
 * cap the length. It does not detect or remove injected instructions.
 */
export function sanitizeForPrompt(input: string, maxLength = 5000): string {
  const cleaned = input
    // CRLF and lone CR become newlines, so the collapse below sees them
    .replace(/\r\n?/g, "\n")
    // Strip null bytes and other control chars (except newline/tab)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    // Collapse excessive whitespace
    .replace(/\n{4,}/g, "\n\n\n");
  // Cap length — 5000 chars of user input by default; a diff may need more
  return capCodePoints(cleaned, maxLength);
}

/**
 * Sanitize a GitHub repo identifier (owner/name).
 * Only allows alphanumeric, hyphens, underscores, dots, and the slash separator.
 */
export function sanitizeRepoId(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const match = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/?$/i.exec(input.trim());
  if (!match || !validGitHubOwner(match[1])) return null;
  const name = sanitizeGitHubName(match[2]);
  return name ? match[1] + "/" + name : null;
}

/** GitHub user and organization logins: letters, digits and hyphens (underscores
 *  for managed users), not starting with a hyphen, at most 39 characters. No dots,
 *  so a pasted `gitlab.com/x` or `github.com/x` is never read as an owner. */
export function validGitHubOwner(owner: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/.test(owner);
}

/**
 * Sanitize a file path from user input. Returns a repo-relative path, or
 * null when the input can't be reduced to one.
 *
 * The previous version did a single pass of `.replace(/\.\.\//g, "")`, which
 * is the classic strip-once bug: `....//` has its inner `../` removed and
 * comes out as `../`. It also left absolute paths (`/etc/passwd`,
 * `C:\Windows\…`) completely untouched, because it only ever looked for
 * traversal segments.
 *
 * This version normalizes first, then rejects anything that still escapes:
 * no leading separator, no drive letter, no `..` segment survives.
 */
export function sanitizeFilePath(input: string): string | null {
  const cleaned = input.replace(/[<>"|?*\x00-\x1F]/g, "").trim().slice(0, 500);
  if (!cleaned) return null;

  // Windows drive-relative (C:foo) and drive-absolute (C:\foo, C:/foo) both
  // escape a directory-relative read, and a UNC path (\\host\share) leaves
  // the machine entirely. Reject on the drive letter alone, not on the
  // separator after it.
  if (/^[A-Za-z]:/.test(cleaned) || /^[\\/]{2}/.test(cleaned)) return null;

  const parts = cleaned.replace(/\\/g, "/").split("/");
  // A leading empty part means the path started with "/" — absolute.
  if (parts[0] === "") return null;

  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    // Reject rather than pop: silently resolving `a/../../b` to `b` turns a
    // traversal attempt into a successful lookup of a different file.
    //
    // Any all-dots segment is rejected, not just "..". Win32 strips trailing
    // dots from a path component, so "...." can collapse to ".." on the way
    // to the filesystem — a segment that looks inert here and traverses
    // there. No legitimate path needs one.
    if (/^\.+$/.test(part)) return null;
    out.push(part);
  }
  return out.length > 0 ? out.join("/") : null;
}

/**
 * Sanitize a GitHub owner or repository name (one path segment).
 * GitHub allows alphanumerics, hyphen, underscore and dot; nothing else can
 * appear in a valid login or repo name, and anything else risks changing the
 * shape of an API URL built from it.
 */
export function sanitizeGitHubName(input: string): string | null {
  const trimmed = input.trim().replace(/\.git$/i, "");
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(trimmed)) return null;
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return null;
  return trimmed;
}

/**
 * Sanitize a commit message.
 */
export function sanitizeCommitMessage(input: string): string {
  return input
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/\n/g, " ")
    .slice(0, 200)
    .trim() || "address review feedback";
}

/** Keep one untrusted value from forging additional structured log lines. */
export function sanitizeLogValue(input: unknown, maxLength = 500): string {
  // Also C1 controls, Unicode line/paragraph separators (line breaks to JS
  // regexes) and bidi overrides (which reorder how a log line reads).
  const flat = String(input ?? "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return capCodePoints(flat, maxLength).trim();
}

/** The first `max` characters of `s` without cutting an emoji or other surrogate pair in half. */
function capCodePoints(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * Sanitize a PR number.
 */
export function sanitizePrNumber(input: string | number): number | null {
  if (typeof input === "string" && !/^[1-9]\d*$/.test(input)) return null;
  const n = typeof input === "string" ? Number(input) : input;
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return n;
}

/**
 * Sanitize a branch name.
 */
export function sanitizeBranchName(input: string): string | null {
  const trimmed = input.trim();
  // Git branch names: no spaces, no .., no special control chars
  if (/[\s~^:?*\[\]\\\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes("..")) return null;
  if (trimmed.length === 0 || trimmed.length > 200 || trimmed.startsWith("-") || trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.endsWith(".") || trimmed.includes("//") || trimmed.includes("@{") || trimmed === "@" || trimmed.split("/").some(part => part.startsWith(".") || part.endsWith(".lock"))) return null;
  return trimmed;
}
