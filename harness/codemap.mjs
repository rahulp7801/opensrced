// The code map: archify's code analysis (github.com/tt-a1i/archify, vendored in
// vendor/archify by scripts/vendor-archify.mjs) on a disposable clone of the commit,
// turned into the graph every consumer reads (lib/graph.ts GraphData): files,
// classes and functions as nodes; contains, method, imports_from and calls as links;
// one community per file. The harness, the site (lib/graph-worker.ts) and the hosted
// worker all build it here, on Node alone: no Python, no model.
//
// archify reads Python, JavaScript/TypeScript and Java without any other tool, and
// Rust and Go when cargo or go is installed. A repository in another language gets a map of its
// files only.

import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { getHeapStatistics } from "node:v8";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const VENDOR = fileURLToPath(new URL("./vendor/archify/", import.meta.url));
const CHECK = join(VENDOR, "modules", "code-analysis", "bin", "check.mjs");
export const ARCHIFY_COMMIT = JSON.parse(readFileSync(join(VENDOR, "archify.json"), "utf8")).commit;
// Bump CONVERTER when toGraph or graphHtml output, or the notes, change: with archify's commit it keys every cached map.
const CONVERTER = 9;
export const CODEMAP_VERSION = `archify-${ARCHIFY_COMMIT.slice(0, 12)}-${CONVERTER}`;
const TIMEOUT_MS = 15 * 60_000;

/** archify's adapters that need nothing but Node, and the files each reads. */
export const LANGUAGES = { py: /\.pyi?$/i, ts: /\.(?:[mc]?[jt]s|[jt]sx)$/i, java: /\.java$/i };
const NAMES = { py: "Python", ts: "JavaScript/TypeScript", java: "Java" };
/** archify's adapters that need a toolchain, run only where it's installed: a Rust
 *  contributor has cargo, a Go one has go. Without it, those files are mapped as files only, and a note says so. */
export const TOOLCHAIN_LANGUAGES = {
  rust: { name: "Rust", ext: /\.rs$/i, probe: ["cargo", "--version"], reads: "the root workspace's crates and their tests, not examples, benches, proc macros or modules declared inside a macro" },
  go: { name: "Go", ext: /\.go$/i, probe: ["go", "version"], reads: "one platform's files, without vendored code or folders Go itself skips" },
};
// Asked from a neutral directory: go and rustup obey a go.mod or rust-toolchain.toml where they run (and may download that toolchain).
const installed = ([cmd, ...args]) => spawnSync(cmd, args, { cwd: tmpdir(), env: archifyEnv(), timeout: 10_000, windowsHide: true, stdio: "ignore" }).status === 0;

// Windows looks for a program in the current directory before PATH, and the harness runs in whatever
// repository is open: a git.exe committed there would run as git. This turns that off, for every
// program this process starts (server.mjs's too) and, through ENV_KEPT, for archify's.
process.env.NoDefaultCurrentDirectoryInExePath = "1";

export class CodeMapError extends Error {}

/** Test data, not code to learn: left out of archify's run and of the map (babel/babel's
 *  fixtures are ~19k files, some of them `import "";`, which archify's own schema rejects). */
const FIXTURE_DIRS = ["fixtures", "fixture", "__fixtures__", "__snapshots__", "testdata"];
const FIXTURE = new RegExp(`(?:^|/)(?:${FIXTURE_DIRS.join("|")})/`);
// archify's --config replaces arrays whole, so its default excludes are repeated.
const ARCHIFY_EXCLUDE = [...JSON.parse(readFileSync(join(VENDOR, "modules", "code-analysis", "config", "defaults.json"), "utf8")).exclude, ...FIXTURE_DIRS.map((d) => `**/${d}/**`)];

/** The map of `top` at its HEAD commit: {graph, html, sha, cached, notes}. `notes` says what the
 *  map leaves out (a language archify couldn't read). Cached under
 *  `cacheRoot/<CODEMAP_VERSION>/<sha>` when a cacheRoot is given. Throws CodeMapError. */
