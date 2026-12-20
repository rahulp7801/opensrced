import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { GraphData } from "../graph";

type Toolchain = { name: string; ext: RegExp; probe: string[]; reads?: string };
type CodeMap = {
  toGraph: (facts: unknown[], files?: string[]) => GraphData;
  graphHtml: (graph: GraphData) => string;
  buildCodeMap: (top: string, cacheRoot: string | null) => Promise<{ graph: GraphData; html: string; sha: string; cached: boolean; notes: string[] }>;
  CODEMAP_VERSION: string;
  VIEW_MAX_NODES: number;
  packageTsconfigs: (source: string, files: string[]) => string[];
  TOOLCHAIN_LANGUAGES: Record<"rust" | "go", Toolchain>;
  unreadNote: (language: Toolchain, files: string[], facts: { files?: { path: string }[] }) => string;
  joinGoModules: (source: string, files: string[], goVersion: string) => void;
  cargoFeatures: (source: string, files: string[]) => Record<string, string[]>;
  failureReason: (diagnostic?: { code: string; message: string; evidence: { code?: string | null; stderr?: string[] } }) => string;
};
// Compiled tests run as CommonJS; the harness's module is ESM.
const load = () => (new Function("p", "return import(p)") as (p: string) => Promise<CodeMap>)(pathToFileURL(join(process.cwd(), "harness", "codemap.mjs")).href);

const edge = (g: GraphData, relation: string) => {
  const label = new Map(g.nodes.map((n) => [n.id, n.label]));
  return g.links.filter((l) => l.relation === relation).map((l) => `${label.get(l.source)} -> ${label.get(l.target)}`).sort();
};

test("toGraph: files, classes, methods and nested functions in graphify's shape; imports and calls between them", async () => {
  const { toGraph } = await load();
  const facts = {
    files: [{ path: "app/fill.py" }, { path: "app/core.py" }],
    symbols: [{ file: "app/fill.py", name: "Filler", kind: "class", line: 10 }, { file: "app/fill.py", name: "pd", kind: "import", line: 1 }],
    functions: [
      { file: "app/fill.py", name: "fill", qualname: "fill", line: 3, endLine: 8 },
      { file: "app/fill.py", name: "inner", qualname: "fill.<locals>.inner", line: 4, endLine: 5 },
      { file: "app/fill.py", name: "run", qualname: "Filler.run", line: 11, endLine: 12 },
      { file: "app/core.py", name: "main", qualname: "main", line: 2, endLine: 4 },
    ],
    imports: [
      { from: "app/core.py", specifier: "app.fill", kind: "static", line: 1, resolved: true, to: "app/fill.py" },
      { from: "app/fill.py", specifier: "pandas", kind: "static", line: 1, resolved: false },
      { from: "app/core.py", specifier: "pandas", kind: "static", line: 1, resolved: false },
      { from: "app/core.py", specifier: "pandas", kind: "static", line: 2, resolved: false },
      { from: "app/core.py", specifier: ".local", kind: "static", line: 2, resolved: false },
    ],
    calls: [
      { file: "app/core.py", line: 3, target: { file: "app/fill.py", name: "fill", line: 3 } },
      { file: "app/core.py", line: 3, target: { file: "app/fill.py", name: "fill", line: 3 } },
      { file: "app/fill.py", line: 5, target: { file: "app/fill.py", name: "Filler", line: 10 } },
      { file: "app/fill.py", line: 20, target: { file: "app/core.py", name: "main", line: 2 } },
      { file: "app/core.py", line: 4, resolution: "unresolved" },
      // A same-file call names no file.
      { file: "app/fill.py", line: 12, resolution: "same-file-function", target: { name: "fill", line: 3 } },
    ],
  };
  const g = toGraph([facts], ["app/fill.py", "app/core.py", "cmd/tool.go", "README.md"]);
  const node = (label: string) => g.nodes.find((n) => n.label === label)!;
  assert.deepEqual(node("fill.py"), { id: "app_fill", label: "fill.py", community: 1, file_type: "code", source_file: "app/fill.py", source_location: "L1", norm_label: "fill.py" });
  assert.deepEqual([node("fill()").id, node("fill()").source_location, node("fill()").community], ["app_fill_fill", "L3", 1]);
  assert.deepEqual([node(".run()").id, node("inner()").id, node("Filler").id], ["app_fill_filler_run", "app_fill_fill_inner", "app_fill_filler"]);
  // A Go file no adapter reads still gets its file node; a README is not code.
  assert.equal(node("tool.go").source_file, "cmd/tool.go");
  assert.equal(g.nodes.some((n) => n.label === "README.md"), false);
  assert.deepEqual(edge(g, "contains"), ["fill() -> inner()", "fill.py -> Filler", "fill.py -> fill()", "core.py -> main()"].sort());
  assert.deepEqual(edge(g, "method"), ["Filler -> .run()"]);
  // One link per importer and imported, weighted; a package outside the repository is a node with no file (s3 counts those).
  assert.deepEqual(edge(g, "imports_from"), ["core.py -> fill.py", "core.py -> pandas", "fill.py -> pandas"]);
  assert.equal(g.links.find((l) => l.relation === "imports_from" && l.source === "app_core" && l.target === "ext_pandas")!.weight, 2);
  assert.deepEqual([node("pandas").source_file, node("pandas").label], ["", "pandas"]);
  // A call belongs to the innermost function around it (else its file), and repeats add weight.
  assert.deepEqual(edge(g, "calls"), [".run() -> fill()", "fill.py -> main()", "inner() -> Filler", "main() -> fill()"]);
  assert.equal(g.links.find((l) => l.relation === "calls" && l.source === "app_core_main")!.weight, 2);
  for (const l of g.links) assert.ok(g.nodes.some((n) => n.id === l.source) && g.nodes.some((n) => n.id === l.target), "every link joins two nodes");
  assert.equal(new Set(g.nodes.map((n) => n.id)).size, g.nodes.length, "ids are unique");
});

