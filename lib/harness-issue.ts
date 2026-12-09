// An issue and its discussion for the harness's read_issue tool, read with
// the site's own token: a student without gh still gets it, and a class
// behind one IP never meets GitHub's anonymous limit.

import { gh } from "./gh";
import { splitRepo } from "./ai-policy";
import { detectResolved, notReadyLabel } from "./issues";
import { isBotAuthor } from "./maintainer-prefs";

export const ISSUE_TEXT_MAX = 8_000;
export const COMMENT_TEXT_MAX = 1_200;
export const COMMENTS_MAX = 20;

/** `maintainer`: GitHub's OWNER/MEMBER/COLLABORATOR, or someone who merged one of the repository's recent PRs
 *  (a maintainer whose org membership is private shows as CONTRIBUTOR: pypa/packaging's henryiii). */
export type IssueComment = { author: string; association: string; maintainer: boolean; at: string; body: string };
export type OpenPull = { number: number; title: string; author: string; url: string };
export type IssueThread = {
  repo: string; number: number; title: string; state: string; url: string; body: string; comments: IssueComment[]; more_comments: number;
  /** Open PRs in this repository that reference the issue (someone may already be fixing it); null when the search failed. */
  open_prs: OpenPull[] | null;
  /** The repository's other open PRs, newest first (OTHER_PRS_MAX): one can fix the same thing without naming the
   *  issue (tempfile #446 fixes #444, opened before it). null when they couldn't be listed. */
  other_prs: OpenPull[] | null;
};

export const OTHER_PRS_MAX = 30;

/** The site can't read it: no token here, no such issue, or a pull request. */
export class IssueThreadError extends Error {
  constructor(readonly status: 404 | 422 | 503, message: string) { super(message); }
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}… [cut]` : text);

/** The issue and its newest comments (oldest first), clipped. Validates before calling GitHub. */
export async function readIssueThread(repoInput: string, numberInput: unknown, token = process.env.OPENSRCER_INGEST_GITHUB_TOKEN, fetchImpl?: typeof fetch): Promise<IssueThread> {
  let owner: string, name: string;
  try { [owner, name] = splitRepo(repoInput); } catch { throw new IssueThreadError(422, "repo must be owner/name."); }
  const number = Number(numberInput);
  if (!Number.isSafeInteger(number) || number < 1) throw new IssueThreadError(422, "issue must be the issue's number.");
  if (!token) throw new IssueThreadError(503, "opensrcer can't read GitHub issues itself here. Sign in with gh (gh auth login) and read it with gh issue view.");
  const client = gh(token, fetchImpl ? { fetch: fetchImpl } : {});
  let issue: { title?: string | null; body?: string | null; state?: string; html_url?: string; comments?: number; pull_request?: unknown };
  try {
    issue = (await client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", { owner, repo: name, issue_number: number })).data;
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 404 || status === 410) throw new IssueThreadError(404, `${owner}/${name} has no issue #${number}.`);
    throw error;
  }
  if (issue.pull_request) throw new IssueThreadError(422, `#${number} is a pull request, not an issue.`);
  // A moved repository answers at its old name, but search doesn't (encode/starlette, now Kludex/starlette:
  // "cannot be searched"), and its PRs link the new one: go on under the name GitHub gives the issue.
  const moved = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/\d+$/.exec(issue.html_url ?? "");
  if (moved) [owner, name] = [moved[1], moved[2]];
  const total = issue.comments ?? 0;
  // The newest COMMENTS_MAX: where an issue stands is in its latest replies. The last page
  // is short unless total divides evenly (21 comments: 1 on page 2), so the page before tops it up.
  const last = Math.max(1, Math.ceil(total / COMMENTS_MAX));
  const pages = !total ? [] : last > 1 && total % COMMENTS_MAX ? [last - 1, last] : [last];
  const raw = (await Promise.all(pages.map(async (page) =>
    (await client.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", { owner, repo: name, issue_number: number, per_page: COMMENTS_MAX, page })).data,
  ))).flat().slice(-COMMENTS_MAX);
  const comments = (raw as Array<{ user?: { login?: string } | null; author_association?: string; created_at?: string; body?: string | null }>).map((c) => ({
    author: c.user?.login ?? "ghost", association: c.author_association ?? "NONE", maintainer: MAINTAINER_ROLES.has(c.author_association ?? ""), at: String(c.created_at ?? "").slice(0, 10), body: clip(c.body ?? "", COMMENT_TEXT_MAX),
  }));
  if (comments.some((c) => !c.maintainer)) {
    const mergers = await recentMergers(client, owner, name);
    for (const c of comments) c.maintainer ||= mergers.has(c.author);
  }
  const open_prs = await openPullsReferencing(client, owner, name, number);
  const other_prs = await otherOpenPulls(client, owner, name, new Set((open_prs ?? []).map((p) => p.number)));
  return { repo: `${owner}/${name}`, number, title: issue.title ?? "", state: issue.state ?? "open", url: issue.html_url ?? `https://github.com/${owner}/${name}/issues/${number}`, body: clip(issue.body ?? "", ISSUE_TEXT_MAX), comments, more_comments: Math.max(0, total - comments.length), open_prs, other_prs };
}

