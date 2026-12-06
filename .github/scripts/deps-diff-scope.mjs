#!/usr/bin/env node
// What may a dependency branch change before deps-land.yml lands it without a
// person reading the diff?
//
//   deps-diff-scope.mjs <base-sha> <tip-sha> <deps|code|any>
//
//   deps  dependency files only (the unattended path):
//         - lockfiles;
//         - package.json, when nothing but its dependency fields changed and
//           every changed version comes from the registry (a `scripts.test`
//           of `true` would pass every check; a tarball URL skips the
//           release-age wait);
//         - pnpm-workspace.yaml, when only `overrides` / `catalog(s)` changed;
//         - .nvmrc / .node-version;
//         - a Dockerfile, when only its FROM lines changed.
//   code  anything outside .github/ (a branch a person approved).
//   any   no limit (a person read the diff and dispatched with reviewed=true).
//
// .github/ is refused in `deps` and `code`: a branch that changes workflows
// changes what runs with the repository's token.
//
// deps-land.yml runs this file from the default branch and gives it two commit
// ids. It reads the branch with `git diff` and `git show` only; nothing from
// the branch is executed. Exit 0: in scope. Exit 1: refused, one line per
// path. Exit 2: bad arguments or unreadable commits.
import { execFileSync } from "node:child_process";

const LOCKFILES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
]);
const VERSION_FILES = new Set([".nvmrc", ".node-version"]);
const DEPENDENCY_MAPS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "overrides",
  "resolutions",
];
const WORKSPACE_DEPENDENCY_KEYS = new Set(["overrides", "catalog", "catalogs"]);
const REGISTRY = "https://registry.npmjs.org/";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
}

function show(sha, path) {
  return git("show", `${sha}:${path}`);
}

/** Added and removed lines of one file, without the diff headers. */
function changedLines(base, tip, path) {
  return git("diff", "--no-renames", "--no-color", "-U0", base, tip, "--", path)
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line));
}

/** A version that comes from the registry: a range, a tag, `npm:name@range`, `workspace:`, `catalog:`. */
function registrySpec(spec) {
  if (typeof spec !== "string") return false;
  if (/^(workspace|catalog):/.test(spec)) return true;
  const range = spec.replace(/^npm:(@[^/@\s]+\/)?[^/@\s]+@/, "");
  return !/[:/]/.test(range);
}

/** Every changed or added leaf of a dependency map (overrides nest) is a registry version. */
function offRegistry(before, after, trail = []) {
  const bad = [];
  for (const [name, value] of Object.entries(after ?? {})) {
    const old = before?.[name];
    if (value !== null && typeof value === "object") {
      bad.push(...offRegistry(typeof old === "object" ? old : {}, value, [...trail, name]));
    } else if (value !== old && !registrySpec(value)) {
      bad.push(`${[...trail, name].join(" > ")}: ${String(value).slice(0, 80)}`);
    }
  }
  return bad;
}

function withoutDependencyFields(pkg) {
  const rest = structuredClone(pkg);
  for (const field of DEPENDENCY_MAPS) delete rest[field];
  delete rest.packageManager;
  if (rest.pnpm && typeof rest.pnpm === "object") {
    delete rest.pnpm.overrides;
    if (Object.keys(rest.pnpm).length === 0) delete rest.pnpm;
  }
  return rest;
}

function packageJson(base, tip, path) {
  let before;
  let after;
  try {
    before = JSON.parse(show(base, path));
    after = JSON.parse(show(tip, path));
  } catch {
    return "does not parse as JSON";
  }
  if (JSON.stringify(withoutDependencyFields(before)) !== JSON.stringify(withoutDependencyFields(after))) {
    return "changes fields other than dependencies (scripts, files, config …)";
  }
  if (after.packageManager !== before.packageManager && !/^[a-z]+@\d[\w.+-]*$/.test(String(after.packageManager))) {
    return `packageManager is not name@version: ${String(after.packageManager).slice(0, 80)}`;
  }
  const bad = [
    ...DEPENDENCY_MAPS.flatMap((field) => offRegistry(before[field], after[field], [field])),
    ...offRegistry(before.pnpm?.overrides, after.pnpm?.overrides, ["pnpm.overrides"]),
  ];
  return bad.length ? `version not from the registry: ${bad.slice(0, 5).join("; ")}` : null;
}

/** pnpm-workspace.yaml without its dependency keys. Top-level keys start in column 0. */
function workspaceRest(text) {
  const kept = [];
  let keep = true;
  for (const line of text.split("\n")) {
    if (/^[^\s#]/.test(line)) keep = !WORKSPACE_DEPENDENCY_KEYS.has(line.split(":")[0].trim());
    if (keep) kept.push(line);
  }
  return kept.join("\n");
}

function lockfile(base, tip, path) {
  if (!path.endsWith("pnpm-lock.yaml")) return null;
  // pnpm writes no URL for a registry package, only its integrity hash. A URL
  // in a new line is a tarball or git source the registry never served.
  const urls = changedLines(base, tip, path)
    .filter((line) => line.startsWith("+") && !/^\+\s*deprecated:/.test(line))
    .filter((line) => line.replaceAll(REGISTRY, "").includes("://") || /\b(git\+|github:|tarball:)/.test(line));
  return urls.length ? `package source outside the npm registry: ${urls[0].slice(1).trim().slice(0, 120)}` : null;
}

/** Why `path` is outside the `deps` scope, or null. */
function refusal(base, tip, status, path) {
  const name = path.split("/").pop();
  if (LOCKFILES.has(name)) return status === "D" ? "lockfile deleted" : lockfile(base, tip, path);
  if (status !== "M") return status === "A" ? "new file" : status === "D" ? "file deleted" : `status ${status}`;
  if (name === "package.json") return packageJson(base, tip, path);
  if (VERSION_FILES.has(name)) return null;
  if (name === "pnpm-workspace.yaml") {
    return workspaceRest(show(base, path)) === workspaceRest(show(tip, path))
      ? null
      : "changes settings other than overrides and catalogs";
  }
  if (/^Dockerfile(\.[\w.-]+)?$|\.Dockerfile$/.test(name)) {
    return changedLines(base, tip, path).every((line) => /^[+-]\s*FROM\s/.test(line))
      ? null
      : "changes lines other than FROM";
  }
  return "not a dependency file";
}

const [base, tip, mode] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(base ?? "") || !/^[0-9a-f]{40}$/.test(tip ?? "") || !["deps", "code", "any"].includes(mode)) {
  console.error("usage: deps-diff-scope.mjs <base-sha> <tip-sha> <deps|code|any>");
  process.exit(2);
}

let entries;
try {
  const fields = git("diff", "--no-renames", "--name-status", "-z", base, tip).split("\0");
  entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2) entries.push({ status: fields[i], path: fields[i + 1] });
} catch (error) {
  console.error(`cannot read the diff: ${error.message.split("\n")[0]}`);
  process.exit(2);
}

const refused = [];
for (const { status, path } of entries) {
  let why = null;
  if (mode !== "any" && path.startsWith(".github/")) why = "workflows and their scripts never land unattended";
  else if (mode === "deps") why = refusal(base, tip, status, path);
  if (why) refused.push(`${path}: ${why}`);
}

if (refused.length) {
  for (const line of refused) console.log(line);
  process.exit(1);
}
console.log(`${entries.length} changed file(s), all within scope "${mode}"`);
