import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { openDb, type DbConnection } from "../db/client";
import { migrateDb } from "../db/migrate";
import { repos } from "../db/schema";
import type { GitHubClient } from "../gh";
import {
  askedFor, clipAtWord, closeReason, quoteFor, requestIn, MAX_VOICES, cohortQueries, COHORT_SLICES, COHORT_WINDOWS, engagementAdvice, fetchRepoProfile, maintainersOf, MIN_SAMPLE, prType,
  PARTIAL_PROFILE_TTL_MS, profileFindings, PROFILE_RULES, repoProfile, RepoNotFoundError, RepoProfileFetchError, storedProfile, summarizeProfile, windowText,
  type CloseReason, type PrType, type ProfilePr, type RepoProfile,
} from "../repo-profile";

const MAINT = { login: "maint" };
const T0 = "2026-10-01T00:00:00Z";
const hoursAfter = (h: number) => new Date(Date.parse(T0) + h * 3_600_000).toISOString();
const say = (body: string, author: { login: string; __typename?: string } = MAINT, authorAssociation = "CONTRIBUTOR", createdAt = "2026-10-02T00:00:00Z") =>
  ({ createdAt, body, authorAssociation, author });

let n = 0;
type Opts = Partial<ProfilePr> & { maintainerSays?: string[]; reviewSays?: string[]; tests?: boolean; issue?: boolean; login?: string; paths?: string[] };
/** A PR from an outside contributor, merged by "maint" unless `state` says otherwise. */
function pr(o: Opts = {}): ProfilePr {
  n++;
  const login = o.login ?? `contributor${n}`;
  const state = o.state ?? "MERGED";
  return {
    number: n, url: `https://github.com/acme/app/pull/${n}`, title: `fix: thing ${n}`, state,
    mergedBy: state === "MERGED" ? MAINT : null,
    createdAt: T0, closedAt: state === "OPEN" ? null : "2026-10-03T00:00:00Z", mergedAt: state === "MERGED" ? "2026-10-03T00:00:00Z" : null,
    additions: 20, deletions: 5, changedFiles: 2, authorAssociation: "CONTRIBUTOR", author: { login },
    labels: { nodes: [] }, closingIssuesReferences: { totalCount: o.issue ? 1 : 0 },
    files: { nodes: (o.paths ?? ["src/a.py", ...(o.tests ? ["tests/test_a.py"] : [])]).map((path) => ({ path })) },
    commits: { nodes: [{ commit: { message: "fix" } }] },
    reviews: { nodes: (o.reviewSays ?? []).map((body) => ({ ...say(body), comments: { nodes: [] } })) },
    comments: { nodes: (o.maintainerSays ?? []).map((body) => say(body)) },
    // Closed PRs are closed by the maintainer unless a test says otherwise.
    timelineItems: { nodes: state === "CLOSED" ? [{ actor: MAINT }] : [] },
    ...o,
  };
}
const closedPr = (o: Opts = {}) => pr({ state: "CLOSED", ...o });
const openPr = (o: Opts = {}) => pr({ state: "OPEN", ...o });
/** Closed by its own author ("self"), with these comments. */
const withdrawn = (comments: ReturnType<typeof say>[]) => closedPr({ login: "self", timelineItems: { nodes: [{ actor: { login: "self" } }] }, comments: { nodes: comments } });
const SELF = { login: "self" };
const TEAM = new Set(["maint"]);
const BOT = { login: "github-actions", __typename: "Bot" };