test("toGraph: a TypeScript class archify lists no symbol for is made from its first method; clashing ids stay unique", async () => {
  const { toGraph } = await load();
  const g = toGraph([{
    files: [{ path: "src/a.ts" }, { path: "src/a.py" }],
    functions: [{ file: "src/a.ts", name: "go", qualname: "Runner.go", line: 4, endLine: 6 }, { file: "src/a.ts", name: "stop", qualname: "Runner.stop", line: 7, endLine: 9 }],
  }]);
  const label = new Map(g.nodes.map((n) => [n.id, n.label]));
  assert.deepEqual(g.links.filter((l) => l.relation === "method").map((l) => `${label.get(l.source)} -> ${label.get(l.target)}`), ["Runner -> .go()", "Runner -> .stop()"]);
  assert.equal(g.nodes.filter((n) => n.label === "Runner").length, 1);
  assert.deepEqual(g.nodes.filter((n) => n.label.startsWith("a.")).map((n) => n.id).sort(), ["src_a", "src_a_2"]);
});

test("toGraph: a Go import links to the files it calls into, or the package's main file, not to the whole package", async () => {
  const { toGraph } = await load();
  const files = ["main.go", "doc_test.go", "db/a.go", "db/db.go", "db/open.go"];
  const imports = ["main.go", "doc_test.go"].flatMap((from) => ["db/a.go", "db/db.go", "db/open.go"].map((to) => ({ from, to, line: 3, specifier: "example.com/app/db", resolved: true })));
  const graph = toGraph([{
    files: files.map((path) => ({ path })),
    functions: [{ file: "main.go", name: "main", qualname: "main", line: 5, endLine: 8 }, { file: "db/open.go", name: "Open", qualname: "Open", line: 2, endLine: 4 }],
    imports: [...imports, { from: "main.go", line: 2, specifier: "fmt", resolved: false }, { from: "main.go", line: 2, specifier: "<computed>", resolved: false }],
    calls: [{ file: "main.go", line: 6, target: { file: "db/open.go", line: 2 } }, { file: "main.go", line: 7, target: { line: 5 } }],
  }]);
  assert.deepEqual(edge(graph, "imports_from"), ["doc_test.go -> db.go", "main.go -> fmt", "main.go -> open.go"]);
  assert.deepEqual(edge(graph, "calls"), ["main() -> Open()", "main() -> main()"]);
});

