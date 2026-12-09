// The repository's profile: the unwritten rules a newcomer can't read in
// CONTRIBUTING.md, measured from the project's own recently opened pull
// requests. What gets merged versus closed (and why), what reviewers keep
// asking for, how fast maintainers answer, and the house conventions.
//
// Measured, never guessed: no model writes a claim. Sorting comments into
// close reasons and review requests is fixed patterns, and every finding
// carries its count, its sample size and up to EXAMPLES links to the PRs
// behind it. Repository-level only: no logins, no per-person figures.
// Silence is a finding too: a repository that takes no PRs on GitHub, PRs
// nobody answered, or no outside merge in the window are said outright, at
// any sample size, so an empty profile never reads as a quiet one.
//
// GitHub only for now. Chat (Discord, Slack) needs a bot the maintainers
// invite themselves; scraping it is against those services' terms.

import { eq, and, sql } from "drizzle-orm";
import type { Db } from "./db/client";
import { repos } from "./db/schema";
import type { GitHubClient } from "./gh";
import { aiStatementIn, fetchAiPolicy, splitRepo, type ProcedureKind, type RepoAiPolicy, type RepoAiReading } from "./ai-policy";
import { fetchWanted, wantedFindings, type RepoWanted } from "./repo-wanted";
import { communityFindings, fetchCommunity, type RepoCommunity } from "./repo-community";
import { isMaintainer, median } from "./recs/health";
import { changelogLocation, isBotAuthor, TEST_PATH, testsInline, TITLE_PATTERNS, titleConvention, type TitleConvention } from "./maintainer-prefs";

/** PRs read per repository: the newest opened in each slice of the cohort window. */
export const PROFILE_SAMPLE = 100;
/** A profile is read again after this long. */
export const PROFILE_TTL_MS = 24 * 60 * 60_000;
/** A profile whose AI policy could not be read (a rate limit, a timeout) is
 *  read again sooner: until then check_pr has no AI policy to warn from. */
export const PARTIAL_PROFILE_TTL_MS = 15 * 60_000;
/** Bumped when what a profile says changes (2: AI co-author rules aren't bans; the owner's .github repo counts;
 *  3: who may open PRs; 4: a rule against AI with no human involved isn't a ban, Rust test shares, PR-pause pins;
 *  5: hard-wrapped policies read a sentence at a time, Node and Home Assistant no longer read as bans;
 *  6: links to or names of an AI policy aren't bans, low-quality rules are conditions: neovim, ripgrep, prettier;
 *  7: sqlalchemy isn't a ban, LangChain's disclaimer is a disclosure rule;
 *  8: Django's "AI Assistance Disclosure (REQUIRED)" and "pull requests without Trac tickets will be closed";
 *  9: PRs a bot closes as merged in Gerrit count as merged, Go read 0% merged;
 *  10: invited issues closed by a commit are counted apart from those closed with no fix;
 *  11: the "issue first" title style, CPython "gh-123: …" and Django "Fixed #123 -- …";
 *  12: Sphinx developer docs are read for the AI policy: numpy, matplotlib;
 *  13: git's Documentation/SubmittingPatches; "AI slop" is a quality bar, "looks AI generated" a ban;
 *  14: a rule about AI code review isn't a ban: conda;
 *  15: instructions hidden in an agent file's HTML comments are shown: Next.js;
 *  16: a ban scoped to a list, and unedited-copy-paste rules, aren't bans: clap, toml, starship;
 *  17: a self-hosted chat (chat.<domain>) is a community link: Godot;
 *  18: a Contributor License Agreement to sign is a start finding: redis, Angular;
 *  19: fragment folders at any depth: Twisted's src/twisted/newsfragments/;
 *  20: a review request not to do something isn't a request: scikit-learn, networkx;
 *  21: a close reason negated just before it ("isn't a duplicate") isn't the reason;
 *  22: a "Why …?" question in review isn't a request: pandas;
 *  23: curly apostrophes in negations (express), review keywords inside links (eslint, node);
 *  24: curly apostrophes in AI policies ("We don’t accept AI-generated code" read as no policy);
 *  25: and in written steps, agent directives and CLAs, quoted as written;
 *  26: and in close notes ("we won’t fix this");
 *  27: a quoted rule is its own list item, not the whole list: commander.js;
 *  28: a short ask that only points at the review thread isn't quoted: bubbletea;
 *  29: nor an invitation ("please feel free to get involved"): httpx; a "rejected AI" label is the close reason: click;
 *  30: a long AI remark is cut at a word, with "…": black's "…in line with t";
 *  31: "take #N instead" is a duplicate, "not a fan of" / "too complicated" not wanted: ripgrep;
 *  32: an AI policy that asks for credit ("make sure to credit the tools you used") is a disclosure rule: pytest;
 *  33: a quoted remark leaves out the heading above it: pytest;
 *  34: "the thoughtful use of AI" is a welcome, an "If you have used AI:" checklist's "Disclose …" a disclosure rule: vite;
 *  35: "Gerrit review … has been **merged**" is a merge, a PR gate's "accepts pull requests only for issues …" is
 *      discuss-first, "open for pull requests" an invitation: sqlalchemy;
 *  36: an "AI policy violation" close is an AI close, "read the following" isn't an ask, an AI_POLICY.md's
 *      "must identify itself as AI generated" is a disclosure rule: textual;
 *  37: a pinned Renovate dashboard isn't listed as something maintainers ask for: clap;
 *  38: "a solution has been approved by a maintainer" is an approval step: textual; an outside merge after the
 *      window softens "rarely review … right now": serde; "change the things mentioned in comments" isn't an ask: express;
 *      a guide quote drops a closing "Also, please read:": eslint; a review quote drops bold "**": hatch;
 *  39: a PR a maintainer closed without a word is "closed_silently", said under why PRs get closed: pre-commit;
 *      "free to use whatever tools they like, … LLM-assisted contributions" is a welcome: pip-tools;
 *      a bold "**Disclosure.**" item in AGENTS.md is a disclosure rule: aiohttp;
 *  40: "start with a GitHub Discussion", "once a team member asks you to open a PR" and "If using AI, write here
 *      the prompt and model used" are read, quoted without HTML comment markers: FastAPI's org PR template;
 *  41: "Needs contributor" is an invitation label: bottle;
 *  42: "only open PRs when it's explicitly requested" is a discuss-first close, "Please see <link>" isn't an ask: fastapi;
 *  43: an invited issue an open PR here mentions isn't free, as find_issues says: bottle;
 *  44: ...read from the open PRs themselves, since the server's token sees no cross-references: bottle;
 *  45: "please see our AI policy" closes are AI closes, "would you like to give it a go?" isn't an ask: marshmallow;
 *  46: "go with #N", "fixed by #N", "I'd rather not", "decided in an issue before a PR"; stated reasons first on ties: black;
 *  47: a maintainer's review body is a close note; "violates the contribution guidelines" is its own reason: typer;
 *  "not reviewed by humans", "no longer reproduces", "too invasive": isort; the pallets AI-policy link: werkzeug; "contravenes our AI policy", "already an open PR for this": pip;
 *  "too_many_prs" is its own reason and a link to another PR's comment takes its reason: black; pytest, fd, cli/cli notes),
 *  so a stored profile isn't served with the old verdict for up to a day. */
export const PROFILE_RULES = 47;

/** The longest quote a finding carries. */
const QUOTE_MAX = 200;
/** `text` up to `max` characters, cut at the last whole word with "…" when longer (black: "…and in line with t"). Exported for tests. */
export function clipAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  // One past max, so a word that ends exactly at max is kept whole.
  const head = text.slice(0, max + 1);
  const space = head.search(/\s\S*$/);
  return `${(space > 0 ? head.slice(0, space) : text.slice(0, max)).replace(/[\s,;:]+$/, "")}…`;
}
/** Fewest PRs (or measurements) a comparison or statistic needs before it is stated. */
export const MIN_SAMPLE = 5;
/** A review request is stated once it recurs on this many PRs: one reviewer's
 *  one-off remark is not a norm. */
export const MIN_REPEATS = 3;
/** Maintainer requests quoted on the profile, one per outside PR. */
export const MAX_VOICES = 6;
/** Example PRs kept per finding. */
export const EXAMPLES = 3;
/** "Maintainers rarely review outside PRs": at most this share merged and at least this share unanswered. */
const UNREVIEWED_MERGED_MAX = 0.1;
const UNREVIEWED_SILENT_MIN = 0.75;

type Author = { login: string; __typename?: string } | null;
type Comment = { createdAt: string; body: string; authorAssociation: string; author: Author };

export type ProfilePr = {
  number: number;
  url: string;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  mergedBy: Author;
  createdAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  authorAssociation: string;
  author: Author;
  labels: { nodes: Array<{ name: string }> } | null;
  closingIssuesReferences: { totalCount: number } | null;
  files: { nodes: Array<{ path: string }> } | null;
  commits: { nodes: Array<{ commit: { message: string } }> } | null;
  /** totalCount tells whether `nodes` is all of them (an unanswered PR must be seen whole). */
  reviews: { totalCount?: number; nodes: Array<Comment & { comments: { nodes: Array<{ body: string }> } | null }> } | null;
  comments: { totalCount?: number; nodes: Comment[] } | null;
  /** The ClosedEvent's actor: who closed it. */
  timelineItems: { nodes: Array<{ actor?: Author }> } | null;
};

export const CLOSE_REASONS = [
  "not_assigned", "duplicate", "in_progress", "discuss_first", "out_of_scope", "deprecated", "elsewhere", "stale", "ai_generated", "too_many_prs", "against_guidelines",
  "failing_checks", "author_withdrew_after_feedback", "author_withdrew", "closed_silently", "unexplained",
] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];

export const REVIEW_ASKS = ["tests", "changelog", "docs", "style", "typing", "compatibility", "rebase", "split", "benchmark"] as const;
export type ReviewAsk = (typeof REVIEW_ASKS)[number];

/** What an outside PR changes, from its paths: newcomers' docs fixes and
 *  translations often fare differently from code. */
export const PR_TYPES = ["translation", "docs", "tests", "code"] as const;
export type PrType = (typeof PR_TYPES)[number];

/** A count over a sample, with links to the PRs behind it. */
export type Tally = { count: number; of: number; examples: string[] };

/** Whether the repository takes pull requests on GitHub at all. */
export type RepoStatus = {
  pullRequestsEnabled: boolean;
  /** Only collaborators may open PRs (GitHub's pull request creation policy): requests, jsonschema, click. */
  collaboratorsOnly?: boolean;
  archived: boolean;
  mirror: boolean;
  /** A Codeberg, GitLab or SourceHut address from the homepage (or the mirror's source), else null. */
  elsewhere: string | null;
};