const REASONS: Array<[string, ProfilePr | Opts, CloseReason]> = [
  ["not assigned (pydantic's bot)", { comments: { nodes: [say("@x You do not have permission to open a PR without being assigned to the issue.", BOT)] } }, "not_assigned"],
  ["bypassing assignment", { maintainerSays: ["Please don't bypass issue assignment."] }, "not_assigned"],
  ["a duplicate", { maintainerSays: ["Thanks! This is a duplicate of #12."] }, "duplicate"],
  // Negated just before: not the reason given.
  ["not a duplicate, but not wanted", { maintainerSays: ["This isn't a duplicate of #12, but we won't fix it."] }, "out_of_scope"],
  ["won’t fix, curly apostrophe", { maintainerSays: ["Thanks, but we won’t fix this."] }, "out_of_scope"],
  ["superseded", { maintainerSays: ["Closing in favour of #40."] }, "duplicate"],
  ["discuss first", { maintainerSays: ["Please open an issue first so we can discuss the design."] }, "discuss_first"],
  ["out of scope", { maintainerSays: ["This is out of scope for the project."] }, "out_of_scope"],
  ["stale bot", { comments: { nodes: [say("This PR is stale because it has had no activity.", BOT)] } }, "stale"],
  ["AI-generated", { maintainerSays: ["This looks AI-generated; we don't accept these."] }, "ai_generated"],
  ["textual: an AI policy violation", { maintainerSays: ["Your PR has been closed due to a AI policy violation.\n\nPlease read the following before submitting further PRs.\n\nhttps://github.com/Textualize/textual/blob/main/AI_POLICY.md"] }, "ai_generated"],
  ["violates the AI policy", { maintainerSays: ["Closing: this violates our AI policy."] }, "ai_generated"],
  // typer: the maintainer closes with a review, not a comment.
  ["typer: guidelines, in a review", { reviewSays: ["Closing, violates the [guidelines](https://tiangolo.com/open-source/contributing/) on user contributions."] }, "against_guidelines"],
  ["typer: cf guidelines", { reviewSays: ["Closing, cf contribution guidelines."] }, "against_guidelines"],
  ["typer: discussed but not approved", { reviewSays: ["Closing as violating the contribution guidelines - this has been discussed but not approved for a PR."] }, "discuss_first"],
  ["typer: open a discussion thread", { reviewSays: ["Closing this as it's violating the contribution guidelines and is not passing CI. Please, read the contribution guidelines first and open a discussion thread 🙏"] }, "discuss_first"],
  ["a review that only approves explains nothing", { reviewSays: ["LGTM"] }, "unexplained"],
  // rich: a flat no, and the policy file by another extension.
  ["rich: no thank you", { maintainerSays: ["No thank you. Please don't contribute any more examples."] }, "out_of_scope"],
  ["rich: pointless", { maintainerSays: ["It is test code. These changes are pointless."] }, "out_of_scope"],
  ["rich: ignored AI_POLICY.txt", { maintainerSays: ["@x You have ignored AI_POLICY.txt"] }, "ai_generated"],
  ["rich: open a discussion", { maintainerSays: ["Please open a discussion for this."] }, "discuss_first"],
  // poetry.
  ["poetry: not interested", { maintainerSays: ["We are not interested in adding any example of CI config in the docs."] }, "out_of_scope"],
  ["poetry: I'm not interested", { maintainerSays: ["I'm not interested in maintaining this."] }, "out_of_scope"],
  ["poetry: dead draft", { maintainerSays: ["Dead draft"] }, "stale"],
  // pallets: the policy page's link alone, without the "rejected AI" label.
  ["pallets: the AI policy page", { maintainerSays: ["https://palletsprojects.com/contributing/llm-ai"] }, "ai_generated"],
  ["a contributing page on something else", { maintainerSays: ["https://palletsprojects.com/contributing/aiohttp-notes"] }, "unexplained"],
  // pip: its AI-policy label and the ways its maintainers say it; a PR already open; not looking for PRs.
  ["pip: the AI policy label", { labels: { nodes: [{ name: "resolution: AI policy" }] } }, "ai_generated"],
  ["prettier: agentscan's automation label", { labels: { nodes: [{ name: "agentscan:automation-signals" }] } }, "ai_generated"],
  ["prettier: agentscan's mixed label says too little", { labels: { nodes: [{ name: "agentscan:mixed-signals" }] } }, "closed_silently"],
  ["pip: contravenes the AI policy", { maintainerSays: ["Hello!  While we appreciate your interest in contributing to pip, your contribution does not meet our quality bar or otherwise contravenes our [AI policy](https://github.com/pypa/pip/blob/main/AI_POLICY.md)."] }, "ai_generated"],
  ["pip: not compliant", { maintainerSays: ["Thanks, but I believe this PR will cause performance regressions, and I suspect it's not compliant with our AI policy."] }, "ai_generated"],
  ["pip: not compliance", { maintainerSays: ["Thanks, but I believe this PR causes other regressions, and I suspect it is not compliance with our AI policy. I will open a fix shortly."] }, "ai_generated"],
  ["pip: doesn't comply", { maintainerSays: ["I don't think this complies with our AI policy so I'm closing it."] }, "ai_generated"],
  ["pip: an LLM coded PR", { maintainerSays: ["See https://github.com/pypa/pip/issues/13984#issuecomment-5061386990. We don't need a LLM coded PR here."] }, "ai_generated"],
  ["pip: banned before", { maintainerSays: ["Closing this PR because it does not align with the design discussions in the issue, and because there was a specific maintainer request that contributions for this change not be generated using LLMs. The author has also previously been banned for submitting AI-generated PRs."] }, "ai_generated"],
  ["generated using an LLM", { maintainerSays: ["This was clearly generated using an LLM."] }, "ai_generated"],
  ["complying with the AI policy is no reason", { maintainerSays: ["Thanks, this complies with our AI policy; closing as we went another way."] }, "unexplained"],
  ["pip: an open PR already", { maintainerSays: ["There's already an open PR for this: #13936. Please check the issue more closely before opening a PR next time."] }, "duplicate"],
  ["pip: a PR already opened", { maintainerSays: ["There has already been a PR opened for this: https://github.com/pypa/pip/pull/14233."] }, "duplicate"],
  ["pip: a fix already opened", { maintainerSays: ["Thanks for the contribution, but I think @notatallshaw has already opened a fix for this."] }, "duplicate"],
  ["pip: not looking for PRs", { maintainerSays: ["We are not currently looking for PRs on this issue. The way forward is almost certainly to follow PEP 766."] }, "out_of_scope"],
  // fastify: the issue was resolved by another PR.
  ["fastify: resolved with PR #N", { maintainerSays: ["The issue #6818 has been resolved with PR #7143. Thanks for the contribution!"] }, "duplicate"],
  ["fastify: resolved in this PR: link", { maintainerSays: ["This issue https://github.com/fastify/fastify/issues/6974 is resolved in this PR: https://github.com/fastify/fastify/pull/6975  Thanks for the contribution!"] }, "duplicate"],
  // axum: a close note that is only another PR's number; one that mentions a number among other words isn't.
  ["axum: a bare number", { maintainerSays: ["#3961 "] }, "duplicate"],
  ["see #N", { maintainerSays: ["See #3961."] }, "duplicate"],
  ["a number among other words", { maintainerSays: ["This touches the same code as #3961, thanks."] }, "unexplained"],
  // fastapi: not needed, deliberately excluded, done by automation.
  ["fastapi: not needed", { maintainerSays: ["Thanks, but `uv sync` adds a gitignore file inside the `.venv` folder. So this is not needed"] }, "out_of_scope"],
  ["fastapi: intentionally excluded", { maintainerSays: ["Thanks, but we are using automated workflow for translations, and these pages are intentionally excluded from the list of pages to translate"] }, "out_of_scope"],
  ["fastapi: an automated workflow", { maintainerSays: ["Thanks, but we have automated CI workflow to update translations. See https://github.com/fastapi/fastapi/blob/master/.github/workflows/translate.yml"] }, "out_of_scope"],
  // django-rest-framework, in a review.
  ["drf: a useless PR", { reviewSays: ["this is a useless pr. with merged conflicts. please do not open such pr"] }, "out_of_scope"],
  // requests: a kind of PR the project doesn't take.
  ["requests: won't take stylistic PRs", { maintainerSays: ["Hi @x, we generally won't take stylistic PRs as they're largely subjective and tend to lead to unnecessary commit churn."] }, "out_of_scope"],
  // marshmallow: vibe-coded already; PRs now need the issue assigned.
  ["marshmallow: vibe-coded", { maintainerSays: ["Your AI assistant should have noticed that this had already been vibe-coded in #3073."] }, "ai_generated"],
  ["marshmallow: require issue assignment", { maintainerSays: ["The underlying issue #1257 has been reopened. PRs will now require issue assignment."] }, "not_assigned"],
  // black: many PRs at once.
  ["black: >10 PRs at once", { maintainerSays: ["You opened >10 PRs at once with insufficient descriptions.\n\nI am going to close all the PRs you opened today. If you wish to contribute, please limit yourself to a small number (probably 1-2) of concurrently open PRs."] }, "too_many_prs"],
  ["opened 16 PRs in under an hour", { maintainerSays: ["This account opened 16 PRs in under an hour across unrelated projects."] }, "too_many_prs"],
  // fd: handled elsewhere or another way, much like another PR; not needed, not the approach.
  ["fd: handled by #N", { maintainerSays: ["I think this was handled by #2191 "] }, "duplicate"],
  ["fd: addressed a different way", { maintainerSays: ["This was addressed a different way"] }, "duplicate"],
  ["fd: similar to #N", { maintainerSays: ["This looks pretty similar to #2012  but for some reason has two different placeholders that are basically identical."] }, "duplicate"],
  ["fd: not really necessary", { maintainerSays: ["I don't think this is really necessary given that `--hyper` is an undocumented alias."] }, "out_of_scope"],
  ["fd: not a good approach", { maintainerSays: ["I don't think this is a good approach to fixing this. See my comments in the issue."] }, "out_of_scope"],
  // cli/cli: its bot says why before a maintainer closes it; a bot routing it to review gives no reason.
  ["cli: no help-wanted issue", { comments: { nodes: [say("Thanks for your pull request! Unfortunately, it doesn't meet the requirements for review:\n\n - None of the referenced issues have the `help wanted` label\n\n**Please update your PR to address the above.** This PR will be automatically closed in **4 days** if these requirements are not met.", BOT)] } }, "discuss_first"],
  ["cli: large change without an issue", { comments: { nodes: [say("Thanks for your pull request! This is a large change (1301 lines across 19 files) that doesn't reference a `help wanted` issue. Large feature PRs require prior discussion in an issue before implementation.", BOT)] } }, "discuss_first"],
  ["cli: routed to review, then closed", { comments: { nodes: [say("Thanks for your pull request! While it doesn't meet all of our standard requirements, it appears to be a small, focused contribution and has been routed to the team for review.", BOT)] } }, "closed_silently"],
  // pytest: its maintainers' notes, some written with Claude Code and saying so; the credit line is no reason.
  ["pytest: unattended AI", { maintainerSays: ["🤖 Written by Claude Opus 5.5 via Claude Code for the PR author; I prompted it, it did the work, I read it.\n\nClosing as unattended AI output under our AI contributions policy."] }, "ai_generated"],
  ["pytest: unattended agent", { maintainerSays: ["unattended agent"] }, "ai_generated"],
  ["pytest: AI misconduct", { maintainerSays: ["Ai misconduct"] }, "ai_generated"],
  ["pytest: AI farming", { maintainerSays: ["Closing as AI farming. This account runs an OpenAI Codex pipeline across dozens of unrelated projects."] }, "ai_generated"],
  ["pytest: not sure a human looked", { maintainerSays: ["Uh, no? I'm not sure if a human ever looked at this, because also your PR currently adds almost 475k lines of stuff."] }, "ai_generated"],
  ["pytest: missing discussion", { maintainerSays: ["just no - this is a deep topic with missing discussion"] }, "discuss_first"],
  ["pytest: no human review",{ maintainerSays: ["Given the GitHub history of the author, I doubt actual human review of anything has taken place."] }, "ai_generated"],
  ["pytest: this duplicates #N", { maintainerSays: ["Thanks, but this duplicates #15201, which was already being handled in #15205."] }, "duplicate"],
  ["pytest: already has an open PR", { maintainerSays: ["Thanks, but #14998 already has an open PR with the same fix, #15078."] }, "duplicate"],
  ["pytest: an existing PR", { maintainerSays: ["There is an existing PR for it: #15245"] }, "duplicate"],
  ["pytest: a copy", { maintainerSays: ["1:1 exact copy of someone else's contribution at #14908 without any attribution."] }, "duplicate"],
  ["pytest: on purpose, credited to Claude Code", { maintainerSays: ["🤖 Written by Claude Opus 5.5 via Claude Code for the pytest maintainers; I prompted it, it did the work, I read it.\n\nThanks for the PR, but I'm closing it. `request.node` is left untyped on purpose.\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_"] }, "out_of_scope"],
  ["pytest: don't like it", { maintainerSays: ["I don't like that we're adding yet another option."] }, "out_of_scope"],
  ["a maintainer's own AI credit line is no reason", { maintainerSays: ["Generated with Claude Code\n\nThanks!"] }, "unexplained"],
  ["a PR template mention isn't a PR", { maintainerSays: ["We already have a PR template, thanks."] }, "unexplained"],
  // isort.
  ["isort: not reviewed by humans", { maintainerSays: ["We don't appreciate code that is not reviewed by humans. Thank you for being honest but please don't bother us with it."] }, "ai_generated"],
  ["isort: no longer reproduces", { reviewSays: ["After https://github.com/PyCQA/isort/pull/2614 this no longer reproduces. The test cases passes on `main`."] }, "duplicate"],
  ["isort: no longer required", { maintainerSays: ["See linked issue, this is no longer required. Thanks for offering to work on this though :)"] }, "duplicate"],
  ["isort: too invasive", { reviewSays: ["This fix is too invasive for the bug it is trying to fix."] }, "out_of_scope"],
  ["a review that it's reviewed by humans says nothing", { reviewSays: ["Code reviewed by humans, thanks."] }, "unexplained"],
  // black: other PRs taken instead, changes not wanted, decided in an issue first.
  ["black: go with another PR", { maintainerSays: ["Turns out this implementation has unintended side effects, so I'll have to go with #5518"] }, "duplicate"],
  ["black: do another PR instead", { maintainerSays: ["Let's do #5542 instead."] }, "duplicate"],
  ["black: rather not", { maintainerSays: ["Thanks, but I'd rather not advertise demos not maintained by the core team."] }, "out_of_scope"],
  ["black: don't want to keep it up", { maintainerSays: ["This is just an example, I don't want to keep it up to date every year."] }, "out_of_scope"],
  ["black: decided in an issue before a PR", { maintainerSays: ["As discussed in #5260, we'd prefer to find a better heuristic that either handles all comments, or better detects pragmas without special-cases. If we decide to continue special-casing each tool, that should be decided in an issue before a PR is created."] }, "discuss_first"],
  ["black: fixed by another PR", { maintainerSays: ["Fixed by #5390. Please avoid creating PRs for issues already with open PRs without asking first."] }, "duplicate"],
  ["black: duplicate pending feedback", { maintainerSays: ["Duplicate of #5252, which is pending feedback on the style before it moves forward."] }, "duplicate"],
  // marshmallow: most outside PRs are closed with a pointer to the org's AI policy.
  ["marshmallow: see our AI policy", { maintainerSays: ["please see our [AI policy](https://github.com/marshmallow-code/.github/blob/main/AI_POLICY.md)"] }, "ai_generated"],
  ["marshmallow: the policy's link alone", { maintainerSays: ["https://github.com/marshmallow-code/.github/blob/main/AI_POLICY.md"] }, "ai_generated"],
  ["marshmallow: warned before", { maintainerSays: ["you've already been warned by a maintainer about our AI policy. reported to GitHub"] }, "ai_generated"],
  ["an AI policy that welcomes it is no reason", { maintainerSays: ["Our AI policy is fine with this, thanks."] }, "unexplained"],
  ["fastapi: PRs only when requested", { maintainerSays: ["@x, thanks, but please follow the rules of the repository.\n\nWe ask people to only open PRs when it's explicitly requested by maintainers.\n\n> Please start with a GitHub Discussion."] }, "discuss_first"],
  ["failing CI", { maintainerSays: ["Tests are failing, closing for now."] }, "failing_checks"],
  // ripgrep: taking another PR instead, and the ways a maintainer says no.
  ["taking another PR instead", { maintainerSays: ["I'm going to take https://github.com/BurntSushi/ripgrep/pull/3491 instead. Note also the unrelated changes."] }, "duplicate"],
  ["not a fan", { maintainerSays: ["I'm not really a fan of adding a synthetic match like this unfortunately."] }, "out_of_scope"],
  ["too complicated", { maintainerSays: ["Thank for working on this, but I think this approach is just too complicated."] }, "out_of_scope"],
  ["not eager to maintain", { maintainerSays: ["Sorry, but there's too much Windows specific stuff here that I'm not eager to maintain."] }, "out_of_scope"],
  ["too much of a pain", { maintainerSays: ["it's too much of a pain for me to deal with these manual hash pins for now."] }, "out_of_scope"],
  ["not too complicated is no reason", { maintainerSays: ["This is not too complicated, thanks."] }, "unexplained"],
  ["a wontfix label", { labels: { nodes: [{ name: "wontfix" }] } }, "out_of_scope"],
  // click: the label alone says why.
  ["a rejected AI label", { labels: { nodes: [{ name: "rejected AI" }] } }, "ai_generated"],
  ["an ai-generated label", { labels: { nodes: [{ name: "ai-generated" }] } }, "ai_generated"],
  ["an AI-assisted label is a disclosure, not a reason", { labels: { nodes: [{ name: "AI-assisted" }] } }, "closed_silently"],
  // pyjanitor #1743: the author closed it, after the maintainer said this.
  ["a maintainer already on it (pyjanitor #1743)", withdrawn([
    say("thanks @SumanGouda however i'm already working on this; i should have been much clearer when replying to your message on the issue."),
    say("> thanks @SumanGouda however i'm already working on this\r\n\r\nThanks for letting me know! I'll close my PR and hold off.", SELF),
  ]), "in_progress"],
  ["earmarked for deprecation (pyjanitor #1722)", withdrawn([
    say("@tunglambk this function is earmarked for deprecation "),
    say("Understood, and thanks for the context. I'll close this rather than leave it in your queue.", SELF),
  ]), "deprecated"],
  ["redirected to another project (pyjanitor #1714)", withdrawn([
    say("Thanks @be-student ideally if we can make it generic for all pyjanitor functions "),
    say("agreed, @be-student definitely appreciate your contributions on this one! Would you be kind enough to redirect the PR to pandas-flavor please?"),
  ]), "elsewhere"],
  ["the author's own last word says why", withdrawn([
    say("Thanks, ideally we make it generic for all functions."),
    say("Closing this PR because the maintainers asked that the change be redirected to pandas-flavor.", SELF),
  ]), "elsewhere"],
  ["the author closing it after a maintainer commented", withdrawn([say("Could you add a test?"), say("I don't have time, sorry.", SELF)]), "author_withdrew_after_feedback"],
  ["a maintainer review before the author closed it", closedPr({ login: "self", timelineItems: { nodes: [{ actor: SELF }] }, reviewSays: ["Needs a different approach."] }), "author_withdrew_after_feedback"],
  ["the author closing it with nobody answering", { login: "self", timelineItems: { nodes: [{ actor: SELF }] } }, "author_withdrew"],
  ["an author mentioning ChatGPT is not called out", withdrawn([say("I used ChatGPT for this, closing.", SELF)]), "author_withdrew"],
  // pre-commit: closed by a maintainer without a word; unless some comments weren't read.
  ["nothing said", {}, "closed_silently"],
  ["comments not all read", { comments: { totalCount: 120, nodes: [] } }, "unexplained"],
  ["a maintainer review with no reason in it", { reviewSays: ["Thanks."] }, "unexplained"],
  ["no closer known", { timelineItems: { nodes: [] } }, "unexplained"],
  // setuptools: a merge bot's notice says nothing for the maintainer who closed it.
  ["only a bot's unrelated notice", { comments: { nodes: [say("This pull request does not currently match the merge queue conditions, so it cannot be queued from here.", BOT)] } }, "closed_silently"],
];
for (const [name, given, expected] of REASONS) {
  test(`close reason: ${name} → ${expected}`, () => {
    const subject = "number" in given ? given as ProfilePr : closedPr(given);
    assert.equal(closeReason(subject, TEAM), expected);
  });
}