test("graphHtml: the overlays' nodesDS, data escaped against closing the script; a huge graph is drawn by file", async () => {
  const { toGraph, graphHtml, VIEW_MAX_NODES } = await load();
  const small = graphHtml(toGraph([{ files: [{ path: "x.py" }], functions: [{ file: "x.py", name: "f", qualname: "f", line: 1, endLine: 1 }] }]));
  assert.match(small, /var nodesDS = new vis\.DataSet/);
  assert.match(small, /<input id="find" type="search"[^>]*aria-label="Find in the code map"/, "a find box, as graphify's viewer had");
  assert.match(small, /<script src="https:\/\/unpkg\.com\/vis-network@9\.1\.6\/standalone\/umd\/vis-network\.min\.js">/, "the one script the site's CSP allows");
  const hostile = graphHtml(toGraph([{ files: [{ path: "</script><img src=x>.py" }] }]));
  assert.doesNotMatch(hostile, /<\/script><img/);
  const files = Array.from({ length: 30 }, (_, i) => ({ path: `m${i}.py` }));
  const functions = files.flatMap((f, i) => Array.from({ length: Math.ceil(VIEW_MAX_NODES / 30) + 1 }, (_, j) => ({ file: f.path, name: `f${j}`, qualname: `f${j}`, line: j + 2, endLine: j + 2 })).concat(i ? [] : []));
  const big = graphHtml(toGraph([{ files, functions }]));
  const drawn = JSON.parse(/var data = (.*);\n/.exec(big)![1]) as { nodes: unknown[] };
  assert.equal(drawn.nodes.length, 30, "files only");
});