/** Version 1 profiles (stored before the optional fields existed) lack them; readers tolerate that. */
export type RepoProfile = {
  version: 1 | 2;
  /** PROFILE_RULES when it was read: a stored profile read under older rules is read again. */
  rules?: number;
  repo: string;
  computedAt: string;
  /** Creation dates of the PRs read, and how many. minDays–maxDays ago is the
   *  window searched (wider for quiet projects); `opened` is how many PRs
   *  GitHub counts in it, of which `prs` were read. */
  window: { from: string | null; to: string | null; prs: number; minDays?: number; maxDays?: number; opened?: number };
  status?: RepoStatus;
  /** People seen acting as maintainers (see maintainersOf); a count only. */
  maintainers: number;
  /** PRs from people outside the maintainer team (bots left out). */
  outside: {
    merged: Tally;
    closed: number;
    /** Still open: at least COHORT_MIN_AGE_DAYS old by construction. */
    open: Tally;
    medianLinesMerged: number | null;
    medianLinesClosed: number | null;
    testsMerged: Tally;
    testsClosed: Tally;
    /** Most PRs change Rust files, whose tests can sit in the file they test: the tallies are a lower bound. */
    testsInline?: boolean;
    linkedMerged: Tally;
    linkedClosed: Tally;
    medianDaysToMerge: number | null;
    /** No maintainer comment or review, not merged, not closed by a maintainer. */
    unanswered?: Tally;
    /** Per PR type: how many of that type were merged, of how many opened. */
    byType?: Array<{ type: PrType } & Tally>;
  };
  /** Read only when no outside PR in the window was merged: the latest outside
   *  merge among the `checked` most recently updated merged PRs (at null: none). */
  lastOutsideMerge?: { at: string | null; url: string | null; checked: number };
  /** Why outside PRs were closed without merging, most common first. */
  closeReasons: Array<{ reason: CloseReason } & Tally>;
  /** What maintainers asked for in review, over PRs that got review text. */
  reviewAsks: Array<{ ask: ReviewAsk; quotes?: Array<{ text: string; url: string }> } & Tally>;
  /** What maintainers asked outside contributors for, verbatim, any topic (MAX_VOICES, one per PR). */
  outsideAsks?: Array<{ text: string; url: string }>;
  /** Null below MIN_SAMPLE responses. */
  medianFirstResponseHours: number | null;
  /** Hours to the first maintainer response on outside PRs that got one: n
   *  measurements, and quartiles once n reaches MIN_SAMPLE. */
  responseHours?: { n: number; q1: number | null; median: number | null; q3: number | null };
  /** From the contributing guides, AI policy files, PR templates and agent
   *  instruction files (lib/ai-policy.ts); null when they could not be read. */
  aiPolicy?: (RepoAiPolicy & Partial<Pick<RepoAiReading, "agentFiles" | "agentDirectives" | "procedures" | "cla">>) | null;
  /** What maintainers said about AI in review, which is not the written policy. */
  reviewAiStatements?: Array<{ stance: RepoAiPolicy["stance"]; excerpt: string; url: string }>;
  /** Where PRs are reviewed when a bot closes them as merged in another system (Go: go-review.googlesource.com). */
  reviewedAt?: string | null;
  /** lib/repo-wanted.ts and lib/repo-community.ts; null when they could not be read. */
  wanted?: RepoWanted | null;
  community?: RepoCommunity | null;
  /** Each needs MIN_SAMPLE merged human PRs (`merged`). The title style is
   *  measured on merged outside PRs when there are MIN_SAMPLE of them. */
  conventions: {
    title: TitleConvention;
    changelogPath: string | null;
    signOffShare: number | null;
    merged?: number;
    titleTally?: Tally | null;
    titleFrom?: "outside" | "all";
    changelogTally?: Tally | null;
  };
};

export class RepoProfileFetchError extends Error {
  constructor(repo: string, cause?: unknown) {
    super(`Could not read ${repo}'s recent pull requests.`, { cause });
    this.name = "RepoProfileFetchError";
  }
}

export class RepoNotFoundError extends Error {
  constructor(repo: string) {
    super(`${repo} was not found on GitHub.`);
    this.name = "RepoNotFoundError";
  }
}