test("close reason: only maintainers' and bots' words count, unless the author closed it themselves", () => {
  const own = closedPr({ login: "me", comments: { nodes: [say("duplicate of #3, sorry", { login: "me" })] } });
  assert.equal(closeReason(own, TEAM), "closed_silently", "closed by a maintainer: the author's words don't explain it");
  const passerBy = closedPr({ comments: { nodes: [say("this is out of scope imo", { login: "someone" })] } });
  assert.equal(closeReason(passerBy, TEAM), "closed_silently");
});

const ASKS: Array<[string, RegExp, boolean]> = [
  ["Please add a changelog entry.", /changelog/i, true],
  ["The changelog entry is missing.", /changelog/i, true],
  ["Don't forget the changelog!", /changelog/i, true],
  ["Could you update the docstring?", /docstring/i, true],
  // pyjanitor: mentions, not requests.
  ["Thanks @x, credited you in the changelog.", /changelog/i, false],
  ["I probably should have spent more time on the documentation back when I wrote the code, so thanks for this.", /documentation/i, false],
  // The request is in another sentence.
  ["Great docstring. Could you fix the typo in the title?", /docstring/i, false],
  // Requests not to (scikit-learn, networkx, as written).
  ["One small thing: We don't usually add a changelog entry for the removal, this is only added for the deprecation.", /changelog/i, false],
  ["Thanks @larsoner - no need to split this into multiple PRs, these are all nice cleanups.", /split this/i, false],
  ["I'd just as soon skip the release notes w.r.t link nitpicking, but a one-time update is fine too.", /release notes?/i, false],
  ["Also, please don't push changes to our CI workflows in a documentation PR.", /documentation/i, false],
  // A curly apostrophe (express), and a keyword inside a link (eslint, node), as written.
  ["Please don’t open PRs to address that deprecation.", /deprecat(e|ion)/i, false],
  ["Can you please sign the CLA [above](https://github.com/eslint/eslint/pull/21448) as otherwise we can't merge?", /lint(ing)?/i, false],
  ["Could you check https://github.blog/changelog/2025-08-08-upcoming-changes/ regarding it?", /changelog/i, false],
  ["Please fix the lint errors (see https://example.com/ci).", /lint/i, true],
  // A question about it, not a request (pandas).
  ["Why do we *care* about the behavior of the non-public API that no one should ever reach?", /public api/i, false],
  ["Should this keep the public API as it is?", /public api/i, true],
  ["", /changelog/i, false],
];
for (const [text, re, expected] of ASKS) {
  test(`askedFor: ${JSON.stringify(text)} → ${expected}`, () => assert.equal(askedFor(text, re), expected));
}

test("askedFor: the project's own name isn't the tool it asks for (eslint, black)", () => {
  const style = /\b(lint(ing)?|black|eslint)\b/i;
  const text = "I believe the details that no longer apply to ESLint v10 were kept on purpose, so I'm not sure if we should make any changes yet.";
  assert.equal(askedFor(text, style), true, "another repo: ESLint is the tool");
  assert.equal(askedFor(text, style, "eslint"), false);
  assert.equal(quoteFor(text, style, "eslint"), null);
  assert.equal(askedFor("Please fix the lint errors in ESLint's own config.", style, "eslint"), true, "another keyword in the sentence still counts");
  assert.equal(askedFor("Please run black on the changed files.", style, "black"), false);
});

const CHANGELOG_RE = /\b(changelog|whats ?new|release notes?|news (entry|fragment)|towncrier|changeset)\b/i;
const QUOTES: Array<[string, string | null]> = [
  ["Looks good. Could you add a changelog entry in CHANGELOG.md? Then I'll merge.", "Could you add a changelog entry in CHANGELOG.md?"],
  ["Thanks!\nPlease add a whatsnew note for this fix", "Please add a whatsnew note for this fix"],
  ["> please add a changelog entry\n\nDone, thanks!", null],
  ["```\nadd changelog entry here\n```\nOtherwise fine.", null],
  ["Credited you in the changelog.", null],
  ["Add changelog.", null],
  [`Please add a changelog entry ${"because ".repeat(40)}`, null],
  // hatch #2450: a bold numbered heading loses its "**".
  ["**3. Add a changelog entry for the #1998 scenario**\n\nThanks!", "Add a changelog entry for the #1998 scenario"],
];
for (const [text, expected] of QUOTES) {
  test(`quoteFor: ${JSON.stringify(text.slice(0, 40))} → ${expected === null ? "none" : "the sentence"}`, () => assert.equal(quoteFor(text, CHANGELOG_RE), expected));
}

// black: a long remark is cut at a whole word, never mid-word.
const CLIPS: Array<[string, number, string]> = [
  ["short enough", 20, "short enough"],
  ["exactly ten", 11, "exactly ten"],
  ["and in line with the project", 18, "and in line with…"],
  ["and in line with the project", 16, "and in line with…"],
  ["first, second third", 7, "first…"],
  ["first, second third", 14, "first, second…"],
  ["", 5, ""],
  ["abcdefghij", 4, "abcd…"],
];
for (const [text, max, expected] of CLIPS) {
  test(`clipAtWord(${JSON.stringify(text)}, ${max}) → ${JSON.stringify(expected)}`, () => assert.equal(clipAtWord(text, max), expected));
}

const REQUESTS: Array<[string, string | null]> = [
  ["Thanks for this! Could you move the helper into utils.py so both callers share it?", "Could you move the helper into utils.py so both callers share it?"],
  ["LGTM. Please rebase on main before we merge this one.", "Please rebase on main before we merge this one."],
  ["This needs to handle the empty-frame case as well, I think.", "This needs to handle the empty-frame case as well, I think."],
  ["This should work now that the fix is in.", null],
  // Real noise from pandas and scikit-learn: cut off before code or a link, or describing.
  ["To help us get to this sooner, could you run it through\nhttps://example.com/check", null],
  ["Could you test instead with an assert like:\n```\nassert x\n```", null],
  ["As a user, if your performance is bad, well then you need to figure out that the root cause is likely the GIL.", null],
  ["I added the label for you.", null],
  ["> could you rebase?\nRebased.", null],
  ["Thanks!", null],
  // bubbletea: asks that only point at the review thread say nothing on their own; the next real ask is taken.
  ["Please, fix those and it is good to go!", null],
  ["Please, note the review comments below, and try to fix it. Could you also add a test for the empty case?", "Could you also add a test for the empty case?"],
  ["Please address the comments about naming in the parser module and the exported types, then we can merge it.", "Please address the comments about naming in the parser module and the exported types, then we can merge it."],
  ["Please, remove the test.", "Please, remove the test."],
  ["Please change the things mentioned in comments.", null],
  // fastapi: a link with a few words round it points somewhere, it doesn't ask.
  ["Please see PR https://github.com/fastapi/fastapi/pull/15315", null],
  ["Please see: https://github.com/a/b/pull/1#issuecomment-1 and https://github.com/a/b/pull/2#issuecomment-2", null],
  ["Please see #123 first.", null],
  ["Also, please see the part about LLM-prompt in this comment: https://github.com/a/b/pull/1", "Also, please see the part about LLM-prompt in this comment: https://github.com/a/b/pull/1"],
  // textual: a pointer at the link that follows says nothing on its own.
  ["Please read the following before submitting further PRs.\n\nhttps://github.com/Textualize/textual/blob/main/AI_POLICY.md", null],
  // httpx: an invitation isn't an ask; an ask beside one still is.
  ["(And, thank you @akx!... if you're interested in the `hip` redesign, please feel free to get involved)", null],
  ["Please feel free to ping me, and could you add a changelog entry?", "Please feel free to ping me, and could you add a changelog entry?"],
  ["Here's how we could do that. Would you like to give it a go?", null],
  ["Please understand that this is not the only PR we need to review.", null],
  ["Would you like to add a test for it?", "Would you like to add a test for it?"],
  // pip: warnings and notices aren't asks; an ask after "please note" still is.
  ["If you submit further contributions that violates our AI policy, please note your PR will be closed without discussion.", null],
  ["Please be aware that maintainer time is short on this project, so there could be some delay before you get a response.", null],
  ["If anyone knows whether this could be an issue, please let us know here.", null],
  ["Please note that the news entry needs to go in news/.", "Please note that the news entry needs to go in news/."],
  ["Please check the issue more closely before opening a PR next time.", "Please check the issue more closely before opening a PR next time."],
  // sympy: whether something needs doing isn't asking for it.
  ["I don't think that needs to block this PR, since it is existing behavior in \"precedence_Mul\" and could be addressed separately.", null],
  ["When it needs to be moved multiplicatively?", null],
  ["If it needs to be renamed, please do that in this PR.", "If it needs to be renamed, please do that in this PR."],
  ["I think this needs to handle the empty case too.", "I think this needs to handle the empty case too."],
];
for (const [text, expected] of REQUESTS) {
  test(`requestIn: ${JSON.stringify(text.slice(0, 40))} → ${expected === null ? "none" : "the sentence"}`, () => assert.equal(requestIn(text), expected));
}

