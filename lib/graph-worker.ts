import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { childEnv } from "./child-env";
import { gitAuthArgs } from "./git-auth";
import { graphLimits } from "./limits";
import type { GraphData, GraphEdge, GraphNode } from "./graph";

const exec = promisify(execFile);
export type StoredGraph = { graph: GraphData; html: string; revision: string; created_at: string };
// Sized when graphify drew the maps (Django, 7k files: 46.5 MB of graph JSON,
// 3.1 MB gzipped, 2.6 MB viewer HTML); archify's maps of the same repositories
// are smaller. Graph JSON is read server-side only; the browser gets the HTML.
export const GRAPH_JSON_MAX_BYTES = 128_000_000;
const GRAPH_HTML_MAX_BYTES = 16_000_000;
const RECORD_MAX_BYTES = GRAPH_JSON_MAX_BYTES + GRAPH_HTML_MAX_BYTES;
/** Cap on the stored (gzipped) graph record. */
export const GRAPH_MAX_BYTES = 32_000_000;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function validNode(value: unknown): value is GraphNode {
  return record(value)
    && typeof value.id === "string"
    && typeof value.label === "string"
    && Number.isSafeInteger(value.community)
    && typeof value.file_type === "string"
    && typeof value.source_file === "string"
    && optionalString(value.source_location)
    && optionalString(value.norm_label);
}

function validEdge(value: unknown): value is GraphEdge {
  return record(value)
    && typeof value.source === "string"
    && typeof value.target === "string"
    && typeof value.relation === "string"
    && typeof value.confidence === "string"
    && typeof value.confidence_score === "number"
    && Number.isFinite(value.confidence_score)
    && typeof value.source_file === "string"
    && optionalString(value.source_location)
    && (value.weight === undefined || (typeof value.weight === "number" && Number.isFinite(value.weight)));
}

export function parseStoredGraph(value: unknown, allowEmptyMetadata = false): StoredGraph {
  if (!record(value) || !record(value.graph)
    || !Array.isArray(value.graph.nodes) || !value.graph.nodes.every(validNode)
    || !Array.isArray(value.graph.links) || !value.graph.links.every(validEdge)
    || (value.graph.hyperedges !== undefined && !Array.isArray(value.graph.hyperedges))
    || typeof value.html !== "string" || value.html.length > GRAPH_HTML_MAX_BYTES
    || typeof value.revision !== "string" || (!/^[0-9a-f]{40}$/i.test(value.revision) && !(allowEmptyMetadata && value.revision === ""))
    || typeof value.created_at !== "string" || (!Number.isFinite(Date.parse(value.created_at)) && !(allowEmptyMetadata && value.created_at === ""))) {
    throw new Error("Invalid graph output.");
  }
  return value as StoredGraph;
}

/** Stored and transferred form: gzipped JSON (~15x smaller). Size is enforced
 *  here and in unpackGraph rather than by re-serializing on every read. */
export function packGraph(graph: StoredGraph): Buffer {
  const json = Buffer.from(JSON.stringify(parseStoredGraph(graph)));
  if (json.length > RECORD_MAX_BYTES) throw new Error("Graph exceeds the current size limit.");
  const data = gzipSync(json);
  if (data.length > GRAPH_MAX_BYTES) throw new Error("Graph exceeds the current size limit.");
  return data;
}

export function unpackGraph(data: Buffer): StoredGraph {
  if (data.length > GRAPH_MAX_BYTES) throw new Error("Graph exceeds the current size limit.");
  // maxOutputLength bounds memory even for a hostile or corrupt record.
  return parseStoredGraph(JSON.parse(gunzipSync(data, { maxOutputLength: RECORD_MAX_BYTES }).toString("utf8")));
}

type CodeMap = {
  mapCheckout: (source: string, work: string, signal?: AbortSignal, timeoutMs?: number, note?: (message: string) => void) => Promise<GraphData>;
  graphHtml: (graph: GraphData) => string;
};
/** harness/codemap.mjs, the one code map builder (archify) the harness and the site share. Loaded at
 *  run time from the app's directory: it is ESM, and it runs its vendored archify by file path. */
const codeMap = () => (new Function("p", "return import(p)") as (p: string) => Promise<CodeMap>)(pathToFileURL(join(process.cwd(), "harness", "codemap.mjs")).href);

/** `note` hears what the map leaves out (a language archify couldn't read), for the user to see with the map. */
export async function buildGraphWorker(repo: string, token: string | null, signal?: AbortSignal, progress: (message: string) => void = () => {}, note: (message: string) => void = progress): Promise<StoredGraph> {
  const root = await mkdtemp(join(tmpdir(), "opensrcer-graph-"));
  const source = join(root, "repo");
  const env = childEnv({});
  try {
    progress("Cloning repository...");
    await exec("git", [...gitAuthArgs(token), "clone", "--depth=1", `https://github.com/${repo}.git`, source], { env, signal, timeout: 60_000, maxBuffer: 1_000_000, windowsHide: true });
    const { stdout } = await exec("git", ["-C", source, "rev-parse", "HEAD"], { env, signal, timeout: 10_000, windowsHide: true });
    progress("Reading the code...");
    // The clone's links are removed first; archify gets no tokens (codemap.mjs archifyEnv).
    const { mapCheckout, graphHtml } = await codeMap();
    const graph = await mapCheckout(source, root, signal, graphLimits().timeoutMs, note);
    return parseStoredGraph({ graph, html: graphHtml(graph), revision: stdout.trim(), created_at: new Date().toISOString() });
  } finally { await rm(root, { recursive: true, force: true }); }
}