test("buildCodeMap: archify on a real checkout's commit, untracked files left out, cached by commit; committed links are removed first", async () => {
  const { buildCodeMap, CODEMAP_VERSION } = await load();
  const dir = mkdtempSync(join(tmpdir(), "opensrcer-codemap-"));
  const cache = mkdtempSync(join(tmpdir(), "opensrcer-codemap-cache-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  try {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app", "fill.py"), "import pandas as pd\n\n\ndef fill(df, value):\n    return df.fillna(value)\n");
    writeFileSync(join(dir, "app", "core.py"), "from app.fill import fill\n\n\ndef main(df):\n    return fill(df, 0)\n");
    writeFileSync(join(dir, "web.ts"), "export function hello(name: string) {\n  return `hi ${name}`;\n}\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    writeFileSync(join(dir, "untracked.py"), "def nope():\n    pass\n");

    const built = await buildCodeMap(dir, cache);
    assert.equal(built.cached, false);
    const labels = built.graph.nodes.map((n) => n.label);
    for (const l of ["fill.py", "core.py", "web.ts", "fill()", "main()", "hello()", "pandas"]) assert.ok(labels.includes(l), `${l} is mapped`);
    assert.ok(!labels.includes("untracked.py"), "the commit, not the working tree");
    assert.deepEqual(edge(built.graph, "calls"), ["main() -> fill()"]);
    assert.ok(edge(built.graph, "imports_from").includes("core.py -> fill.py"));
    assert.ok(existsSync(join(cache, CODEMAP_VERSION, built.sha, "graph.json")));
    const again = await buildCodeMap(dir, cache);
    assert.deepEqual([again.cached, again.graph, again.notes], [true, built.graph, []]);

    // A committed link to outside the checkout (as git stores one: mode 120000, its target as the blob).
    const blob = execFileSync("git", ["-C", dir, "hash-object", "-w", "--stdin"], { input: "../../etc/passwd", encoding: "utf8" }).trim();
    git("update-index", "--add", "--cacheinfo", `120000,${blob},leak.py`);
    git("commit", "-qm", "link");
    const linked = await buildCodeMap(dir, null);
    assert.ok(!linked.graph.nodes.some((n) => n.label === "leak.py"), "links are removed before archify reads the clone");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
});

// A toolchain language: read when its tool is installed (functions and calls), files only when it isn't.
const TOOLCHAIN_CASES = [
  {
    name: "Rust", tool: ["cargo", "--version"], files: ["lib.rs"],
    tree: {
      "Cargo.toml": '[package]\nname = "adder"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n\npub fn twice(a: i32) -> i32 {\n    add(a, a)\n}\n",
    },
    labels: ["add()", "lib.rs", "twice()"], calls: ["twice() -> add()"],
  },
  {
    name: "Go", tool: ["go", "version"], files: ["adder.go", "main.go"],
    tree: {
      "go.mod": "module example.com/adder\n\ngo 1.21\n",
      // A module below the root, newer than any Go installed: read too, with its calls into the root's.
      "cmd/go.mod": "module example.com/adder/cmd\n\ngo 1.999\n\nrequire example.com/adder v1.0.0\n",
      "cmd/main.go": "package main\n\nimport \"example.com/adder\"\n\nfunc main() {\n\tprintln(adder.Twice(1))\n}\n",
      "adder.go": "package adder\n\nfunc Add(a, b int) int {\n\treturn a + b\n}\n\nfunc Twice(a int) int {\n\treturn Add(a, a)\n}\n",
    },
    labels: ["Add()", "Twice()", "adder.go", "main()", "main.go"], calls: ["Twice() -> Add()", "main() -> Twice()"],
  },
];
for (const c of TOOLCHAIN_CASES) {
  test(`buildCodeMap: ${c.name} is read when ${c.tool[0]} is installed (functions and calls), files only when it isn't`, async () => {
    const { buildCodeMap } = await load();
    const dir = mkdtempSync(join(tmpdir(), "opensrcer-codemap-tc-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    try {
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      for (const [path, text] of Object.entries(c.tree)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
      git("add", "-A");
      git("commit", "-qm", "init");

      const { graph, notes } = await buildCodeMap(dir, null);
      const labels = graph.nodes.map((n) => n.label).sort();
      if (spawnSync(c.tool[0], c.tool.slice(1), { stdio: "ignore" }).status === 0) {
        assert.deepEqual(labels, c.labels);
        assert.deepEqual(edge(graph, "calls"), c.calls);
        assert.deepEqual(notes, []);
      } else {
        assert.deepEqual(labels, c.files, `without ${c.tool[0]}, the files alone`);
        assert.deepEqual(notes, [`The map shows the ${c.name} files without their functions: ${c.tool[0]} isn't installed.`], "and the map says so");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// The harness runs in the repository the user has open. Windows looks for a program there before PATH,
// and go and rustup obey its go.mod and rust-toolchain.toml.
test("buildCodeMap: programs come from PATH, never from the repository the server runs in", () => {
  const dir = mkdtempSync(join(tmpdir(), "opensrcer-codemap-cwd-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", cwd: tmpdir() });
  try {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    writeFileSync(join(dir, "app.py"), "def f():\n    return 1\n");
    writeFileSync(join(dir, "lib.go"), "package lib\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    if (process.platform === "win32") {
      for (const name of ["git.exe", "go.exe"]) copyFileSync(join(process.env.SystemRoot ?? "C:/Windows", "System32", "whoami.exe"), join(dir, name));
    }
    // A fake go on PATH that says where it was asked from.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    if (process.platform !== "win32") writeFileSync(join(bin, "go"), `#!/bin/sh\npwd > "${join(bin, "asked-from")}"\nexit 1\n`, { mode: 0o755 });
    // Claude Code sets this variable for its children; other hosts don't.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(nodefaultcurrentdirectoryinexepath|path)$/i.test(k))) as NodeJS.ProcessEnv;
    env.PATH = `${bin}${delimiter}${process.env.PATH}`;
    const script = `const { buildCodeMap } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "harness", "codemap.mjs")).href)});
      const { graph } = await buildCodeMap(process.cwd(), null);
      console.log(JSON.stringify(graph.nodes.map((n) => n.label).sort()));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: dir, env, encoding: "utf8" });
    assert.deepEqual(JSON.parse(out), ["app.py", "f()", "lib.go"]);
    if (process.platform !== "win32") assert.notEqual(realpathSync(readFileSync(join(bin, "asked-from"), "utf8").trim()), realpathSync(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("joinGoModules: one go.mod at the root; imports between the repository's modules name folders, every other string and line stays", async () => {
  const { joinGoModules } = await load();
  const join1 = (tree: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "gomods-"));
    try {
      for (const [f, text] of Object.entries(tree)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text, "latin1"); }
      joinGoModules(dir, Object.keys(tree), "1.27");
      return Object.fromEntries([...new Set(["go.mod", ...Object.keys(tree)])].map((f) => [f, existsSync(join(dir, f)) ? readFileSync(join(dir, f), "latin1") : null]));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const out = join1({
    "go.mod": "module go.example.io/app/v3\n\ngo 1.99\n",
    "main.go": 'package main\n\nimport (\n\t"fmt"\n\tc "go.example.io/app/client/v3"\n\t"go.example.io/app/client/v3/gen"\n\t"go.example.io/app/client/v30"\n\t"test/x"\n)\n// \xe9 "quoted words"\n',
    "client/go.mod": "// the client\nmodule go.example.io/app/client/v3 // v3\n",
    "client/c.go": 'package client\n\nimport "go.example.io/app/v3/util"\n',
    "util/u.go": "package util\n",
    // An undotted module name means that module to its own files only: "test/x" in main.go isn't it.
    "ex/go.mod": 'module "test"\r\n',
    "ex/e.go": 'package main\n\nimport "test/x"\n',
    "ex/x/x.go": "package x\n",
  });
  assert.equal(out["go.mod"], "module go.example.io/app/v3\n\ngo 1.27\n");
  assert.equal(out["client/go.mod"], null);
  assert.equal(out["ex/go.mod"], null);
  // gen/ isn't committed, so that import stays the outside package it reads as; v30 is another module.
  assert.equal(out["main.go"], 'package main\n\nimport (\n\t"fmt"\n\tc "go.example.io/app/v3/client"\n\t"go.example.io/app/client/v3/gen"\n\t"go.example.io/app/client/v30"\n\t"test/x"\n)\n// \xe9 "quoted words"\n');
  assert.equal(out["client/c.go"], 'package client\n\nimport "go.example.io/app/v3/util"\n');
  assert.equal(out["ex/e.go"], 'package main\n\nimport "go.example.io/app/v3/ex/x"\n');

  // No go.mod at the root, or none at all.
  const nested = join1({ "api/go.mod": "module example.com/api\n", "api/a.go": 'package api\n\nimport "example.com/api/db"\n', "api/db/d.go": "package db\n" });
  assert.equal(nested["go.mod"], "module repository.invalid\n\ngo 1.27\n");
  assert.equal(nested["api/a.go"], 'package api\n\nimport "repository.invalid/api/db"\n');
  assert.equal(join1({ "a.go": "package a\n" })["go.mod"], "module repository.invalid\n\ngo 1.27\n");
});

test("unreadNote: says so when a toolchain language's files were mostly skipped, not for a stray one", async () => {
  const { unreadNote, TOOLCHAIN_LANGUAGES: { go, rust } } = await load();
  const files = [...Array.from({ length: 10 }, (_, i) => `pkg/f${i}.go`), "README.md"];
  const read = (n: number) => ({ files: files.slice(0, n).map((path) => ({ path })) });
  assert.equal(unreadNote(go, files, read(10)), "");
  assert.equal(unreadNote(go, files, read(9)), "", "one platform's file");
  assert.equal(unreadNote(go, files, read(4)), "The map shows 6 of the 10 Go files without their functions: archify reads one platform's files, without vendored code or folders Go itself skips.");
  assert.equal(unreadNote(go, files, {}), "The map shows 10 of the 10 Go files without their functions: archify reads one platform's files, without vendored code or folders Go itself skips.");
  assert.equal(unreadNote(go, [], {}), "");
  assert.equal(unreadNote({ ...rust, reads: undefined }, ["a.rs"], {}), "", "a language archify reads whole");
});

test("failureReason: the known cause, not archify's guess at a missing toolchain", async () => {
  const { failureReason } = await load();
  const message = "Go 1.18+ with its compiler is required.";
  assert.equal(failureReason({ code: "extract/go-failed", message, evidence: { code: "ETIMEDOUT" } }), "archify stopped after 2 minutes on them");
  assert.equal(failureReason({ code: "extract/go-failed", message, evidence: { code: "ENOBUFS" } }), "there is more in them than archify can hand over");
  assert.equal(failureReason({ code: "extract/go-failed", message, evidence: { code: null, stderr: ["panic: x"] } }), `archify couldn't read them (${message})`);
  assert.equal(failureReason({ code: "extract/go-failed", message, evidence: { code: null, stderr: ["signal: killed"] } }), "this machine doesn't have enough memory to read that many");
  assert.equal(failureReason(undefined), "archify couldn't read them (no facts)");
});

test("buildCodeMap: a Rust crate's tests and optional features are on the map; a crate outside the workspace doesn't break it", async () => {
  const { buildCodeMap, cargoFeatures } = await load();
  const dir = mkdtempSync(join(tmpdir(), "opensrcer-codemap-feat-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  const tree: Record<string, string> = {
    "Cargo.toml": '[workspace]\nexclude = ["demo"]\n\n[package]\nname = "adder"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = []\nextra = [\n  "more",\n]\nmore = []\n\n[lib]\nname = "adder"\n',
    "src/lib.rs": '#[cfg(feature = "extra")]\npub mod extra;\n\npub fn add(a: i32) -> i32 {\n    a\n}\n',
    "src/extra.rs": "pub fn gated() -> i32 {\n    1\n}\n",
    "tests/it.rs": "#[test]\nfn adds() {\n    adder::add(1);\n}\n",
    "demo/Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\nloud = []\n',
    "demo/src/lib.rs": "pub fn demo() {}\n",
  };
  try {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    for (const [path, text] of Object.entries(tree)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git("add", "-A");
    git("commit", "-qm", "init");
    assert.deepEqual(cargoFeatures(dir, [...Object.keys(tree), "gone/Cargo.toml"]), { adder: ["default", "extra", "more"], demo: ["loud"] });
    if (spawnSync("cargo", ["--version"], { stdio: "ignore" }).status !== 0) return;
    const { graph, notes } = await buildCodeMap(dir, null);
    assert.deepEqual(graph.nodes.map((n) => n.label).filter((l) => l.endsWith("()")).sort(), ["add()", "adds()", "gated()"]);
    assert.match(notes.join(), /shows 1 of the 4 Rust files without their functions/, "the crate outside the workspace");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("packageTsconfigs: configs extending a package (never installed in a clone), not a path", async () => {
  const { packageTsconfigs } = await load();
  const dir = mkdtempSync(join(tmpdir(), "opensrcer-tsconfigs-"));
  try {
    const cases: Record<string, string> = {
      "a/tsconfig.json": '{ "extends": "@tsconfig/node18/tsconfig.json" }',
      "b/tsconfig.json": '{\n  // a comment\n  "extends": "./base.json" }',
      "c/tsconfig.app.json": '{ "extends": ["../base.json", "@vue/tsconfig"] }',
      "d/jsconfig.json": '{ "compilerOptions": {} }',
      "e/tsconfig.json": '{ "extends": "/abs/base.json" }',
      "f/package.json": '{ "extends": "@not/a-tsconfig" }',
    };
    for (const [f, text] of Object.entries(cases)) {
      mkdirSync(join(dir, f.split("/")[0]), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    assert.deepEqual(packageTsconfigs(dir, [...Object.keys(cases), "missing/tsconfig.json"]), ["a/tsconfig.json", "c/tsconfig.app.json"]);
    assert.deepEqual(packageTsconfigs(dir, []), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildCodeMap: a tsconfig extending an uninstalled package is dropped and retried; one printing traces doesn't hide the receipt; fixtures are left out", async () => {
  const { buildCodeMap } = await load();
  const dir = mkdtempSync(join(tmpdir(), "opensrcer-codemap-ts-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  try {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "bench"));
    // A fresh clone has no node_modules, so this extends target can't load (as in sindresorhus/ky).
    writeFileSync(join(dir, "tsconfig.json"), '{ "extends": "@nobody/tsconfig", "include": ["src"] }\n');
    // TypeScript prints its resolution trace to stdout before archify's receipt (as in colinhacks/zod).
    writeFileSync(join(dir, "bench", "tsconfig.json"), '{ "compilerOptions": { "traceResolution": true }, "include": ["*.ts"] }\n');
    // Malformed on purpose (as in vitejs/vite's playground): TypeScript can't parse it.
    mkdirSync(join(dir, "broken"));
    writeFileSync(join(dir, "broken", "tsconfig.json"), '{\n  // deliberately malformed\n  "compilerOptions":\n}\n');
    writeFileSync(join(dir, "broken", "index.ts"), "export const x = 1;\n");
    // Test data (as in babel/babel): left out, so archify never sees `import "";`, which its own schema rejects.
    mkdirSync(join(dir, "test", "fixtures"), { recursive: true });
    writeFileSync(join(dir, "test", "fixtures", "empty.ts"), 'import "";\nexport function fixture() {}\n');
    writeFileSync(join(dir, "src", "add.ts"), "export function add(a: number, b: number) {\n  return a + b;\n}\n");
    writeFileSync(join(dir, "src", "twice.ts"), 'import { add } from "./add";\n\nexport function twice(a: number) {\n  return add(a, a);\n}\n');
    writeFileSync(join(dir, "bench", "run.ts"), 'import { twice } from "../src/twice";\n\nexport function bench() {\n  return twice(2);\n}\n');
    git("add", "-A");
    git("commit", "-qm", "init");

    const { graph } = await buildCodeMap(dir, null);
    const labels = graph.nodes.map((n) => n.label);
    for (const l of ["add()", "twice()", "bench()", "index.ts"]) assert.ok(labels.includes(l), `${l} is mapped`);
    assert.ok(!labels.includes("empty.ts") && !labels.includes("fixture()"), "fixtures are not on the map");
    assert.ok(edge(graph, "calls").includes("twice() -> add()"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
