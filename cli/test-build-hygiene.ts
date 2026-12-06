/** Two guards around what leaves this repository:
 *   · the build removes compiler output that has no source any more, so
 *     a deleted module cannot keep shipping in the npm package;
 *   · the pre-push hook says loudly when the operator-data denylist is
 *     missing, instead of skipping that check without a word.
 *  Temp directories and a throwaway git repository; no network. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
// @ts-expect-error a plain .mjs build script, no types
import { pruneDist } from "./scripts/prune-dist.mjs";

const REPO = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "hatchkit-build-hygiene-"));
const put = (path: string, text = "x") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

try {
  // ── prune-dist ────────────────────────────────────────────────────
  const src = join(tmp, "cli", "src");
  const dist = join(tmp, "cli", "dist");
  put(join(src, "index.ts"));
  put(join(src, "deploy", "keys.ts"));
  put(join(src, "ui", "panel.tsx"));
  put(join(src, "data", "table.json"));
  put(join(src, "paid-unlock", "core.ts"));
  const kept = [
    "index.js",
    "index.js.map",
    "index.d.ts",
    "index.d.ts.map",
    "deploy/keys.js",
    "ui/panel.js",
    "data/table.json",
    "paid-unlock/core.js",
    "paid-unlock/core.ts", // copied on purpose by copy-templates.mjs
    "templates/anything/file.tpl", // rebuilt by copy-templates.mjs
    "bundle/starter/package.json",
  ];
  const stale = [
    "deploy/removed-module.js",
    "deploy/removed-module.js.map",
    "deploy/removed-module.d.ts",
    "old-folder/gone.js",
    "data/removed.json",
    "notes.txt",
    "deploy/keys.ts", // a source file has no business in dist
  ];
  for (const file of [...kept, ...stale]) put(join(dist, file));
  const removed = (pruneDist(dist, src) as string[]).sort();
  assert.deepEqual(removed, [...stale].sort());
  for (const file of kept) assert.ok(existsSync(join(dist, file)), `${file} must stay`);
  for (const file of stale) assert.equal(existsSync(join(dist, file)), false, file);
  assert.equal(existsSync(join(dist, "old-folder")), false, "an emptied folder is removed");
  assert.deepEqual(pruneDist(dist, src), [], "a second run finds nothing");
  assert.deepEqual(pruneDist(join(tmp, "no-dist"), src), []);

  // The build runs it between tsc and the template copy.
  const pkg = JSON.parse(readFileSync(join(REPO, "cli", "package.json"), "utf8"));
  assert.equal(
    pkg.scripts.build,
    "tsc && node scripts/prune-dist.mjs && node scripts/copy-templates.mjs",
  );
  assert.equal(pkg.scripts.prepublishOnly, "pnpm run build");

  // ── pre-push hook ─────────────────────────────────────────────────
  const hook = join(REPO, ".githooks", "pre-push");
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    }).trim();
  git("init", "-q", "-b", "main");
  put(join(repo, "notes.md"), "deploys to made-up-internal-name\n");
  git("add", ".");
  git("commit", "-q", "-m", "add notes");
  const head = git("rev-parse", "HEAD");
  const zero = "0".repeat(40);
  // No node_modules in the throwaway repo, so the hook stops before lint.
  const push = (denylist: string) =>
    spawnSync("sh", [hook], {
      cwd: repo,
      input: `refs/heads/main ${head} refs/heads/main ${zero}\n`,
      encoding: "utf8",
      env: { ...process.env, HATCHKIT_FLEET_DENYLIST: denylist },
    });

  // Missing denylist: the push goes through, and the hook says what was not checked.
  const missing = push(join(tmp, "no-such-denylist"));
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stderr, /WARNING: no operator-data denylist at/);
  assert.match(missing.stderr, /no-such-denylist/);
  assert.match(missing.stderr, /NOT checked/);

  // An empty file is a contributor's way to say "none": no warning.
  const empty = join(tmp, "empty-denylist");
  writeFileSync(empty, "# nothing to guard\n");
  const quiet = push(empty);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(/WARNING/.test(quiet.stderr), false);

  // With a denylist the check still refuses a match.
  const list = join(tmp, "denylist");
  writeFileSync(list, "# hosts\nmade-up-internal-name\n");
  const refused = push(list);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /added lines match/);
  assert.match(refused.stderr, /notes\.md/);
  assert.equal(/WARNING: no operator-data denylist/.test(refused.stderr), false);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(
  "✓ build hygiene: stale dist output pruned; missing denylist warned about, not skipped silently",
);
