// Issue scanner — lists open issues for a repo via gh CLI and scores each
// with deterministic heuristics (labels + title/body signal). No LLM here:
// classification is ~instant, costs nothing, and is "good enough" for picking.

import { githubApi, githubGraphql } from "./github-api";
import { sanitizeGitHubName } from "./sanitize";
import { classifyScope, type ScopeInfo } from "./scope";

// ── Stale-open detection ────────────────────────────────────────────────
// An issue can be OPEN on GitHub yet already fixed — a maintainer or the
// reporter dropped a "resolved in PR #123" line in the body and nobody
// closed the ticket. Running the pipeline on one of these burns tokens
// to regenerate work that's already merged. We scan the title/body/labels
// for the common "already handled" signals and force solvable=false.
//
// Body-only (not comments): fetching comment content per issue would 50x
// the API calls on a scan. The strongest signals show up in the OP's body
// or in the title prefix anyway; the rest is a v2.6 follow-up.
//
// Patterns are deliberately conservative — a "fixed" mention with a
// nearby negation ("not yet fixed", "still not resolved") is ignored.

// Each pattern returns the matched fragment via m[0]; the caller phrases
// the surrounding "body says …" / "comment says …" wrapper.
const RESOLVED_PATTERNS: RegExp[] = [
  // "Fixed in PR #123", "Resolved by #456", "Merged in #789"
  // A bare number is not a reference: "solved with 2 changes", "addressed in 2024".
  /\b(fixed|resolved|solved|addressed|merged|landed|shipped)\s+(?:in|by|via|with|through|as\s+of)\s+(?:(?:pr|pull\s*request|commit)\s*#?|#)(\d+)\b/i,
  // "#1294 was merged and covers both" (more-itertools #1268, open after its fix merged)
  /(?:\b(?:pr|pull\s*request)\s*)?#(\d+)\s+(?:was|has\s+been|got)\s+merged\b/i,
  // "#123 fixes this" / "PR #456 resolves it"
  /\b(?:pr|pull\s*request|commit)?\s*#(\d+)\s+(fixes|resolves|closes|addresses|solves)\s+(?:this|it|the\s+issue)\b/i,
  // "this was/is already fixed/resolved/merged/shipped"
  // …but not "once/until/when this is fixed", which is a wish, not a status.
  // …nor "the conversation where this is already addressed" (pre-commit #1119: discussed, not fixed).
  /(?<!\b(?:once|until|till|when|after|if|unless|before|where)\s+)\bthis\s+(?:is|was|has\s+been)\s+(?:already\s+)?(fixed|resolved|solved|addressed|merged|shipped|released)\b/i,
  // "this is fixed on main", "looks fixed in master" (cheerio #5368, marked #4229: open, fixed on the default branch)
  /\b(?:is|looks|seems|appears)\s+(?:to\s+be\s+)?(?:already\s+)?fixed\s+(?:on|in)\s+(?:`(?:main|master|trunk)`|(?:main|master|trunk|the\s+(?:main|default)\s+branch)\b)/i,
  // "duplicate of #123" / "dup of #456"
  /\b(?:duplicate|dup)\s+of\s+#?(\d+)/i,
  // "closing as fixed/resolved/duplicate/obsolete"
  /\b(?:closing|mark(?:ing)?)\s+(?:as|this\s+as)\s+(fixed|resolved|duplicate|obsolete|stale)\b/i,
  // "already merged/released/shipped in <version>"
  /\balready\s+(merged|released|shipped|landed|fixed)\s+in\s+(?:v?\d+\.\d+|master|main|trunk|the\s+\w+\s+release)/i,
  // setuptools #5235: "jaraco.context is vendored at version 6.1.0, so I don't think anything needs to be done here".
  /\b(?:(?:don'?t|do\s+not)\s+think\s+(?:that\s+)?anything|nothing)\s+(?:needs|has)\s+to\s+be\s+(?:done|changed)\b/i,
  // Status prefix on the title: [RESOLVED] foo, (FIXED) bar
  /^\s*[\[\(]\s*(RESOLVED|FIXED|DUPLICATE|CLOSED|DONE|OBSOLETE|STALE)\s*[\]\)]/i,
];

const RESOLVED_LABELS = [
  // Not "stale": a stale bot's label means quiet, not fixed (django-rest-framework #8889).
  "fixed", "resolved", "duplicate", "obsolete", "done", "wontfix",
  "fixed-in-main", "fixed-in-master", "resolved-in-main", "closed-fixed",
  // commander.js #2603: fixed, waiting for the next release.
  "pending release", "pending-release", "awaiting release", "awaiting-release",
];

/** Labels that say an issue isn't ready for anyone to fix yet, with the reason a newcomer
 *  sees. Projects spell these many ways (pandas "Needs Triage", VS Code "triage-needed",
 *  React "Status: Unconfirmed", clap "S-triage" and "S-waiting-on-design", uvicorn "need confirmation", Express "require-triage" and "awaiting more info"); labels arrive lowercased. "triaged", "needs tests" and
 *  "needs backport" mean the opposite or are about PRs, so they don't match. */
const NOT_READY_LABELS: Array<[RegExp, string]> = [
  [/\b((needs?|requires?)[\s_-]*triage|triage[\s_-]*needed|untriaged|unconfirmed|pending(?![\s_-]*release)|needs[\s_-]*investigation|(needs?|awaiting|requires?)[\s_-]*confirmation)\b|^(s-|status[\s/:_-]*)?triage$|^investigate$|^triage[\s:/_-]+(bug|feature|issue|request)s?$/, "Maintainers haven't confirmed this yet (it's waiting for triage). Pick it once they do."],
  [/\b(needs?[\s_-]*(more[\s_-]*)?info(rmation)?|info[\s_-]*needed|repro(duction)?[\s_-]*steps[\s_-]*needed|needs?[\s_-]*(repro(duction)?|mre|mcve|reprex)|add a complete reproduction|simplify reproduction|not[\s_-]*reproducible|awaiting[\s_-]*(author[\s_-]*response|(more[\s_-]*)?info(rmation)?)|(waiting|awaiting)[\s_-]*(for|on)[\s_-]*(feedback|info(rmation)?|response|reporter|author|op))\b/, "Waiting on more information from whoever reported it."],
  [/\b(needs?[\s_-]*(discussion|decision|design|thought)|under[\s_-]*discussion|discussion|waiting[\s_-]*on[\s_-]*(design|decision))\b|^discuss$|^((type|kind)[\s:/_-]*)?proposal$|^(status[\s:/_-]*)?evaluating$|^((feature|enhancement)[\s:/_-]*)?proposed$|\bfeedback[\s_-]*(welcome|wanted|requested)\b|^rfc$|\brequest[\s_-]*for[\s_-]*comments?\b/, "Still being discussed: the fix isn't agreed yet."],
  // jsonschema: "Needs Test Upstream" (the JSON Schema test suite gets the case first).
  [/\bblocked\b|\b(needs?|requires?|(waiting|blocked)[\s_-]*(on|for))[\s_-]*(\w+[\s_-]+)?upstream\b/, "Blocked on other work."],
  [/\b(wontfix|won't fix|duplicate|invalid|spam|not[\s_-]*a[\s_-]*bug|wrong[\s_-]*project|needs[\s_-]*(standard|pep))\b/, "Labeled as non-actionable."],
  [/\btracking[\s_-]*issue\b|^tracker$/, "A tracking issue: the work is split into other issues."],
  // bottle: "F.A.Q.".
  [/^((type|kind|issue)[\s/:_-]*)?(question|support|troubleshooting|faq|f\.a\.q\.?)$/, "Labeled a question: there may be nothing to fix."],
  // sqlalchemy: "NO pull requests please".
  [/\bno[\s_-]*(pull[\s_-]*requests?|prs?)\b|\bnot[\s_-]*accepting[\s_-]*(pull[\s_-]*requests?|prs?|contributions)\b/, "Labeled as not taking pull requests: the maintainers will do this one."],
];

/** Why an issue's labels say it isn't ready, or null. Exported for tests. */
export function notReadyLabel(labels: string[]): string | null {
  for (const [re, reason] of NOT_READY_LABELS) if (labels.some((l) => re.test(l))) return reason;
  return null;
}

/** Fewest stars a repository needs before its issues are suggested to a
 *  beginner. Below it, GitHub's "good first issue" feed is mostly personal,
 *  class and template repositories, where a first PR teaches little. */
export const SUGGESTED_MIN_STARS = 100;

/** Star counts for owner/name repositories in one GraphQL query; archived
 *  and missing repositories map to null. Issue search can't filter by stars. */
export async function repoStars(repos: string[], token: string, signal?: AbortSignal): Promise<Map<string, number | null>> {
  // 60 aliases a query; more repositories take more queries, not a cut-off
  // that read the 61st on as "too few stars".
  const unique = [...new Set(repos)];
  const chunks = Array.from({ length: Math.ceil(unique.length / 60) }, (_, i) => unique.slice(i * 60, i * 60 + 60));
  return new Map((await Promise.all(chunks.map((chunk) => starsOf(chunk, token, signal)))).flatMap((m) => [...m]));
}

async function starsOf(list: string[], token: string, signal?: AbortSignal): Promise<Map<string, number | null>> {
  const variables: Record<string, string> = {};
  const fields = list.map((full, i) => {
    const [owner, name] = full.split("/");
    variables[`o${i}`] = owner;
    variables[`n${i}`] = name;
    return `r${i}: repository(owner: $o${i}, name: $n${i}) { stargazerCount isArchived }`;
  });
  const query = `query(${list.map((_, i) => `$o${i}: String!, $n${i}: String!`).join(", ")}) { ${fields.join(" ")} }`;
  // Not githubGraphql: one deleted repository errors its own alias, and the rest still count.
  const result = await githubApi<{ data?: Record<string, { stargazerCount: number; isArchived: boolean } | null> }>("/graphql", token, { query, variables }, signal);
  if (!result.data) throw new Error("GitHub did not return repository details.");
  const data = result.data;
  return new Map(list.map((full, i) => {
    const repo = data[`r${i}`];
    return [full, repo && !repo.isArchived ? repo.stargazerCount : null] as const;
  }));
}

/** The issues from established repositories (at least `min` stars), with
 *  their star counts filled in. Exported for tests. */
export function fromEstablishedRepos<T extends { repo: string; stars: number }>(issues: T[], stars: Map<string, number | null>, min = SUGGESTED_MIN_STARS): T[] {
  return issues.flatMap((issue) => {
    const count = stars.get(issue.repo);
    return typeof count === "number" && count >= min ? [{ ...issue, stars: count }] : [];
  });
}

// If a hit is within ~40 chars of a negation, drop it. Prevents "not yet
// fixed" or "still not resolved" from reading as resolved.
// Negations that should cancel a nearby "fixed/resolved/duplicate" hit.
// Cases learned from testing:
//   "not a duplicate of #99"          — "not a duplicate"
//   "still not fixed in main"         — "still not fixed"
//   "was fixed in 2020 but broke…"    — "but broke", "regression"
//   "the fix was reverted"            — "reverted"
const NEGATION_RE = new RegExp(
  "\\b(" +
    "not\\s+(a\\s+)?(yet\\s+)?(fixed|resolved|solved|closed|merged|addressed|duplicate|dup)" +
    "|still\\s+(not\\s+)?(broken|unresolved|open|not\\s+working|happening|reproducible)" +
    "|(?:doesn'?t|didn'?t)\\s+(fix|resolve|close)" +
    "|hasn'?t\\s+been\\s+(fixed|resolved)" +
    "|but\\s+(?:it\\s+)?(?:broke|broken|regress(?:ed|ion)?|reopen(?:ed)?|came\\s+back|was\\s+reopened)" +
    "|reverted" +
    "|regression" +
    // mkdocs #4050: "This is already fixed in a fork" (another project's fix, not this one's).
    "|in\\s+(?:a|my|our|the|their|this|that)\\s+fork" +
  ")\\b",
  "i",
);

function hasNearbyNegation(text: string, hitIndex: number, hitLen: number): boolean {
  const start = Math.max(0, hitIndex - 40);
  const end = Math.min(text.length, hitIndex + hitLen + 40);
  return NEGATION_RE.test(text.slice(start, end));
}

type ResolvedHint = { reason: string };

/** What may come before "fixed by #N" when it states this issue's status: a sentence or list-item start, or a
 *  verb or adverb ("Fixed by #1", "this was fixed in #2", "should be resolved by #3"). After a noun it names
 *  another fix (clap #6365: "the trailing-space behavior fixed by #6203"). */
const STATUS_LEAD = /(?:^|[.!?:;()>*\n-]\s*|\b(?:is|was|were|are|be|been|being|got|get|gets|has|have|had|already|now|probably|likely|apparently|presumably|hopefully|partially|partly|also|just|finally|and)\s+)$/i;
/** "merged in #N" is this issue's status only when its subject is this issue or its fix ("Merged in #12", "this has
 *  been merged in #12"); axum #3904: "The `InnerPath` extractor was merged in PR #3856" says where a feature came from. */
const MERGE_LEAD = /(?:^|[.!?:;()>*\n-]\s*|\b(?:this|it|that|fix)\s+(?:\w+\s+){0,2})$/i;

function scanForResolved(raw: string, self?: number): string | null {
  // Curly apostrophes ("isn’t fixed", "it’s fixed") read as straight ones, for the patterns and the negation check.
  const corpus = raw.replace(/[’‘]/g, "'");
  // The issue naming itself isn't another fix (flake8 #234: "your issue will be closed as a duplicate of #234").
  const own = self ? new RegExp(String.raw`#${self}\b`) : null;
  for (const re of RESOLVED_PATTERNS) {
    for (const m of corpus.matchAll(new RegExp(re.source, `${re.flags}g`))) {
      if (hasNearbyNegation(corpus, m.index, m[0].length)) continue;
      if (own?.test(m[0])) continue;
      const lead = corpus.slice(Math.max(0, m.index - 40), m.index);
      if (re === RESOLVED_PATTERNS[0] && !STATUS_LEAD.test(lead)) continue;
      if (re === RESOLVED_PATTERNS[0] && /^(merged|landed|shipped)$/i.test(m[1]) && !MERGE_LEAD.test(lead)) continue;
      return m[0].trim();
    }
  }
  return null;
}

/** Why an issue looks already resolved (a label, its text or a comment), or null. Exported for find_issues. */
export function detectResolved(
  title: string,
  body: string,
  labels: string[],
  comments: GhComment[] = [],
  /** The issue's own number: "duplicate of #<it>" says nothing. */
  self?: number,
): ResolvedHint | null {
  // Label-based signal is the most trustworthy: maintainers typically add
  // `fixed-in-main` / `resolved` deliberately.
  const labelHit = labels.find((l) => RESOLVED_LABELS.includes(l.toLowerCase()));
  if (labelHit) return { reason: `label "${labelHit}" suggests resolved` };

  // Title + body.
  const bodyHit = scanForResolved(`${title}\n${body}`, self);
  if (bodyHit) return { reason: `body says "${bodyHit}"` };

  // Then each comment, oldest → newest. Any match is enough — a single
  // credible "fixed in #N" is the whole point of adding this pass.
  // Maintainer comments (OWNER/MEMBER/COLLABORATOR) get called out in
  // the reason so the user sees the signal's authority.
  for (const c of comments) {
    if (!c.body) continue;
    const hit = scanForResolved(c.body, self);
    if (!hit) continue;
    const who = c.author?.login ? `@${c.author.login}` : "someone";
    const assoc = c.authorAssociation ?? "";
    const authority =
      assoc === "OWNER" || assoc === "MEMBER" || assoc === "COLLABORATOR"
        ? " (maintainer)"
        : "";
    return { reason: `comment by ${who}${authority} says "${hit}"` };
  }

  return null;
}


export type IssueCategory =
  | "bug"
  | "feature"
  | "docs"
  | "refactor"
  | "test"
  | "performance"
  | "security"
  | "question"
  | "other";

export type Severity = "low" | "medium" | "high" | "critical";

export type ScannedIssue = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: string;
  author: string;
  url: string;
  created_at: string;
  updated_at: string;
  comments: number;
  category: IssueCategory;
  severity: Severity;
  complexity: number; // 1 (trivial) – 5 (hard)
  est_minutes: number;
  solvable: boolean;
  reason: string;
  scope: ScopeInfo;
  /** Open pull requests (anyone's) cross-referencing this issue. Undefined
   *  when unknown (anonymous scans read REST without timelines). */
  open_prs?: number;
};

type GhComment = {
  body: string;
  author: { login: string } | null;
  authorAssociation?: string;  // OWNER | MEMBER | COLLABORATOR | CONTRIBUTOR | NONE
  createdAt: string;
};

type GhIssue = {
  number: number;
  title: string;
  body: string;
  labels: Array<{ name: string }>;
  state: string;
  author: { login: string } | null;
  url: string;
  createdAt: string;
  updatedAt: string;
  assignees: Array<{ login: string }>;
  // gh --json comments returns full bodies inline; we use them for
  // stale-open detection so the scanner skips issues resolved in a comment.
  comments: GhComment[];
  commentCount?: number;
  openPrs?: number;
};

export async function listIssues(
  owner: string,
  repo: string,
  limit = 50,
  extraLabels: string[] = [],
  /** The requesting user's GitHub token. Optional: these are public reads,
   *  so an absent token means a lower rate limit, not a failure. What it
   *  must never do is fall through to the host's own gh credential. */
  token?: string | null,
  signal?: AbortSignal,
): Promise<ScannedIssue[]> {
  // Recent batch: most recently created N issues regardless of label.
  // Label-filtered batches: ensures beginner-friendly issues show up even
  // on active repos where they're old (maintainers keep them open for
  // newcomers, so they're rarely in the recent N).
  const calls: Array<() => Promise<GhIssue[]>> = [
    () => runListIssues(owner, repo, limit, [], token, signal),
    ...extraLabels.map((label) => () => runListIssues(owner, repo, Math.min(limit, 20), [label], token, signal)),
  ];
  const batches: GhIssue[][] = new Array(calls.length);
  let next = 0;
  let failure: unknown;
  async function worker() {
    while (next < calls.length && failure === undefined) {
      const index = next++;
      try {
        batches[index] = await calls[index]();
      } catch (error) {
        failure = error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, calls.length) }, worker));
  if (failure !== undefined) throw failure;

  // Dedupe by issue number — first occurrence wins
  const seen = new Set<number>();
  const merged: GhIssue[] = [];
  for (const batch of batches) {
    for (const issue of batch) {
      if (seen.has(issue.number)) continue;
      seen.add(issue.number);
      merged.push(issue);
    }
  }
  return merged.map(scoreIssue);
}

async function runListIssues(
  owner: string,
  repo: string,
  limit: number,
  labels: string[],
  token?: string | null,
  signal?: AbortSignal,
): Promise<GhIssue[]> {
  if (!sanitizeGitHubName(owner) || !sanitizeGitHubName(repo)) throw new Error("Invalid GitHub repository");
  const first = Math.min(100, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 50));
  if (token) {
    type IssueNode = Omit<GhIssue, "labels" | "assignees" | "comments"> & {
      labels: { nodes: GhIssue["labels"] };
      assignees: { nodes: GhIssue["assignees"] };
      comments: { nodes: GhComment[]; totalCount: number };
      timelineItems?: { nodes: Array<{ source?: { number?: number; state?: string } | null }> };
    };
    const data = await githubGraphql<{ repository: { issues: { nodes: IssueNode[] } } | null }>(`
      query Issues($owner: String!, $repo: String!, $first: Int!, $labels: [String!]) {
        repository(owner: $owner, name: $repo) {
          issues(first: $first, states: OPEN, labels: $labels, orderBy: {field: CREATED_AT, direction: DESC}) {
            nodes {
              number title body state url createdAt updatedAt author { login }
              labels(first: 100) { nodes { name } }
              assignees(first: 100) { nodes { login } }
              comments(last: 20) { totalCount nodes { body author { login } authorAssociation createdAt } }
              timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 30) { nodes { ... on CrossReferencedEvent { source { ... on PullRequest { number state } } } } }
            }
          }
        }
      }`, { owner, repo, first, labels: labels.length ? labels : null }, token, signal);
    if (!data.repository) throw new Error("GitHub repository was not found or is not accessible.");
    return data.repository.issues.nodes.map((issue) => ({ ...issue,
      labels: issue.labels.nodes, assignees: issue.assignees.nodes,
      comments: issue.comments.nodes, commentCount: issue.comments.totalCount,
      // Same rule as lib/contrib-guard.ts: open PRs cross-referencing the issue.
      openPrs: new Set((issue.timelineItems?.nodes ?? []).filter((n) => n.source?.state === "OPEN" && n.source.number).map((n) => n.source!.number)).size,
    }));
  }
  // Anonymous public reads use REST; comment bodies require an authenticated scan.
  type RestIssue = { number: number; title: string; body: string | null; state: string;
    labels: Array<string | { name: string }>; user: { login: string } | null;
    html_url: string; created_at: string; updated_at: string; comments: number;
    assignees: Array<{ login: string }>; pull_request?: unknown };
  // /issues also returns PRs, so take a full page and trim after filtering.
  // ponytail: one page; a PR-heavy repo can still yield fewer than `first`.
  const params = new URLSearchParams({ state: "open", sort: "created", direction: "desc", per_page: "100" });
  if (labels.length) params.set("labels", labels.join(","));
  const issues = await githubApi<RestIssue[]>(`/repos/${owner}/${repo}/issues?${params}`, token, undefined, signal);
  return issues.filter((issue) => !issue.pull_request).slice(0, first).map((issue) => ({
    number: issue.number, title: issue.title, body: issue.body ?? "", state: issue.state,
    labels: issue.labels.map((label) => typeof label === "string" ? { name: label } : label),
    author: issue.user, url: issue.html_url, createdAt: issue.created_at, updatedAt: issue.updated_at,
    assignees: issue.assignees, comments: [], commentCount: issue.comments,
  }));
}

function scoreIssue(i: GhIssue): ScannedIssue {
  const labels = (i.labels ?? []).map((l) => l.name.toLowerCase());
  const title = (i.title ?? "").toLowerCase();
  const body = (i.body ?? "").toLowerCase();
  const all = `${title}\n${body}`;
  const commentList = Array.isArray(i.comments) ? i.comments : [];
  const comments = i.commentCount ?? commentList.length;

  // ── Category ────────────────────────────────────────
  const category: IssueCategory = (() => {
    if (labels.some((l) => /security|cve|vuln/.test(l))) return "security";
    if (labels.some((l) => /\b(bugs?|crash|regression|defect)\b/.test(l))) return "bug";
    if (labels.some((l) => /\b(docs?|documentation)\b/.test(l))) return "docs";
    if (labels.some((l) => /performance|perf|slow/.test(l))) return "performance";
    if (labels.some((l) => /test/.test(l))) return "test";
    if (labels.some((l) => /refactor|cleanup/.test(l))) return "refactor";
    if (labels.some((l) => /feature|enhancement/.test(l))) return "feature";
    if (labels.some((l) => /question|discuss/.test(l))) return "question";
    // Title fallbacks
    if (/\b(crash|error|broken|fails?|bug|regression)\b/.test(title)) return "bug";
    if (/\b(add|support|implement|introduce|create|generate|define|provide|build|produce)\b/.test(title)) return "feature";
    if (/\b(docs?|readme|documentation)\b/.test(title)) return "docs";
    if (/\b(test|tests|coverage)\b/.test(title)) return "test";
    if (/\b(refactor|simplify|cleanup)\b/.test(title)) return "refactor";
    return "other";
  })();

  // ── Severity ────────────────────────────────────────
  const severity: Severity = (() => {
    if (labels.some((l) => /\b(critical|p0)\b/.test(l))) return "critical";
    if (category === "security") return "high";
    if (labels.some((l) => /\b(high|p1)\b/.test(l))) return "high";
    if (labels.some((l) => /\b(low|trivial|nice|minor)\b/.test(l))) return "low";
    if (/\b(crash|data loss|corruption|panic|segfault)\b/.test(all)) return "high";
    if (/\b(typo|minor|cosmetic)\b/.test(all)) return "low";
    return "medium";
  })();

  // ── Complexity 1–5 ──────────────────────────────────
  const bodyChars = (i.body ?? "").length;
  const refFiles = (i.body?.match(/`[^`\n]{3,}\.(py|ts|tsx|js|rs|go|java|c|cpp|h|md|yaml)`/g) ?? []).length;
  const snippets = (i.body?.match(/```[\s\S]*?```/g) ?? []).length;
  let complexity = 1;
  if (bodyChars > 400) complexity++;
  if (bodyChars > 1500) complexity++;
  if (refFiles > 2 || snippets > 1) complexity++;
  if (category === "refactor" || category === "performance") complexity++;
  if (comments > 5) complexity++; // lots of discussion = contested scope
  complexity = Math.min(5, Math.max(1, complexity));

  // ── Time estimate (very rough) ──────────────────────
  const est_minutes = { 1: 8, 2: 20, 3: 45, 4: 90, 5: 180 }[complexity] ?? 30;

  // ── Solvable? ───────────────────────────────────────
  let solvable = true;
  let reason = "";
  // Stale-open detection runs first: an issue already fixed in a PR must
  // never dispatch the pipeline, regardless of other signals. Checks the
  // title + body + labels, then every comment body (gh --json comments
  // returns full content inline, so this is free — no extra API calls).
  const resolvedHint = detectResolved(i.title ?? "", i.body ?? "", labels, commentList, i.number);
  // Assignee check: if someone's actively claimed this issue on GitHub,
  // opening a parallel PR wastes their work and ours. Bots that self-assign
  // (dependabot, github-actions[bot], etc.) count — they're definitionally
  // the owner of that issue's resolution.
  const assigneeLogins = (i.assignees ?? []).map((a) => a.login).filter(Boolean);
  if (resolvedHint) {
    solvable = false;
    reason = `Appears already resolved (${resolvedHint.reason}). Skip — the ticket is stale-open.`;
  } else if (i.openPrs) {
    solvable = false;
    reason = `${i.openPrs} open PR${i.openPrs === 1 ? " already targets" : "s already target"} this issue. Review or help with ${i.openPrs === 1 ? "it" : "those"} instead.`;
  } else if (assigneeLogins.length > 0) {
    const who =
      assigneeLogins.length === 1
        ? `@${assigneeLogins[0]}`
        : `${assigneeLogins.slice(0, 2).map((l) => `@${l}`).join(", ")}${
            assigneeLogins.length > 2 ? ` +${assigneeLogins.length - 2}` : ""
          }`;
    solvable = false;
    reason = `Already assigned to ${who} — someone's on it. Skip.`;
  } else if (category === "question") {
    solvable = false;
    reason = "Question, not an actionable issue.";
  } else if (/\b(cannot reproduce|not reproducible|nonetype error)\b/.test(all) && bodyChars < 300) {
    solvable = false;
    reason = "Not enough repro detail for automated fix.";
  } else if (notReadyLabel(labels)) {
    solvable = false;
    reason = notReadyLabel(labels)!;
  } else if (category === "other" && bodyChars < 80) {
    solvable = false;
    reason = "Unclear scope — issue body too sparse.";
  } else {
    reason = "Has enough signal for an automated fix attempt.";
  }

  const scope = classifyScope(i.title ?? "", i.body ?? "");

  return {
    number: i.number,
    title: i.title,
    body: i.body ?? "",
    labels: labels,
    state: i.state,
    author: i.author?.login ?? "unknown",
    url: i.url,
    created_at: i.createdAt,
    updated_at: i.updatedAt,
    comments,
    category,
    severity,
    complexity,
    est_minutes,
    solvable,
    reason,
    scope,
    ...(i.openPrs !== undefined ? { open_prs: i.openPrs } : {}),
  };
}