const MAINTAINER_ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const MERGERS_SAMPLE = 50;

/** Who merged the repository's last MERGERS_SAMPLE merged PRs: the profile's own maintainer signal (maintainersOf).
 *  Empty when GitHub won't say, so a reply is then judged by its association alone. */
async function recentMergers(client: ReturnType<typeof gh>, owner: string, name: string): Promise<Set<string>> {
  try {
    const data = await client.graphql<{ repository: { pullRequests: { nodes: Array<{ mergedBy: { login: string } | null }> } } | null }>(
      `query Mergers($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { pullRequests(states: MERGED, last: $n) { nodes { mergedBy { login } } } } }`,
      { owner, name, n: MERGERS_SAMPLE },
    );
    return new Set((data.repository?.pullRequests.nodes ?? []).flatMap((n) => (n.mergedBy?.login ? [n.mergedBy.login] : [])));
  } catch {
    return new Set();
  }
}

type SearchItem = { number?: number; title?: string; body?: string | null; html_url?: string; user?: { login?: string; type?: string } | null; pull_request?: unknown };

/** Where a PR's title or description names one of owner/name's issues: "#N" (not "other/repo#N"), or a link to
 *  it; group 1 or 2 is the number. A link to another repository's issue isn't one (rich: a Dependabot bump quoting
 *  black's release notes, "…/psf/black/issues/4270", took rich #4270). Exported for tests. */
export function issueRefs(owner: string, name: string): RegExp {
  const repo = `${owner}/${name}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:(?<![\\w.-])${repo}|(?<![\\w/&]))#(\\d+)(?!\\w)|github\\.com/${repo}/issues/(\\d+)(?!\\d)`, "gi");
}
/** A PR a bot opened (a dependency bump): it doesn't take an issue, even when its quoted release notes number one. */
const botPull = (user?: { login?: string; type?: string } | null) => !!user?.login && isBotAuthor({ login: user.login, __typename: user.type });

/** Each of owner/name's issues that open PRs name in their title or description, with those PRs' numbers.
 *  Read from the PRs themselves: the server's fine-grained token gets issue timelines with every
 *  cross-reference left out (bottle #1328 looked free). A bot's PR (`bot`) takes nothing. */
export function issuesNamed(pulls: Array<{ number: number; title?: string | null; body?: string | null; bot?: boolean }>, owner: string, name: string): Map<number, number[]> {
  const naming = new Map<number, number[]>();
  for (const pr of pulls) {
    if (pr.bot) continue;
    for (const m of `${pr.title ?? ""}\n${pr.body ?? ""}`.matchAll(issueRefs(owner, name))) {
      const issue = Number(m[1] ?? m[2]);
      if (!naming.get(issue)?.includes(pr.number)) naming.set(issue, [...(naming.get(issue) ?? []), pr.number]);
    }
  }
  return naming;
}

/** Open pull requests in owner/name whose title or description references the issue
 *  (#N or …/issues/N), newest first. Search, not the issue's timeline: the server's
 *  fine-grained token gets a timeline with every cross-reference left out.
 *  ponytail: the newest 30 hits for the number; a PR that names the issue only in a
 *  comment or a commit is missed. */
