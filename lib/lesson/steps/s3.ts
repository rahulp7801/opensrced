// s3 Two key libraries, with one learning resource each. Graded without a
// model: at least one pick is among the five dependencies the code imports
// most (counted from the graph's `imports` edges), and every pick has a link.
// Whether the link is the official docs is left to the teacher, who suggests
// better ones.

import { builtinModules } from "node:module";
import type { GraphData } from "../../graph";
import { StepInputError, type StepDef } from "./shared";

export type LibraryPick = { name: string; url: string | null };

const IMPORT_RELATIONS = new Set(["imports", "imports_from"]);

/** A dependency's package name: `django.db.models` → `django`, `@scope/pkg/sub` → `@scope/pkg`. */
export function packageName(label: string): string {
  const clean = label.trim().replace(/\(\)$/, "").replace(/^["'`]|["'`]$/g, "").toLowerCase();
  if (clean.startsWith("@")) return clean.split("/").slice(0, 2).join("/");
  return clean.split(/[./:]/)[0];
}

// Python's own modules (sys.stdlib_module_names), and the two every typed project imports.
const PYTHON_STDLIB = new Set("abc aifc argparse array ast asyncio atexit audioop base64 bdb binascii bisect bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm decimal difflib dis doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http imaplib imghdr importlib inspect io ipaddress itertools json keyword lib2to3 linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis nntplib nt ntpath nturl2path numbers opcode operator optparse os ossaudiodev pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtplib sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo __future__ _typeshed typing_extensions distutils asyncore asynchat smtpd imp".split(" "));
const NODE_STDLIB = new Set(builtinModules);

/** The library an import names, as a person would ("cobra" for github.com/spf13/cobra/doc, "spring" for
 *  org.springframework.web.…), or "" for the language's own standard library: nobody picks that as a library
 *  to learn. `file` is the importing file: each language names its imports in its own way. */
export function libraryName(label: string, file = ""): string {
  if (/\.go$/.test(file)) {
    const [host, ...path] = label.toLowerCase().split("/");
    if (!host.includes(".")) return ""; // fmt, net/http
    const owned = /^(?:github|gitlab|bitbucket)\.|^golang\.org$/.test(host); // host/owner/name, golang.org/x/name
    return (path[owned ? 1 : 0] ?? path[0] ?? host).replace(/\.v\d+$/, "");
  }
  if (/\.java$/.test(file)) {
    const parts = label.toLowerCase().split(".");
    if (parts.length < 2 || /^javax?$/.test(parts[0])) return ""; // java.util, or a class of the project's own
    const group = /^(?:com|org|net|io|dev|edu|gov|me|de|fr|uk|cn|ch)$/.test(parts[0]);
    const name = group ? (/^(?:apache|google|github)$/.test(parts[1]) ? parts[2] : parts[1]) : parts[0];
    return (name ?? "").replace(/framework$/, "").replace(/^common$/, "guava");
  }
  if (/\.rs$/.test(file)) {
    const name = packageName(label);
    return /^(?:std|core|alloc|proc_macro|crate|self|super)$/.test(name) ? "" : name;
  }
  if (/\.pyi?$/.test(file)) return PYTHON_STDLIB.has(label.split(".")[0]) ? "" : packageName(label);
  // node:fs, fs/promises, and the project's own path aliases (@/lib, ~/lib, #lib).
  if (/\.[mc]?[jt]sx?$/.test(file) && (/^(?:node:|[@~]\/|#)/.test(label) || NODE_STDLIB.has(label))) return "";
  return packageName(label);
}

// "JUnit 5", "spf13/cobra", "Jinja" for jinja2: a version or an owner doesn't make it another library.
const bare = (s: string) => s.replace(/\d+$/, "") || s;
const isPick = (pick: string, library: string) =>
  packageName(pick) === library || pick.toLowerCase().split(/[\s/]+/).some((w) => !w.startsWith("@") && bare(w) === bare(library));

/** External dependencies (nodes outside the repository's files) by how many
 *  import edges reach them, most imported first. */
export function topDependencies(graph: GraphData | null, limit = 5): string[] {
  if (!graph) return [];
  const external = new Map(graph.nodes.filter((n) => !n.source_file).map((n) => [n.id, n.label]));
  const counts = new Map<string, number>();
  for (const link of graph.links) {
    const label = IMPORT_RELATIONS.has(link.relation) ? external.get(link.target) : undefined;
    const name = label && libraryName(label, link.source_file);
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([name]) => name);
}

/** "name — https://…" per line (any separator); 2 or 3 picks. */
function parsePicks(raw: unknown): LibraryPick[] {
  if (typeof raw !== "string") throw new StepInputError("The answer must be text.");
  const picks = raw.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
    const url = /https?:\/\/[^\s)<>"']+/.exec(line)?.[0]?.replace(/[.,;]+$/, "") ?? null;
    const name = line.replace(/https?:\/\/\S+/g, "").replace(/^[-*\d.)\s]+/, "").split(/\s+[-–—:|]\s*|\s*[:|]\s+|\s{2,}/)[0].trim();
    return { name: name.slice(0, 80), url };
  }).filter((p) => p.name);
  if (picks.length < 2) throw new StepInputError("Name two libraries, one per line, each with a link to learn it.");
  if (picks.length > 3) throw new StepInputError("Pick two (or at most three) libraries.");
  return picks;
}

export const s3: StepDef<LibraryPick[]> = {
  id: "s3",
  title: "Two key libraries",
  question: "Which two libraries does this project lean on most? For each, give one place to learn it (one per line: name — link).",
  hintQuestion: "Which imports show up at the top of almost every file?",
  nudge: "Open the dependency file (package.json, pyproject.toml, go.mod, Cargo.toml) and then a few core source files: what do they import?",
  needs: ["graph"],
  parseAnswer: parsePicks,
  grade(ctx, picks) {
    const missingLink = picks.filter((p) => !p.url).map((p) => p.name);
    // Tests and docs import the project itself: it isn't its own dependency.
    const own = ctx.repo.split("/").at(-1)?.toLowerCase();
    const top = topDependencies(ctx.graph, 6).filter((library) => library !== own).slice(0, 5);
    const hits = picks.filter((p) => top.some((library) => isPick(p.name, library))).map((p) => p.name);
    // Without a graph there is nothing to rank against: the links decide.
    const inTop = top.length === 0 || hits.length > 0;
    const passed = inTop && missingLink.length === 0;
    const feedback = [
      missingLink.length ? `Add a link to learn ${missingLink.join(" and ")}.` : "",
      !inTop ? `Neither is among the libraries the code imports most${top.length ? ` (${top.join(", ")})` : ""}. Look again at the imports.` : "",
      passed ? `Good picks${hits.length ? `: ${hits.join(" and ")} ${hits.length === 1 ? "is" : "are"} among the most imported` : ""}.` : "",
    ].filter(Boolean).join(" ");
    return { passed, feedback, detail: { top, hits } };
  },
};
