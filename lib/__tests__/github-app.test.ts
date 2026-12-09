import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { clearInstallationToken, getInstallationToken, installationFetch, mintInstallationToken, verifyWebhookSignature } from "../crucible/github-app";
import { gitAuthArgs, redactGitCredentials } from "../git-auth";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

test("installation tokens share one mint and refresh after invalidation or expiry", async (t) => {
  const previousKey = process.env.GITHUB_APP_PRIVATE_KEY, previousId = process.env.GITHUB_APP_ID;
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey;
  process.env.GITHUB_APP_ID = "123";
  t.after(() => {
    if (previousKey === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY; else process.env.GITHUB_APP_PRIVATE_KEY = previousKey;
    if (previousId === undefined) delete process.env.GITHUB_APP_ID; else process.env.GITHUB_APP_ID = previousId;
  });
  let mints = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "POST");
    assert.ok(init.signal);
    mints++;
    return Response.json({ token: "test-installation-value" });
  });
  const results = await Promise.all(Array.from({ length: 50 }, () => getInstallationToken(701)));
  assert.equal(mints, 1);
  assert.ok(results.every(value => value === "test-installation-value"));
  clearInstallationToken(701);
  await getInstallationToken(701);
  assert.equal(mints, 2);
  const future = Date.now() + 56 * 60_000;
  t.mock.method(Date, "now", () => future);
  await getInstallationToken(701);
  assert.equal(mints, 3);
});

test("clearing an in-flight installation token prevents stale cache repopulation", async (t) => {
  const previousKey = process.env.GITHUB_APP_PRIVATE_KEY, previousId = process.env.GITHUB_APP_ID;
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey;
  process.env.GITHUB_APP_ID = "123";
  t.after(() => {
    clearInstallationToken(703);
    if (previousKey === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY; else process.env.GITHUB_APP_PRIVATE_KEY = previousKey;
    if (previousId === undefined) delete process.env.GITHUB_APP_ID; else process.env.GITHUB_APP_ID = previousId;
  });
  let requests = 0;
  let finishStale!: (response: Response) => void;
  const staleResponse = new Promise<Response>(resolve => { finishStale = resolve; });
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return requests === 1 ? staleResponse : Response.json({ token: "fresh-installation-value" });
  });

  const stale = getInstallationToken(703);
  await Promise.resolve();
  clearInstallationToken(703);
  assert.equal(await getInstallationToken(703), "fresh-installation-value");
  finishStale(Response.json({ token: "stale-installation-value" }));
  assert.equal(await stale, "stale-installation-value");
  assert.equal(await getInstallationToken(703), "fresh-installation-value");
  assert.equal(requests, 2);
});

test("installation requests reject credential destinations and invalid IDs", async () => {
  for (const url of ["https://evil.example/repos", "http://api.github.com/repos", "https://api.github.com.evil.example/repos", "https://name@api.github.com/repos"]) {
    await assert.rejects(installationFetch(702, url), /Invalid GitHub API URL/);
  }
  for (const id of [0, -1, 1.2, Infinity]) await assert.rejects(mintInstallationToken(id), /Invalid installation ID/);
});

test("run tokens are minted for exactly the requested repository", async (t) => {
  const previousKey = process.env.GITHUB_APP_PRIVATE_KEY, previousId = process.env.GITHUB_APP_ID;
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey;
  process.env.GITHUB_APP_ID = "123";
  t.after(() => {
    if (previousKey === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY; else process.env.GITHUB_APP_PRIVATE_KEY = previousKey;
    if (previousId === undefined) delete process.env.GITHUB_APP_ID; else process.env.GITHUB_APP_ID = previousId;
  });
  const bodies: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ token: "scoped-installation-value" });
  });
  assert.equal(await mintInstallationToken(704, ["widgets"]), "scoped-installation-value");
  // Repository-scoped tokens also narrow permissions: no `workflows`.
  assert.deepEqual(bodies, [{ repositories: ["widgets"], permissions: { contents: "write", pull_requests: "write", issues: "read", metadata: "read" } }]);
  for (const scope of [[], ["../other"], ["a/b"]]) await assert.rejects(mintInstallationToken(704, scope), /Invalid repository scope/);
});

test("repository-scoped tokens are cached apart and cleared with their installation", async (t) => {
  const previousKey = process.env.GITHUB_APP_PRIVATE_KEY, previousId = process.env.GITHUB_APP_ID;
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey;
  process.env.GITHUB_APP_ID = "123";
  t.after(() => {
    clearInstallationToken(705);
    if (previousKey === undefined) delete process.env.GITHUB_APP_PRIVATE_KEY; else process.env.GITHUB_APP_PRIVATE_KEY = previousKey;
    if (previousId === undefined) delete process.env.GITHUB_APP_ID; else process.env.GITHUB_APP_ID = previousId;
  });
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    return Response.json({ token: `token-${bodies.length}` });
  });
  const wide = await getInstallationToken(705);
  const scoped = await getInstallationToken(705, "Widgets");
  assert.notEqual(wide, scoped);
  assert.equal(await getInstallationToken(705, "widgets"), scoped, "case-insensitive cache hit");
  assert.deepEqual(bodies.map(body => JSON.parse(body)), [{}, { repositories: ["Widgets"], permissions: { contents: "write", pull_requests: "write", issues: "read", metadata: "read" } }]);
  clearInstallationToken(705);
  await getInstallationToken(705, "widgets");
  assert.equal(bodies.length, 3, "clearing the installation drops its repository tokens too");
});

test("git failures cannot print encoded authentication headers", () => {
  const args = gitAuthArgs("test-installation-value");
  const error = redactGitCredentials(`Command failed: git ${args.join(" ")} push origin HEAD\nfatal: permission denied`);
  assert.equal(error.includes(Buffer.from("x-access-token:test-installation-value").toString("base64")), false);
  assert.match(error, /permission denied/);
  assert.match(error, /\[redacted\]/);
});

test("webhook signature: the HMAC passes; a wrong, missing or non-ASCII one is refused without throwing", (t) => {
  const previous = process.env.GITHUB_APP_WEBHOOK_SECRET;
  process.env.GITHUB_APP_WEBHOOK_SECRET = "s3cret-s3cret-s3";
  t.after(() => { if (previous === undefined) delete process.env.GITHUB_APP_WEBHOOK_SECRET; else process.env.GITHUB_APP_WEBHOOK_SECRET = previous; });
  const good = "sha256=" + createHmac("sha256", "s3cret-s3cret-s3").update("{}").digest("hex");
  assert.equal(verifyWebhookSignature("{}", good), true);
  for (const bad of [null, "", "sha256=" + "0".repeat(64), "sha256=" + "é".repeat(64), good.slice(0, -1) + "é"]) {
    assert.equal(verifyWebhookSignature("{}", bad), false, String(bad));
  }
  delete process.env.GITHUB_APP_WEBHOOK_SECRET;
  assert.equal(verifyWebhookSignature("{}", good), false, "no secret, no pass");
});
