// Vendors archify's code analysis (github.com/tt-a1i/archify, Apache-2.0 and MIT) into
// harness/vendor/archify: the engine behind the code map (harness/codemap.mjs). It runs on
// Node alone for Python, JavaScript/TypeScript and Java, so neither the harness nor the site
// needs Python for a map.
//
// To bump it, check out the commit you want and run this from the repository root:
//   git clone https://github.com/tt-a1i/archify ../archify && git -C ../archify checkout <commit>
//   node scripts/vendor-archify.mjs ../archify
// It copies only what `code-analysis check` loads (the module without its tests and docs, and
// the renderers' shared helpers it imports), the licences, and records the commit in
// harness/vendor/archify/archify.json. The commit is part of every map's cache key.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = process.argv[2];
if (!checkout) throw new Error("usage: node scripts/vendor-archify.mjs <archify checkout>");
const skill = resolve(checkout, "archify");
if (!existsSync(join(skill, "modules", "code-analysis", "bin", "check.mjs"))) throw new Error(`${checkout} is not an archify checkout`);
const commit = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (execFileSync("git", ["-C", checkout, "status", "--porcelain"], { encoding: "utf8" }).trim()) throw new Error(`${checkout} has local changes`);

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "harness", "vendor", "archify");
rmSync(out, { recursive: true, force: true });
const skip = new Set(["test", "docs"].map((d) => join(skill, "modules", "code-analysis", d)));
cpSync(join(skill, "modules", "code-analysis"), join(out, "modules", "code-analysis"), { recursive: true, filter: (src) => !skip.has(src) });
cpSync(join(skill, "renderers", "shared"), join(out, "renderers", "shared"), { recursive: true });
// Two loops in archify's Go helper grow with the square of the repository, and its limit is 2 minutes. Both give the
// same result done once: opentelemetry-go took over 7 minutes to find the callers of 218,513 calls among 62,656
// functions, dagger 87 seconds to ask the same implements-question again for every method of an interface.
const PATCHES = [
  [`	for _, call := range calls {
		file, _ := call["file"].(string)
		var best record
		for _, def := range l.functions {
			if def["file"] != file {
				continue
			}
`, `	// Changed by opensrcer (scripts/vendor-archify.mjs): functions grouped by file, not all scanned for every call.
	byFile := map[string][]record{}
	for _, def := range l.functions {
		file, _ := def["file"].(string)
		byFile[file] = append(byFile[file], def)
	}
	for _, call := range calls {
		file, _ := call["file"].(string)
		var best record
		for _, def := range byFile[file] {
`],
  [`		emitted := false
		for i := 0; i < info.iface.NumMethods(); i++ {
`, `		emitted := false
		// Changed by opensrcer (scripts/vendor-archify.mjs): asked once per interface and type, not once per method.
		type fit struct {
			concrete       *concreteType
			value, pointer bool
		}
		fits := []fit{}
		for _, concrete := range concretes {
			value := types.Implements(concrete.named, info.iface)
			pointer := types.Implements(types.NewPointer(concrete.named), info.iface)
			if value || pointer {
				fits = append(fits, fit{concrete, value, pointer})
			}
		}
		for i := 0; i < info.iface.NumMethods(); i++ {
`],
  [`			for _, concrete := range concretes {
				value := types.Implements(concrete.named, info.iface)
				pointer := types.Implements(types.NewPointer(concrete.named), info.iface)
				if !value && !pointer {
					continue
				}
`, `			for _, f := range fits {
				concrete, value, pointer := f.concrete, f.value, f.pointer
`],
];
const go = join(out, "modules", "code-analysis", "extract", "go", "extract.go");
let text = readFileSync(go, "utf8").replace(/\r\n/g, "\n");
for (const [from, to] of PATCHES) {
  if (text.split(from).length !== 2) throw new Error(`archify's extract.go changed: see whether this loop still needs its patch, and update or drop it:\n${from}`);
  text = text.replace(from, () => to);
}
writeFileSync(go, text);
for (const file of ["LICENSE", "LICENSE-MIT", "NOTICE", "THIRD_PARTY_NOTICES.md"]) cpSync(join(skill, file), join(out, file));
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "archify.json"), `${JSON.stringify({ repository: "https://github.com/tt-a1i/archify", commit }, null, 2)}\n`);
console.log(`vendored archify ${commit} into ${out}`);
