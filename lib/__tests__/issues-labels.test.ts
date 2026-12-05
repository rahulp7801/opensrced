import { test } from "node:test";
import assert from "node:assert/strict";
import { detectResolved, fromEstablishedRepos, notReadyLabel, repoStars } from "../issues";

// Real label names from pandas, VS Code, React, numpy, Next.js, pydantic and CPython (lowercased, as scoreIssue sees them).
const notReady: Array<[string, RegExp]> = [
  ["needs triage", /triage/], ["needs-triage", /triage/], ["pending", /triage/], ["triage-needed", /triage/], ["status: unconfirmed", /triage/], ["type: needs investigation", /triage/], ["s-triage", /triage/], ["triage", /triage/], ["require-triage", /triage/], ["investigate", /triage/], ["awaiting more info", /information/], ["waiting for feedback", /information/], ["status: waiting on reporter", /information/], ["question", /question/], ["type: question", /question/], ["type: support", /question/], ["issue: troubleshooting", /question/], ["needs thought", /discussed/], ["kind/question", /question/], ["status/triage", /triage/], ["need confirmation", /triage/], ["needs-confirmation", /triage/], ["evaluating", /discussed/], ["f.a.q.", /question/], ["faq", /question/], ["feature:proposed", /discussed/], ["feedback welcome", /discussed/], ["rfc", /discussed/], ["request for comments", /discussed/],
  ["resolution: not a bug", /non-actionable/], ["~spam", /non-actionable/], ["c-tracking-issue", /tracking/], ["proposal", /discussed/], ["type/proposal", /discussed/], ["kind/proposal", /discussed/],["resolution: wrong project", /non-actionable/], ["resolution: needs standard", /non-actionable/],
  ["needs info", /information/], ["~info-needed", /information/], ["resolution: needs more information", /information/], ["repro-steps-needed", /information/], ["needs-mre", /information/], ["needs mcve", /information/], ["needs-reprex", /information/],
  ["please add a complete reproduction", /information/], ["*not-reproducible", /information/], ["awaiting author response", /information/],
  ["needs discussion", /discussed/], ["54 - needs decision", /discussed/], ["under-discussion", /discussed/], ["type: discussion", /discussed/], ["s-waiting-on-design", /discussed/], ["discuss", /discussed/], ["needs design", /discussed/],
  ["blocked", /Blocked/], ["needs test upstream", /Blocked/], ["waiting on upstream", /Blocked/], ["needs-upstream-fix", /Blocked/], ["wontfix", /non-actionable/], ["duplicate", /non-actionable/], ["invalid", /non-actionable/],
  // svelte's bug template labels every new report "triage: bug".
  ["triage: bug", /triage/], ["triage/feature", /triage/],
  ["no pull requests please", /not taking pull requests/], ["no-pr", /not taking pull requests/], ["not accepting contributions", /not taking pull requests/],
];
for (const [label, reason] of notReady) {
  test(`"${label}" is not ready`, () => assert.match(notReadyLabel([label]) ?? "", reason));
}

test("labels that mean ready, or are about pull requests, pass", () => {
  for (const label of ["triaged", "ai-triaged", "needs tests", "needs backport to 3.13", "awaiting review", "good first issue", "bug", "54 - needs work", "56 - needs release note.", "s-waiting-on-mentor", "e-easy", "questionable output", "investigated", "supported", "kind/bug", "status/accepted", "proposal-accepted", "proposal accepted", "tracking-pr", "pr welcome", "prs welcome", "has pr", "triage-bot-done", "triaged: bug", "upstream", "fixed upstream", "feature:accepted", ""]) {
    assert.equal(notReadyLabel([label]), null, label);
  }
  assert.equal(notReadyLabel([]), null);
});

test("the first not-ready label found wins, regardless of the other labels", () => {
  assert.match(notReadyLabel(["bug", "good first issue", "needs triage"]) ?? "", /triage/);
});

// Suggested issues: only established repositories, with their stars filled in.
const stars = new Map<string, number | null>([["pandas-dev/pandas", 45000], ["me/homework", 3], ["edge/case", 100], ["old/archived", null]]);
for (const [repo, kept] of [["pandas-dev/pandas", true], ["edge/case", true], ["me/homework", false], ["old/archived", false], ["never/looked-up", false]] as const) {
  test(`fromEstablishedRepos: ${repo} ${kept ? "kept" : "dropped"}`, () => {
    const out = fromEstablishedRepos([{ repo, stars: 0, title: "x" }], stars);
    assert.equal(out.length, kept ? 1 : 0);
    if (kept) assert.equal(out[0].stars, stars.get(repo));
  });
}
test("fromEstablishedRepos: empty input, and a custom minimum", () => {
  assert.deepEqual(fromEstablishedRepos([], stars), []);
  assert.equal(fromEstablishedRepos([{ repo: "me/homework", stars: 0 }], stars, 0).length, 1);
});