export async function buildCodeMap(top, cacheRoot, { signal } = {}) {
  const sha = (await git(["-C", top, "rev-parse", "HEAD"], signal)).trim();
  const cache = cacheRoot ? join(cacheRoot, CODEMAP_VERSION, sha) : "";
  if (cache && existsSync(join(cache, "graph.json")) && existsSync(join(cache, "graph.html"))) {
    const notes = existsSync(join(cache, "notes.json")) ? JSON.parse(readFileSync(join(cache, "notes.json"), "utf8")) : [];
    return { graph: JSON.parse(readFileSync(join(cache, "graph.json"), "utf8")), html: readFileSync(join(cache, "graph.html"), "utf8"), sha, cached: true, notes };
  }
  const root = mkdtempSync(join(tmpdir(), "opensrcer-map-"));
  const source = join(root, "repo");
  try {
    // The commit, not the working tree: untracked files (node_modules, builds) stay out of it.
    await git(["clone", "-q", "--shared", top, source], signal, 120_000);
    const notes = [];
    const graph = await mapCheckout(source, root, signal, TIMEOUT_MS, (note) => notes.push(note));
    const html = graphHtml(graph);
    if (cache) {
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, "notes.json"), JSON.stringify(notes));
      writeFileSync(join(cache, "graph.json"), JSON.stringify(graph));
      writeFileSync(join(cache, "graph.html"), html);
    }
    return { graph, html, sha, cached: false, notes };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const stderrNote = (note) => process.stderr.write(`opensrcer: ${note}\n`);

/** The graph of a disposable checkout `source` (its links are removed). `work` holds archify's
 *  output. `note` hears what the map leaves out, in words for the user. */
export async function mapCheckout(source, work, signal, timeoutMs = TIMEOUT_MS, note = stderrNote) {
  const listed = (await git(["-C", source, "ls-files", "--stage", "-z"], signal)).split("\0").filter(Boolean);
  // Repository links are removed before anything reads the clone: none can point the parser outside it.
  for (const entry of listed) {
    if (entry.startsWith("120000 ")) rmSync(join(source, entry.slice(entry.indexOf("\t") + 1)), { force: true });
  }
  const files = listed.filter((e) => !e.startsWith("120000 ")).map((e) => e.slice(e.indexOf("\t") + 1)).filter((f) => !FIXTURE.test(f));
  const facts = [];
  const languages = [
    ...Object.entries(LANGUAGES).map(([language, ext]) => ({ language, ext })),
    ...Object.entries(TOOLCHAIN_LANGUAGES).map(([language, t]) => ({ language, ...t })),
  ];
  for (const { language, ext, name = NAMES[language], probe, reads } of languages) {
    if (!files.some((f) => ext.test(f))) continue;
    if (probe && !installed(probe)) { note(`The map shows the ${name} files without their functions: ${probe[0]} isn't installed.`); continue; }
    // One language archify can't read still leaves the others, and its files, on the map.
    try {
      const read = await analyze(source, language, join(work, `facts-${language}`), signal, timeoutMs, files);
      facts.push(read);
      const unread = unreadNote({ name, ext, reads }, files, read);
      if (unread) note(unread);
    } catch (error) {
      if (!(error instanceof CodeMapError) || error.timedOut || signal?.aborted) throw error;
      note(`The map shows the ${name} files without their functions: ${error.message.replace(/\.$/, "")}.`);
    }
  }
  return toGraph(facts, files);
}

/** What to say when archify read a toolchain language but skipped files of it (a Rust crate outside
 *  the root workspace), or "". A few (one platform's files) aren't worth a note. */
export function unreadNote({ name, ext, reads }, files, facts) {
  const read = new Set((facts.files ?? []).map((f) => f.path));
  const all = files.filter((f) => ext.test(f));
  const unread = all.filter((f) => !read.has(f)).length;
  if (!reads || unread * 10 <= all.length) return "";
  return `The map shows ${unread} of the ${all.length} ${name} files without their functions: archify reads ${reads}.`;
}

const NO_MEMORY = "this machine doesn't have enough memory to read that many";

/** Why archify failed, from its receipt's first diagnostic. Its own message guesses at a missing
 *  toolchain whenever one fails, so what is known comes first. */
export function failureReason(d) {
  if (d?.evidence?.code === "ETIMEDOUT") return "archify stopped after 2 minutes on them";
  if (d?.evidence?.code === "ENOBUFS") return "there is more in them than archify can hand over";
  // Linux kills what runs out of memory; go run reports its helper's death as text.
  if (/signal: killed|out of memory/.test(String(d?.evidence?.stderr))) return NO_MEMORY;
  return `archify couldn't read them (${d?.message ?? "no facts"})`.slice(0, 500);
}

