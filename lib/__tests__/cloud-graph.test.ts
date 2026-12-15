import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { packGraph } from "../graph-worker";
import { WORKER_PROTOCOL_PATH, WORKER_PROTOCOL_VERSION } from "../worker-protocol";

// A Sandbox stand-in, installed in the module cache before cloud-graph loads: the
// VM's stdout is the graph worker's JSON lines (scripts/sandbox-graph.cjs).
const stored = { graph: { nodes: [{ id: "a", label: "a.rs", community: 0, file_type: "code", source_file: "a.rs" }], links: [] }, html: "<html></html>", revision: "a".repeat(40), created_at: new Date(0).toISOString() };
const lines = [
  { status: "progress", message: "Cloning repository..." },
  { status: "note", message: "The map shows the Rust files without their functions: cargo isn't installed." },
  { status: "saved" },
];
const fakeSandbox = {
  Sandbox: {
    async create() {
      return {
        async readFileToBuffer({ path }: { path: string }) {
          return path === WORKER_PROTOCOL_PATH ? Buffer.from(WORKER_PROTOCOL_VERSION) : packGraph(stored as never);
        },
        async runCommand() {
          return {
            async *logs() { for (const line of lines) yield { stream: "stdout", data: JSON.stringify(line) + "\n" }; },
            async wait() { return { exitCode: 0 }; },
          };
        },
        async stop() {},
      };
    },
  },
};
const req = createRequire(__filename);
const resolved = req.resolve("@vercel/sandbox");
req.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: fakeSandbox } as never;

test("buildCloudGraph: the worker's notes reach `note`, its progress `progress`; without a `note` they are progress too", async () => {
  process.env.OPENSRCER_WORKER_SNAPSHOT_ID = "snap_test";
  const { buildCloudGraph } = await import("../cloud-graph");
  const progress: string[] = [];
  const notes: string[] = [];
  const graph = await buildCloudGraph("acme/app", null, AbortSignal.timeout(10_000), (m) => progress.push(m), () => {}, (m) => notes.push(m));
  assert.equal(graph.graph.nodes[0].label, "a.rs");
  assert.deepEqual(progress, ["Cloning repository..."]);
  assert.deepEqual(notes, ["The map shows the Rust files without their functions: cargo isn't installed."]);

  const all: string[] = [];
  await buildCloudGraph("acme/app", null, AbortSignal.timeout(10_000), (m) => all.push(m), () => {});
  assert.deepEqual(all, ["Cloning repository...", "The map shows the Rust files without their functions: cargo isn't installed."]);
});
