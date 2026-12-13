import { test } from "node:test";
import assert from "node:assert/strict";
import processes from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, readFile, mkdtemp, rm, access } from "node:fs/promises";
import { join, resolve, dirname, basename } from "node:path";
import { tmpdir } from "node:os";

test("a map build: the clone's links removed, archify run without the app's secrets, the checkout cleaned up", async () => {
  const outside = await mkdtemp(join(tmpdir(), "opensrcer-graph-boundary-"));
  await writeFile(join(outside, "sentinel"), "unchanged");
  let source = "";
  const seen: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const originalExec = processes.execFile;
  const realExec = promisify(originalExec);
  const fakeExec = (() => { throw new Error("Use the promise API"); }) as unknown as typeof processes.execFile;
  Object.defineProperty(fakeExec, promisify.custom, { value: async (cmd: string, args: string[], options: processes.ExecFileOptions) => {
    seen.push({ cmd, args, env: options.env });
    if (!args.includes("clone")) return realExec(cmd, args, options);
    // The "clone" is a real repository with a link committed in it (Windows Git checks links out as text).
    source = args.at(-1)!;
    const git = (...a: string[]) => processes.execFileSync("git", ["-C", source, ...a], { encoding: "utf8" });
    await mkdir(source, { recursive: true });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    await writeFile(join(source, "app.py"), "import requests\n\n\ndef fetch(url):\n    return requests.get(url)\n");
    git("add", "app.py");
    const blob = processes.execFileSync("git", ["-C", source, "hash-object", "-w", "--stdin"], { input: join(outside, "sentinel"), encoding: "utf8" }).trim();
    git("update-index", "--add", "--cacheinfo", `120000,${blob},linked.py`);
    git("commit", "-qm", "init");
    await writeFile(join(source, "linked.py"), join(outside, "sentinel"));
    return { stdout: "", stderr: "" };
  } });
  processes.execFile = fakeExec;
  const secrets = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, AUTH0_SECRET: process.env.AUTH0_SECRET };
  process.env.GITHUB_TOKEN = "ghp_should_not_leak";
  process.env.AUTH0_SECRET = "should-not-leak";
  try {
    const { buildGraphWorker } = await import("../graph-worker");
    const result = await buildGraphWorker("acme/app", "test-user-token");
    assert.match(result.revision, /^[0-9a-f]{40}$/);
    const labels = result.graph.nodes.map((n) => n.label);
    assert.ok(labels.includes("fetch()") && labels.includes("requests"), labels.join(","));
    assert.ok(!labels.includes("linked.py"), "the link was removed before archify read the clone");
    assert.match(result.html, /var nodesDS = new vis\.DataSet/);
    const archify = seen.find((x) => x.args.some((a) => a.endsWith("check.mjs")));
    assert.ok(archify, "archify ran");
    assert.equal(archify!.env?.GITHUB_TOKEN, undefined);
    assert.equal(archify!.env?.AUTH0_SECRET, undefined);
    assert.equal(await readFile(join(outside, "sentinel"), "utf8"), "unchanged");
    await assert.rejects(access(source), "worker cleans its disposable checkout");
  } finally {
    processes.execFile = originalExec;
    for (const [k, v] of Object.entries(secrets)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    assert.equal(dirname(resolve(outside)), resolve(tmpdir()));
    assert.ok(basename(outside).startsWith("opensrcer-graph-boundary-"));
    await rm(outside, { recursive: true, force: true });
  }
});

test("stored graph validation rejects malformed worker and storage records", async () => {
  const { parseStoredGraph } = await import("../graph-worker");
  const valid = {
    graph: {
      nodes: [{ id: "entry", label: "entry", community: 0, file_type: "ts", source_file: "src/entry.ts" }],
      links: [{ source: "entry", target: "entry", relation: "calls", confidence: "high", confidence_score: 1, source_file: "src/entry.ts" }],
    },
    html: "<p>Graph</p>", revision: "a".repeat(40), created_at: new Date().toISOString(),
  };
  assert.deepEqual(parseStoredGraph(valid), valid);
  assert.throws(() => parseStoredGraph({ ...valid, graph: { ...valid.graph, nodes: [{ ...valid.graph.nodes[0], id: 1 }] } }), /Invalid graph output/);
  assert.throws(() => parseStoredGraph({ ...valid, graph: { ...valid.graph, links: [{ ...valid.graph.links[0], confidence_score: Number.NaN }] } }), /Invalid graph output/);
  assert.throws(() => parseStoredGraph({ ...valid, revision: "main" }), /Invalid graph output/);
  assert.doesNotThrow(() => parseStoredGraph({ ...valid, revision: "", created_at: "" }, true));
});

test("packed graphs round-trip and oversized records are refused", async () => {
  const { packGraph, unpackGraph } = await import("../graph-worker");
  const { gzipSync } = await import("node:zlib");
  const stored = {
    graph: { nodes: [{ id: "a", label: "A", community: 0, file_type: "code", source_file: "a.py" }], links: [] },
    html: "<p>Graph</p>", revision: "b".repeat(40), created_at: new Date().toISOString(),
  };
  assert.deepEqual(unpackGraph(packGraph(stored)), stored);
  // A small gzip that inflates past the cap must fail before it is parsed.
  assert.throws(() => unpackGraph(gzipSync(Buffer.alloc(200_000_000, 32))), { code: "ERR_BUFFER_TOO_LARGE" });
});