/** archify parses untrusted code: it gets no tokens or secrets from this process, only what Node needs. */
const ENV_KEPT = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "ELECTRON_RUN_AS_NODE", "NoDefaultCurrentDirectoryInExePath", "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN",
  // go run needs its build cache: GOCACHE, else %LocalAppData% (Windows) or XDG_CACHE_HOME/HOME.
  "GOROOT", "GOPATH", "GOCACHE", "LOCALAPPDATA", "XDG_CACHE_HOME"];
export const archifyEnv = (env = process.env) => Object.fromEntries(ENV_KEPT.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));

// A tsconfig a fresh clone can't load is dropped, and archify reads those files with
// TypeScript's defaults. One extending a package can never load (a clone has no
// node_modules), so those go before the first run; any other archify names (malformed,
// or extending one dropped) goes before a retry.
const TSCONFIG = /(?:^|[\\/])[jt]sconfig[^\\/]*\.json$/i;
const RETRIES = 20;

/** Tracked tsconfigs whose `extends` names a package rather than a path. */
export function packageTsconfigs(source, files) {
  return files.filter((f) => TSCONFIG.test(f)).filter((f) => {
    let text;
    try { text = readFileSync(join(source, f), "utf8"); } catch { return false; }
    const at = /"extends"\s*:\s*("(?:[^"\\]|\\.)*"|\[[^\]]*\])/.exec(text);
    const targets = at ? [...at[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]) : [];
    return targets.some((t) => !/^\.{0,2}\//.test(t) && !/^[A-Za-z]:[\\/]/.test(t));
  });
}

/** Every feature each tracked crate declares, by package. archify reads only a crate's default
 *  features otherwise, and many libraries have none (hyper: 104 functions without, 605 with). */
export function cargoFeatures(source, files) {
  return Object.fromEntries(files.filter((f) => /(?:^|\/)Cargo\.toml$/.test(f)).flatMap((f) => {
    let text;
    try { text = readFileSync(join(source, f), "utf8").replace(/\r/g, ""); } catch { return []; }
    // ponytail: a line scan, not a TOML parser; a package archify rejects is dropped in analyze().
    const table = (name) => new RegExp(`^\\[${name}\\][^\\n]*\\n([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, "m").exec(text)?.[1] ?? "";
    const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(table("package"))?.[1];
    const features = [...table("features").matchAll(/^\s*["']?([\w+.-]+)["']?\s*=/gm)].map((m) => m[1]);
    return name && features.length ? [[name, features]] : [];
  }));
}

/** One Go module out of a checkout's many (or none): archify reads the root module only, and big projects
 *  keep their code in modules below it (etcd: 1,053 of 1,097 files). The disposable clone gets one go.mod,
 *  at its root, and an import of one of the repository's modules names that module's folder instead, so
 *  calls between modules are on the map too. Only the text inside quotes changes: lines stay where they are. */
export function joinGoModules(source, files, goVersion) {
  const modules = files.filter((f) => /(?:^|\/)go\.mod$/.test(f)).map((f) => {
    const path = /^\s*module\s+["`]?([^\s"`]+)/m.exec(readFileSync(join(source, f), "utf8"))?.[1];
    return { file: f, dir: f.slice(0, -"go.mod".length), path };
  }).sort((a, b) => b.dir.length - a.dir.length); // innermost first
  const root = modules.find((m) => m.dir === "")?.path ?? "repository.invalid";
  const go = files.filter((f) => f.endsWith(".go"));
  const packages = new Set(go.map((f) => f.slice(0, f.lastIndexOf("/") + 1)));
  // An undotted name (example modules are often "main" or "test") may be another module's, or the standard library's: only its own files mean it.
  const shared = new Map(modules.filter((m) => m.path?.split("/")[0].includes(".")).map((m) => [m.path, m]));
  for (const file of go) {
    const own = modules.find((m) => file.startsWith(m.dir));
    const text = readFileSync(join(source, file), "latin1"); // every byte survives
    const joined = text.replace(/"([^"\s\\]+)"/g, (quoted, path) => {
      for (let at = path.length; at > 0; at = path.lastIndexOf("/", at - 1)) {
        const name = path.slice(0, at);
        const m = own?.path === name ? own : shared.get(name);
        if (!m) continue;
        const dir = `${m.dir}${path.slice(at + 1)}`.replace(/\/$/, "");
        return packages.has(dir && `${dir}/`) ? `"${dir ? `${root}/${dir}` : root}"` : quoted;
      }
      return quoted;
    });
    if (joined !== text) writeFileSync(join(source, file), joined, "latin1");
  }
  for (const m of modules) rmSync(join(source, m.file));
  // The installed Go's version, not the project's: a newer one than installed would be refused.
  writeFileSync(join(source, "go.mod"), `module ${root}\n\ngo ${goVersion}\n`);
}

