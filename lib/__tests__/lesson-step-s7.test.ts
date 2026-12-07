import { test } from "node:test";
import assert from "node:assert/strict";
import { gradePicks, picksPass, s7 } from "../lesson/steps/s7";
import { StepInputError, type StepContext } from "../lesson/steps";
import type { GraphData } from "../graph";

// app.py --calls--> sessions.py:save_session <--calls-- wrappers.py ... cli.py stands apart.
const n = (id: string, label: string, file: string) => ({ id, label, community: 1, file_type: "code", source_file: file });
const graph = {
  nodes: [
    n("save", "save_session()", "src/flask/sessions.py"),
    n("iface", "SessionInterface", "src/flask/sessions.py"),
    n("process", "process_response()", "src/flask/app.py"),
    n("full", "full_dispatch_request()", "src/flask/app.py"),
    n("wsgi", "wsgi_app()", "src/flask/wsgi.py"),
    n("resp", "Response", "src/flask/wrappers.py"),
    n("cli", "run_command()", "src/flask/cli.py"),
    n("far", "far_away()", "src/flask/far.py"),
  ],
  links: [
    { source: "process", target: "save", relation: "calls" },
    { source: "full", target: "process", relation: "calls" },
    { source: "wsgi", target: "full", relation: "calls" },
    { source: "resp", target: "save", relation: "references" },
    { source: "cli", target: "far", relation: "calls" },
  ],
} as unknown as GraphData;
const DIFF = "--- a/src/flask/sessions.py\n+++ b/src/flask/sessions.py\n@@ -340,3 +340,4 @@ def save_session(self, app, session, response):\n-        x = 1\n+        x = 2\n";
const ctx: StepContext = { repo: "pallets/flask", issue: { number: 1, title: "", body: "" }, readme: "", graph, answerKey: { diff: DIFF, diagnosis: "", cases: [], title: "" }, answerKeyStatus: "verified" };

test("picks are on target, close (within 2 hops) or red herrings, by graph distance", () => {
  const results = gradePicks(graph, DIFF, ["src/flask/sessions.py", "save_session", "process_response", "full_dispatch_request", "src/flask/wsgi.py", "run_command", "flask/wrappers.py", "nonexistent_thing"]);
  assert.deepEqual(results.map((r) => [r.pick, r.verdict, r.hops]), [
    ["src/flask/sessions.py", "on_target", 0],
    ["save_session", "on_target", 0],
    ["process_response", "close", 1],
    ["full_dispatch_request", "close", 2],
    ["src/flask/wsgi.py", "red_herring", null],
    ["run_command", "red_herring", null],
    ["flask/wrappers.py", "close", 1],
    ["nonexistent_thing", "red_herring", null],
  ]);
});

test("a suffix path or a qualified symbol still counts; no graph still finds the changed file", () => {
  assert.equal(gradePicks(graph, DIFF, ["sessions.py"])[0].verdict, "on_target");
  assert.equal(gradePicks(graph, DIFF, ["SecureCookieSessionInterface.save_session()"])[0].verdict, "on_target");
  assert.deepEqual(gradePicks(null, DIFF, ["src/flask/sessions.py", "process_response"]).map((r) => r.verdict), ["on_target", "red_herring"]);
});

test("pass = one on target, or two close", () => {
  const r = (verdict: "on_target" | "close" | "red_herring") => ({ pick: "x", verdict, hops: null });
  assert.equal(picksPass([r("on_target"), r("red_herring"), r("red_herring")]), true);
  assert.equal(picksPass([r("close"), r("close"), r("red_herring")]), true);
  assert.equal(picksPass([r("close"), r("red_herring"), r("red_herring")]), false);
  assert.equal(picksPass([]), false);
});

test("s7 grades without a model and explains each pick", () => {
  const grade = s7.grade(ctx, s7.parseAnswer("process_response\nfull_dispatch_request\nrun_command"));
  assert.equal(grade?.passed, true);
  assert.match(grade!.feedback, /process_response: close \(1 step away\); full_dispatch_request: close \(2 steps away\); run_command: a red herring/);
  assert.equal(s7.grade(ctx, ["run_command", "src/flask/wsgi.py", "far_away"])?.passed, false);
  assert.equal(s7.grade({ ...ctx, answerKey: null }, ["a", "b", "c"]), null, "no answer key: not graded");
  assert.equal(s7.prompt, undefined);
});