type PatternReason = Exclude<CloseReason, "author_withdrew" | "author_withdrew_after_feedback" | "closed_silently" | "unexplained">;
/** Closes nobody gave a reason for. */
const UNSTATED = new Set<CloseReason>(["author_withdrew", "author_withdrew_after_feedback", "closed_silently", "unexplained"]);
// Close reasons, matched against what maintainers (or a stale bot) wrote last.
// Order matters: the first match wins.
const CLOSE_PATTERNS: Array<[PatternReason, RegExp]> = [
  // pydantic's bot: "You do not have permission to open a PR without being assigned to the issue".
  ["not_assigned", /(without being assigned|not assigned to (the|this) issue|must be assigned|bypass(ing)? (the )?issue assignment|assign(ed)? (yourself|to the issue) (first|before)|claim the issue first|requires? (an? )?issue assignment)/i],
  // textual #6637: "Your PR has been closed due to a AI policy violation."
  // pip: "contravenes our [AI policy]", "not compliant with our AI policy", "a LLM coded PR", "heavily LLM assisted".
  ["ai_generated", /\b((ai|llm)[- ](generated|coded|written|authored|identified)|generated (by|with|using) (an? )?(ai|llms?|chatgpt|copilot|claude)|heavily (ai|llm)[- ]assisted|autonomous (ai|llm)|unattended (ai|llm|agents?)|vibe[- ]?cod(ed|ing)|your (ai|llm) (assistant|agent|tool)|(ai|llm) (misconduct|abuse|farming|spam)|(doubt|not sure)( if| whether| that)?( any| actual| a)? human( review| (ever )?(looked at|read|reviewed))|chatgpt|ai slop|slop|ai[- ]polic(y|ies) violation|(violat(es|ed|ing|ion of)|contraven(e|es|ed|ing)|not (in )?complian(t|ce) with|(doesn'?t|does not|don'?t|do not|didn'?t|did not) (think (this|it|that) )?compl(y|ies) with) (the |our |this project'?s )?\[?ai[- ]polic(y|ies)|(see|read|follow|review|check|consult|refer to) (our|the|this project'?s) \[?ai[- ]polic(y|ies)|warned (\w+ ){0,4}about (our|the) ai[- ]polic(y|ies)|ai_policy\.(md|txt)|contributing\/(llm[-_]?ai|ai[-_]?llm|ai|llm)(?![\w-])|(code|prs?|pull requests?|changes?) (that (is|are|was|were) |)not (been )?(written|reviewed|checked|read) by (a )?humans?)\b/i],
  // black #5361: "You opened >10 PRs at once … I am going to close all the PRs you opened today … limit yourself to … 1-2".
  ["too_many_prs", /\b(opened (>\s?|more than |over )?\d+\+? (prs|pull requests) (at once|in (under )?an? (hour|day)|today)|close all (of )?the (prs|pull requests) you opened|limit yourself to (a small number|\d))/i],
  // pyjanitor #1743: "i'm already working on this".
  ["in_progress", /\b(already (been )?working on (this|it|that)|already (being worked on|in progress)|(i|we) (already )?have (a|an open) (pr|fix|branch) for (this|it))\b/i],
  // ripgrep: "I'm going to take https://github.com/BurntSushi/ripgrep/pull/3491 instead".
  ["duplicate", /\b(duplicates?|dupe of|(an? )?existing (pr|pull request) for|(exact )?copy of (someone else'?s|another) (contribution|pr|pull request)|already (been )?(fixed|addressed|done|implemented)|superseded by|in favou?r of #?\d+|closing in favou?r|(take|taking|merge|merging|go with|going with|went with|do|use|using) (#\d+|https?:\/\/github\.com\/\S+?\/pull\/\d+) instead|(go|going|went) with (#\d+|https?:\/\/github\.com\/\S+?\/pull\/\d+)|(fixed|addressed|resolved|handled|covered) (by|in|with|via) ((this|the|another|a) )?((pr|pull request):? )?(#\d+|https?:\/\/github\.com\/\S+?\/pull\/\d+)|(addressed|fixed|solved|handled) (in )?(a different|another) way|(pretty |very |quite )?similar to (#\d+|https?:\/\/github\.com\/\S+?\/pull\/\d+)|no longer (reproduces|reproducible|required|needed|necessary)|already (been |opened |open |an? |has |have |had |got ){0,3}(pr|pull request|fix)\b(?! (template|description|title|checklist)))\b/i],
  // axum #3962: the close note is only another PR's number.
  ["duplicate", /^\s*(?:see\s+)?#\d+\s*[.!]?\s*$/i],
  // sqlalchemy's PR gate: "This project accepts pull requests only for issues that a maintainer has already marked
  // with the **open for pull requests** label. That way we can settle on an approach before anyone spends time writing code."
  // FastAPI: "We ask people to only open PRs when it's explicitly requested by maintainers."
  ["discuss_first", /\b(only (open|submit|send) (pull requests|prs) when (it'?s |it is |they'?re )?(explicitly )?(requested|asked)|accepts? (pull requests|prs) only for issues|open an issue first|discuss(ed|ion)? (this )?(first|before)|before (opening|submitting|sending) a (pr|pull request)|before a (pr|pull request) is (created|opened|made)|needs? (an? )?(issue|discussion|design|proposal)|not (been )?(agreed|discussed)|not approved for an? (pr|pull request)|missing discussion|requires? prior discussion|(none of the referenced issues|doesn'?t reference an?) (have the |has the )?`?help wanted|open an? (github )?discussion( thread)?)\b/i],
  // typer: "Closing, violates the [guidelines](…) on user contributions", "Closing, cf contribution guidelines."
  ["against_guidelines", /\b(violat(e|es|ed|ing|ion of)|(doesn'?t|does not|didn'?t|did not|not) follow(ing)?|against|cf\.?|per) (the |our |this project'?s )?\[?((user )?(contribution|contributing|contributor) )?guidelines?\b/i],
  // pyjanitor #1714: "redirect the PR to pandas-flavor", "move this into the pandas flavor repo".
  ["elsewhere", /\b(redirect(ed)? (the |this )?(pr |change |pull request )?to|move (this|it|the (pr|change)) (in)?to (the )?[\w .-]{1,40}? (repo|repository|project)|belongs (upstream|in [\w.-]+ (repo|repository|project|instead))|(should|would) (go|live|be (made|fixed|done)) upstream|(fix|change|report|submit|send|open|make) (it|this|the (fix|change|pr)) upstream)\b/i],
  // pyjanitor #1722: "this function is earmarked for deprecation".
  ["deprecated", /\b((earmarked|slated|planned|scheduled|marked|up) for (deprecation|removal)|(is|are) (being )?deprecated|(will|going to) be (deprecated|removed)|on (its|their) way out)\b/i],
  // ripgrep: "not eager to maintain", "this approach is just too complicated", "not really a fan of adding …",
  // "too much of a pain for me to deal with".
  ["out_of_scope", /\b(out of scope|won'?t fix|wontfix|not planned|not something we|(i|we) (don'?t|do not) (want|plan|intend)|(i|we)('d| would) rather not|not (a )?good fit|no plans to|decline|not (really )?a fan of|not eager to maintain|(don'?t|do not) want to maintain|too (complicated|complex|invasive)|too much (of a )?(pain|maintenance)|no,? thank(s| you)|(changes?|this|it) (is|are) pointless|(pointless|useless) (pr|pull request|change)s?|(we|i)('re|'m| are| am) not interested in|(we|i)('re|'m| are| am) not (currently )?looking for (prs|pull requests|contributions)|on purpose|by design|intentionally (excluded|left|kept|omitted)|(this|it|that)('s| is) not (really )?(needed|necessary|required)|(automated|automatic) (ci )?workflows? (to|for|that) (update|generate|translate)|(i|we) (don'?t|do not) like (that|this|the idea)|(won'?t|will not|don'?t|do not) (generally |usually |typically )?(take|accept|merge) (\w+ ){0,2}(prs|pull requests|changes)|(don'?t|do not) think (this|it|that)('s| is) (really |actually )?(necessary|needed|worth it|a good (approach|idea|fit)|the right (approach|fix)))\b/i],
  // poetry: "Dead draft".
  ["stale", /\b(stale|inactiv(e|ity)|no (recent )?(activity|response)|abandoned|dead (draft|pr|pull request)|closing (this )?(due to|because of) (lack|inactivity))\b/i],
  ["failing_checks", /\b(tests? (are )?fail(ing|s)?|ci (is )?(failing|red|broken)|does(n'?t| not) pass|checks? fail)\b/i],
];
const CLOSE_LABELS: Array<[CloseReason, RegExp]> = [
  ["duplicate", /duplicate/i], ["out_of_scope", /wontfix|won't fix|invalid|not planned/i], ["stale", /stale/i],
  // click closes them with a "rejected AI" label and no comment (55 of its 59 closed outside PRs one autumn).
  // pip: "resolution: AI policy". prettier: agentscan's bot labels an agent-run account's PR, a maintainer closes it unsaid.
  ["ai_generated", /\b(?:rejected[- ]ai|ai[- ](?:generated|slop|junk|spam|polic(?:y|ies))|agentscan:automation|llm[- ]generated|slop)\b/i],
];

const REVIEW_PATTERNS: Array<[ReviewAsk, RegExp]> = [
  ["tests", /\b(add (a |some )?tests?|test (case|coverage)|regression test|missing tests?|unit tests?|needs? (a )?tests?)\b/i],
  ["changelog", /\b(changelog|whats ?new|release notes?|news (entry|fragment)|towncrier|changeset)\b/i],
  ["docs", /\b(docstring|documentation|docs? (entry|page|update)|update the docs?)\b/i],
  ["style", /\b(pre-commit|linter?|lint(ing)?|formatt(ing|er)|black|ruff|flake8|prettier|eslint|code style)\b/i],
  ["typing", /\b(type (hints?|annotations?)|mypy|pyright|typing)\b/i],
  ["compatibility", /\b(backwards?[- ]compat(ible|ibility)?|deprecat(e|ion)|public api|breaking change)\b/i],
  ["rebase", /\b(rebase|merge conflicts?|resolve (the )?conflicts?)\b/i],
  ["split", /\b(split (this|it) (up|into)|smaller prs?|separate (pr|pull request)|one change per)\b/i],
  ["benchmark", /\b(benchmarks?|asv|perf(ormance)? regression)\b/i],
];
/** A review keyword counts only when its sentence asks for something: "please
 *  add a changelog entry" does, "credited you in the changelog" and "I should
 *  have spent more time on the documentation" (pyjanitor) don't. */
const REQUEST = /\b(please|pls|could you|can you|would you|kindly|needs? to|should(?! have)|must|add|update|missing|don'?t forget)\b/i;
/** How far either side of the keyword the request may be, within its sentence. */
const REQUEST_REACH = 60;
/** A request not to (scikit-learn: "We don't usually add a changelog entry for the removal"; networkx: "no need to
 *  split this", "I'd just as soon skip the release notes"; "please don't push changes to our CI workflows in a documentation PR"). */
const NEGATED = /\b((don['’]?t|do not)(?!\s+forget)|doesn['’]?t|does not|no need to|not (usually|necessary|needed|required)|skip|rather not|without)\b/i;
const SENTENCE_END = /[.!?](?:\s|$)|\n/;

/** True when `re` matches somewhere in `text` that is framed as a request. A match that is only `own`, the
 *  project's name, doesn't count (eslint's maintainers name ESLint, not linting). Exported for tests. */
export function askedFor(text: string, re: RegExp, own?: string): boolean {
  for (const m of text.matchAll(new RegExp(re.source, "gi"))) {
    const start = m.index ?? 0;
    if (own && m[0].toLowerCase() === own.toLowerCase()) continue;
    // Inside a link isn't a request for it (eslint: "sign the CLA [above](https://github.com/eslint/...)";
    // node: "Could you check https://github.blog/changelog/...").
    if (/(https?:\/\/|www\.)\S*$/i.test(text.slice(Math.max(0, start - 200), start))) continue;
    const before = text.slice(Math.max(0, start - REQUEST_REACH), start).split(SENTENCE_END).at(-1) ?? "";
    const after = text.slice(start + m[0].length, start + m[0].length + REQUEST_REACH).split(SENTENCE_END)[0];
    // "Why do we *care* about the behavior of the non-public API that no one should ever reach?" (pandas) questions it.
    if (REQUEST.test(before + m[0] + after) && !NEGATED.test(before) && !/^\s*(why|how come)\b/i.test(before)) return true;
  }
  return false;
}

/** The maintainer's own sentence that asks for it, verbatim (code blocks and
 *  quoted replies left out), or null when no readable sentence asks. Exported for tests. */
export function quoteFor(text: string, re: RegExp, own?: string): string | null {
  return sentencesOf(text).find((s) => askedFor(s, re, own)) ?? null;
}

/** Readable sentences of a comment: code blocks and quoted replies left out, 20–220 characters. */
function sentencesOf(text: string): string[] {
  // Bold markers go: hatch #2450's "**3. Add a builder-level regression test …**" otherwise ends in "**".
  const prose = text.replace(/```[\s\S]*?```/g, " ").replace(/\*\*/g, "").split("\n").filter((line) => !line.trimStart().startsWith(">")).join("\n");
  return prose.split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/\s+/g, " ").trim()).filter((s) => s.length >= 20 && s.length <= 220);
}

/** Asking, on any topic: stricter than REQUEST, whose "should"/"add" also
 *  describe ("this should work now"). */
const ASKING = /\b(please|pls|could you|can you|would you|kindly|don'?t forget|(this|it|that) needs? to)\b/i;
/** A sentence cut off where code or a link follows ("could you run it through", "with an assert like:"). */
const DANGLING = /(:|\b(through|with|like|at|to|in|on|of|for|the|a|an|following|below))$/i;

/** A short ask that only points at the review thread, saying nothing on its own (bubbletea: "Please, fix those
 *  and it is good to go!", "Please, note the review comments below, and try to fix it."). */
// textual #6637: "Please read the following before submitting further PRs." (a link to its AI policy follows).
// express #7459: "Please change the things mentioned in comments."
const POINTS_AT_THREAD = /\b(?:fix|address|resolve|apply|note|check|look at|change)\s+(?:those|these|them|the\s+(?:review\s+)?(?:comments?|suggestions?|feedback|notes?)(?:\s+(?:below|above))?|the\s+things?\s+(?:mentioned|noted|pointed\s+out))\b|\bthe\s+following\b/i;
const POINTER_MAX_WORDS = 12;
/** "Please feel free to …" invites, it doesn't ask (httpx, closing a PR: "if you're interested in the `hip`
 *  redesign, please feel free to get involved"). Dropped before ASKING looks, so another ask in the sentence still counts. */
// marshmallow #3032: "Would you like to give it a go?" offers the work, it asks nothing of the PR.
// pip: "Please be aware that maintainer time is short", "please note your PR will be closed without discussion" warn.
// sympy: "I don't think that needs to block this PR", "When it needs to be moved multiplicatively?" say what needs doing, if anything.
const INVITATION = /\b(?:(?:don'?t|do\s+not)\s+think|when|why|where|whether|if)\s+(?:that|this|it)\s+needs?\s+to\b|\bplease,?\s+(?:feel free|understand|be aware|let (?:us|me) know|note,?\s+(?:that\s+)?(?:your|any|further|future)\s+[\w\s]{0,30}?\b(?:will|may|might|would)\b)|\b(?:would|do) you (?:like|want|care) to (?:give it a (?:go|try|shot)|have a go|take (?:a stab|it on|this on))\b/gi;

/** The first sentence in a comment that asks the contributor for something, verbatim, or null. Exported for tests. */
export function requestIn(text: string): string | null {
  return sentencesOf(text).find((s) => ASKING.test(s.replace(INVITATION, "")) && !DANGLING.test(s.replace(/[\s.!?]+$/, ""))
    && !(POINTS_AT_THREAD.test(s) && s.split(/\s+/).length <= POINTER_MAX_WORDS)
    // fastapi: "Please see PR https://…", "Please see: <link> and <link>": a link with a few words round it.
    && !(LINK.test(s) && s.replace(new RegExp(LINK.source, "g"), " ").split(/\s+/).filter((w) => /\w/.test(w)).length <= LINK_ONLY_MAX_WORDS)) ?? null;
}
/** Words besides links at or under which a sentence with a link only points somewhere. */
const LINK_ONLY_MAX_WORDS = 4;
const LINK = /https?:\/\/\S+|#\d+/;

const TRANSLATION_PATH =/(^|\/)(locales?|translations?|i18n|l10n)\/|\.pot?$/i;
const DOCS_PATH = /(^|\/)docs?\/|\.(md|rst|adoc)$|(^|\/)(readme|contributing|authors)[^/]*$|(^|\/)mkdocs\.ya?ml$/i;

/** A title that declares a docs change: "docs: …", "docs(api): …", "[DOC] …", "DOC: …". */
const DOCS_TITLE = /^(\[docs?\]|docs?(\([^)]{1,40}\))?!?:)/i;

/** What the PR changes, from its paths (changelog entries don't count either
 *  way); null when its files are unknown. A docstring fix touches only code
 *  files, so a title that says docs makes it docs, unless it touches tests
 *  (pyjanitor's "[DOC]" PRs edit janitor/functions/*.py). Exported for tests. */
export function prType(pr: Pick<ProfilePr, "files"> & { title?: string }): PrType | null {
  const all = (pr.files?.nodes ?? []).map((f) => f.path);
  if (!all.length) return null;
  const rest = all.filter((p) => changelogLocation(p) === null);
  if (rest.every((p) => TRANSLATION_PATH.test(p)) && rest.length) return "translation";
  if (rest.every((p) => DOCS_PATH.test(p) || TRANSLATION_PATH.test(p))) return "docs";
  if (rest.every((p) => TEST_PATH.test(p))) return "tests";
  if (DOCS_TITLE.test(pr.title?.trim() ?? "") && !rest.some((p) => TEST_PATH.test(p))) return "docs";
  return "code";
}

const lines = (pr: ProfilePr) => pr.additions + pr.deletions;
const paths = (pr: ProfilePr) => (pr.files?.nodes ?? []).map((f) => f.path);
const touchesTests = (pr: ProfilePr) => paths(pr).some((p) => TEST_PATH.test(p));
const linked = (pr: ProfilePr) => (pr.closingIssuesReferences?.totalCount ?? 0) > 0;
const round = (value: number | null, places = 0) => value === null ? null : Math.round(value * 10 ** places) / 10 ** places;
/** A comment's own words: quoted lines ("> ...") are someone else's, and a line crediting the tool that wrote the
 *  comment is about the maintainer's tooling, not the PR (pytest: "🤖 Written by Claude Opus 5.5 via Claude Code for the
 *  pytest maintainers; …", "_Generated by [Claude Code](…)_"). */
const ownWords = (body: string) => body.replace(/^\s*>.*$/gm, "")
  .replace(/^[\W_]*(?:written|generated|drafted)\s+(?:by|with)\s+\[?(?:claude|copilot|chatgpt|codex|cursor|gemini)\b.*$/gim, "");

function tally(prs: ProfilePr[], test: (pr: ProfilePr) => boolean): Tally {
  const hits = prs.filter(test);
  return { count: hits.length, of: prs.length, examples: hits.slice(0, EXAMPLES).map((pr) => pr.url) };
}

/** The q-quantile of sorted values, interpolating between neighbours. */
function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  return sorted[lo] + (sorted[Math.ceil(pos)] - sorted[lo]) * (pos - lo);
}

/** Who acts as a maintainer, from what they did in the sample: merged a PR,
 *  or closed someone else's, plus GitHub's own OWNER/MEMBER/COLLABORATOR.
 *  The association alone misses maintainers whose org membership is private
 *  (they show as CONTRIBUTOR). Exported for tests. */
export function maintainersOf(prs: ProfilePr[]): Set<string> {
  const team = new Set<string>();
  const add = (a: Author | undefined) => { if (a?.login && !isBotAuthor(a)) team.add(a.login); };
  for (const pr of prs) {
    add(pr.mergedBy);
    const closer = pr.timelineItems?.nodes.at(-1)?.actor;
    if (pr.state === "CLOSED" && closer?.login !== pr.author?.login) add(closer);
    if (isMaintainer(pr.authorAssociation)) add(pr.author);
    for (const c of [...(pr.reviews?.nodes ?? []), ...(pr.comments?.nodes ?? [])]) if (isMaintainer(c.authorAssociation)) add(c.author);
  }
  return team;
}

const byTeam = (team: Set<string>, pr: ProfilePr) => (c: Comment) =>
  Boolean(c.author?.login && team.has(c.author.login) && c.author.login !== pr.author?.login);

/** What maintainers wrote on the PR: reviews, their inline comments, and conversation. */
function maintainerText(pr: ProfilePr, team: Set<string>): string[] {
  const mine = byTeam(team, pr);
  return [
    ...(pr.reviews?.nodes ?? []).filter(mine).flatMap((r) => [r.body, ...(r.comments?.nodes ?? []).map((c) => c.body)]),
    ...(pr.comments?.nodes ?? []).filter(mine).map((c) => c.body),
  ].map((text) => ownWords(text ?? "")).filter((text) => text.trim());
}

/** Hours from opening to the first maintainer review or comment, or null.
 *  Null too when the PR's earliest comments weren't fetched (the query reads
 *  the last few): the first reply may be among them, so its time is unknown. */
function firstResponseHours(pr: ProfilePr, team: Set<string>): number | null {
  if ((pr.comments?.totalCount ?? 0) > (pr.comments?.nodes.length ?? 0)) return null;
  const start = Date.parse(pr.createdAt);
  const times = [...(pr.reviews?.nodes ?? []), ...(pr.comments?.nodes ?? [])].filter(byTeam(team, pr))
    .map((c) => Date.parse(c.createdAt)).filter((t) => Number.isFinite(t) && t >= start);
  return times.length ? (Math.min(...times) - start) / 3_600_000 : null;
}

/** No maintainer said anything and nobody merged or closed it for a stated
 *  reason. Closing is an answer, by a maintainer or by a project's bot
 *  (pydantic's "assign yourself first"); a stale bot's close is not. A PR
 *  whose comments or reviews weren't all read counts as answered: unknown is
 *  not silence. */
function unanswered(pr: ProfilePr, team: Set<string>): boolean {
  if (pr.state === "MERGED") return false;
  const whole = (c: { totalCount?: number; nodes: unknown[] } | null) => (c?.totalCount ?? 0) <= (c?.nodes.length ?? 0);
  if (!whole(pr.comments) || !whole(pr.reviews)) return false;
  if ([...(pr.reviews?.nodes ?? []), ...(pr.comments?.nodes ?? [])].some(byTeam(team, pr))) return false;
  const closer = pr.timelineItems?.nodes.at(-1)?.actor?.login;
  if (pr.state === "CLOSED" && closer && closer !== pr.author?.login) return closeReason(pr, team) === "stale";
  return true;
}

/** The PR a maintainer's last comment only links to (its URL, lowercased, without the #comment anchor), or null. */
const POINTER = /^\s*<?(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)(?:[#/?]\S*)?>?\s*$/i;
function pointedAt(pr: ProfilePr, team: Set<string>): string | null {
  const last = (pr.comments?.nodes ?? []).filter(byTeam(team, pr)).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1);
  return POINTER.exec(ownWords(last?.body ?? ""))?.[1].toLowerCase() ?? null;
}

/** `re` matches somewhere `text` doesn't negate just before it ("This isn't a duplicate of #12, but…",
 *  "no need to open an issue first"). ponytail: a few words back, not a parse of the sentence. */
function saidPlainly(text: string, re: RegExp): boolean {
  return [...text.matchAll(new RegExp(re.source, `${re.flags.replace("g", "")}g`))].some((m) =>
    !/\b(not|isn['’]?t|aren['’]?t|wasn['’]?t|no need to|don['’]?t need to|doesn['’]?t need to)\s+(\w+\s+){0,2}$/i.test(text.slice(Math.max(0, m.index - 40), m.index)));
}

/** Why a closed PR was closed: its labels, then the last maintainer or bot
 *  comments; if its author closed it, their own last comment, then whether a
 *  maintainer had commented before they did. Exported for tests. */
export function closeReason(pr: ProfilePr, team: Set<string>): CloseReason {
  for (const [reason, re] of CLOSE_LABELS) if ((pr.labels?.nodes ?? []).some((l) => re.test(l.name))) return reason;
  const comments = pr.comments?.nodes ?? [];
  // Curly apostrophes ("won’t fix") read as straight ones; nothing here is quoted back.
  const plain = (body: string) => ownWords(body).replace(/[’‘]/g, "'");
  // typer: the maintainer closes with a review ("Closing, violates the guidelines on user contributions"), not a comment.
  const reviews = (pr.reviews?.nodes ?? []).filter((r) => r.body?.trim() && byTeam(team, pr)(r));
  const notes = [...comments.filter((c) => byTeam(team, pr)(c) || isBotAuthor(c.author)), ...reviews]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).map((c) => plain(c.body));
  for (const note of notes.reverse()) {
    for (const [reason, re] of CLOSE_PATTERNS) if (saidPlainly(note, re)) return reason;
  }
  const author = pr.author?.login;
  const closer = pr.timelineItems?.nodes.at(-1)?.actor?.login;
  if (!closer || closer !== author) {
    // pre-commit: most outside PRs are closed by a maintainer without a word. Only when every comment and review was read.
    const read = (c: { totalCount?: number; nodes: unknown[] } | null) => (c?.totalCount ?? 0) <= (c?.nodes.length ?? 0);
    // A bot's note that gave no reason (setuptools' merge queue notice) isn't anyone speaking.
    const spoke = comments.some(byTeam(team, pr)) || (pr.reviews?.nodes ?? []).some(byTeam(team, pr)) || !read(pr.comments) || !read(pr.reviews);
    return closer && !spoke ? "closed_silently" : "unexplained";
  }
  // The author's own last word often says why (pyjanitor #1714: "the
  // maintainers asked that the change be redirected to pandas-flavor"). Not
  // the AI pattern: an author mentioning ChatGPT is not being called out.
  const last = comments.filter((c) => c.author?.login === author).at(-1);
  if (last) {
    for (const [reason, re] of CLOSE_PATTERNS) if (reason !== "ai_generated" && saidPlainly(plain(last.body), re)) return reason;
  }
  const closedAt = Date.parse(pr.closedAt ?? "");
  const feedback = [...(pr.reviews?.nodes ?? []), ...comments].filter(byTeam(team, pr))
    .some((c) => !Number.isFinite(closedAt) || Date.parse(c.createdAt) <= closedAt);
  return feedback ? "author_withdrew_after_feedback" : "author_withdrew";
}

/** The window the PRs were read from, in days ago, and how many PRs GitHub counted in it. */
export type ProfileWindow = { minDays: number; maxDays: number; opened?: number };

/** A PR closed here because its change was merged in another review system counts as merged (Go reviews in
 *  Gerrit; gopherbot: "This PR is being closed because golang.org/cl/867362 has been merged"). */
// sqlalchemy's sqla-tester: "Gerrit review https://gerrit.sqlalchemy.org/c/sqlalchemy/sqlalchemy/+/7261 has been **merged**."
const MERGED_ELSEWHERE = /\bthis (?:pr|pull request) is being closed because\b[^\n]{0,200}\bhas been merged\b|\bgerrit review\s+\S+\s+has been\s+\**merged\b/i;
const closingNote = (pr: ProfilePr) => (pr.comments?.nodes ?? []).find((c) => MERGED_ELSEWHERE.test(c.body ?? ""))?.body ?? null;
const mergedElsewhere = (pr: ProfilePr): ProfilePr =>
  pr.state === "CLOSED" && closingNote(pr) ? { ...pr, state: "MERGED", mergedAt: pr.closedAt } : pr;
/** Where those PRs were reviewed: the host the closing note links to (go-review.googlesource.com), or null. */
function reviewedElsewhere(prs: ProfilePr[]): string | null {
  for (const pr of prs) {
    const host = /https?:\/\/([\w.-]+)\//.exec(closingNote(pr) ?? "")?.[1];
    if (host) return host;
  }
  return null;
}

/** The profile from the PRs (pure): every PR opened in the window, newest
 *  first, open ones included so slow outcomes count too. */
export function summarizeProfile(repo: string, read: ProfilePr[], now = new Date(), window: ProfileWindow = COHORT_WINDOWS[0]): RepoProfile {
  const prs = read.map(mergedElsewhere);
  const team = maintainersOf(prs);
  const human = prs.filter((pr) => !isBotAuthor(pr.author));
  const outside = human.filter((pr) => !pr.author?.login || !team.has(pr.author.login));
  const merged = outside.filter((pr) => pr.state === "MERGED");
  const closed = outside.filter((pr) => pr.state === "CLOSED");

  const reasons = new Map<CloseReason, ProfilePr[]>();
  const byUrl = new Map(prs.map((pr) => [pr.url.toLowerCase(), pr]));
  for (const pr of closed) {
    let reason = closeReason(pr, team);
    // black #5362-#5368: the close note only links the comment on #5361 that says why; read that PR's reason, one hop.
    const target = reason === "unexplained" ? byUrl.get(pointedAt(pr, team) ?? "") : undefined;
    if (target && target !== pr && !UNSTATED.has(closeReason(target, team))) reason = closeReason(target, team);
    reasons.set(reason, [...(reasons.get(reason) ?? []), pr]);
  }

  const reviewed = human.filter((pr) => maintainerText(pr, team).length > 0);
  const own = repo.split("/")[1];
  const asks = REVIEW_ASKS.map((ask) => {
    const re = REVIEW_PATTERNS.find(([a]) => a === ask)![1];
    // The maintainers' own words: one sentence per PR, outside contributors' PRs first.
    const quotes = [...reviewed].sort((a, b) => Number(outside.includes(b)) - Number(outside.includes(a))).flatMap((pr) => {
      const said = maintainerText(pr, team).map((t) => quoteFor(t, re, own)).find((q) => q !== null);
      return said ? [{ text: said, url: pr.url }] : [];
    }).slice(0, 2);
    return { ask, ...tally(reviewed, (pr) => maintainerText(pr, team).some((t) => askedFor(t, re, own))), quotes };
  }).filter((a) => a.count > 0).sort((a, b) => b.count - a.count);
  // What maintainers asked outside contributors for, on any topic: one
  // sentence per PR, verbatim, newest PRs first, no repeats.
  // Requests sharing most of their words are one request (pandas: "Once it reports LGTM, please leave a comment…" twice).
  const words = (q: string) => new Set(q.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  const sameAsk = (a: Set<string>, b: Set<string>) => [...a].filter((w) => b.has(w)).length / new Set([...a, ...b]).size >= 0.6;
  const seenAsks: Array<Set<string>> = [];
  const outsideAsks = [...outside].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).flatMap((pr) => {
    const said = maintainerText(pr, team).map(requestIn).find((q) => q !== null && !seenAsks.some((s) => sameAsk(s, words(q))));
    if (!said) return [];
    seenAsks.push(words(said));
    return [{ text: said, url: pr.url }];
  }).slice(0, MAX_VOICES);

  // Conventions need MIN_SAMPLE merged human PRs: one release PR is not a habit (earthpy).
  const humanMerged = human.filter((pr) => pr.state === "MERGED");
  const enough = humanMerged.length >= MIN_SAMPLE;
  const locations = new Map<string, ProfilePr[]>();
  for (const pr of humanMerged) {
    for (const l of new Set(paths(pr).map(changelogLocation).filter((x): x is string => x !== null))) locations.set(l, [...(locations.get(l) ?? []), pr]);
  }
  const [topLocation, locationPrs] = [...locations.entries()].sort((a, b) => b[1].length - a[1].length)[0] ?? [null, []];
  const changelogTally = enough && topLocation && locationPrs.length >= MIN_REPEATS ? tally(humanMerged, (pr) => locationPrs.includes(pr)) : null;
  // Titles as newcomers must write them: merged outside PRs (pyjanitor's
  // template asks them for [DOC]/[ENH] tags that maintainers skip).
  const titleFrom = merged.length >= MIN_SAMPLE ? "outside" : "all";
  const titled = titleFrom === "outside" ? merged : humanMerged;
  const title = titled.length >= MIN_SAMPLE ? titleConvention(titled.map((pr) => pr.title)) : "none";
  const signedOff = humanMerged.filter((pr) => (pr.commits?.nodes ?? []).some((c) => /^Signed-off-by: .+<[^>]+>/m.test(c.commit.message))).length;
  // What a newcomer waits for: outside PRs only.
  const responses = outside.map((pr) => firstResponseHours(pr, team)).filter((h): h is number => h !== null).sort((a, b) => a - b);
  const timed = responses.length >= MIN_SAMPLE;
  const days = merged.map((pr) => pr.mergedAt ? (Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 86_400_000 : NaN).filter(Number.isFinite);
  const created = prs.map((pr) => pr.createdAt).sort();
  const types = outside.map((pr) => [pr, prType(pr)] as const);
  // pyjanitor #1714: "Totally ok to use your agents". Said in review, so
  // reported as that, never as the project's policy.
  const reviewAiStatements = human.flatMap((pr) => maintainerText(pr, team).flatMap((text) => {
    const found = aiStatementIn(text);
    return found && found.stance !== "unknown" ? [{ stance: found.stance, excerpt: clipAtWord(found.excerpt, QUOTE_MAX), url: pr.url }] : [];
  })).slice(0, EXAMPLES);

  return {
    version: 2,
    rules: PROFILE_RULES,
    reviewAiStatements,
    reviewedAt: reviewedElsewhere(read),
    repo,
    computedAt: now.toISOString(),
    window: { from: created[0] ?? null, to: created.at(-1) ?? null, prs: prs.length, minDays: window.minDays, maxDays: window.maxDays, opened: Math.max(window.opened ?? 0, prs.length) },
    maintainers: team.size,
    outside: {
      merged: tally(outside, (pr) => pr.state === "MERGED"),
      closed: closed.length,
      open: tally(outside, (pr) => pr.state === "OPEN"),
      medianLinesMerged: round(median(merged.map(lines))),
      medianLinesClosed: round(median(closed.map(lines))),
      testsMerged: tally(merged, touchesTests),
      testsClosed: tally(closed, touchesTests),
      testsInline: testsInline([...merged, ...closed].map(paths)),
      linkedMerged: tally(merged, linked),
      linkedClosed: tally(closed, linked),
      medianDaysToMerge: round(median(days), 1),
      unanswered: tally(outside, (pr) => unanswered(pr, team)),
      byType: PR_TYPES.map((type) => ({ type, ...tally(types.filter(([, t]) => t === type).map(([pr]) => pr), (pr) => pr.state === "MERGED") }))
        .filter((t) => t.of > 0),
    },
    closeReasons: [...reasons.entries()]
      .map(([reason, list]) => ({ reason, count: list.length, of: closed.length, examples: list.slice(0, EXAMPLES).map((pr) => pr.url) }))
      // On a tie, a reason a maintainer gave before a close nobody explained (black: AI callouts, 2 each).
      .sort((a, b) => b.count - a.count || Number(UNSTATED.has(a.reason)) - Number(UNSTATED.has(b.reason))),
    reviewAsks: asks,
    outsideAsks,
    medianFirstResponseHours: timed ? round(median(responses), 1) : null,
    responseHours: {
      n: responses.length,
      q1: timed ? round(quantile(responses, 0.25), 1) : null,
      median: timed ? round(median(responses), 1) : null,
      q3: timed ? round(quantile(responses, 0.75), 1) : null,
    },
    conventions: {
      title,
      changelogPath: changelogTally ? topLocation : null,
      signOffShare: enough ? round(signedOff / humanMerged.length, 2) : null,
      merged: humanMerged.length,
      titleTally: title === "none" ? null : tally(titled, (pr) => TITLE_PATTERNS[title].test(pr.title.trim())),
      titleFrom,
      changelogTally,
    },
  };
}

export const CLOSE_REASON_TEXT: Record<CloseReason, string> = {
  not_assigned: "opened without being assigned to the issue first",
  duplicate: "a duplicate, or already fixed",
  in_progress: "a maintainer was already working on it",
  discuss_first: "maintainers wanted an issue or discussion first",
  out_of_scope: "out of scope or not wanted",
  deprecated: "the code it changed is being deprecated",
  elsewhere: "maintainers asked for the change in another project",
  stale: "went stale",
  ai_generated: "called out as AI-generated",
  too_many_prs: "closed for opening many PRs at once",
  against_guidelines: "closed for not following the contribution guidelines",
  failing_checks: "tests or CI failing",
  author_withdrew_after_feedback: "closed by its own author after a maintainer's comment or review",
  author_withdrew: "closed by its own author, with no maintainer comment",
  closed_silently: "closed by a maintainer without a comment",
  unexplained: "closed with no stated reason",
};

export const REVIEW_ASK_TEXT: Record<ReviewAsk, string> = {
  tests: "add or fix tests",
  // Also "trim the release note" (numpy): an entry to add or to fix.
  changelog: "add or fix a changelog entry",
  docs: "update the documentation or docstrings",
  style: "fix formatting or linting (run pre-commit)",
  typing: "add or fix type annotations",
  compatibility: "keep backwards compatibility or add a deprecation",
  rebase: "rebase or resolve conflicts",
  split: "split the change into smaller PRs",
  benchmark: "show benchmarks or check performance",
};

const PR_TYPE_TEXT: Record<PrType, string> = {
  translation: "translations", docs: "docs-only", tests: "tests-only", code: "code changes",
};

/** What to do before writing code, when the project closes PRs for skipping
 *  it: ask to be assigned, or agree the approach first. The comment is a draft
 *  for the contributor to finish and post themselves; opensrcer never posts. */
/** `count`/`of` when closed PRs show it; `written` when the project's own
 *  guide or PR template says it (which counts however few PRs it has). */
export type EngagementAdvice = {
  reason: "not_assigned" | "discuss_first"; count: number; of: number; comment: string;
  written?: { kind: ProcedureKind; path: string; text: string };
  /** One sentence saying why and what to do, for the scanner card, the harness and check_pr. */
  headline: string;
};

function adviceHeadline(reason: EngagementAdvice["reason"], count: number, of: number, written?: EngagementAdvice["written"], where = "on the issue"): string {
  const todo = reason === "not_assigned" ? "Ask to be assigned first, and wait for a yes." : `Agree the approach ${where} first, and wait for a yes.`;
  if (count > 0) {
    return reason === "not_assigned"
      ? `${count} of ${of} recently closed outside PRs here were opened without being assigned to the issue. ${todo}`
      : `${count} of ${of} recently closed outside PRs here were closed because the approach hadn't been agreed. ${todo}`;
  }
  return `The project's ${written!.path} asks for ${PROCEDURE_TEXT[written!.kind]} before a pull request. ${todo}`;
}

const ADVICE_COMMENTS: Record<EngagementAdvice["reason"], string> = {
  not_assigned: "Hi! I'd like to work on this. My plan: <one or two sentences on the fix>, with a test that reproduces the problem. Could you assign it to me?",
  discuss_first: "Hi! Before opening a pull request I'd like to check the approach: <one or two sentences on the fix>. Does that sound right, or would you prefer a different direction?",
};

/** What each written step asks for, as a phrase. */
export const PROCEDURE_TEXT: Record<ProcedureKind, string> = {
  approval: "a maintainer's approval",
  assignment: "being assigned to the issue",
  issue_first: "an issue to be opened",
  discussion: "the change to be discussed",
};

/** The advice: from close reasons that recur (MIN_REPEATS), else from the
 *  project's written procedure; assignment first. */
export function engagementAdvice(p: RepoProfile): EngagementAdvice | null {
  const written = p.aiPolicy?.procedures ?? [];
  // FastAPI's template: "Please start with a GitHub Discussion": the approach is agreed there, not on an issue.
  const where = written.some((w) => /\bgithub\s+discussions?\b/i.test(w.text)) ? "in a GitHub Discussion" : "on the issue";
  for (const reason of ["not_assigned", "discuss_first"] as const) {
    const r = p.closeReasons.find((x) => x.reason === reason);
    const rule = written.find((w) => (w.kind === "assignment") === (reason === "not_assigned"));
    if (r && r.count >= MIN_REPEATS) {
      return { reason, count: r.count, of: r.of, comment: ADVICE_COMMENTS[reason], ...(rule ? { written: rule } : {}), headline: adviceHeadline(reason, r.count, r.of, undefined, where) };
    }
  }
  const rule = written.find((w) => w.kind === "assignment") ?? written[0];
  if (!rule) return null;
  const reason = rule.kind === "assignment" ? "not_assigned" : "discuss_first";
  return { reason, count: 0, of: 0, comment: ADVICE_COMMENTS[reason], written: rule, headline: adviceHeadline(reason, 0, 0, rule, where) };
}

/** One readable finding with what backs it. */
export type Finding = { section: "start" | "wanted" | "outcomes" | "closed" | "review" | "pace" | "community" | "conventions"; text: string; examples: string[] };

const pct = (t: Tally) => `${Math.round((t.count / t.of) * 100)}%`;
const hoursText = (h: number) => h < 1 ? "an hour" : h < 1.5 ? "about an hour" : h < 48 ? `about ${Math.round(h)} hours` : `about ${Math.round(h / 24)} days`;
const dateText = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** "1–4 months ago": a window in days ago, in words. */
export function windowText(minDays: number, maxDays: number): string {
  const months = (d: number) => Math.max(1, Math.round(d / 30.44));
  return `${months(minDays)}–${months(maxDays)} months ago`;
}

/** The profile as sentences, for the page and the harness's agent context.
 *  A comparison is stated only when both sides have MIN_SAMPLE PRs; an
 *  absence (no PRs, no replies, no outside merges) is stated at any size. */
/** A pinned issue's title saying the project is winding down. ponytail: titles only; a notice
 *  in the README alone isn't read. */
const WINDING_DOWN = /\b(?:(?:soft[- ])?deprecat\w*|unmaintained|no longer (?:maintained|developed|supported)|end[- ]of[- ]life|winding down|maintenance mode|archiv\w*)\b/i;
/** A link to the project's contributing guide (CONTRIBUTING.md, GitHub's "contributing-ov-file" tab, a /contributing page). */
const LINKS_GUIDE = /https?:\/\/\S*contributing/i;
/** A pinned issue's title saying pull requests are closed or paused (fzf: "Temporarily closing the repository to new pull requests"). */
const PRS_PAUSED = /\b(?:clos\w*|paus\w*|freez\w*|not\s+accepting|no\s+longer\s+accept\w*|stop\w*\s+accepting)\b.{0,40}\b(?:pull\s+requests?|PRs?|contributions?)\b/i;

export function profileFindings(p: RepoProfile): Finding[] {
  const out: Finding[] = [];
  const when = windowText(p.window.minDays ?? COHORT_MIN_AGE_DAYS, p.window.maxDays ?? COHORT_MAX_AGE_DAYS);
  const s = p.status;
  if (s && (!s.pullRequestsEnabled || s.archived || s.mirror)) {
    const what = [!s.pullRequestsEnabled && "doesn't accept pull requests on GitHub", s.archived && "is archived (read-only)", s.mirror && "is a mirror"]
      .filter(Boolean).join(" and ");
    out.push({ section: "start", text: `This repository ${what}${s.elsewhere ? `; it points to ${s.elsewhere} instead` : ""}.`, examples: [] });
  } else if (s?.collaboratorsOnly) {
    out.push({ section: "start", text: "Only the project's collaborators can open pull requests here (a GitHub setting), so you can't open one yourself: offer your fix on the issue as a branch a maintainer can pull, and ask how they'd like it.", examples: [] });
  }
  if (p.reviewedAt) {
    out.push({ section: "start", text: `Pull requests here are reviewed in ${p.reviewedAt}: a bot closes the PR once its change is merged there. Read how the project uses it before opening one.`, examples: [] });
  }
  // A pinned notice that the project is winding down comes first (chrono: "Soft-deprecating chrono and chrono-tz").
  const windingDown = (p.wanted?.pinned ?? []).filter((x) => WINDING_DOWN.test(x.title));
  for (const x of windingDown) {
    out.push({ section: "start", text: `The maintainers have pinned "${x.title}": the project may be winding down. Read it, and check that fixes are still taken, before starting.`, examples: [x.url] });
  }
  const paused = (p.wanted?.pinned ?? []).filter((x) => !windingDown.includes(x) && PRS_PAUSED.test(x.title));
  for (const x of paused) {
    out.push({ section: "start", text: `The maintainers have pinned "${x.title}": pull requests may not be taken right now. Read it before starting.`, examples: [x.url] });
  }
  // Said already for a repository that takes no PRs (the Linux and Postgres mirrors).
  if (p.window.prs === 0 && s?.pullRequestsEnabled !== false) {
    out.push({ section: "start", text: `No pull requests opened ${when} were found, so nothing here is measured from this project's PRs.`, examples: [] });
  }
  // Outside PRs go unread (tqdm: 96 of 97 unanswered, 1 merged): said before work starts, not only under Pace.
  const silent = p.outside.unanswered;
  if (p.outside.merged.of >= MIN_SAMPLE && silent && silent.of > 0
    && p.outside.merged.count <= p.outside.merged.of * UNREVIEWED_MERGED_MAX && silent.count >= silent.of * UNREVIEWED_SILENT_MIN) {
    const merged = p.outside.merged.count;
    // serde: none of the cohort merged, but an outside PR was merged a week ago: "right now" would overstate it.
    const since = p.lastOutsideMerge?.at && p.window.to && p.lastOutsideMerge.at > p.window.to ? p.lastOutsideMerge.at : null;
    const lead = since ? `Outside PRs mostly go unreviewed here, though one was merged on ${dateText(since)}` : "Maintainers rarely review outside PRs here right now";
    out.push({ section: "start", text: `${lead}: ${silent.count} of ${silent.of} opened ${when} got no comment or review from a maintainer, and ${merged} ${merged === 1 ? "was" : "were"} merged. Before starting, ask on the issue whether a fix would be reviewed.`, examples: silent.examples });
  }
  const ai = p.aiPolicy;
  // A long policy sentence keeps its start and its end: the rule is often its last clause (matplotlib: "Good first
  // issues are intended to onboard newcomers …; therefore, pull requests that are AI generated will be closed").
  const clip = (t: string) => t.length <= QUOTE_MAX ? t : `${clipAtWord(t, QUOTE_MAX * 0.45)} ${t.slice(-QUOTE_MAX * 0.55).replace(/^\S*\s+/, "")}`;
  const quote = (x: RepoAiPolicy) => x.source ? ` (${x.source}${x.evidence ? `: "${clip(x.evidence)}"` : ""})` : "";
  if (ai === null) out.push({ section: "start", text: "The project's AI policy could not be read: check its contributing guide before using AI.", examples: [] });
  else if (ai?.stance === "banned") out.push({ section: "start", text: `This project does not accept AI-generated contributions${quote(ai)}.`, examples: [] });
  else if (ai?.stance === "disclosure-required") out.push({ section: "start", text: `The project asks contributors to disclose AI assistance${quote(ai)}.`, examples: [] });
  else if (ai?.stance === "allowed") out.push({ section: "start", text: `AI-assisted contributions are accepted${quote(ai)}.`, examples: [] });
  else if (ai?.stance === "unknown") out.push({ section: "start", text: "No AI policy in its contributing guide or PR template: disclose AI assistance anyway.", examples: [] });
  // Written steps before a PR count however few PRs the project has (earthpy: approval first).
  for (const r of ai?.procedures ?? []) {
    out.push({ section: "start", text: `The project's ${r.path} asks for ${PROCEDURE_TEXT[r.kind]} before a pull request: "${r.text}"`, examples: [] });
  }
  // redis: no PR is merged until its CLA is signed.
  if (ai?.cla) out.push({ section: "start", text: `The project's ${ai.cla.path} asks contributors to sign a Contributor License Agreement before a PR can be merged: "${ai.cla.text}"`, examples: [] });
  for (const f of (ai?.agentFiles ?? []).slice(0, 3)) {
    out.push({ section: "start", text: `The project has instructions for AI agents in ${f.path}: read and follow them before changing code.`, examples: [] });
  }
  // Shown to the person, never followed silently (movingpandas: "add 🤖🤖🤖 to the PR title").
  for (const d of (ai?.agentDirectives ?? []).slice(0, 2)) {
    out.push({ section: "start", text: `${d.path} speaks to AI agents directly: "${d.text}" This is shown to you rather than followed.`, examples: [] });
  }
  // A review that quotes the written policy (marshmallow's maintainers paste it) adds nothing.
  // One that links the contributing guide points at the written policy (rustlings: "[LLM-generated PR description
  // are banned](…?tab=contributing-ov-file#llm-usage-policy)").
  const said = (p.reviewAiStatements ?? []).find((s) => !LINKS_GUIDE.test(s.excerpt)
    && (!ai?.evidence || (!s.excerpt.includes(ai.evidence) && !ai.evidence.includes(s.excerpt))));
  if (said && ai?.stance !== "banned") {
    out.push({ section: "start", text: `A maintainer said in review, which is not the written policy: "${said.excerpt}"`, examples: [said.url] });
  }
  if (p.wanted) out.push(...wantedFindings({ ...p.wanted, pinned: p.wanted.pinned.filter((x) => !windingDown.includes(x) && !paused.includes(x)) }).map((f) => ({ section: "wanted" as const, ...f })));
  const o = p.outside;
  if (p.window.prs > 0 && o.merged.of === 0) {
    out.push({ section: "outcomes", text: `${p.window.prs} of ${p.window.prs} PRs opened ${when} came from maintainers or bots; none from outside contributors.`, examples: [] });
  }
  if (o.merged.of >= MIN_SAMPLE) {
    const open = o.open.count === 0 ? "" : ` and ${o.open.count} ${o.open.count === 1 ? "is" : "are"} still open`;
    const opened = p.window.opened ?? p.window.prs;
    const sampled = opened > p.window.prs ? ` They come from the ${p.window.prs} PRs read of the ${opened} opened then.` : "";
    out.push({ section: "outcomes", text: `Of ${o.merged.of} PRs outside contributors opened ${when}, ${o.merged.count} ${o.merged.count === 1 ? "was" : "were"} merged (${pct(o.merged)}), ${o.closed} closed${open}.${sampled}`, examples: o.merged.examples });
    if (o.open.count >= MIN_SAMPLE) {
      out.push({ section: "pace", text: `${pct(o.open)} of outside PRs are still open a month or more after they were opened.`, examples: o.open.examples });
    }
  }
  const types = (o.byType ?? []).filter((t) => t.of >= MIN_SAMPLE);
  if (types.some((t) => t.type !== "code") || types.length > 1) {
    const list = types.map((t) => `${PR_TYPE_TEXT[t.type]} ${t.count} of ${t.of} (${pct(t)})`).join(", ");
    out.push({ section: "outcomes", text: `By what they change, outside PRs were merged: ${list}.`, examples: types.find((t) => t.type !== "code")?.examples ?? types[0].examples });
  }
  // Silence, at any sample size: a newcomer's PR that nobody answered.
  if (o.unanswered && o.unanswered.count > 0) {
    out.push({ section: "pace", text: `${o.unanswered.count} of ${o.unanswered.of} outside PRs opened ${when} got no comment or review from a maintainer.`, examples: o.unanswered.examples });
  }
  const last = p.lastOutsideMerge;
  // rich: 100 read of 192 opened; #3941, opened in the window but not read, was merged. Say only what was read.
  const opened = p.window.opened ?? p.window.prs;
  const none = opened > p.window.prs ? `None of the ${o.merged.of} outside PRs read (of ${opened} PRs opened ${when})` : `No outside PR opened ${when}`;
  if (last?.at) out.push({ section: "outcomes", text: `${none} was merged; the last outside contributor's PR was merged on ${dateText(last.at)}.`, examples: last.url ? [last.url] : [] });
  else if (last && last.checked > 0) out.push({ section: "outcomes", text: `${none} was merged, nor any of the ${last.checked} most recently updated merged PRs.`, examples: [] });
  else if (last) out.push({ section: "outcomes", text: "GitHub shows no merged pull requests in this repository.", examples: [] });
  const both = o.merged.count >= MIN_SAMPLE && o.closed >= MIN_SAMPLE;
  if (both && o.medianLinesMerged !== null && o.medianLinesClosed !== null) {
    out.push({ section: "outcomes", text: `Merged outside PRs changed a median of ${o.medianLinesMerged} lines; closed ones, ${o.medianLinesClosed}.`, examples: [] });
  }
  // Rust: a low share may be tests inside the changed files (ratatui's 0%), so only a high one is said.
  if (both && !o.testsInline) {
    out.push({ section: "outcomes", text: `${pct(o.testsMerged)} of merged outside PRs touched tests, against ${pct(o.testsClosed)} of closed ones.`, examples: o.testsMerged.examples });
  } else if (both && o.testsMerged.count * 2 >= o.testsMerged.of) {
    out.push({ section: "outcomes", text: `${pct(o.testsMerged)} of merged outside PRs changed a test file, against ${pct(o.testsClosed)} of closed ones (Rust tests inside a changed source file aren't counted).`, examples: o.testsMerged.examples });
  }
  if (both) {
    out.push({ section: "outcomes", text: `${pct(o.linkedMerged)} of merged outside PRs were linked to an issue, against ${pct(o.linkedClosed)} of closed ones.`, examples: o.linkedMerged.examples });
  }
  if (o.closed >= MIN_SAMPLE) {
    for (const r of p.closeReasons.filter((r) => r.reason !== "unexplained").slice(0, 4)) {
      out.push({ section: "closed", text: `${r.count} of ${r.of} closed outside PRs: ${CLOSE_REASON_TEXT[r.reason]}.`, examples: r.examples });
    }
  }
  for (const a of p.reviewAsks.filter((a) => a.of >= MIN_SAMPLE && a.count >= MIN_REPEATS).slice(0, 5)) {
    out.push({ section: "review", text: `In ${pct(a)} of reviewed PRs, maintainers asked to ${REVIEW_ASK_TEXT[a.ask]}.`, examples: a.examples });
    const said = a.quotes?.[0];
    if (said) out.push({ section: "review", text: `In a maintainer's words: "${said.text}"`, examples: [said.url] });
  }
  // Any topic, verbatim: the trends a fixed list of categories misses.
  const quoted = new Set(out.filter((f) => f.section === "review").map((f) => f.text));
  for (const v of p.outsideAsks ?? []) {
    const text = `Asked of an outside contributor: "${v.text}"`;
    if (![...quoted].some((q) => q.includes(v.text))) out.push({ section: "review", text, examples: [v.url] });
  }
  // A version 1 profile has no sample size for its median: not stated.
  const r = p.responseHours;
  if (r && r.median !== null && r.q3 !== null) {
    out.push({ section: "pace", text: `A maintainer usually first responds within ${hoursText(r.median)} (half of the ${r.n} outside PRs that got a response); a quarter waited longer than ${hoursText(r.q3)}.`, examples: [] });
  }
  if (o.medianDaysToMerge !== null && o.merged.count >= MIN_SAMPLE) {
    out.push({ section: "pace", text: `Merged outside PRs took a median of ${o.medianDaysToMerge} days from opening to merge.`, examples: [] });
  }
  const c = p.conventions;
  const titled = c.titleTally ? ` (${c.titleTally.count} of ${c.titleTally.of} merged ${c.titleFrom === "outside" ? "outside " : ""}PRs)` : "";
  const titleExamples = c.titleTally?.examples ?? [];
  if (c.title === "issue") out.push({ section: "conventions", text: `PR titles start with the issue they fix ("gh-123: …", "Fixed #123 -- …")${titled}.`, examples: titleExamples });
  if (c.title === "conventional") out.push({ section: "conventions", text: `PR titles follow Conventional Commits ("fix: …", "feat(scope): …")${titled}.`, examples: titleExamples });
  if (c.title === "prefix") out.push({ section: "conventions", text: `PR titles start with the area they touch ("area: what changed")${titled}.`, examples: titleExamples });
  if (c.title === "bracket") out.push({ section: "conventions", text: `PR titles start with a tag in brackets ("[area] what changed")${titled}.`, examples: titleExamples });
  // Stated as a count, not an instruction: 3 of 52 (pydantic's release PRs) is no habit for contributors.
  const cl = c.changelogTally;
  if (c.changelogPath && cl) out.push({ section: "conventions", text: `${cl.count} of ${cl.of} merged PRs added a changelog entry, in ${c.changelogPath}.`, examples: cl.examples });
  else if (c.changelogPath) out.push({ section: "conventions", text: `Changelog entries go in ${c.changelogPath}.`, examples: [] });
  if (c.signOffShare !== null && c.signOffShare >= 0.6) out.push({ section: "conventions", text: 'Commits are signed off ("Signed-off-by:", git commit -s).', examples: [] });
  if (p.community) out.push(...communityFindings(p.community).map((f) => ({ section: "community" as const, ...f })));
  return out;
}

/** The window: PRs opened between these many days ago. Old enough that slow
 *  reviews have had a month to happen; recent enough to be today's norms. */
export const COHORT_MIN_AGE_DAYS = 30;
export const COHORT_MAX_AGE_DAYS = 120;
/** A quiet project is read further back, a window at a time, until it has
 *  this many human PRs (nbQA: 5 in four months; earthpy: 3). */
export const COHORT_ENOUGH_PRS = 20;
export const COHORT_WINDOWS: readonly ProfileWindow[] = [
  { minDays: COHORT_MIN_AGE_DAYS, maxDays: COHORT_MAX_AGE_DAYS },
  { minDays: COHORT_MIN_AGE_DAYS, maxDays: 365 },
  { minDays: COHORT_MIN_AGE_DAYS, maxDays: 730 },
];

/** Each window is read in this many equal slices, PROFILE_SAMPLE / COHORT_SLICES
 *  newest PRs from each: newest-first over the whole window would be one busy
 *  week (pandas: three days of Hacktoberfest). */
export const COHORT_SLICES = 3;
/** Largest extra page read when a slice has more PRs than its share and others left budget. */
const PAGE_MAX = 50;
/** Merged PRs scanned for the last outside merge. */
const LAST_MERGE_SCAN = 50;

/** One search per slice of the window, newest slice first. Exported for tests. */
export function cohortQueries(owner: string, name: string, now: Date, window: ProfileWindow = COHORT_WINDOWS[0]): string[] {
  const day = (ago: number) => new Date(now.getTime() - ago * 86_400_000).toISOString().slice(0, 10);
  const edge = (i: number) => window.minDays + Math.round((i * (window.maxDays - window.minDays)) / COHORT_SLICES);
  return Array.from({ length: COHORT_SLICES }, (_, i) =>
    // Search date ranges include both ends: older slices stop a day short of
    // the newer slice's first day, so no PR is read twice.
    `repo:${owner}/${name} is:pr created:${day(edge(i + 1))}..${day(i === 0 ? edge(i) : edge(i) + 1)} sort:created-desc`);
}

const QUERY = `query RepoProfile($owner: String!, $name: String!, $q: String!, $n: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) { nameWithOwner hasPullRequestsEnabled pullRequestCreationPolicy isArchived isMirror mirrorUrl homepageUrl }
  search(query: $q, type: ISSUE, first: $n, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number url title state createdAt closedAt mergedAt additions deletions changedFiles authorAssociation
        author { login __typename }
        mergedBy { login __typename }
        labels(first: 10) { nodes { name } }
        closingIssuesReferences { totalCount }
        files(first: 60) { nodes { path } }
        commits(last: 3) { nodes { commit { message } } }
        reviews(first: 8) { totalCount nodes { createdAt body authorAssociation author { login __typename } comments(first: 6) { nodes { body } } } }
        comments(last: 6) { totalCount nodes { createdAt body authorAssociation author { login __typename } } }
        timelineItems(itemTypes: [CLOSED_EVENT], last: 1) { nodes { ... on ClosedEvent { actor { login __typename } } } }
      }
    }
  }
}`;

const MERGES_QUERY = `query RepoProfileMerges($q: String!, $n: Int!) {
  search(query: $q, type: ISSUE, first: $n) {
    nodes { ... on PullRequest { url mergedAt authorAssociation author { login __typename } mergedBy { login __typename } } }
  }
}`;

type RepoNode = { nameWithOwner: string; hasPullRequestsEnabled?: boolean; pullRequestCreationPolicy?: string | null; isArchived?: boolean; isMirror?: boolean; mirrorUrl?: string | null; homepageUrl?: string | null };
type Search = { issueCount?: number; nodes: ProfilePr[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
type Data = { repository: RepoNode | null; search: Search };
type MergeNode = Pick<ProfilePr, "url" | "mergedAt" | "authorAssociation" | "author" | "mergedBy">;

// A forge link down to owner/repo; bare hosts and badge subdomains
// (get-it-on.codeberg.org) are not a project's new home.
const ELSEWHERE = /https?:\/\/(?:codeberg\.org|gitlab\.com|(?:git\.)?sr\.ht)(?:\/[\w.~-]+){1,2}/i;

const README_QUERY = `query RepoReadme($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    md: object(expression: "HEAD:README.md") { ... on Blob { text } }
    rst: object(expression: "HEAD:README.rst") { ... on Blob { text } }
  }
}`;

/** The first forge link in the README: a project that left GitHub usually
 *  says where it went there (movingpandas: Codeberg). */
async function readmeElsewhere(client: GitHubClient, repo: string): Promise<string | null> {
  const [owner, name] = repo.split("/");
  type Blob = { text?: string } | null;
  const data = await client.graphql<{ repository: { md: Blob; rst: Blob } | null }>(README_QUERY, { owner, name });
  const text = data?.repository?.md?.text ?? data?.repository?.rst?.text ?? "";
  return ELSEWHERE.exec(text)?.[0] ?? null;
}

function statusOf(r: RepoNode): RepoStatus {
  return {
    pullRequestsEnabled: r.hasPullRequestsEnabled !== false,
    collaboratorsOnly: r.pullRequestCreationPolicy === "COLLABORATORS_ONLY",
    archived: r.isArchived === true,
    mirror: r.isMirror === true,
    elsewhere: (r.isMirror && r.mirrorUrl) || ELSEWHERE.exec(r.homepageUrl ?? "")?.[0] || null,
  };
}

/** RepoNotFoundError only when GitHub's REST API agrees the repository is gone; otherwise `fetchError()`.
 *  GraphQL has answered "no repository" for a moment for nodejs/node, and "not found" tells a user the
 *  repository doesn't exist where "try again" was true. */
export async function confirmMissing(client: GitHubClient, repo: string, fetchError: () => Error): Promise<Error> {
  const [owner, name] = repo.split("/");
  try {
    await client.request("GET /repos/{owner}/{repo}", { owner: owner!, repo: name! });
  } catch (error) {
    if ((error as { status?: number }).status === 404) return new RepoNotFoundError(repo);
  }
  return fetchError();
}

/** Read and summarize, no cache. Throws RepoNotFoundError or RepoProfileFetchError. */
export async function fetchRepoProfile(client: GitHubClient, repo: string, now = new Date()): Promise<RepoProfile> {
  const [owner, name] = splitRepo(repo);
  const missing = (cause?: unknown) => confirmMissing(client, repo, () => new RepoProfileFetchError(repo, cause));
  const perSlice = Math.ceil(PROFILE_SAMPLE / COHORT_SLICES);
  // Search doesn't follow a moved repository (facebook/react is react/react
  // now), so the first search runs under the name given, and if GitHub knows
  // the repository by another name, it and the rest are read under that one.
  let canonical = `${owner}/${name}`;
  let status = null as RepoStatus | null; // set by search(); the cast keeps TS from narrowing it to null
  const search = async (slice: number, window: ProfileWindow, n: number, cursor: string | null): Promise<Search> => {
    for (;;) {
      const [o, nm] = canonical.split("/");
      let data: Data;
      try {
        data = await client.graphql<Data>(QUERY, { owner: o, name: nm, q: cohortQueries(o, nm, now, window)[slice], n, cursor });
      } catch (error) {
        // GitHub answers a repository that doesn't exist with a NOT_FOUND error, not empty data.
        if ((error as { errors?: Array<{ type?: string; path?: unknown[] }> }).errors?.some((e) => e.type === "NOT_FOUND" && e.path?.[0] === "repository")) throw await missing(error);
        throw new RepoProfileFetchError(repo, error);
      }
      if (!data?.repository) throw await missing();
      if (data.repository.nameWithOwner.toLowerCase() !== canonical.toLowerCase()) {
        if (canonical.toLowerCase() !== `${owner}/${name}`.toLowerCase()) throw new RepoProfileFetchError(repo); // moved twice: stop
        canonical = data.repository.nameWithOwner;
        continue; // read this slice again under the current name
      }
      canonical = data.repository.nameWithOwner; // GitHub's spelling of the name
      status ??= statusOf(data.repository);
      // Search hits that are not PRs come back as empty objects.
      return { ...data.search, nodes: data.search.nodes.filter((node) => typeof node?.number === "number") };
    }
  };
  // Each slice's newest perSlice PRs; budget a quiet slice left over goes to
  // a busy one, a page at a time (pyjanitor: 48 PRs in one slice, 5 in another).
  const readWindow = async (window: ProfileWindow) => {
    const slices: Search[] = [];
    for (let i = 0; i < COHORT_SLICES; i++) slices.push(await search(i, window, perSlice, null));
    const prs = slices.flatMap((s) => s.nodes);
    let spare = PROFILE_SAMPLE - prs.length;
    for (const [i, slice] of slices.entries()) {
      let { hasNextPage, endCursor } = slice.pageInfo;
      while (spare > 0 && hasNextPage && endCursor) {
        const more = await search(i, window, Math.min(spare, PAGE_MAX), endCursor);
        if (!more.nodes.length) break;
        prs.push(...more.nodes);
        spare -= more.nodes.length;
        ({ hasNextPage, endCursor } = more.pageInfo);
      }
    }
    return { prs, window: { ...window, opened: slices.reduce((sum, s) => sum + (s.issueCount ?? 0), 0) } };
  };
  const humans = (prs: ProfilePr[]) => prs.filter((pr) => !isBotAuthor(pr.author)).length;
  // Widen while short of human PRs, keeping the window that has the most
  // (the narrower on a tie): a bot-flooded wider window can hold fewer.
  let read = await readWindow(COHORT_WINDOWS[0]);
  let best = humans(read.prs);
  for (const window of COHORT_WINDOWS.slice(1)) {
    // A project that takes no PRs here has no norms to read further back.
    const closedToPrs = status !== null && (!status.pullRequestsEnabled || status.archived || status.mirror);
    if (best >= COHORT_ENOUGH_PRS || closedToPrs) break;
    const wider = await readWindow(window);
    if (humans(wider.prs) > best) [read, best] = [wider, humans(wider.prs)];
  }
  const profile = summarizeProfile(canonical, read.prs, now, read.window);
  // The policy, the invitations and the community are part of the profile, but
  // a profile without one still helps: each failure is logged and marked unread (null).
  const unread = (what: string) => (error: unknown) => {
    console.warn(`[repo-profile] ${what} of ${canonical} unread:`, error instanceof Error ? error.message : error);
    return null;
  };
  if (status && !status.elsewhere && (!status.pullRequestsEnabled || status.archived)) {
    status.elsewhere = await readmeElsewhere(client, canonical).catch(unread("README"));
  }
  profile.status = status ?? undefined;
  // No outside merge in the window: when was the last one? One small search.
  if (profile.outside.merged.count === 0 && status?.pullRequestsEnabled !== false) {
    profile.lastOutsideMerge = await lastOutsideMerge(client, repo, canonical, maintainersOf(read.prs));
  }
  const [o, n] = canonical.split("/");
  const [aiPolicy, wanted, community] = await Promise.all([
    fetchAiPolicy(client, canonical).catch(unread("AI policy")),
    fetchWanted(client, o, n, now).catch(unread("invitations")),
    fetchCommunity(client, o, n, now, maintainersOf(read.prs)).catch(unread("community")),
  ]);
  return { ...profile, aiPolicy, wanted, community };
}

/** The newest merge of an outside PR among the most recently updated merged
 *  PRs (search can't sort by merge date).
 *  ponytail: a merge older than the LAST_MERGE_SCAN most recently updated is reported as none; page if that misleads. */
async function lastOutsideMerge(client: GitHubClient, repo: string, canonical: string, team: Set<string>): Promise<NonNullable<RepoProfile["lastOutsideMerge"]>> {
  let nodes: MergeNode[];
  try {
    const data = await client.graphql<{ search: { nodes: MergeNode[] } }>(MERGES_QUERY, { q: `repo:${canonical} is:pr is:merged sort:updated-desc`, n: LAST_MERGE_SCAN });
    nodes = (data?.search?.nodes ?? []).filter((x) => typeof x?.mergedAt === "string");
  } catch (error) {
    throw new RepoProfileFetchError(repo, error);
  }
  const everyone = new Set([...team, ...maintainersOf(nodes.map((x) => ({ ...x, state: "MERGED" }) as ProfilePr))]);
  const outside = nodes.filter((x) => !isBotAuthor(x.author) && !everyone.has(x.author!.login))
    .sort((a, b) => Date.parse(b.mergedAt!) - Date.parse(a.mergedAt!));
  return { at: outside[0]?.mergedAt ?? null, url: outside[0]?.url ?? null, checked: nodes.length };
}

/** The stored profile if fresh, else read from GitHub and stored on the repo's
 *  row. `refresh` skips the stored copy. */
export async function repoProfile(db: Db, client: GitHubClient, repo: string, opts: { now?: Date; refresh?: boolean } = {}): Promise<RepoProfile> {
  const now = opts.now ?? new Date();
  const [owner, name] = splitRepo(repo);
  const [row] = await db.select({ id: repos.id, profile: repos.profile, profiledAt: repos.profiledAt }).from(repos)
    .where(and(sql`lower(${repos.owner}) = ${owner.toLowerCase()}`, sql`lower(${repos.name}) = ${name.toLowerCase()}`)).limit(1);
  const stored = row?.profile as RepoProfile | undefined;
  // Only the AI policy: check_pr warns from it. A missing `wanted` or
  // `community` costs a hint, not worth re-reading the whole profile for.
  const ttl = stored?.aiPolicy === null ? PARTIAL_PROFILE_TTL_MS : PROFILE_TTL_MS;
  if (!opts.refresh && stored && stored.rules === PROFILE_RULES && row.profiledAt && now.getTime() - row.profiledAt.getTime() < ttl) {
    return stored;
  }
  const profile = await fetchRepoProfile(client, repo, now);
  const [canonicalOwner, canonicalName] = profile.repo.split("/");
  await db.insert(repos).values({ owner: canonicalOwner, name: canonicalName, profile, profiledAt: now })
    .onConflictDoUpdate({ target: [repos.owner, repos.name], set: { profile, profiledAt: now } });
  // A moved or renamed repo: the old name keeps a copy too, or every call
  // under it would miss the cache and read the whole profile again.
  if (profile.repo.toLowerCase() !== `${owner}/${name}`.toLowerCase()) {
    if (row) await db.update(repos).set({ profile, profiledAt: now }).where(eq(repos.id, row.id));
    else await db.insert(repos).values({ owner, name, profile, profiledAt: now })
      .onConflictDoUpdate({ target: [repos.owner, repos.name], set: { profile, profiledAt: now } });
  }
  return profile;
}

/** For tests: the row a profile was stored on. */
export async function storedProfile(db: Db, owner: string, name: string): Promise<RepoProfile | null> {
  const [row] = await db.select({ profile: repos.profile }).from(repos).where(and(eq(repos.owner, owner), eq(repos.name, name))).limit(1);
  return (row?.profile as RepoProfile | undefined) ?? null;
}