test("detectResolved: an open issue a comment says is fixed on the default branch (cheerio #5368, marked #4229)", () => {
  const said = (body: string) => detectResolved("t", "", [], [{ body, author: { login: "m" }, authorAssociation: "MEMBER", createdAt: "" }])?.reason ?? null;
  for (const body of ["It looks fixed on master now.", "Seems to be fixed in main.", "This appears already fixed on the default branch."]) {
    assert.match(said(body) ?? "", /^comment by @m \(maintainer\) says "/, body);
  }
  assert.match(said("Yes — #1294 was merged and covers both `peek()` and truthiness.") ?? "", /says "#1294 was merged"/, "more-itertools #1268");
  assert.match(said("`jaraco.context` is vendored at version 6.1.0, so I don't think anything needs to be done here.") ?? "", /says "don't think anything needs to be done"/, "setuptools #5235");
  assert.equal(said("Do you think anything needs to be done here?"), null, "a question");
  assert.match(said("This looks fixed on `main` by #19880. It should be in the next minor release.") ?? "", /says "looks fixed on `main`"$/, "prettier #20378: the quote keeps its closing backtick");
  for (const body of ["#12 was merged but it's still broken here.", "It is not fixed on main yet.", "Should be fixed in main once #12 lands? No, still broken.", "Fixed in the docs only.",
    "This is already fixed in a fork, and the fix is already included in the latest release 🙂",
    "@Freed-Wu I know you're just trying to help but please read the above conversation where this is already addressed"]) {
    assert.equal(said(body), null, body);
  }
});

test("detectResolved: \"fixed by #N\" after a noun names another fix (clap #6365)", () => {
  const body = (text: string) => detectResolved("t", text, [])?.reason ?? null;
  assert.equal(body("The same call site was touched in #6203 to fix the trailing-space bug.\n\nWorth verifying it doesn't affect the trailing-space behavior fixed by #6203."), null);
  assert.equal(body("A follow-up to the crash resolved in #12."), null);
  // axum #3904: a feature merged in a PR isn't this issue's fix; the issue or its fix merged is.
  assert.equal(body("The `InnerPath` extractor was merged in PR #3856 on 2026-09-25 and is not in the latest release."), null);
  for (const [text, hit] of [["Merged in #789.", "Merged in #789"], ["I think this has been merged in #12 now.", "merged in #12"], ["The fix was merged in #40.", "merged in #40"]]) {
    assert.equal(body(text), `body says "${hit}"`, text);
  }
  for (const [text, hit] of [["Fixed by #12", "Fixed by #12"], ["I think this was fixed in #12.", "fixed in #12"], ["- resolved via PR #40", "resolved via PR #40"],
    ["Should be resolved by #7 now.", "resolved by #7"], ["The bug fixed by #3 is back? No. This has already been fixed in #9.", "fixed in #9"]]) {
    assert.equal(body(text), `body says "${hit}"`, text);
  }
});

test("detectResolved: the issue naming itself isn't another fix (flake8 #234)", () => {
  const note = [{ body: "**NOTE: if you ask about pyproject.toml your issue will be closed as a duplicate of #234**", author: { login: "asottile" }, authorAssociation: "MEMBER", createdAt: "" }];
  assert.equal(detectResolved("pyproject.toml support", "", [], note, 234), null);
  assert.match(detectResolved("pyproject.toml support", "", [], note, 999)?.reason ?? "", /duplicate of #234/);
  assert.match(detectResolved("t", "Duplicate of #2340", [], [], 234)?.reason ?? "", /#2340/, "another number that starts the same");
});

// commander.js #2603: "pending release" means fixed and waiting to ship, not waiting for triage.
for (const label of ["pending release", "pending-release", "awaiting release", "awaiting-release"]) {
  test(`"${label}" reads as fixed already, not as untriaged`, () => {
    assert.equal(notReadyLabel([label]), null);
    assert.equal(detectResolved("t", "", [label])?.reason, `label "${label}" suggests resolved`);
  });
}

// django-rest-framework #8889: a stale bot's label says nobody touched it lately, not that it's fixed.
test(`"stale" doesn't read as fixed`, () => {
  assert.equal(detectResolved("t", "", ["stale"]), null);
  assert.equal(detectResolved("t", "", ["Stale", "fixed"])?.reason, 'label "fixed" suggests resolved');
});

test("repoStars: more than 60 repositories take more queries, and every one gets its count", async (t) => {
  let queries = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    queries++;
    const { variables } = JSON.parse(String(init.body)) as { variables: Record<string, string> };
    const data: Record<string, unknown> = {};
    for (let i = 0; `o${i}` in variables; i++) data[`r${i}`] = { stargazerCount: 5000, isArchived: false };
    return Response.json({ data });
  });
  const repos = Array.from({ length: 80 }, (_, i) => `org/repo${i}`);
  const stars = await repoStars([...repos, "org/repo0"], "token");
  assert.equal(queries, 2);
  assert.equal(stars.size, 80);
  assert.ok(repos.every((r) => stars.get(r) === 5000));
  assert.equal((await repoStars([], "token")).size, 0, "no repositories, no query");
  assert.equal(queries, 2);
});
