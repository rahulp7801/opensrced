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
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
for (const file of ["LICENSE", "LICENSE-MIT", "NOTICE", "THIRD_PARTY_NOTICES.md"]) cpSync(join(skill, file), join(out, file));
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "archify.json"), `${JSON.stringify({ repository: "https://github.com/tt-a1i/archify", commit }, null, 2)}\n`);
console.log(`vendored archify ${commit} into ${out}`);