/** The installed Go's language version ("1.27"). Asked from a neutral directory, like `installed`. */
const goVersion = () => /\bgo(\d+\.\d+)/.exec(spawnSync("go", ["version"], { cwd: tmpdir(), env: archifyEnv(), timeout: 10_000, windowsHide: true, encoding: "utf8" }).stdout ?? "")?.[1] ?? "1.21";

async function analyze(source, language, out, signal, timeoutMs, files) {
  const settings = { exclude: ARCHIFY_EXCLUDE };
  // Tests are on the map, as in every other language.
  if (language === "rust") settings.rust = { tests: true, features: cargoFeatures(source, files) };
  const config = `${out}-config.json`;
  if (language === "go") joinGoModules(source, files, goVersion());
  if (language === "ts") for (const f of packageTsconfigs(source, files)) rmSync(join(source, f), { force: true });
  const root = resolve(source) + sep;
  for (let attempt = 0; ; attempt++) {
    writeFileSync(config, JSON.stringify(settings));
    const result = await analyzeOnce(source, language, `${out}-${attempt}`, signal, timeoutMs, config);
    if (result.facts) return result.facts;
    const d = result.diagnostic;
    // A crate outside the root workspace (an example with its own): read without its features.
    const crate = /^No (?:captured workspace package named|feature \S+ in) (\S+)\.$/.exec(d?.message ?? "")?.[1];
    if (language === "rust" && crate && Object.hasOwn(settings.rust.features, crate) && attempt < RETRIES) { delete settings.rust.features[crate]; continue; }
    // The config archify names, or (when TypeScript fails on a malformed one) the one its message names.
    const named = [d?.subject?.file, ...(String(d?.message ?? "").match(/[^\s'"=]+\.json/g) ?? [])]
      .filter(Boolean).map((f) => resolve(source, String(f))).find((f) => f.startsWith(root) && TSCONFIG.test(f) && existsSync(f));
    if (language !== "ts" || !named || attempt >= RETRIES) throw new CodeMapError(failureReason(d));
    rmSync(named);
  }
}

const heapLimitMb = () => getHeapStatistics().heap_size_limit / 2 ** 20;

async function analyzeOnce(source, language, out, signal, timeoutMs, config) {
  let stdout;
  try {
    // --fail-on never: findings are not failures here; a broken run still says so in its receipt.
    ({ stdout } = await run(process.execPath, [CHECK, source, "--language", language, "--config", config, "--out", out, "--fail-on", "never", "--json"], { cwd: dirname(out), env: archifyEnv(), signal, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true }));
  } catch (error) {
    if (error.killed) throw Object.assign(new CodeMapError(`The code map took longer than ${Math.round(timeoutMs / 60_000)} minutes on this checkout.`), { timedOut: true });
    // V8's out-of-memory report ends in a native stack, so the reason is found, not tailed.
    if (/heap out of memory|Reached heap limit/i.test(String(error.stderr))) throw new CodeMapError(`archify ran out of memory on them (${Math.round(heapLimitMb())} MB).`);
    if (error.signal === "SIGKILL") throw new CodeMapError(NO_MEMORY);
    stdout = error.stdout ?? "";
    if (!stdout) throw new CodeMapError(`archify failed on them (${String(error.stderr ?? error.message).trim().split("\n").slice(-2).join(" ").slice(0, 400)})`);
  }
  // The receipt is the last top-level object: a repository's tsconfig can make TypeScript
  // print before it (traceResolution, listFiles).
  let receipt = null;
  try { receipt = JSON.parse(stdout.slice(stdout.lastIndexOf("\n{\n") + 1)); } catch { /* no receipt: the facts file decides */ }
  if (receipt?.status === "error" || !existsSync(join(out, "raw-facts.json"))) {
    return { diagnostic: receipt?.diagnostics?.[0] ?? { message: receipt ? receipt.status : "it answered without its receipt" } };
  }
  const facts = JSON.parse(readFileSync(join(out, "raw-facts.json"), "utf8"));
  // The source text is the bulk of the facts and nothing below reads it.
  for (const f of facts.files ?? []) delete f.sourceText;
  return { facts };
}

/** graphify's id style: the path without its extension, then the name, lowercased, `_` between. */
const slug = (s) => s.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "").toLowerCase();
const fileSlug = (path) => slug(path.replace(/\.[^./]+$/, ""));

/** A Go import names a package, and archify answers with every file of it: vault's 2,664 files got 134,170
 *  import links, too many to draw and 18 MB of page. Kept: the files whose functions the importer calls, or
 *  the package's main file when it calls none (a file used only for its types has no link of its own). */
function packageImports(facts) {
  const imports = facts.imports ?? [];
  const packages = new Map(); // one import statement → its package's files
  for (const i of imports) {
    if (!i.resolved || !/\.go$/.test(i.from)) continue;
    const key = `${i.from}\0${i.line}\0${i.specifier}`;
    packages.set(key, [...(packages.get(key) ?? []), i]);
  }
  if (!packages.size) return imports;
  const called = new Set((facts.calls ?? []).filter((c) => c.target?.file).map((c) => `${c.file}\0${c.target.file}`));
  const main = (i) => basename(i.to) === `${basename(dirname(i.to))}.go`;
  return [...imports.filter((i) => !i.resolved || !/\.go$/.test(i.from)), ...[...packages.values()].flatMap((files) => {
    const used = files.filter((i) => called.has(`${i.from}\0${i.to}`));
    return used.length ? used : [files.find(main) ?? files[0]];
  })];
}

/** archify's facts (one per language) as the app's graph. `files` (the checkout's tracked
 *  files) adds a file node for every code file no adapter read. Pure; exported for tests. */
export function toGraph(factsList, files = []) {
  const nodes = [];
  const byId = new Map();
  const add = (node) => { nodes.push(node); byId.set(node.id, node); return node.id; };
  const links = [];
  const ids = new Set();
  const unique = (id) => { let out = id || "node"; for (let i = 2; ids.has(out); i++) out = `${id}_${i}`; ids.add(out); return out; };
  const fileId = new Map();
  const addFile = (path) => {
    if (fileId.has(path)) return fileId.get(path);
    const id = unique(fileSlug(path));
    fileId.set(path, id);
    add({ id, label: basename(path), community: fileId.size - 1, file_type: "code", source_file: path, source_location: "L1", norm_label: basename(path).toLowerCase() });
    return id;
  };
  const link = (source, target, relation, path, line, weight = 1) => links.push({ source, target, relation, confidence: "EXTRACTED", confidence_score: 1, source_file: path, source_location: line ? `L${line}` : "", weight });

  const sorted = [...new Set(factsList.flatMap((f) => (f.files ?? []).map((x) => x.path)))].sort();
  for (const path of sorted) addFile(path);
  const read = new Set(sorted);
  for (const path of [...files].sort()) if (CODE_FILE.test(path) && !read.has(path)) addFile(path);

  const external = new Map();
  for (const facts of factsList) {
    // Classes, then functions (methods under their class, nested ones under their function).
    const at = new Map(); // `${file}:${line}` → node id (call targets name a definition by its line)
    const byQual = new Map(); // `${file}\0${qualname}` → node id
    const member = (file, qual, label, line, relation, parent) => {
      const id = unique(`${fileId.get(file)}_${slug(qual.replace(/<locals>\./g, ""))}`);
      add({ id, label, community: byId.get(fileId.get(file)).community, file_type: "code", source_file: file, source_location: `L${line}`, norm_label: label.toLowerCase() });
      link(parent, id, relation, file, line);
      byQual.set(`${file}\0${qual}`, id);
      at.set(`${file}:${line}`, id);
      return id;
    };
    for (const s of facts.symbols ?? []) {
      if (s.kind === "class" && fileId.has(s.file)) member(s.file, s.name, s.name, s.line, "contains", fileId.get(s.file));
    }
    const functions = [...(facts.functions ?? [])].filter((f) => fileId.has(f.file)).sort((a, b) => a.qualname.split(".").length - b.qualname.split(".").length || a.line - b.line);
    for (const f of functions) {
      const parts = f.qualname.split(".");
      const parentQual = parts.slice(0, -1).join(".").replace(/\.<locals>$/, "");
      let parent = parentQual ? byQual.get(`${f.file}\0${parentQual}`) : fileId.get(f.file);
      // A class archify lists no symbol for (TypeScript): made from its first member.
      if (!parent && /^[A-Za-z_$][\w$]*$/.test(parentQual)) parent = member(f.file, parentQual, parentQual, f.line, "contains", fileId.get(f.file));
      const inClass = parent && byId.get(parent)?.label === parts.at(-2);
      member(f.file, f.qualname, `${inClass ? "." : ""}${f.name}()`, f.line, inClass ? "method" : "contains", parent ?? fileId.get(f.file));
    }
    // The function a line is in: the innermost one whose range holds it.
    const spans = new Map();
    for (const f of functions) {
      const list = spans.get(f.file) ?? [];
      list.push({ from: f.line, to: f.endLine ?? f.line, id: at.get(`${f.file}:${f.line}`) });
      spans.set(f.file, list);
    }
    const within = (file, line) => {
      let best;
      for (const s of spans.get(file) ?? []) if (s.from <= line && line <= s.to && (!best || s.to - s.from < best.to - best.from)) best = s;
      return best?.id ?? fileId.get(file);
    };

    // One link per importer and imported, weighted by how many import statements say it.
    const imports = new Map();
    const imported = (source, target, i) => {
      const seen = imports.get(`${source}\0${target}`);
      if (seen) seen.weight += 1;
      else imports.set(`${source}\0${target}`, { source, target, file: i.from, line: i.line, weight: 1 });
    };
    for (const i of packageImports(facts)) {
      const from = fileId.get(i.from);
      if (!from) continue;
      if (i.resolved && i.to && fileId.has(i.to)) { imported(from, fileId.get(i.to), i); continue; }
      // A package outside the repository: a node with no file, as graphify drew them (s3 counts these).
      // "<computed>" is archify's word for require(variable): no package to draw.
      if (!i.specifier || /^[./<]/.test(i.specifier)) continue;
      let target = external.get(i.specifier);
      if (!target) {
        target = unique(`ext_${slug(i.specifier)}`);
        external.set(i.specifier, target);
        add({ id: target, label: i.specifier, community: byId.get(from).community, file_type: "code", source_file: "", source_location: "", norm_label: i.specifier.toLowerCase() });
      }
      imported(from, target, i);
    }
    for (const i of imports.values()) link(i.source, i.target, "imports_from", i.file, i.line, i.weight);

    const calls = new Map();
    for (const c of facts.calls ?? []) {
      if (!c.target || !fileId.has(c.file)) continue;
      // A call to a function in the same file names no file (archify's same-file-function).
      const target = at.get(`${c.target.file ?? c.file}:${c.target.line}`);
      if (!target) continue;
      const source = within(c.file, c.line);
      const key = `${source}\0${target}`;
      const seen = calls.get(key);
      if (seen) seen.weight += 1;
      else calls.set(key, { source, target, file: c.file, line: c.line, weight: 1 });
    }
    for (const c of calls.values()) link(c.source, c.target, "calls", c.file, c.line, c.weight);
  }
  return { nodes, links };
}

// Files with code in them, for repositories archify can't read: their map is their files.
const CODE_FILE = /\.(?:py|pyi|[mc]?[jt]s|[jt]sx|java|go|rs|rb|php|c|h|cc|cpp|hpp|cs|swift|kt|scala|sh)$/i;

// ── The viewer: vis-network, as the site's CSP allows (lib/graph-html.ts) ──────────

export const VIS_NETWORK = "https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js";
const PALETTE = ["#4E79A7", "#F28E2B", "#E15759", "#76B7B2", "#59A14F", "#EDC948", "#B07AA1", "#FF9DA7", "#9C755F", "#BAB0AC"];
/** Past this many nodes the viewer draws files only (each file's links summed), as graphify did. */
export const VIEW_MAX_NODES = 5_000;

/** A self-contained page drawing the graph. Its node DataSet is the global `nodesDS`,
 *  which the map overlays recolour (withOverlay, withMapOverlay). Labels come from
 *  repository content, so the data is escaped against closing the script tag. */
const isFile = (n) => Boolean(n.source_file) && n.label === basename(n.source_file);

export function graphHtml(graph) {
  let { nodes, links } = graph;
  if (nodes.length > VIEW_MAX_NODES) {
    const files = nodes.filter((n) => !n.source_file || isFile(n));
    const fileNode = new Map(files.filter((f) => f.source_file).map((f) => [f.source_file, f.id]));
    const fileOf = new Map(nodes.map((n) => [n.id, fileNode.get(n.source_file) ?? n.id]));
    const sums = new Map();
    for (const l of links) {
      const s = fileOf.get(l.source) ?? l.source, t = fileOf.get(l.target) ?? l.target;
      if (s === t) continue;
      sums.set(`${s}\0${t}`, (sums.get(`${s}\0${t}`) ?? 0) + (l.weight ?? 1));
    }
    nodes = files;
    links = [...sums].map(([k, weight]) => { const [source, target] = k.split("\0"); return { source, target, relation: "depends", weight }; });
  }
  // Each node's links: the overlays label the busiest first (graph.mjs withOverlay).
  const degree = new Map();
  for (const l of links) for (const id of [l.source, l.target]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const data = JSON.stringify({
    nodes: nodes.map((n) => ({ id: n.id, degree: degree.get(n.id) ?? 0, label: n.label, title: n.source_file ? `${n.source_file}:${String(n.source_location).replace(/^L/, "")}` : n.label, color: PALETTE[n.community % PALETTE.length], shape: "dot", size: isFile(n) ? 10 : 6 })),
    edges: links.map((l) => ({ from: l.source, to: l.target, title: l.relation, arrows: "to", width: Math.min(1 + Math.log2(l.weight ?? 1), 4) })),
  }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Code map</title>
<style>html,body{margin:0;height:100%;background:#0f0f1a;color:#ddd;font:13px sans-serif}#graph{position:absolute;inset:0}
#find{position:fixed;top:10px;left:10px;z-index:10;width:min(260px,60vw);padding:6px 8px;background:#1a1a2e;color:#e0e0e0;border:1px solid #3a3a5e;border-radius:6px;font:13px sans-serif}</style>
<script src="${VIS_NETWORK}"></script></head>
<body><div id="graph"></div>
<input id="find" type="search" placeholder="Find a function, class or file" aria-label="Find in the code map" autocomplete="off">
<script>
var data = ${data};
var nodesDS = new vis.DataSet(data.nodes);
var edgesDS = new vis.DataSet(data.edges);
var network = new vis.Network(document.getElementById("graph"), { nodes: nodesDS, edges: edgesDS }, {
  nodes: { font: { color: "#ddd", size: 12 }, borderWidth: 0 },
  edges: { color: { color: "#555", highlight: "#ddd" }, smooth: false },
  physics: { solver: "forceAtlas2Based", stabilization: { iterations: 200 } },
  interaction: { hover: true, tooltipDelay: 150 },
});
network.once("stabilizationIterationsDone", function () { network.setOptions({ physics: false }); });
// Find: Enter selects and centres the next node whose name contains the text, exact names first (matched on
// data's labels: the overlays rewrite nodesDS's).
(function () {
  var box = document.getElementById("find"), hits = [], at = -1, last = "";
  var bare = function (s) { return String(s).toLowerCase().replace(/^\\./, "").replace(/\\(\\)$/, ""); };
  box.addEventListener("keydown", function (e) {
    if (e.key !== "Enter") return;
    var q = bare(box.value.trim());
    if (!q) return;
    if (q !== last) { last = q; at = -1; hits = data.nodes.filter(function (n) { return bare(n.label).indexOf(q) >= 0; })
      .sort(function (a, b) { return (bare(a.label) !== q) - (bare(b.label) !== q); }).map(function (n) { return n.id; }); }
    box.style.borderColor = hits.length ? "#3a3a5e" : "#E15759";
    if (!hits.length) return;
    at = (at + 1) % hits.length;
    network.selectNodes([hits[at]]);
    network.focus(hits[at], { scale: 1.2, animation: true });
    box.title = (at + 1) + " of " + hits.length;
  });
})();
</script>
</body></html>
`;
}

async function git(args, signal, timeout = 60_000) {
  try {
    return (await run("git", args, { encoding: "utf8", signal, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true })).stdout;
  } catch (error) {
    throw new CodeMapError(`git ${args.find((a) => !a.startsWith("-") && a !== "-C" && !a.includes("/") && !a.includes("\\")) ?? ""} failed: ${String(error.stderr || error.message).trim().slice(0, 300)}`);
  }
}