test("s7 needs three different picks", () => {
  assert.deepEqual(s7.parseAnswer("- a.py\n2. b()\nc, d"), ["a.py", "b()", "c", "d"]);
  assert.deepEqual(s7.parseAnswer(["a", "b", "c"]), ["a", "b", "c"]);
  // The student's own words, as the agent passes them on (a real run did): the files and names in them.
  assert.deepEqual(
    s7.parseAnswer("My starting points: src/itsdangerous/serializer.py (Serializer.loads), src/itsdangerous/url_safe.py, and src/itsdangerous/timed.py to see how the timed one handles max_age."),
    ["src/itsdangerous/serializer.py", "Serializer.loads", "src/itsdangerous/url_safe.py", "src/itsdangerous/timed.py"],
  );
  assert.deepEqual(s7.parseAnswer("I'd read README.md; then Flask.wsgi_app; and full_dispatch_request()"), ["README.md", "Flask.wsgi_app", "full_dispatch_request()"]);
  for (const bad of ["a\nb", "a\na\na", 7, Array(9).fill(0).map((_, i) => `p${i}`)]) assert.throws(() => s7.parseAnswer(bad), StepInputError);
});

test("a Class.method pick resolves through graphify's qualified ids, not as a file named '.method'", async () => {
  const { pickNodes } = await import("../lesson/steps/s7");
  // graphify labels methods ".loads()" (no class) and qualifies them only in the id.
  const graph = {
    nodes: [
      { id: "src_pkg_serializer_serializer_loads", label: ".loads()", community: 0, file_type: "code", source_file: "src/pkg/serializer.py" },
      { id: "src_pkg_serializer_pdataserializer_loads", label: ".loads()", community: 0, file_type: "code", source_file: "src/pkg/serializer.py" },
      { id: "src_pkg_timed_timedserializer_loads", label: ".loads()", community: 1, file_type: "code", source_file: "src/pkg/timed.py" },
    ],
    links: [],
  };
  assert.deepEqual(pickNodes(graph, "serializer.loads"), ["src_pkg_serializer_serializer_loads"], "not PDataSerializer.loads");
  assert.deepEqual(pickNodes(graph, "timedserializer.loads()"), ["src_pkg_timed_timedserializer_loads"]);
  assert.equal(pickNodes(graph, "serializer.py").length, 2, "a real extension is still a file");
  // starlette: "Route.handle" also ends a test's nested handle() in test_..._custom_route; the class's is meant.
  const starlette = { nodes: [
    { id: "starlette_routing_route", label: "Route", community: 0, file_type: "code", source_file: "starlette/routing.py" },
    { id: "starlette_routing_route_handle", label: ".handle()", community: 0, file_type: "code", source_file: "starlette/routing.py" },
    { id: "tests_t_omits_route_for_custom_route_handle", label: "handle()", community: 1, file_type: "code", source_file: "tests/t.py" },
  ], links: [] };
  assert.deepEqual(pickNodes(starlette, "Route.handle"), ["starlette_routing_route_handle"]);
  // With no class node to tell them apart, every match stays.
  assert.equal(pickNodes({ nodes: starlette.nodes.slice(1), links: [] }, "Route.handle").length, 2);
});

test("a bare name is every function of that name, the closest counting; not the first label that contains it", async () => {
  const { pickNodes } = await import("../lesson/steps/s7");
  // tempfile #444: "persist" is the Windows persist() the fix changes, among others and a PersistError.
  const node = (id: string, label: string, file: string, file_type = "code") => ({ id, label, community: 0, file_type, source_file: file });
  const graph = {
    nodes: [
      node("mod_persisterror", "PersistError", "src/file/mod.rs"), node("mod_temppath_persist", ".persist()", "src/file/mod.rs"),
      node("unix_persist", "persist()", "src/file/imp/unix.rs"), node("win_persist", "persist()", "src/file/imp/windows.rs"),
      node("cfg_persist", "persist", "config.toml", "document"),
    ],
    links: [],
  } as unknown as GraphData;
  assert.deepEqual(pickNodes(graph, "persist").sort(), ["mod_temppath_persist", "unix_persist", "win_persist"], "functions only, not the error type or a data file's key");
  assert.deepEqual(pickNodes(graph, "persisterr"), ["mod_persisterror"], "a partial name still finds the nearest label");
  const diff = "--- a/src/file/imp/windows.rs\n+++ b/src/file/imp/windows.rs\n@@ -1,1 +1,1 @@\n-a\n+b\n";
  assert.deepEqual(gradePicks(graph, diff, ["persist"]).map((r) => r.verdict), ["on_target"]);
});

