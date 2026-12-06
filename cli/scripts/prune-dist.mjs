#!/usr/bin/env node
/**
 * Remove stale compiler output from dist/ after `tsc`.
 *
 * tsc writes the files of the sources it has and never deletes the
 * output of a source that was removed or renamed. `dist/` is what the
 * npm package ships (`files: ["dist"]`), so a module deleted from src/
 * months ago, with whatever bug or behaviour it had, kept shipping, and
 * a file dropped into dist/ by anything else shipped too.
 *
 * Why prune instead of deleting dist/ before the build: a checkout's
 * dist/ is often the installed `hatchkit` (`install-local` links to it).
 * Deleting it first leaves no CLI for the length of the compile, which
 * breaks every hatchkit command another terminal starts meanwhile.
 * Pruning afterwards reaches the same end state: every file under dist/
 * has a source in src/, or is put there by copy-templates.mjs.
 *
 * `templates/` and `bundle/` are not touched here: copy-templates.mjs
 * deletes and rebuilds both from the tracked files on every build.
 */
import { existsSync, readdirSync, rmdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Top-level folders of dist/ that copy-templates.mjs owns. */
const COPIED_DIRS = new Set(["templates", "bundle"]);
/** Files copy-templates.mjs adds next to compiled modules. */
const COPIED_FILES = new Set([join("paid-unlock", "core.ts")]);
const OUTPUT_SUFFIXES = [".d.ts.map", ".js.map", ".d.ts", ".js"];

/** The sources a dist file can come from, relative to src/, or null
 *  when the name is not compiler output at all. */
function sourceCandidates(distRelative) {
  for (const suffix of OUTPUT_SUFFIXES) {
    if (distRelative.endsWith(suffix)) {
      const stem = distRelative.slice(0, -suffix.length);
      return [`${stem}.ts`, `${stem}.tsx`];
    }
  }
  // resolveJsonModule copies imported .json files as they are.
  if (distRelative.endsWith(".json")) return [distRelative];
  return null;
}

/** Delete every file under `distDir` that no file in `srcDir` explains.
 *  Returns the removed paths, relative to `distDir`. */
export function pruneDist(distDir, srcDir) {
  const removed = [];
  if (!existsSync(distDir)) return removed;
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = relative(distDir, full);
      if (statSync(full).isDirectory()) {
        if (!rel.includes(sep) && COPIED_DIRS.has(rel)) continue;
        walk(full);
        if (readdirSync(full).length === 0) rmdirSync(full);
        continue;
      }
      if (COPIED_FILES.has(rel)) continue;
      const candidates = sourceCandidates(rel);
      if (candidates?.some((candidate) => existsSync(join(srcDir, candidate)))) continue;
      rmSync(full, { force: true });
      removed.push(rel);
    }
  };
  walk(distDir);
  return removed;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const removed = pruneDist(join(root, "dist"), join(root, "src"));
  if (removed.length > 0) {
    console.log(`prune-dist: removed ${removed.length} stale file(s) with no source in src/:`);
    for (const file of removed.slice(0, 20)) console.log(`  ${file}`);
    if (removed.length > 20) console.log(`  … and ${removed.length - 20} more`);
  }
}