test("what maintainers asked outside contributors for: verbatim, one per PR, no repeats, capped", () => {
  const prs = [
    pr({ maintainerSays: ["Could you move the helper into utils.py?"], createdAt: "2026-09-02T00:00:00Z" }),
    pr({ maintainerSays: ["Please rebase on main before we merge this one."], createdAt: "2026-09-03T00:00:00Z" }),
    pr({ maintainerSays: ["Please rebase on main before we merge this one."], createdAt: "2026-09-01T00:00:00Z" }),
    pr({ login: "maint", authorAssociation: "MEMBER", reviewSays: ["Could you look at this?"] }), // a maintainer's own PR
    ...[
      "Can you add a docstring to the new helper?", "Please split the refactor into its own PR.", "Could you run the benchmarks before and after?",
      "Please keep the public signature unchanged.", "Can you rename the variable to match the module?", "Would you mind adding a whatsnew note?",
      "Please drop the unrelated formatting changes.", "Could you link the issue in the description?",
    ].map((said) => pr({ maintainerSays: [said], createdAt: "2026-08-01T00:00:00Z" })),
  ];
  const p = summarizeProfile("acme/app", prs);
  assert.equal(p.outsideAsks?.length, MAX_VOICES);
  assert.deepEqual(p.outsideAsks?.slice(0, 2).map((a) => a.text), ["Please rebase on main before we merge this one.", "Could you move the helper into utils.py?"]);
  assert.equal(p.outsideAsks?.filter((a) => a.text.startsWith("Please rebase")).length, 1, "the same words once");
  const nearDupes = summarizeProfile("acme/app", [
    pr({ maintainerSays: ["Once it reports `LGTM` or `NITS ONLY`, please leave a comment so we know."], createdAt: "2026-09-02T00:00:00Z" }),
    pr({ maintainerSays: ["Once it reports LGTM, please leave a comment so we know it's ready."], createdAt: "2026-09-01T00:00:00Z" }),
  ]);
  assert.equal(nearDupes.outsideAsks?.length, 1, "requests that open the same way are one");
  assert.ok(profileFindings(p).some((f) => f.text === 'Asked of an outside contributor: "Could you move the helper into utils.py?"' && f.examples.length === 1));
});

test("each recurring review ask carries a maintainer's own sentence, from an outside PR first", () => {
  const prs = [
    pr({ login: "maint", authorAssociation: "MEMBER", reviewSays: ["Please add a changelog entry for the maintainers' record."] }),
    // A maintainer's comment on their own PR doesn't count, so these 6 are the reviewed PRs.
    ...Array.from({ length: 6 }, (_, i) => pr({ reviewSays: [`Nice. Could you add a changelog entry, number ${i}?`] })),
  ];
  const p = summarizeProfile("acme/app", prs);
  const asks = p.reviewAsks.find((a) => a.ask === "changelog")!;
  assert.equal(asks.quotes?.length, 2);
  assert.equal(asks.quotes?.[0].text, "Could you add a changelog entry, number 0?");
  const said = profileFindings(p).find((f) => f.text.startsWith("In a maintainer's words:"));
  assert.equal(said?.text, 'In a maintainer\'s words: "Could you add a changelog entry, number 0?"');
  assert.equal(said?.examples.length, 1);
});

test("review asks: mentions and quoted text don't count, and a request must recur", () => {
  const prs = [
    ...Array.from({ length: 3 }, () => pr({ reviewSays: ["Thanks! Credited you in the changelog."] })),
    ...Array.from({ length: 2 }, () => pr({ reviewSays: ["> please add a changelog entry\n\nDone, thanks!"] })),
    pr({ reviewSays: ["Please add a changelog entry."] }),
  ];
  const p = summarizeProfile("acme/app", prs);
  assert.deepEqual(p.reviewAsks.map((a) => [a.ask, a.count]), [["changelog", 1]]);
  assert.ok(!profileFindings(p).some((f) => f.text.startsWith("In ") && f.text.includes("of reviewed PRs")), "one request is not a norm (it may be quoted, never counted)");
});

const TYPES: Array<[string[], PrType | null, string?]> = [
  [["docs/index.md", "README.rst"], "docs"],
  [["docs/api.md", "CHANGELOG.md"], "docs"],
  [["locales/es/LC_MESSAGES/index.po"], "translation"],
  [["locales/es/LC_MESSAGES/index.po", "docs/index.md"], "docs"],
  [["tests/test_a.py"], "tests"],
  [["tests/test_a.py", "CHANGELOG.md"], "tests"],
  [["src/a.py", "docs/a.md"], "code"],
  [["requirements.txt"], "code"],
  [["CHANGELOG.md"], "docs"],
  [[], null],
  // A docstring fix touches code files; its title says docs (pyjanitor).
  [["janitor/functions/conditional_join.py"], "docs", "[DOC] Document the parameters"],
  [["janitor/functions/conditional_join.py", "pixi.lock"], "docs", "docs: reorganize conditional_join"],
  [["janitor/a.py", "tests/test_a.py"], "code", "docs: and a test"],
  [["janitor/a.py"], "code", "Docstring tweaks"],
];
for (const [paths, expected, title] of TYPES) {
  test(`prType: ${JSON.stringify(paths)}${title ? ` "${title}"` : ""} → ${expected}`, () =>
    assert.equal(prType({ title, files: { nodes: paths.map((path) => ({ path })) } }), expected));
}

test("maintainers are who merged or closed others' PRs, even when GitHub calls them CONTRIBUTOR", () => {
  const team = maintainersOf([
    pr({ mergedBy: { login: "alex" } }), // alex merges: a maintainer with private membership
    closedPr({ timelineItems: { nodes: [{ actor: { login: "triager" } }] } }),
    closedPr({ login: "self", timelineItems: { nodes: [{ actor: { login: "self" } }] } }), // closing your own PR is not maintaining
    pr({ authorAssociation: "MEMBER", login: "member" }),
    pr({ mergedBy: { login: "merge-bot[bot]", __typename: "Bot" } }),
    pr({ mergedBy: { login: "pyup-bot", __typename: "User" } }), // a bot on a user account (earthpy)
  ]);
  assert.deepEqual([...team].sort(), ["alex", "maint", "member", "triager"]);
});

test("response times: a PR whose earliest comments weren't fetched isn't timed", () => {
  const early = say("Taking a look.", MAINT, "MEMBER", hoursAfter(2));
  const late = say("Thanks!", MAINT, "MEMBER", hoursAfter(100));
  const prs = [
    ...Array.from({ length: MIN_SAMPLE }, () => pr({ comments: { totalCount: 1, nodes: [early] } })),
    // Twelve comments, the last six read: the first reply is somewhere in the six not read.
    ...Array.from({ length: MIN_SAMPLE }, () => pr({ comments: { totalCount: 12, nodes: [late] } })),
  ];
  const p = summarizeProfile("acme/app", prs, new Date("2026-11-01T00:00:00Z"));
  assert.equal(p.medianFirstResponseHours, 2);
  assert.equal(p.responseHours?.n, MIN_SAMPLE);
});

test("the profile compares outside contributors' merged, closed and still-open PRs, leaving out bots and maintainers", () => {
  const prs = [
    ...Array.from({ length: 6 }, () => pr({ tests: true, issue: true, reviewSays: ["Please add a changelog entry."] })),
    ...Array.from({ length: 5 }, () => closedPr({ additions: 300, maintainerSays: ["Please open an issue first."] })),
    pr({ state: "OPEN" }),
    pr({ login: "maint" }), // a maintainer's own PR
    pr({ author: { login: "dependabot[bot]", __typename: "Bot" } }),
    pr({ author: { login: "pyup-bot", __typename: "User" } }),
  ];
  const p = summarizeProfile("acme/app", prs, new Date("2026-11-01T00:00:00Z"));
  assert.equal(p.window.prs, 15);
  assert.deepEqual([p.window.minDays, p.window.maxDays], [30, 120]);
  assert.equal(p.maintainers, 1);
  assert.deepEqual([p.outside.merged.count, p.outside.merged.of, p.outside.closed, p.outside.open.count], [6, 12, 5, 1]);
  assert.equal(p.outside.merged.examples.length, 3);
  assert.deepEqual([p.outside.medianLinesMerged, p.outside.medianLinesClosed], [25, 305]);
  assert.deepEqual([p.outside.testsMerged.count, p.outside.testsClosed.count], [6, 0]);
  assert.deepEqual([p.outside.linkedMerged.count, p.outside.linkedClosed.count], [6, 0]);
  assert.equal(p.outside.medianDaysToMerge, 2);
  assert.deepEqual([p.outside.unanswered?.count, p.outside.unanswered?.of], [1, 12], "the open PR nobody answered");
  assert.deepEqual(p.closeReasons.map((r) => [r.reason, r.count, r.of]), [["discuss_first", 5, 5]]);
  assert.deepEqual(p.reviewAsks.map((a) => [a.ask, a.count, a.of]), [["changelog", 6, 11]]);
  assert.equal(p.medianFirstResponseHours, 24);
  assert.deepEqual(p.responseHours, { n: 11, q1: 24, median: 24, q3: 24 });
  assert.equal(p.conventions.title, "conventional");
  assert.deepEqual([p.conventions.titleFrom, p.conventions.titleTally?.count, p.conventions.titleTally?.of], ["outside", 6, 6]);
  assert.ok(!JSON.stringify(p).includes("contributor"), "no logins in the profile");
});

test("findings need enough PRs, and a review request must recur before it is a norm", () => {
  const few = summarizeProfile("acme/app", [pr(), closedPr()]);
  assert.ok(few.outside.merged.of < MIN_SAMPLE);
  assert.equal(profileFindings(few).filter((f) => f.section === "outcomes").length, 0, "two PRs say nothing about outcomes");

  const prs = [
    ...Array.from({ length: 5 }, (_, i) => pr({ tests: true, reviewSays: [i < 2 ? "Please run pre-commit." : "LGTM"] })),
    ...Array.from({ length: 5 }, () => closedPr({ maintainerSays: ["Duplicate of #1."] })),
    pr({ state: "OPEN" }),
  ];
  const findings = profileFindings(summarizeProfile("acme/app", prs));
  const outcome = findings.find((f) => f.text.startsWith("Of 11 PRs"));
  assert.equal(outcome?.text, "Of 11 PRs outside contributors opened 1–4 months ago, 5 were merged (45%), 5 closed and 1 is still open.");
  assert.equal(outcome?.examples.length, 3);
  assert.ok(findings.some((f) => f.text === "100% of merged outside PRs touched tests, against 0% of closed ones."));
  assert.ok(findings.some((f) => f.section === "closed" && f.text.includes("a duplicate") && f.examples.length === 3));
  assert.ok(!findings.some((f) => f.text.includes("of reviewed PRs")), "asked on 2 PRs: not a norm yet (quoted, never counted)");
});

test("a Rust project's tests can sit in the file they test: a low share of PRs touching tests isn't stated (ratatui: \"0% of merged\"), a high one is (uutils)", () => {
  const prs = [
    ...Array.from({ length: 5 }, () => pr({ paths: ["ratatui-core/src/buffer/buffer.rs"], issue: true })),
    ...Array.from({ length: 5 }, () => closedPr({ paths: ["src/lib.rs", "tests/widgets.rs"] })),
  ];
  const p = summarizeProfile("ratatui/ratatui", prs);
  assert.deepEqual([p.outside.testsMerged.count, p.outside.testsClosed.count, p.outside.testsInline], [0, 5, true]);
  const texts = profileFindings(p).map((f) => f.text);
  assert.ok(!texts.some((t) => t.includes("touched tests")));
  assert.ok(texts.includes("100% of merged outside PRs were linked to an issue, against 0% of closed ones."), "the link comparison stays");
  const uutils = summarizeProfile("uutils/coreutils", [
    ...Array.from({ length: 5 }, () => pr({ paths: ["src/uu/date/src/date.rs", "tests/by-util/test_date.rs"] })),
    ...Array.from({ length: 5 }, () => closedPr({ paths: ["src/uu/ls/src/ls.rs"] })),
  ]);
  assert.ok(profileFindings(uutils).some((f) => f.text === "100% of merged outside PRs changed a test file, against 0% of closed ones (Rust tests inside a changed source file aren't counted)."));
  // A Python project with one Rust extension PR is not a Rust project.
  const py = summarizeProfile("acme/app", [...Array.from({ length: 5 }, () => pr({ tests: true })), closedPr({ paths: ["ext/a.rs"] }), ...Array.from({ length: 4 }, () => closedPr())]);
  assert.equal(py.outside.testsInline, false);
  assert.ok(profileFindings(py).some((f) => f.text === "100% of merged outside PRs touched tests, against 0% of closed ones."));
});