test("a specific folder names the files in it (one folder per function, as date-fns); a broad one doesn't", async () => {
  const { pickNodes, FOLDER_PICK_MAX_FILES } = await import("../lesson/steps/s7");
  const node = (id: string, file: string) => ({ id, label: `${id}()`, community: 0, file_type: "code", source_file: file });
  const nodes = [
    node("fds", "pkgs/core/src/formatDistanceStrict/index.ts"), node("fds_t", "pkgs/core/src/formatDistanceStrict/test.ts"),
    node("fdns", "pkgs/core/src/formatDistanceToNowStrict/index.ts"),
    ...Array.from({ length: FOLDER_PICK_MAX_FILES }, (_, i) => node(`f${i}`, `pkgs/core/src/fn${i}/index.ts`)),
  ];
  const graph = { nodes, links: [{ source: "fdns", target: "fds", relation: "calls" }] } as unknown as GraphData;
  assert.deepEqual(pickNodes(graph, "pkgs/core/src/formatdistancestrict").sort(), ["fds", "fds_t"]);
  assert.deepEqual(pickNodes(graph, "pkgs/core/src/formatdistancestrict/"), ["fds", "fds_t"], "a trailing slash too");
  assert.deepEqual(pickNodes(graph, "pkgs/core"), [], `more than ${FOLDER_PICK_MAX_FILES} files isn't a place to start`);
  const diff = "--- a/pkgs/core/src/formatDistanceStrict/index.ts\n+++ b/pkgs/core/src/formatDistanceStrict/index.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n";
  assert.deepEqual(gradePicks(graph, diff, ["pkgs/core/src/formatDistanceStrict", "pkgs/core/src/formatDistanceToNowStrict", "pkgs/core"]).map((r) => r.verdict), ["on_target", "close", "red_herring"]);
});

test("Rust-style paths (Type::method) are picks too, through an impl's generics; prose around them isn't a pick", async () => {
  const { pickNodes } = await import("../lesson/steps/s7");
  // graphify puts an impl's generics in the id: impl<'a, R> UnitVariantAccess<'a, R> { fn tuple_variant }.
  const rust = {
    nodes: [
      { id: "src_de_unitvariantaccess_a_r_tuple_variant", label: ".tuple_variant()", community: 0, file_type: "code", source_file: "src/de.rs" },
      { id: "src_de_variantaccess_a_r_tuple_variant", label: ".tuple_variant()", community: 0, file_type: "code", source_file: "src/de.rs" },
      { id: "src_error_error_fix_position", label: ".fix_position()", community: 1, file_type: "code", source_file: "src/error.rs" },
    ],
    links: [],
  };
  assert.deepEqual(pickNodes(rust, "unitvariantaccess::tuple_variant"), ["src_de_unitvariantaccess_a_r_tuple_variant"], "not VariantAccess's");
  assert.deepEqual(pickNodes(rust, "error::fix_position"), ["src_error_error_fix_position"]);
  assert.deepEqual(
    s7.parseAnswer("src/error.rs, where line and column are set (Error::fix_position)\nUnitVariantAccess::tuple_variant, which makes the error\nsrc/de.rs"),
    ["src/error.rs", "Error::fix_position", "UnitVariantAccess::tuple_variant", "src/de.rs"],
    "the explanations after the commas are not picks",
  );
  assert.deepEqual(s7.parseAnswer("loads\ndumps\nsign"), ["loads", "dumps", "sign"], "a bare function name is still a pick");
});

test("a file's extension and a test's describe() block are not changed symbols", () => {
  // The fix changes a json() method and a JS test; neither config.json nor describe is on target.
  const diff = [
    "--- a/src/app/response.py", "+++ b/src/app/response.py", "@@ -10,3 +10,3 @@ def json(self):", "-        return 1", "+        return 2",
    "--- a/test/response.test.js", "+++ b/test/response.test.js", "@@ -1,3 +1,4 @@ describe('json', () => {", "+  it('parses', () => {});",
  ].join("\n");
  assert.deepEqual(gradePicks(null, diff, ["config.json", "describe", "response.json", "Response.json()"]).map((r) => r.verdict),
    ["red_herring", "red_herring", "red_herring", "on_target"]);
});