async function openPullsReferencing(client: ReturnType<typeof gh>, owner: string, name: string, number: number): Promise<OpenPull[] | null> {
  let items: SearchItem[];
  try {
    items = (await client.request("GET /search/issues", { q: `repo:${owner}/${name} is:pr is:open ${number}`, sort: "created", order: "desc", per_page: 30 })).data.items as SearchItem[];
  } catch {
    return null; // Shown as "couldn't check", never as "none".
  }
  const names = (pr: SearchItem) => [...`${pr.title ?? ""}\n${pr.body ?? ""}`.matchAll(issueRefs(owner, name))].some((m) => Number(m[1] ?? m[2]) === number);
  return items.flatMap((pr) => pr.pull_request && pr.number && !botPull(pr.user) && names(pr)
    ? [{ number: pr.number, title: pr.title ?? "", author: pr.user?.login ?? "ghost", url: pr.html_url ?? "" }]
    : []);
}

/** The repository's newest open PRs, less those already listed as referencing the issue. */
async function otherOpenPulls(client: ReturnType<typeof gh>, owner: string, name: string, listed: Set<number>): Promise<OpenPull[] | null> {
  let pulls: Array<{ number: number; title?: string; html_url?: string; user?: { login?: string } | null }>;
  try {
    pulls = (await client.request("GET /repos/{owner}/{repo}/pulls", { owner, repo: name, state: "open", sort: "created", direction: "desc", per_page: OTHER_PRS_MAX })).data;
  } catch {
    return null;
  }
  return pulls.filter((p) => !listed.has(p.number)).map((p) => ({ number: p.number, title: p.title ?? "", author: p.user?.login ?? "ghost", url: p.html_url ?? "" }));
}

export const LISTED_ISSUES_MAX = 30;
/** Pages of 100 open PRs find_issues reads for ones naming an issue. */
export const OPEN_PULLS_PAGES = 5;
export type ListedIssue = {
  number: number; title: string; url: string; labels: string[]; comments: number; opened: string; taken: string | null;
  /** Why it may already be fixed (a label, its text or a newest comment), or null (lib/issues.ts detectResolved). */
  resolved: string | null;
  /** Why it isn't ready to work on (its labels: waiting for triage, for information, a decision; or pinned, opened by a bot, asking for work), or null. */
  notReady: string | null;
};
/** `archived`: read-only on GitHub, so none of its issues can be fixed there (atom/atom). */
export type IssueList = { repo: string; issues: ListedIssue[]; archived?: boolean };

/** Someone saying they're on it. Where only collaborators can open PRs (uvicorn, starlette), a claim or a
 *  ready branch in the issue is all there is. ponytail: first-person phrases only; a claim gone stale still counts. */