test("a PR a bot closes because its change merged in Gerrit counts as merged, and the profile says where review happens (Go)", () => {
  const bot = { login: "gopherbot", __typename: "Bot" };
  const gerrit = (n: number) => closedPr({ comments: { nodes: [say(`This PR is being closed because [golang.org/cl/86${n}](https://go-review.googlesource.com/c/go/+/86${n}) has been merged.`, bot)] } });
  const abandoned = closedPr({ comments: { nodes: [say("This PR is being closed because [golang.org/cl/1](https://go-review.googlesource.com/c/go/+/1) has been abandoned.", bot)] } });
  const p = summarizeProfile("golang/go", [...Array.from({ length: 5 }, (_, i) => gerrit(i)), abandoned, ...Array.from({ length: 4 }, () => closedPr())]);
  assert.deepEqual([p.outside.merged.count, p.outside.closed], [5, 5]);
  assert.equal(p.reviewedAt, "go-review.googlesource.com");
  assert.ok(profileFindings(p).some((f) => f.section === "start" && f.text.startsWith("Pull requests here are reviewed in go-review.googlesource.com")));
  // Anywhere else, no such line.
  assert.equal(summarizeProfile("acme/app", [pr(), closedPr()]).reviewedAt, null);
});

test("close reasons tied on count list a reason a maintainer gave first (black: AI callouts)", () => {
  const unexplained = () => closedPr({ comments: { nodes: [say("Hmm.", { login: "boss" }, "MEMBER")] } });
  const ai = () => closedPr({ comments: { nodes: [say("This PR is AI-generated.", { login: "boss" }, "MEMBER")] } });
  const p = summarizeProfile("acme/app", [unexplained(), unexplained(), ai(), ai()]);
  assert.deepEqual(p.closeReasons.map((r) => [r.reason, r.count]), [["ai_generated", 2], ["unexplained", 2]]);
});

test("sqlalchemy: a Gerrit merge note counts as merged; its PR gate's close is discuss-first", () => {
  const tester = { login: "sqla-tester" };
  const merged = (n: number) => closedPr({ comments: { nodes: [
    say(`New Gerrit review created for change abc${n}: https://gerrit.sqlalchemy.org/c/sqlalchemy/sqlalchemy/+/72${n}`, tester, "COLLABORATOR"),
    say(`Gerrit review https://gerrit.sqlalchemy.org/c/sqlalchemy/sqlalchemy/+/72${n} has been **merged**. Congratulations! :)`, tester, "COLLABORATOR"),
  ] } });
  const gated = () => closedPr({ comments: { nodes: [say("<!-- prgate:issue_unlabeled:40f9 -->\n\nHi, and thanks for the pull request!\n\nThis project accepts pull requests only for issues that a maintainer has already marked with the **open for pull requests** label. That way we can settle on an approach before anyone spends time writing code.", tester, "COLLABORATOR")] } });
  const created = closedPr({ comments: { nodes: [say("New Gerrit review created for change abc: https://gerrit.sqlalchemy.org/c/sqlalchemy/sqlalchemy/+/7300", tester, "COLLABORATOR")] } });
  const p = summarizeProfile("sqlalchemy/sqlalchemy", [...Array.from({ length: 4 }, (_, i) => merged(i)), ...Array.from({ length: 3 }, gated), created]);
  assert.deepEqual([p.outside.merged.count, p.outside.closed], [4, 4], "a review only created in Gerrit isn't a merge");
  assert.equal(p.reviewedAt, "gerrit.sqlalchemy.org");
  assert.equal(p.closeReasons.find((r) => r.reason === "discuss_first")?.count, 3);
});

test("black: a close note that only links another read PR's comment gives that PR's reason; an unread or unexplained one doesn't", () => {
  const first = closedPr({ maintainerSays: ["Please discuss on the related issues and come to a consensus with maintainers before opening a PR."] });
  const linking = () => closedPr({ maintainerSays: [`${first.url}#issuecomment-5466894841`] });
  const unread = closedPr({ maintainerSays: ["https://github.com/acme/app/pull/99999#issuecomment-1"] });
  const quiet = closedPr({ maintainerSays: ["Thanks."] });
  const toQuiet = closedPr({ maintainerSays: [quiet.url] });
  const p = summarizeProfile("acme/app", [first, linking(), linking(), unread, quiet, toQuiet]);
  assert.deepEqual(p.closeReasons.map((r) => [r.reason, r.count]), [["discuss_first", 3], ["unexplained", 3]]);
});

test("response time: two values (nbQA: 7 minutes and 84 days) are not a median; enough values give the spread", () => {
  const answeredAfter = (hours: number) => pr({ comments: { nodes: [say("Thanks!", MAINT, "MEMBER", hoursAfter(hours))] } });
  const nbqa = summarizeProfile("nbQA-dev/nbQA", [answeredAfter(7 / 60), answeredAfter(84 * 24)]);
  assert.equal(nbqa.medianFirstResponseHours, null);
  assert.deepEqual(nbqa.responseHours, { n: 2, q1: null, median: null, q3: null });
  assert.ok(!profileFindings(nbqa).some((f) => /responds/.test(f.text)));

  const busy = summarizeProfile("acme/app", [1, 2, 3, 10, 100].map(answeredAfter));
  assert.deepEqual(busy.responseHours, { n: 5, q1: 2, median: 3, q3: 10 });
  assert.ok(profileFindings(busy).some((f) => f.text ===
    "A maintainer usually first responds within about 3 hours (half of the 5 outside PRs that got a response); a quarter waited longer than about 10 hours."));
  // werkzeug: a median of ~1 hour, and one PR merged of many.
  const quick = summarizeProfile("acme/app", [0.5, 1, 1.2, 1.4, 3].map(answeredAfter));
  assert.ok(profileFindings(quick).some((f) => f.text.startsWith("A maintainer usually first responds within about an hour (")));
  const oneMerged = summarizeProfile("acme/app", [pr(), ...Array.from({ length: 9 }, () => closedPr())]);
  assert.ok(profileFindings(oneMerged).some((f) => f.text.includes(", 1 was merged (10%)")));
});

test("silence is stated at any sample size (earthpy: 3 outside PRs, none answered); one release PR is no changelog habit", () => {
  const prs = [
    openPr(), openPr(), openPr(),
    pr({ login: "maint", authorAssociation: "MEMBER", title: "release: v0.9.5", paths: ["CHANGELOG.rst", "setup.py"] }),
  ];
  const p = summarizeProfile("earthlab/earthpy", prs);
  const findings = profileFindings(p);
  const silent = findings.find((f) => f.text.includes("no comment or review"));
  assert.equal(silent?.text, "3 of 3 outside PRs opened 1–4 months ago got no comment or review from a maintainer.");
  assert.equal(silent?.examples.length, 3);
  assert.equal(p.conventions.changelogPath, null, "1 merged PR");
  assert.ok(!findings.some((f) => f.section === "conventions"));
});

test("unanswered: a merge, a maintainer's comment, a close for a stated reason, or comments not all read count as answered", () => {
  const botClosed = (body: string) => closedPr({ comments: { nodes: [say(body, BOT)] }, timelineItems: { nodes: [{ actor: BOT }] } });
  const p = summarizeProfile("acme/app", [
    pr(), closedPr(), openPr({ maintainerSays: ["Looking."] }),
    openPr({ comments: { totalCount: 9, nodes: [say("bump", { login: "x" })] } }),
    botClosed("You do not have permission to open a PR without being assigned to the issue."), // pydantic: answered by policy
    openPr({ comments: { nodes: [say("ping?", { login: "y" }), say("Thanks for the PR!", { login: "welcome", __typename: "Bot" })] } }), // silence
    botClosed("Closing: this PR is stale because it has had no activity."), // silence, then a stale bot
    withdrawn([say("Never mind.", SELF)]), // silence, then the author gave up
  ]);
  assert.deepEqual([p.outside.unanswered?.count, p.outside.unanswered?.of], [3, 8]);
});

test("titles: conventions need MIN_SAMPLE merged PRs (pyos-package-template: 2), and are read on outside PRs when there are enough (pyjanitor)", () => {
  assert.equal(summarizeProfile("acme/app", [pr({ title: "feat: a" }), pr({ title: "fix: b" })]).conventions.title, "none");

  const maintainers = Array.from({ length: 10 }, (_, i) => pr({ login: "maint", authorAssociation: "MEMBER", title: `Fix thing ${i}` }));
  const outside = Array.from({ length: 6 }, (_, i) => pr({ title: `[ENH] add thing ${i}` }));
  const pyjanitor = summarizeProfile("pyjanitor-devs/pyjanitor", [...maintainers, ...outside]);
  assert.equal(pyjanitor.conventions.title, "bracket");
  assert.ok(profileFindings(pyjanitor).some((f) => f.text === 'PR titles start with a tag in brackets ("[area] what changed") (6 of 6 merged outside PRs).' && f.examples.length === 3));

  const fallback = summarizeProfile("acme/app", [...Array.from({ length: 10 }, () => pr({ login: "maint", title: "fix: x" })), pr({ title: "[ENH] y" })]);
  assert.deepEqual([fallback.conventions.title, fallback.conventions.titleFrom, fallback.conventions.titleTally?.count, fallback.conventions.titleTally?.of], ["conventional", "all", 10, 11]);
});

test("changelog location needs MIN_SAMPLE merged PRs and MIN_REPEATS entries", () => {
  const prs = [...Array.from({ length: 3 }, () => pr({ paths: ["src/a.py", "CHANGELOG.md"] })), pr(), pr()];
  const p = summarizeProfile("acme/app", prs);
  assert.equal(p.conventions.changelogPath, "CHANGELOG.md");
  assert.ok(profileFindings(p).some((f) => f.text === "3 of 5 merged PRs added a changelog entry, in CHANGELOG.md."));
  const once = summarizeProfile("acme/app", [pr({ paths: ["CHANGELOG.md"] }), pr(), pr(), pr(), pr()]);
  assert.equal(once.conventions.changelogPath, null);
});

test("outcomes by what the PR changes (pyjanitor: docs-only 5 of 6 merged, code 2 of 7)", () => {
  const prs = [
    ...Array.from({ length: 6 }, (_, i) => pr({ paths: ["docs/index.md"], state: i < 5 ? "MERGED" : "CLOSED" })),
    ...Array.from({ length: 7 }, (_, i) => pr({ state: i < 2 ? "MERGED" : "CLOSED" })),
    pr({ paths: ["tests/test_a.py"] }), // too few to state
  ];
  const f = profileFindings(summarizeProfile("acme/app", prs)).find((x) => x.text.startsWith("By what they change"));
  assert.equal(f?.text, "By what they change, outside PRs were merged: docs-only 5 of 6 (83%), code changes 2 of 7 (29%).");
  assert.ok(f?.examples.every((u) => /\/pull\/\d+$/.test(u)) && f.examples.length === 3);
  const allCode = summarizeProfile("acme/app", Array.from({ length: 6 }, () => pr()));
  assert.ok(!profileFindings(allCode).some((x) => x.text.startsWith("By what they change")), "one type only: nothing to compare");
});