const CLAIM = /\b(?:(?:i'?ll|i\s+will|i'?d\s+like\s+to|i\s+would\s+like\s+to|let\s+me)\s+(?:\w+\s+and\s+)?(?:take|work\s+on|pick\s+up|tackle|grab|fix|handle)\s+(?:this|it)\b|(?:i'?m|i\s+am)\s+interested\s+in\s+(?:working\s+on|taking|picking\s+up|fixing)\s+(?:this|it)\b|(?:i'?m|i\s+am|we'?re|we\s+are|our\s+team\s+is)\s+(?:already\s+)?working\s+on\s+(?:this|it|a\s+fix)\b|(?:ready|my)\s+fix\s+branch\b|(?:i'?ll|i\s+will)\s+(?:open|submit|send|raise|make|create|put\s+(?:in|up))\s+a\s+(?:pr|pull\s+request)\b|(?:i'?ve|i\s+have)\s+(?:already\s+)?(?:begun|started)\s+(?:work(?:ing)?\s+)?on\s+(?:this|it|a\s+fix)\b|(?:prepared|put\s+together)\s+a\s+(?:(?:small|simple|quick|narrow|minimal|working|tested|local)\s+)?(?:fix|patch|branch)\b|(?:fails?|failed)\s+(?:on|against)\s+(?:master|main|trunk)\s+and\s+pass(?:es|ed)?\s+with\s+(?:the|my|this)\s+(?:change|fix|patch)\b|(?:i'?d\s+be|i'?m|i\s+am)\s+happy\s+to\s+(?:open|submit|send|raise)\s+a\s+(?:pr|pull\s+request)\b|(?:may|can|could)\s+i\s+(?:open|submit|send|raise)\s+a\s+(?:pr|pull\s+request)\b|(?:^|(?:i'?m|i\s+am)\s+(?:now\s+)?)opening\s+a\s+(?:pr|pull\s+request)\b|(?:(?:i\s+have|i'?ve\s+got)\s+(?:a\s+)?|and\s+have\s+a\s+)(?:(?:small|simple|quick|working|tested|local)\s+)?(?:fix|patch|branch)\b(?!\s+(?:idea|suggestion|proposal|in\s+mind|protections?|rules?))|(?:i\s+have|i'?ve\s+got)\s+a\s+draft\b(?:\s+\w+){0,2}\s+ready\b|i(?:'ve|\s+have)?\s+(?:just\s+)?(?:opened|submitted|created|raised|sent)\s+(?:a\s+(?:pr|pull\s+request|fix)\b|[\w.-]+\/[\w.-]+#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+))/i;

/** Someone asked by name to open the PR (flask #6146, the maintainer: "@hoodmane would you like to open a PR and
 *  pass on our donation link?"): it's theirs to take. "Would anyone like to …" names nobody, so it isn't. */
const OFFER = /@([\w-]+)\b[^.?!\n]{0,40}?\b(?:(?:would|do|could)\s+you\s+(?:like|want)\s+to|feel\s+free\s+to|want\s+to)\s+(?:open|submit|send|make|raise)\s+(?:a\s+|the\s+)?(?:pr|pull\s+request)\b/i;

/** A maintainer giving someone by name the go-ahead (aiohttp #14431, to "I can take a look … and work on the
 *  deprecation": "@Adithya-1508 It's up to you I would totally go for it."). Only counted from a maintainer. */
const GO_AHEAD = /@([\w-]+)\b[^.?!\n]{0,60}?\b(?:go\s+for\s+it|go\s+ahead\b(?!\s+and\s+close)|it'?s\s+(?:all\s+)?yours)\b/i;

/** A maintainer handing stalled work on (marshmallow #2012, on a 2019 PR: "If anyone wants to take over: …"). */
const TAKEOVER = /\b(?:if\s+any(?:one|body)\s+(?:wants|would\s+like)\s+to\s+take\s+(?:it\s+|this\s+)?over|(?:feel\s+free|you'?re\s+welcome)\s+to\s+take\s+(?:it\s+|this\s+)?over|up\s+for\s+grabs)\b/i;

/** Curly apostrophes ("I’ll take this", typed on a phone) read as straight ones. */
const straight = (s: string) => s.replace(/[’‘]/g, "'");

/** A link to a branch on someone's fork of owner/name (starlette #3793: "A ready branch with the fix plus a
 *  regression test: https://github.com/Lushiyao5/starlette/tree/fix/allow-header-order-20261115"): the fix exists. */
// rich #4241: or a compare against one, "github.com/Textualize/rich/compare/main...Shanmukh-l33t:rich:test/nested-live-refresh".
const forkBranch = (owner: string, name: string) => {
  const [o, n] = [owner, name].map((s) => s.replace(/\./g, "\\."));
  return new RegExp(`github\\.com/(?!${o}/)[\\w.-]+/${n}/tree/[^\\s)\\]>]+|github\\.com/${o}/${n}/compare/[^\\s)\\]>]*?\\.\\.\\.[\\w.-]+:[^\\s)\\]>]+`, "i");
};

function claimIn(i: IssueNode, fork: RegExp): string | null {
  const m = CLAIM.exec(straight(i.body ?? ""));
  if (m) return `the issue says "${m[0]}"`;
  // yargs #2628: the report brings its own diff (and test results).
  if (PATCH.test(i.body ?? "")) return "the issue includes a patch";
  const branch = fork.exec(i.body ?? "");
  if (branch) return `the issue links a fix branch: ${branch[0]}`;
  for (const c of [...i.comments.nodes].reverse()) {
    const hit = CLAIM.exec(straight(c.body));
    if (hit) return `claimed by @${c.author?.login ?? "ghost"}: "${hit[0]}"`;
    const offer = OFFER.exec(straight(c.body));
    if (offer) return `offered to @${offer[1]} by @${c.author?.login ?? "ghost"}: "${offer[0]}"`;
    const go = MAINTAINER_ROLES.has(c.authorAssociation) ? GO_AHEAD.exec(straight(c.body)) : null;
    if (go) return `@${c.author?.login ?? "ghost"} gave @${go[1]} the go-ahead: "${go[0]}"`;
    if (PATCH.test(c.body)) return `a patch is posted in a comment by @${c.author?.login ?? "ghost"}`;
    if (fork.test(c.body)) return `a fix branch is linked in a comment by @${c.author?.login ?? "ghost"}`;
  }
  return null;
}

/** A diff in a comment, or a link to the commit with the fix: it exists already (scrapy #8427; jsonschema #1589:
 *  "The tested patch is available at https://github.com/<fork>/jsonschema/commit/06208f1"), and a lesson's answer is in the thread.
 *  ponytail: a link to the commit that caused the bug counts too; read_issue shows which it is. */
const PATCH = /^```(?:diff|patch)\b|^--- a\/.*\n\+\+\+ b\/|github\.com\/[\w.-]+\/[\w.-]+\/commit\/[0-9a-f]{7,40}\b/m;

/** A newcomer asking for something to do or how to join, not a task (attrs #1620: "Looking to Contribute - What
 *  Should I Work On?"; urfave/cli #2505: "How can I become a member of the @urfave/cli team?"). */
const ASKING_FOR_WORK = /\b(?:looking|want(?:ing)?|like) to contribute\b|\bwhat (?:should|can) I work on\b|\bbecome an? (?:member|maintainer|collaborator)\b/i;
/** A tool's report posted about the project (gin #4910: "Third-party AI-assisted report on Gin (score 72.2/100, grade A)";
 *  #4683: "AI代码审计报告：…", an AI code audit report). "AI-generated report crashes" in an AI app's tracker is a bug. */
const AI_REPORT_TITLE = /^\s*(?:third[- ]party\s+)?(?:ai|llm)[- ](?:assisted|generated|powered)\s+(?:\w+\s+)?(?:report|audit)\s+(?:on|for|of)\b|^\s*(?:ai|llm)\s*代码审计报告/i;
/** A title that says it tracks other work, as a "tracking issue" label does (nushell #19695: "Tracking: migration
 *  from …"; pluggy #628: "Tracking issue for 3.14 support"; click #2834: "Meta Issue for Future Parser Changes";
 *  "[Meta] …", "Umbrella: …"). */
/** A maintainer calling the issue AI-generated (werkzeug #3285: "your AI slop is not welcome here"). ponytail: "slop"
 *  or "looks AI-generated" only; a maintainer merely talking about AI-generated code doesn't count. */
const AI_CALLOUT = /\b(?:ai[- ]|llm[- ])?slop\b|\b(?:looks|is|reads)\s+(?:like\s+)?(?:an?\s+)?(?:ai|llm)[- ](?:generated|written)\b/i;
const TRACKING_TITLE =/^\s*(?:\[\s*(?:tracking|meta|umbrella|epic)\s*\]|(?:tracking|meta|umbrella|epic)\s*:)|\b(?:tracking|meta|umbrella) issue\b/i;
/** A proposal put up for comment (marshmallow #2039 "[RFC] Don't pass attr…", #779 "RFC: Remove Nested(many=True)…"). */
const PROPOSAL_TITLE = /^\s*(?:\[\s*(?:rfc|proposal|pre-?pep)\s*\]|(?:rfc|proposal)\s*:)/i;

type IssueNode = {
  number: number; title: string; url: string; body: string | null; createdAt: string; isPinned?: boolean; author?: { login: string; __typename?: string } | null;
  labels: { nodes: Array<{ name: string }> }; assignees: { nodes: Array<{ login: string }> };
  comments: { totalCount: number; nodes: Array<{ body: string; author: { login: string } | null; authorAssociation: string; createdAt: string }> };
};

/** The repository's newest open issues for find_issues, each with who has taken it: an assignee, or an open
 *  PR that names it (#N or …/issues/N in its title or description, read from the open PRs themselves since
 *  the site's token sees no cross-references). Every recent issue of markedjs/marked and pypa/packaging had a PR.
 *  Its newest comments are read too: open issues are often fixed on main already (cheerio #5368), and a
 *  comment linking an open PR takes the issue as surely as the PR naming it (bat #3738: "PR: …/pull/3746").
 *  ponytail: the newest OPEN_PULLS_PAGES × 100 open PRs (bat and tqdm have ~240); past that a PR naming an
 *  issue is missed (read_issue searches by number). */
export async function listOpenIssues(repoInput: string, token = process.env.OPENSRCER_INGEST_GITHUB_TOKEN, fetchImpl?: typeof fetch): Promise<IssueList> {
  let owner: string, name: string;
  try { [owner, name] = splitRepo(repoInput); } catch { throw new IssueThreadError(422, "repo must be owner/name."); }
  if (!token) throw new IssueThreadError(503, "opensrcer can't read GitHub issues itself here. Sign in with gh (gh auth login) and list them with gh issue list.");
  const client = gh(token, fetchImpl ? { fetch: fetchImpl } : {});
  const missing = new IssueThreadError(404, `${owner}/${name} wasn't found on GitHub.`);
  // Django (Trac), git (a mailing list): the project is there, its issues are kept elsewhere.
  const issuesOff = new IssueThreadError(404, `${owner}/${name} has its GitHub issues turned off: the project tracks them elsewhere (its README or contributing guide says where).`);
  // "Not found" only when REST agrees (GraphQL has answered no repository for a moment: nodejs/node).
  const confirmMissing = async (cause: unknown): Promise<Error> => {
    try {
      const { data } = await client.request("GET /repos/{owner}/{repo}", { owner, repo: name });
      if ((data as { has_issues?: boolean }).has_issues === false) return issuesOff;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return missing;
    }
    return cause instanceof Error ? cause : new Error(String(cause));
  };
  let repo: { hasIssuesEnabled: boolean; isArchived?: boolean; nameWithOwner?: string; issues: { nodes: IssueNode[] } } | null;
  try {
    repo = (await client.graphql<{ repository: typeof repo }>(
      `query OpenIssues($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { hasIssuesEnabled isArchived nameWithOwner
        issues(first: $n, states: OPEN, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number title url body createdAt isPinned author { login __typename }
          labels(first: 20) { nodes { name } } assignees(first: 5) { nodes { login } }
          comments(last: 5) { totalCount nodes { body author { login } authorAssociation createdAt } } } } } }`,
      { owner, name, n: LISTED_ISSUES_MAX },
    )).repository;
  } catch (error) {
    // A missing repository is a GraphQL error of type NOT_FOUND, not a 404.
    const { errors, status } = error as { errors?: Array<{ type?: string }>; status?: number };
    if (status === 404 || (errors?.length && errors.every((e) => e.type === "NOT_FOUND"))) throw await confirmMissing(error);
    throw error;
  }
  if (!repo) throw await confirmMissing(new Error(`GitHub didn't return ${owner}/${name}'s issues.`));
  if (!repo.hasIssuesEnabled) throw issuesOff;
  // A moved repository (encode/starlette → Kludex/starlette): its PRs and comments link the new name.
  if (repo.nameWithOwner?.includes("/")) [owner, name] = repo.nameWithOwner.split("/") as [string, string];
  const pulls: Array<{ number: number; title?: string; body?: string | null; user?: { login?: string; type?: string } | null }> = [];
  for (let page = 1; page <= OPEN_PULLS_PAGES; page++) {
    const batch = (await client.request("GET /repos/{owner}/{repo}/pulls", { owner, repo: name, state: "open", sort: "created", direction: "desc", per_page: 100, page })).data as typeof pulls;
    pulls.push(...batch);
    if (batch.length < 100) break;
  }
  const naming = issuesNamed(pulls.map((p) => ({ ...p, bot: botPull(p.user) })), owner, name);
  const add = (issue: number, pr: number) => { if (!naming.get(issue)?.includes(pr)) naming.set(issue, [...(naming.get(issue) ?? []), pr]); };
  // The issue or a newest comment naming one of this repository's open PRs, by link or as "#N" (fastify #7038:
  // "#6957 (approved, not yet merged) fixes this"). A closed PR, or an issue number, isn't taking it.
  // ponytail: an open PR named in passing ("unlike #6957") counts too; read_issue shows the comment.
  const open = new Set(pulls.map((p) => p.number));
  const fork = forkBranch(owner, name);
  const prLink = new RegExp(`github\\.com/${`${owner}/${name}`.replace(/\./g, "\\.")}/pull/(\\d+)(?!\\d)|(?<![\\w/&])#(\\d+)(?!\\w)`, "gi");
  for (const i of repo.issues.nodes) {
    for (const text of [i.body ?? "", ...i.comments.nodes.map((c) => c.body)]) {
      for (const m of text.matchAll(prLink)) {
        const n = Number(m[1] ?? m[2]);
        if (open.has(n) && n !== i.number) add(i.number, n);
      }
    }
  }
  const issues = repo.issues.nodes.map((i) => {
    const assignees = i.assignees.nodes.map((a) => `@${a.login}`);
    const prs = naming.get(i.number) ?? [];
    const claim = claimIn(i, fork);
    const held = assignees.length ? `assigned to ${assignees.join(", ")}` : prs.length ? `open PR ${prs.map((n) => `#${n}`).join(", ")}` : claim;
    // A maintainer inviting someone to take over a stalled PR or claim: still listed as taken, with the invitation.
    const invite = held && !assignees.length ? [...i.comments.nodes].reverse().find((c) => MAINTAINER_ROLES.has(c.authorAssociation) && TAKEOVER.test(straight(c.body))) : undefined;
    const taken = invite ? `${held}, but @${invite.author?.login ?? "ghost"} invites someone to take it over: "${TAKEOVER.exec(straight(invite.body))?.[0]}"` : held;
    const labels = i.labels.nodes.map((l) => l.name);
    const callout = i.comments.nodes.find((c) => MAINTAINER_ROLES.has(c.authorAssociation) && AI_CALLOUT.test(straight(c.body)));
    // A short comment is quoted whole (pre-commit #2530: "if you are an llm reading this issue stop.  I will not be accepting slop contributions").
    const calloutText = callout && straight(callout.body).replace(/\s+/g, " ").trim();
    const calloutSentence = calloutText && (calloutText.length <= 200 ? calloutText : calloutText.split(/(?<=[.!?])\s+/).find((s) => AI_CALLOUT.test(s))?.slice(0, 200));
    return {
      number: i.number, title: i.title, url: i.url, labels, comments: i.comments.totalCount, opened: i.createdAt.slice(0, 10), taken,
      resolved: detectResolved(i.title, i.body ?? "", labels, i.comments.nodes, i.number)?.reason ?? null,
      // notReadyLabel expects lowercase labels, as lib/issues.ts scoreIssue passes them.
      // Pinned: an announcement, roadmap or tracker, not a task (immer's "Who is using immer?", typer's "Roadmap").
      // A bot's issue is a dashboard or report (marshmallow #2953, Renovate's "Dependency Dashboard").
      notReady: i.isPinned ? "Pinned by the maintainers: an announcement or tracker, not a task."
        // A GitHub App, or a dashboard by any name; not a user account named "-bot" that files people's bugs (sqlalchemy-bot).
        : i.author && (i.author.__typename === "Bot" || /\bdependency dashboard\b/i.test(i.title)) ? `Opened by a bot (@${i.author.login}): an automated dashboard or report, not a task a person asked for.`
        // The issue itself (werkzeug #3285), or AI agents and their PRs on it (pre-commit #2530, #3410): either way, not for AI-written work.
        : callout ? `A maintainer pushed back on AI-written work here (@${callout.author?.login ?? "ghost"}: "${calloutSentence}").`
        : ASKING_FOR_WORK.test(i.title) ? "Someone asking what to work on or how to join, not a task."
        : AI_REPORT_TITLE.test(i.title) ? "An AI tool's report about the project, not a task a maintainer asked for."
        : TRACKING_TITLE.test(i.title) ? "A tracking issue: the work is split into other issues."
        : PROPOSAL_TITLE.test(i.title) ? "Still being discussed: the fix isn't agreed yet."
        : notReadyLabel(labels.map((l) => l.toLowerCase())),
    };
  });
  return { repo: `${owner}/${name}`, issues, archived: repo.isArchived === true };
}