const ADVICE: Array<[string, Array<[CloseReason, number]>, string | null]> = [
  ["assignment, recurring", [["not_assigned", 23], ["duplicate", 2]], "not_assigned"],
  ["discussion, recurring", [["discuss_first", 4]], "discuss_first"],
  ["both: assignment comes first", [["discuss_first", 9], ["not_assigned", 3]], "not_assigned"],
  ["below the repeat threshold", [["not_assigned", 2], ["discuss_first", 2]], null],
  ["other reasons only", [["stale", 9], ["duplicate", 5]], null],
];
for (const [name, reasons, expected] of ADVICE) {
  test(`engagement advice: ${name} → ${expected}`, () => {
    const p = summarizeProfile("acme/app", []);
    p.closeReasons = reasons.map(([reason, count]) => ({ reason, count, of: 32, examples: [] }));
    const advice = engagementAdvice(p);
    assert.equal(advice?.reason ?? null, expected);
    if (advice) {
      assert.equal(advice.of, 32);
      assert.match(advice.comment, /^Hi! .*<one or two sentences on the fix>/, "a draft the contributor finishes");
    }
  });
}

test("a written step before a PR leads the profile and gives advice without any PR history (earthpy)", () => {
  const p = summarizeProfile("earthlab/earthpy", []);
  p.aiPolicy = { stance: "unknown", source: null, evidence: null, procedures: [
    { kind: "approval", path: ".github/PULL_REQUEST_TEMPLATE.md", text: "Only submit a PR after getting approval from one of the maintainers." },
    { kind: "issue_first", path: "CONTRIBUTING.rst", text: "To contribute, first create an issue." },
  ] };
  const start = profileFindings(p).filter((f) => f.section === "start").map((f) => f.text);
  assert.ok(start.includes(`The project's .github/PULL_REQUEST_TEMPLATE.md asks for a maintainer's approval before a pull request: "Only submit a PR after getting approval from one of the maintainers."`));
  assert.ok(start.some((t) => t.startsWith("The project's CONTRIBUTING.rst asks for an issue to be opened before a pull request")));
  const advice = engagementAdvice(p);
  assert.deepEqual([advice?.reason, advice?.count, advice?.written?.kind], ["discuss_first", 0, "approval"]);
  assert.match(advice!.headline, /asks for a maintainer's approval before a pull request\. Agree the approach on the issue first/);
  // FastAPI's org template: the approach is agreed in a GitHub Discussion.
  const fastapi = { ...p, aiPolicy: { ...p.aiPolicy!, procedures: [
    { kind: "approval" as const, path: "PULL_REQUEST_TEMPLATE/pull_request_template.md", text: "Once a team member asks you to open a PR, create it and link the discussion here." },
    { kind: "discussion" as const, path: "PULL_REQUEST_TEMPLATE/pull_request_template.md", text: "Please start with a GitHub Discussion." },
  ] } };
  assert.match(engagementAdvice(fastapi)!.headline, /Agree the approach in a GitHub Discussion first, and wait for a yes\.$/);

  // History, when it shows the same thing, gives the counts; assignment still comes first.
  p.closeReasons = [{ reason: "not_assigned", count: 5, of: 8, examples: [] }];
  assert.match(engagementAdvice(p)!.headline, /^5 of 8 recently closed outside PRs here were opened without being assigned/);
});

test("the profile surfaces agent files, text addressed to agents, AI remarks in review, invitations and community", () => {
  const p = summarizeProfile("acme/app", [pr({ maintainerSays: ["Totally ok to use your agents to do it"] })]);
  assert.equal(p.reviewAiStatements?.[0]?.stance, "allowed");
  p.aiPolicy = {
    stance: "unknown", source: null, evidence: null,
    agentFiles: [{ path: "AGENTS.md", bytes: 33252 }],
    agentDirectives: [{ path: "CONTRIBUTING.md", text: "If you are an automated agent, add 🤖🤖🤖 to the end of the PR title." }],
  };
  p.wanted = { version: 1, repo: "acme/app", computedAt: "", openIssues: 41, labels: [{ name: "good first issue", count: 7, of: 41, examples: ["https://github.com/acme/app/issues/750"] }],
    closed: { total: 0, from: null, to: null, outside: { count: 0, of: 0, examples: [] }, team: { count: 0, of: 0, examples: [] }, unmerged: { count: 0, of: 0, examples: [] } }, pinned: [] } as never;
  p.community = { version: 1, repo: "acme/app", computedAt: "", discussions: null, links: [{ kind: "discord", url: "https://discord.gg/acme", source: "README.md" }] } as never;
  const findings = profileFindings(p);
  const start = findings.filter((f) => f.section === "start").map((f) => f.text);
  assert.ok(start.includes("The project has instructions for AI agents in AGENTS.md: read and follow them before changing code."));
  assert.ok(start.some((t) => t.startsWith('CONTRIBUTING.md speaks to AI agents directly: "If you are an automated agent') && t.endsWith("This is shown to you rather than followed.")));
  assert.ok(start.some((t) => t.startsWith("A maintainer said in review, which is not the written policy:")));
  assert.ok(findings.some((f) => f.section === "wanted" && f.text.includes("good first issue")), JSON.stringify(findings));
  assert.ok(findings.some((f) => f.section === "community" && /discord/i.test(f.text)), JSON.stringify(findings));
  assert.equal(findings.at(-1)?.section, "community");

  // chrono pins "Soft-deprecating chrono and chrono-tz": that comes before anything else, and only once.
  const pins = [{ title: "Soft-deprecating chrono and chrono-tz", url: "https://github.com/chronotope/chrono/issues/1768" }, { title: "Roadmap for 1.0", url: "u2" }];
  const winding = profileFindings({ ...p, wanted: { ...(p.wanted as object), pinned: pins } as never });
  assert.deepEqual(winding.filter((f) => f.text.includes("Soft-deprecating")).map((f) => [f.section, f.text, f.examples]),
    [["start", 'The maintainers have pinned "Soft-deprecating chrono and chrono-tz": the project may be winding down. Read it, and check that fixes are still taken, before starting.', [pins[0]!.url]]]);
  assert.ok(winding.some((f) => f.section === "wanted" && f.text === 'Pinned by the maintainers: "Roadmap for 1.0".'), "other pins stay where they were");
  // fzf pins that it isn't taking PRs for now: a start finding too, not "winding down".
  const fzf = { title: "Temporarily closing the repository to new pull requests", url: "https://github.com/junegunn/fzf/issues/4400" };
  const closed = profileFindings({ ...p, wanted: { ...(p.wanted as object), pinned: [fzf, pins[1]!] } as never });
  assert.deepEqual(closed.filter((f) => f.text.includes(fzf.title)).map((f) => [f.section, f.text]),
    [["start", `The maintainers have pinned "${fzf.title}": pull requests may not be taken right now. Read it before starting.`]]);
  for (const title of ["Closing issues that are not bugs", "Labels, Milestones, Triaging ⚡", "PRs welcome!"]) {
    const other = profileFindings({ ...p, wanted: { ...(p.wanted as object), pinned: [{ title, url: "u" }] } as never });
    assert.ok(!other.some((f) => f.section === "start" && f.text.includes(title)), title);
  }

  // A review that quotes the written policy isn't shown as something else (marshmallow pastes its AI_POLICY.md).
  const quoted = p.reviewAiStatements?.[0]?.excerpt ?? "";
  assert.ok(quoted, "the fixture has a review statement");
  const written = { ...p, aiPolicy: { ...p.aiPolicy!, stance: "allowed" as const, source: "o/.github/AI_POLICY.md", evidence: quoted } };
  assert.ok(!profileFindings(written).some((f) => f.text.startsWith("A maintainer said in review")));
  // rustlings: a remark linking the contributing guide points at the written policy, not past it.
  const linked = { ...p, reviewAiStatements: [{ stance: "banned" as const, excerpt: "[LLM-generated PR description are banned](https://github.com/rust-lang/rustlings?tab=contributing-ov-file#llm-usage-policy)", url: "https://github.com/rust-lang/rustlings/pull/2438" }] };
  assert.ok(!profileFindings(linked).some((f) => f.text.startsWith("A maintainer said in review")));

  // A written ban outranks a remark in review.
  p.aiPolicy = { ...p.aiPolicy, stance: "banned", source: "CONTRIBUTING.md", evidence: "No AI." };
  assert.ok(!profileFindings(p).some((f) => f.text.startsWith("A maintainer said in review")));
});

test("an empty repository says so, rather than looking quiet", () => {
  const p = summarizeProfile("acme/empty", []);
  assert.deepEqual([p.window.prs, p.window.from, p.outside.merged.of, p.medianFirstResponseHours], [0, null, 0, null]);
  assert.deepEqual(profileFindings(p).map((f) => [f.section, f.text]), [
    ["start", "No pull requests opened 1–4 months ago were found, so nothing here is measured from this project's PRs."],
  ]);
  const teamOnly = profileFindings(summarizeProfile("acme/app", [pr({ login: "maint" })]));
  assert.ok(teamOnly.some((f) => f.text === "1 of 1 PRs opened 1–4 months ago came from maintainers or bots; none from outside contributors."));
});

test("a version 1 profile (stored before the new fields) still reads", () => {
  const p = summarizeProfile("acme/app", Array.from({ length: 6 }, () => pr({ reviewSays: ["ok"] }))) as RepoProfile;
  const old = JSON.parse(JSON.stringify(p)) as RepoProfile;
  old.version = 1;
  delete old.responseHours; delete old.outside.unanswered; delete old.outside.byType; delete old.window.minDays; delete old.window.maxDays; delete old.window.opened;
  delete old.conventions.titleTally; delete old.conventions.titleFrom; delete old.conventions.changelogTally; delete old.status;
  const findings = profileFindings(old);
  assert.ok(findings.some((f) => f.text.startsWith("Of 6 PRs outside contributors opened 1–4 months ago")));
  assert.ok(findings.some((f) => f.text === 'PR titles follow Conventional Commits ("fix: …", "feat(scope): …").'));
  assert.ok(!findings.some((f) => /responds/.test(f.text)), "no sample size: no response time");
});

const WINDOWS: Array<[number, number, string]> = [[30, 120, "1–4 months ago"], [30, 365, "1–12 months ago"], [30, 730, "1–24 months ago"], [0, 10, "1–1 months ago"]];
for (const [min, max, expected] of WINDOWS) {
  test(`windowText(${min}, ${max}) → ${expected}`, () => assert.equal(windowText(min, max), expected));
}

test("the window is read in non-overlapping slices from 30 to 120 days ago, and wider windows the same way", () => {
  const now = new Date("2026-11-05T12:00:00Z");
  const queries = cohortQueries("acme", "app", now);
  assert.equal(queries.length, COHORT_SLICES);
  assert.deepEqual(queries.map((q) => /created:(\S+)/.exec(q)?.[1]), [
    "2026-09-06..2026-10-06", "2026-08-07..2026-09-05", "2026-07-08..2026-08-06",
  ]);
  assert.ok(queries.every((q) => q.startsWith("repo:acme/app is:pr ") && q.endsWith(" sort:created-desc")));
  assert.deepEqual(cohortQueries("acme", "app", now, COHORT_WINDOWS[2]).map((q) => /created:(\S+)/.exec(q)?.[1]), [
    "2026-02-15..2026-10-06", "2025-06-26..2026-02-14", "2024-11-05..2025-06-25",
  ]);
});

type Page = ProfilePr[] | { nodes: ProfilePr[]; issueCount?: number; hasNextPage?: boolean };
type Merge = Pick<ProfilePr, "url" | "mergedAt" | "authorAssociation" | "author" | "mergedBy">;
/** A fake client answering the i-th PR search with `pages[i]` (or pages(i, n)),
 *  the last-merge search with `merges`, and the AI policy query with `policy`
 *  as the contributing guide. `calls` holds the PR searches, `mergeCalls` the other. */
function client(pages: Page[] | ((i: number, n: number) => Page) | null | Error, policy?: string | Error, opts: { repository?: Record<string, unknown>; merges?: Merge[]; readme?: string; restStatus?: number } = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const mergeCalls: Array<Record<string, unknown>> = [];
  return {
    calls,
    mergeCalls,
    client: {
      async graphql(query: string, variables: Record<string, unknown>) {
        if (pages instanceof Error) throw pages;
        if (query.includes("RepoReadme")) return { repository: { md: opts.readme ? { text: opts.readme } : null, rst: null } };
        if (variables.q === undefined) {
          if (policy instanceof Error) throw policy;
          // lib/ai-policy.ts: d0 lists the root, then f0 reads CONTRIBUTING.md.
          return { repository: { d0: { entries: [{ name: "CONTRIBUTING.md", type: "blob", mode: 33188 }] }, f0: policy ? { text: policy } : null } };
        }
        if (String(variables.q).includes("is:merged")) {
          mergeCalls.push(variables);
          return { search: { nodes: [...(opts.merges ?? []), {}] } };
        }
        calls.push(variables);
        if (pages === null) return { repository: null, search: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
        const page = typeof pages === "function" ? pages(calls.length - 1, Number(variables.n)) : pages[calls.length - 1] ?? [];
        const { nodes, issueCount, hasNextPage = false } = Array.isArray(page) ? { nodes: page, issueCount: undefined } : page;
        // Search can return non-PR hits as empty objects; they are dropped.
        return {
          repository: { nameWithOwner: "Acme/App", ...opts.repository },
          search: { issueCount, nodes: [...nodes, {} as ProfilePr], pageInfo: { hasNextPage, endCursor: hasNextPage ? `c${calls.length}` : null } },
        };
      },
      // REST's GET /repos/{owner}/{repo}: there unless opts.repository says gone (confirmMissing asks it).
      async request() {
        if (opts.restStatus === 200) return { data: {} };
        throw Object.assign(new Error("Not Found"), { status: opts.restStatus ?? 404 });
      },
    } as unknown as GitHubClient,
  };
}
const NOW = new Date("2026-11-05T12:00:00Z");

test("fetching asks once per slice, and keeps the narrowest window when reading further back adds nothing", async () => {
  const fake = client([[pr(), pr()], [closedPr()], []]);
  const p = await fetchRepoProfile(fake.client, "acme/app", NOW);
  assert.equal(p.repo, "Acme/App");
  assert.equal(p.window.prs, 3);
  assert.equal(p.window.maxDays, 120, "the wider windows added nothing");
  assert.equal(fake.calls.length, COHORT_WINDOWS.length * COHORT_SLICES);
  assert.ok(fake.calls.every((c) => c.n === 34));
  assert.equal(fake.mergeCalls.length, 0, "outside PRs were merged in the window");
});

test("a quiet project is read up to two years back (nbQA, earthpy), and the findings say so", async () => {
  const fake = client((i) => i < 3 ? (i === 0 ? [pr()] : []) : i < 6 ? [pr(), pr()] : [pr(), pr(), pr()]);
  const p = await fetchRepoProfile(fake.client, "acme/app", NOW);
  assert.equal(fake.calls.length, COHORT_WINDOWS.length * COHORT_SLICES);
  assert.deepEqual([p.window.minDays, p.window.maxDays, p.window.prs], [30, 730, 9]);
  assert.ok(String(fake.calls[6].q).includes("created:2026-02-15..2026-10-06"));
  assert.ok(profileFindings(p).some((f) => f.text.startsWith("Of 9 PRs outside contributors opened 1–24 months ago")));
});

test("a busy slice gets the budget quiet slices left, a page at a time, and the findings say what share was read", async () => {
  const fake = client((i, size) => i === 0 || i >= 3 ? { nodes: Array.from({ length: size }, () => pr()), issueCount: 120, hasNextPage: true } : i === 1 ? { nodes: [pr(), pr(), pr(), pr(), pr()], issueCount: 5 } : { nodes: [], issueCount: 0 });
  const p = await fetchRepoProfile(fake.client, "acme/app", NOW);
  assert.deepEqual(fake.calls.map((c) => c.n), [34, 34, 34, 50, 11]);
  assert.deepEqual(fake.calls.slice(3).map((c) => c.cursor), ["c1", "c4"]);
  assert.deepEqual([p.window.prs, p.window.opened], [100, 125]);
  assert.ok(profileFindings(p).some((f) => f.text.endsWith(" They come from the 100 PRs read of the 125 opened then.")));
});

test("a repository that takes no PRs on GitHub says so (movingpandas), and isn't read further back", async () => {
  const fake = client([], undefined, { repository: { nameWithOwner: "movingpandas/movingpandas", hasPullRequestsEnabled: false, homepageUrl: "http://movingpandas.org" } });
  const p = await fetchRepoProfile(fake.client, "movingpandas/movingpandas", NOW);
  assert.deepEqual(p.status, { pullRequestsEnabled: false, collaboratorsOnly: false, archived: false, mirror: false, elsewhere: null });
  assert.equal(fake.calls.length, COHORT_SLICES);
  assert.equal(fake.mergeCalls.length, 0);
  assert.equal(profileFindings(p)[0]!.text, "This repository doesn't accept pull requests on GitHub.");
  assert.ok(!profileFindings(p).some((f) => f.text.startsWith("No pull requests opened")), "no PRs to measure goes without saying");
});

const STATUS: Array<[string, Record<string, unknown>, string | null]> = [
  ["moved to Codeberg", { hasPullRequestsEnabled: false, homepageUrl: "https://codeberg.org/acme/app" }, "This repository doesn't accept pull requests on GitHub; it points to https://codeberg.org/acme/app instead."],
  ["archived", { isArchived: true }, "This repository is archived (read-only)."],
  ["a mirror of SourceHut", { isMirror: true, mirrorUrl: "https://git.sr.ht/~acme/app" }, "This repository is a mirror; it points to https://git.sr.ht/~acme/app instead."],
  ["open for PRs, even with a GitLab homepage", { hasPullRequestsEnabled: true, homepageUrl: "https://gitlab.com/acme/app" }, null],
  // requests, jsonschema and click: GitHub's pull request creation policy.
  ["PRs from collaborators only", { hasPullRequestsEnabled: true, pullRequestCreationPolicy: "COLLABORATORS_ONLY" }, "Only the project's collaborators can open pull requests here (a GitHub setting), so you can't open one yourself: offer your fix on the issue as a branch a maintainer can pull, and ask how they'd like it."],
  ["PRs from anyone", { hasPullRequestsEnabled: true, pullRequestCreationPolicy: "ALL" }, null],
];
for (const [name, repository, expected] of STATUS) {
  test(`repository status: ${name}`, async () => {
    const p = await fetchRepoProfile(client([[pr()]], undefined, { repository }).client, "acme/app", NOW);
    const first = profileFindings(p)[0];
    if (expected) assert.deepEqual([first.section, first.text], ["start", expected]);
    else assert.ok(!profileFindings(p).some((f) => f.text.startsWith("This repository") || f.text.startsWith("Only the project's collaborators")));
  });
}

// movingpandas' homepage is movingpandas.org; the README is what names Codeberg.
const README_STATUS: Array<[string, string | undefined, string]> = [
  ["a Codeberg badge link, not the badge image host",
    "[![Issue Tracker](https://img.shields.io/badge/Issue_tracker-Codeberg-blue.svg)](https://codeberg.org/movingpandas/movingpandas/issues)\n<img src=\"https://get-it-on.codeberg.org/get-it-on-blue-on-white.png\">",
    "This repository doesn't accept pull requests on GitHub; it points to https://codeberg.org/movingpandas/movingpandas instead."],
  ["a bare host, which is no new home", "Hosted on https://codeberg.org", "This repository doesn't accept pull requests on GitHub."],
  ["no README", undefined, "This repository doesn't accept pull requests on GitHub."],
];
for (const [name, readme, expected] of README_STATUS) {
  test(`a repository closed to PRs reads its README for where it went: ${name}`, async () => {
    const repository = { hasPullRequestsEnabled: false, homepageUrl: "http://movingpandas.org" };
    const p = await fetchRepoProfile(client([], undefined, { repository, readme }).client, "acme/app", NOW);
    assert.equal(profileFindings(p)[0].text, expected);
  });
}

test("a repository open to PRs doesn't read its README for a new home", async () => {
  let readmeAsked = false;
  const fake = client([[pr()]], undefined, { repository: { hasPullRequestsEnabled: true }, readme: "https://codeberg.org/acme/app" });
  const graphql = fake.client.graphql.bind(fake.client);
  (fake.client as unknown as { graphql: typeof graphql }).graphql = ((q: string, v: Record<string, unknown>) => {
    if (q.includes("RepoReadme")) readmeAsked = true;
    return graphql(q, v);
  }) as typeof graphql;
  const p = await fetchRepoProfile(fake.client, "acme/app", NOW);
  assert.equal(readmeAsked, false);
  assert.equal(p.status?.elsewhere, null);
});

test("no outside merge in the window: the last one is looked up, leaving out maintainers and bots", async () => {
  const merge = (login: string, mergedAt: string, number: number, extra: Partial<Merge> = {}): Merge =>
    ({ url: `https://github.com/acme/app/pull/${number}`, mergedAt, authorAssociation: "CONTRIBUTOR", author: { login }, mergedBy: { login: "boss" }, ...extra });
  const fake = client([[openPr(), openPr()]], undefined, { merges: [
    merge("pyup-bot", "2026-09-01T00:00:00Z", 1),
    merge("boss", "2026-08-01T00:00:00Z", 2), // merged someone's PR: a maintainer
    merge("member", "2026-07-01T00:00:00Z", 3, { authorAssociation: "MEMBER" }),
    merge("outsider", "2023-03-05T10:00:00Z", 4),
    merge("older", "2022-01-01T00:00:00Z", 5),
  ] });
  const p = await fetchRepoProfile(fake.client, "acme/app", NOW);
  assert.equal(fake.mergeCalls.length, 1);
  assert.match(String(fake.mergeCalls[0].q), /^repo:Acme\/App is:pr is:merged sort:updated-desc$/);
  assert.deepEqual(p.lastOutsideMerge, { at: "2023-03-05T10:00:00Z", url: "https://github.com/acme/app/pull/4", checked: 5 });
  const f = profileFindings(p);
  assert.ok(f.some((x) => x.text === "No outside PR opened 1–4 months ago was merged; the last outside contributor's PR was merged on 5 March 2023." && x.examples[0].endsWith("/pull/4")));
  assert.ok(f.some((x) => x.text === "2 of 2 outside PRs opened 1–4 months ago got no comment or review from a maintainer."));
  // rich: only some of the window's PRs read; an unread one may have been merged.
  assert.ok(profileFindings({ ...p, window: { ...p.window, opened: 5 } }).some((x) => x.text === "None of the 2 outside PRs read (of 5 PRs opened 1–4 months ago) was merged; the last outside contributor's PR was merged on 5 March 2023."));

  const none = await fetchRepoProfile(client([[openPr()]], undefined, { merges: [merge("boss", "2026-08-01T00:00:00Z", 2)] }).client, "acme/app", NOW);
  assert.ok(profileFindings(none).some((x) => x.text === "No outside PR opened 1–4 months ago was merged, nor any of the 1 most recently updated merged PRs."));
  const never = await fetchRepoProfile(client([[]]).client, "acme/app", NOW);
  assert.ok(profileFindings(never).some((x) => x.text === "GitHub shows no merged pull requests in this repository."));
});

test("a moved repository is searched under its new name (search doesn't follow the move)", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const moved = {
    async graphql(_query: string, variables: Record<string, unknown>) {
      if (variables.q === undefined) return { repository: {} }; // the AI policy read
      calls.push(variables);
      const current = variables.owner === "facebook";
      return { repository: { nameWithOwner: "react/react" }, search: { nodes: current ? [] : [pr()], pageInfo: { hasNextPage: false, endCursor: null } } };
    },
  } as unknown as GitHubClient;
  const p = await fetchRepoProfile(moved, "facebook/react", NOW);
  assert.equal(p.repo, "react/react");
  assert.equal(p.window.prs, COHORT_SLICES, "every slice read under the new name");
  assert.equal(calls.length, COHORT_WINDOWS.length * COHORT_SLICES + 1, "every window, plus one read under the old name");
  assert.ok(calls.slice(1).every((c) => String(c.q).startsWith("repo:react/react ")));
});

test("the project's AI policy leads the profile, quoted; an unreadable one is said so", async () => {
  const ban = ["## AI policy", "", "No LLMs for issues, pull requests, or comments on the bug tracker."].join("\n");
  const banned = await fetchRepoProfile(client([[pr()], [], []], ban).client, "acme/app", NOW);
  assert.equal(banned.aiPolicy?.stance, "banned");
  const [first] = profileFindings(banned);
  assert.equal(first.section, "start");
  assert.ok(first.text.startsWith('This project does not accept AI-generated contributions (CONTRIBUTING.md: "No LLMs'), first.text);

  // A long sentence keeps its last clause, where the rule usually is (matplotlib).
  const gfi = "Good first issues are intended to onboard newcomers with a genuine interest in improving the library, in the hope that they stay and keep contributing over many years; therefore, pull requests that are AI generated will be closed.";
  const scoped = profileFindings({ ...banned, aiPolicy: { stance: "allowed", source: "CONTRIBUTING.md", evidence: gfi } })[0].text;
  assert.match(scoped, /^AI-assisted contributions are accepted \(CONTRIBUTING\.md: "Good first issues are intended\b.*… .*pull requests that are AI generated will be closed\."\)\.$/);

  const silent = await fetchRepoProfile(client([[pr()], [], []]).client, "acme/app");
  assert.equal(profileFindings(silent)[0].text, "No AI policy in its contributing guide or PR template: disclose AI assistance anyway.");

  const unread = await fetchRepoProfile(client([[pr()], [], []], new Error("rate limited")).client, "acme/app");
  assert.equal(unread.aiPolicy, null);
  assert.match(profileFindings(unread)[0].text, /could not be read/);
});

test("a missing repository and a GitHub failure are named errors", async () => {
  await assert.rejects(fetchRepoProfile(client(null).client, "acme/gone"), RepoNotFoundError);
  await assert.rejects(fetchRepoProfile(client(new Error("rate limited")).client, "acme/app"), RepoProfileFetchError);
  await assert.rejects(fetchRepoProfile(client([]).client, "not a repo"), /repo/i);
  // What GitHub really sends for a repository that doesn't exist (Octokit's GraphqlResponseError):
  // not found, never "GitHub didn't answer".
  const notFound = Object.assign(new Error("Could not resolve to a Repository"), { errors: [{ type: "NOT_FOUND", path: ["repository"] }], data: { repository: null } });
  await assert.rejects(fetchRepoProfile(client(notFound).client, "acme/never"), RepoNotFoundError);
  const otherNotFound = Object.assign(new Error("Could not resolve a node"), { errors: [{ type: "NOT_FOUND", path: ["search", "nodes", 0] }] });
  await assert.rejects(fetchRepoProfile(client(otherNotFound).client, "acme/app"), RepoProfileFetchError);
  // GraphQL said no repository for a moment, but REST has it (nodejs/node): a fetch error, never "not found".
  await assert.rejects(fetchRepoProfile(client(null, undefined, { restStatus: 200 }).client, "nodejs/node"), RepoProfileFetchError);
  await assert.rejects(fetchRepoProfile(client(notFound, undefined, { restStatus: 200 }).client, "nodejs/node"), RepoProfileFetchError);
  await assert.rejects(fetchRepoProfile(client(null, undefined, { restStatus: 502 }).client, "nodejs/node"), RepoProfileFetchError, "REST unsure too");
});

test("a failed last-merge search is a named error, not a silent gap", async () => {
  const failing = {
    async graphql(_query: string, variables: Record<string, unknown>) {
      if (String(variables.q).includes("is:merged")) throw new Error("rate limited");
      if (variables.q === undefined) return { repository: {} };
      return { repository: { nameWithOwner: "acme/app" }, search: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
    },
  } as unknown as GitHubClient;
  await assert.rejects(fetchRepoProfile(failing, "acme/app", NOW), RepoProfileFetchError);
});

let connection: DbConnection;
before(async () => {
  connection = await openDb({ driver: "pglite" });
  await migrateDb(connection);
});
after(() => connection.close());

test("the profile is stored on the repo's row and reused for a day, whatever the case of the name", async () => {
  const db = connection.db;
  const first = client([[pr()], [], []]);
  const p = await repoProfile(db, first.client, "acme/app", { now: new Date("2026-11-01T00:00:00Z") });
  assert.equal(first.calls.length, COHORT_WINDOWS.length * COHORT_SLICES);
  assert.deepEqual(await storedProfile(db, "Acme", "App"), p);

  const again = client([[pr(), pr()], [], []]);
  assert.equal((await repoProfile(db, again.client, "ACME/app", { now: new Date("2026-11-01T12:00:00Z") })).window.prs, 1);
  assert.equal(again.calls.length, 0, "fresh: no GitHub call");

  const later = await repoProfile(db, again.client, "acme/app", { now: new Date("2026-11-02T01:00:00Z") });
  assert.equal(later.window.prs, 2, "a day later it is read again");
  assert.equal((await storedProfile(db, "Acme", "App"))?.window.prs, 2);

  // A profile stored under older rules (no `rules`, or a lower number) is read again at once.
  await db.update(repos).set({ profile: { ...later, rules: undefined } }).where(and(eq(repos.owner, "Acme"), eq(repos.name, "App")));
  const reread = client([[pr(), pr(), pr()], [], []]);
  assert.equal((await repoProfile(db, reread.client, "acme/app", { now: new Date("2026-11-02T02:00:00Z") })).window.prs, 3);
  assert.equal((await storedProfile(db, "Acme", "App"))?.rules, PROFILE_RULES);
});

test("a moved repo's profile is cached under the old name too", async () => {
  const db = connection.db;
  const moved = { repository: { nameWithOwner: "NewOrg/Tool" } };
  const first = client([[pr()], [], []], undefined, moved);
  const fresh = await repoProfile(db, first.client, "oldorg/tool", { now: new Date("2026-11-03T00:00:00Z") });
  assert.equal(fresh.repo, "NewOrg/Tool");
  assert.ok(first.calls.length > 0);
  const again = client([[pr(), pr()], [], []], undefined, moved);
  const cached = await repoProfile(db, again.client, "OldOrg/tool", { now: new Date("2026-11-03T06:00:00Z") });
  assert.equal(again.calls.length, 0, "the old name hits the cache");
  assert.deepEqual(cached, fresh);
  assert.equal((await storedProfile(db, "NewOrg", "Tool"))?.repo, "NewOrg/Tool");
});

test("a profile whose AI policy could not be read is read again within the hour, not kept for a day", async () => {
  const db = connection.db;
  const t0 = new Date("2026-11-05T00:00:00Z");
  const named = { repository: { nameWithOwner: "Acme/Partial" } };
  const failed = client([[pr()], [], []], new Error("rate limited"), named);
  assert.equal((await repoProfile(db, failed.client, "acme/partial", { now: t0 })).aiPolicy, null);
  const soon = client([[pr()], [], []], undefined, named);
  await repoProfile(db, soon.client, "acme/partial", { now: new Date(t0.getTime() + 5 * 60_000) });
  assert.equal(soon.calls.length, 0, "minutes later: the stored copy");
  const later = client([[pr()], [], []], "We do not accept AI-generated code.", named);
  const reread = await repoProfile(db, later.client, "acme/partial", { now: new Date(t0.getTime() + PARTIAL_PROFILE_TTL_MS + 1) });
  assert.ok(later.calls.length > 0, "past the short TTL: read again");
  assert.equal(reread.aiPolicy?.stance, "banned");
});

// tqdm: 1 of 97 outside PRs merged and 96 never answered. Said before work starts, not only under Pace.
const UNREVIEWED: Array<[string, [number, number], [number, number], boolean]> = [
  ["tqdm: almost nothing merged or answered", [1, 97], [96, 97], true],
  ["a project that answers but rarely merges", [1, 97], [20, 97], false],
  ["a project that merges", [40, 97], [80, 97], false],
  ["too few PRs to say", [0, 4], [4, 4], false],
];
for (const [name, [merged, of], [silent, silentOf], expected] of UNREVIEWED) {
  test(`profileFindings: unreviewed outside PRs, ${name}`, () => {
    const p = summarizeProfile("acme/app", []);
    p.window.prs = of;
    p.outside.merged = { count: merged, of, examples: [] };
    p.outside.unanswered = { count: silent, of: silentOf, examples: ["https://github.com/tqdm/tqdm/pull/1908"] };
    const start = profileFindings(p).filter((f) => f.section === "start" && f.text.startsWith("Maintainers rarely review"));
    assert.equal(start.length, expected ? 1 : 0);
    if (expected) {
      assert.match(start[0]!.text, new RegExp(`: ${silent} of ${silentOf} opened .* got no comment or review from a maintainer, and 1 was merged\. Before starting, ask on the issue whether a fix would be reviewed\.$`));
      assert.deepEqual(start[0]!.examples, ["https://github.com/tqdm/tqdm/pull/1908"]);
    }
  });
}

test("profileFindings: an outside merge after the window softens \"rarely review … right now\" (serde)", () => {
  const p = summarizeProfile("acme/app", []);
  p.window = { ...p.window, prs: 19, to: "2026-11-02T10:00:00Z" };
  p.outside.merged = { count: 0, of: 19, examples: [] };
  p.outside.unanswered = { count: 17, of: 19, examples: [] };
  const start = () => profileFindings(p).find((f) => f.section === "start" && /unreviewed|rarely review/.test(f.text))?.text ?? "";
  p.lastOutsideMerge = { at: "2026-11-24T07:13:16Z", url: "https://github.com/serde-rs/serde/pull/3133", checked: 30 };
  assert.match(start(), /^Outside PRs mostly go unreviewed here, though one was merged on 24 November 2026: 17 of 19 opened .* and 0 were merged\./);
  p.lastOutsideMerge = { at: "2024-04-12T00:00:00Z", url: null, checked: 30 };
  assert.match(start(), /^Maintainers rarely review outside PRs here right now: 17 of 19/);
});
