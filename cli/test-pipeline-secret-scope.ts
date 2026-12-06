/**
 * Secrets in generated build pipelines reach only the step that uses them.
 *
 * A CI job and an image build both run the project's dependencies: every
 * install script, every bundler plugin. Anything in their environment is
 * theirs to read. So:
 *
 *   1. No workflow hatchkit writes sets a secret at workflow or job level,
 *      and no step that installs dependencies holds one.
 *   2. A third-party action is pinned to a commit, with the version in a
 *      comment: a moved tag would otherwise run new code with the secrets
 *      of the job it sits in.
 *   3. The Dockerfiles `adopt` writes mount the dotenvx key into the steps
 *      that check it and that write the build's environment, never into
 *      the build, and the images do not run as root.
 *   4. `public-build-env.cjs`, the script that writes the build's
 *      environment, lets plaintext and public values through and nothing
 *      else.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scaffoldBuildPipeline } from "./src/scaffold/build-pipeline.js";

const failures: string[] = [];
function expect(label: string, fn: () => void): void {
  try {
    fn();
    console.log(`  ok  ${label}`);
  } catch (error) {
    failures.push(label);
    console.error(`  FAIL ${label}\n       ${error instanceof Error ? error.message : error}`);
  }
}

const REPO = resolve(import.meta.dirname, "..");
const TEMPLATES = join(REPO, "cli", "src", "templates");

/** Every workflow that ends up in a generated project and holds secrets. */
const WORKFLOW_DIRS = [
  join(REPO, "starter", ".github", "workflows"),
  join(TEMPLATES, "signing", "workflows"),
  join(TEMPLATES, "extension", "workflows"),
];
const workflows: { name: string; text: string }[] = [
  ...WORKFLOW_DIRS.flatMap((dir) =>
    readdirSync(dir)
      .filter((file) => file.endsWith(".yml"))
      .map((file) => ({ name: join(dir, file).slice(REPO.length + 1), text: "" })),
  ),
  { name: "cli/src/templates/build-pipeline/deploy.yml.hbs", text: "" },
].map((w) => ({ ...w, text: readFileSync(join(REPO, w.name), "utf-8") }));

const indentOf = (line: string): number => line.length - line.trimStart().length;

/**
 * The lines of every `env:` block at `indent` spaces: 0 is the workflow's,
 * 4 a job's (jobs sit at 2, their keys at 4). A step's `env:` is at 8.
 */
function envBlockLines(text: string, indent: number): string[] {
  const out: string[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== `${" ".repeat(indent)}env:`) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === "") continue;
      if (indentOf(line) <= indent) break;
      out.push(line);
    }
  }
  return out;
}

/** Each step of a workflow as its own text: from one `      - ` to the next. */
function steps(text: string): string[] {
  const out: string[] = [];
  let current: string[] | null = null;
  for (const line of text.split("\n")) {
    if (/^ {6}- /.test(line)) {
      if (current) out.push(current.join("\n"));
      current = [line];
    } else if (current) {
      if (line.trim() !== "" && indentOf(line) < 6) {
        out.push(current.join("\n"));
        current = null;
      } else {
        current.push(line);
      }
    }
  }
  if (current) out.push(current.join("\n"));
  return out;
}

/** Comment lines say what a step does not do; only the YAML itself counts. */
const withoutComments = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");

// ---------------------------------------------------------------------------
// 1. Workflows
// ---------------------------------------------------------------------------

expect("the workflow list covers the release and deploy workflows", () => {
  const names = workflows.map((w) => w.name);
  for (const needed of [
    "starter/.github/workflows/desktop-release.yml",
    "starter/.github/workflows/mobile-release.yml",
    "starter/.github/workflows/build-and-deploy.yml",
    "cli/src/templates/signing/workflows/build-windows.yml",
    "cli/src/templates/signing/workflows/build-ios.yml",
    "cli/src/templates/signing/workflows/build-android.yml",
    "cli/src/templates/extension/workflows/extension-release.yml",
  ]) {
    assert.ok(names.includes(needed), `${needed} is not checked`);
  }
});

expect("the helpers see a job-level secret when there is one", () => {
  const bad = [
    "jobs:",
    "  build:",
    "    runs-on: ubuntu-latest",
    "    env:",
    "      CSC_LINK: ${{ secrets.MAC_CSC_LINK }}",
    "    steps:",
    "      - run: pnpm install --frozen-lockfile",
    "        env:",
    "          TOKEN: ${{ secrets.TOKEN }}",
    "      - run: echo done",
  ].join("\n");
  assert.equal(envBlockLines(bad, 4).filter((l) => l.includes("secrets.")).length, 1);
  assert.equal(envBlockLines(bad, 0).length, 0);
  assert.equal(steps(bad).length, 2);
  assert.ok(steps(bad)[0].includes("secrets.TOKEN"));
});

for (const { name, text } of workflows) {
  expect(`${name}: no secret at workflow or job level`, () => {
    for (const indent of [0, 4]) {
      const leaked = envBlockLines(text, indent).filter(
        (line) => !line.trim().startsWith("#") && line.includes("secrets."),
      );
      assert.deepEqual(
        leaked,
        [],
        "a secret here is in the environment of every step of the job, `pnpm install` and the build included. Put it on the one step that reads it.",
      );
    }
  });

  expect(`${name}: the step that installs dependencies holds no secret`, () => {
    for (const step of steps(text).map(withoutComments)) {
      if (!/\b(pnpm|npm|yarn) (install|ci)\b/.test(step)) continue;
      assert.ok(
        !step.includes("secrets."),
        `an install step runs dependency code and holds a secret:\n${step}`,
      );
    }
  });

  expect(`${name}: third-party actions are pinned to a commit`, () => {
    for (const line of text.split("\n")) {
      const uses = /^\s*(?:- )?uses:\s*(\S+)(.*)$/.exec(line);
      if (!uses) continue;
      const [, ref, rest] = uses;
      // GitHub's own actions and the repo's local ones.
      if (ref.startsWith("actions/") || ref.startsWith("./")) continue;
      assert.match(
        ref,
        /@[0-9a-f]{40}$/,
        `${ref} follows a tag its owner can move. Pin the commit and keep the version in a comment.`,
      );
      assert.match(rest, /#\s*v\d+\.\d+/, `${ref} has no version comment`);
    }
  });
}

expect("desktop-release builds before any signing secret is in scope", () => {
  const text = workflows.find((w) => w.name.endsWith("desktop-release.yml"))?.text ?? "";
  const all = steps(text).map(withoutComments);
  const build = all.findIndex((s) => /run: node scripts\/build-desktop\.mjs\s*$/m.test(s));
  const pack = all.findIndex((s) => s.includes("build-desktop.mjs --prebuilt --package"));
  assert.ok(build !== -1, "no export step");
  assert.ok(pack > build, "packaging has to follow the export");
  assert.ok(all[pack].includes("secrets.MAC_CSC_LINK"), "the packaging step signs");
  // Before packaging, a step may learn that a secret is SET, never its value.
  for (const step of all.slice(0, pack)) {
    if (step.includes("name: Decode the Apple API key")) continue;
    for (const expression of step.match(/\$\{\{[^}]*secrets\.[^}]*\}\}/g) ?? []) {
      assert.match(
        expression,
        /secrets\.[A-Z0-9_]+ != '' && 'set' \|\| ''/,
        `a step before packaging gets a secret's value: ${expression}`,
      );
    }
  }
  const decode = all.findIndex((s) => s.includes("name: Decode the Apple API key"));
  assert.ok(decode > build, "the Apple key is written to disk only after the export ran");
});

// ---------------------------------------------------------------------------
// 2. adopt's Dockerfiles
// ---------------------------------------------------------------------------

const DOCKERFILES = [
  "Dockerfile.client.hbs",
  "Dockerfile.nextjs.hbs",
  "Dockerfile.nextjs-monorepo.hbs",
  "Dockerfile.server.hbs",
];

/** Instructions with their continuation lines joined; comments dropped. */
function instructions(dockerfile: string): string[] {
  const out: string[] = [];
  let current = "";
  let heredoc: string | null = null;
  for (const line of dockerfile.split("\n")) {
    if (heredoc) {
      if (line === heredoc) heredoc = null;
      continue;
    }
    if (current === "" && (line.trim() === "" || line.trim().startsWith("#"))) continue;
    current += (current ? "\n" : "") + line;
    if (line.endsWith("\\")) continue;
    const marker = /<<'?([A-Z]+)'?/.exec(current);
    if (marker) heredoc = marker[1];
    out.push(current);
    current = "";
  }
  return out;
}

for (const file of DOCKERFILES) {
  const text = readFileSync(join(TEMPLATES, "build-pipeline", file), "utf-8");
  const all = instructions(text);

  expect(`${file}: the build runs without the dotenvx key`, () => {
    const mounted = all.filter((i) => i.includes("--mount=type=secret"));
    assert.equal(mounted.length, 2, "one step checks the key, one writes the build environment");
    assert.ok(mounted[0].includes('test -n "$DOTENV_PRIVATE_KEY_PRODUCTION"'));
    assert.ok(mounted[1].includes("hatchkit-public-build-env.cjs"));
    for (const step of mounted) {
      // No package-manager script runs under the key: `pnpm build`,
      // `pnpm --filter x run build`.
      assert.ok(!/\b(pnpm|npm|yarn)\b[^\n]*\bbuild\s*$/m.test(step), step);
      assert.ok(!step.includes("dotenvx run"), "`dotenvx run` hands every secret to its command");
    }
    const builds = all.filter((i) => i.startsWith("RUN . /tmp/hatchkit-build.env && "));
    assert.equal(builds.length, 1, "exactly one step builds, from the written environment");
    assert.ok(!builds[0].includes("--mount"));
    // The only `dotenvx run` left is the runtime command.
    for (const i of all) {
      if (i.includes("dotenvx run") || /"dotenvx", "run"/.test(i)) {
        assert.ok(i.startsWith("CMD "), `dotenvx run outside the runtime CMD: ${i}`);
      }
    }
  });

  expect(`${file}: the key is never an ARG or an ENV`, () => {
    for (const i of all) {
      if (!/^(ARG|ENV) /.test(i)) continue;
      assert.ok(!/DOTENV_PRIVATE_KEY/.test(i), `${i} lands in the image's history`);
    }
  });

  expect(`${file}: the image does not run as root`, () => {
    const user = all.findLastIndex((i) => i.startsWith("USER "));
    assert.ok(user !== -1, "no USER");
    assert.match(all[user], /^USER (node|nginx)$/);
    const entrypoint = all.findIndex((i) => i.startsWith("ENTRYPOINT "));
    assert.ok(user < entrypoint, "USER has to come before ENTRYPOINT to apply to it");
  });
}

expect("a scaffolded Dockerfile carries the script, not its placeholder", () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-secret-scope-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo" }));
    scaffoldBuildPipeline({
      projectDir: dir,
      projectName: "demo",
      ghOwner: "acme",
      entrypoint: "dist/index.js",
      port: 3000,
      surfaces: "fullstack",
      domain: "demo.example.com",
      defaultBranch: "main",
    });
    const dockerfile = readFileSync(join(dir, "Dockerfile"), "utf-8");
    assert.ok(!dockerfile.includes("publicBuildEnv"), "placeholder left in");
    assert.ok(dockerfile.includes("const PUBLIC_PREFIXES = ["));
    // Handlebars must not have HTML-escaped the script.
    assert.ok(!dockerfile.includes("&quot;") && !dockerfile.includes("&#x27;"));
    assert.ok(dockerfile.includes("USER node"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

expect("the starter's own images build with no secret and run as node", () => {
  for (const role of ["server", "client"]) {
    const text = readFileSync(join(REPO, "starter", "packages", role, "Dockerfile"), "utf-8");
    const all = instructions(text);
    assert.ok(!text.includes("--mount=type=secret"), `${role}: a build secret appeared`);
    assert.ok(!all.some((i) => i.includes("dotenvx")), `${role}: the build decrypts`);
    assert.ok(all.includes("USER node"), `${role}: no USER node`);
    for (const i of all.filter((line) => /^(ARG|ENV) /.test(line))) {
      assert.ok(!/SECRET|PRIVATE_KEY|PASSWORD|TOKEN/.test(i), `${role}: ${i}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 3. public-build-env.cjs
// ---------------------------------------------------------------------------

const SCRIPT = join(TEMPLATES, "build-pipeline", "public-build-env.cjs");

/** Runs the script against a stand-in for `dotenvx get`. */
function writeBuildEnv(
  decrypted: Record<string, string> | "fail",
  envFile: string,
  extraEnv: Record<string, string> = {},
): { status: number | null; out: string; stderr: string; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "hk-build-env-"));
  try {
    const fake = join(dir, "fake-dotenvx.cjs");
    writeFileSync(
      fake,
      decrypted === "fail"
        ? "process.exit(1);\n"
        : // A line of runner noise first, as `pnpm dlx` may print.
          `console.log("Packages: +1");\nconsole.log(${JSON.stringify(JSON.stringify(decrypted))});\n`,
    );
    chmodSync(fake, 0o755);
    writeFileSync(join(dir, ".env.production"), envFile);
    const outFile = join(dir, "build.env");
    const run = spawnSync(
      process.execPath,
      [SCRIPT, join(dir, ".env.production"), outFile, "--", process.execPath, fake],
      { encoding: "utf-8", env: { PATH: process.env.PATH ?? "", ...extraEnv } },
    );
    let out = "";
    try {
      out = readFileSync(outFile, "utf-8");
    } catch {
      out = "";
    }
    return { status: run.status, out, stderr: run.stderr, stdout: run.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ENV_FILE = [
  'DOTENV_PUBLIC_KEY_PRODUCTION="02ab"',
  "NEXT_PUBLIC_API_URL=encrypted:AAAA",
  'VITE_TITLE="encrypted:BBBB"',
  "DATABASE_URL=encrypted:CCCC",
  "STRIPE_SECRET_KEY=encrypted:DDDD",
  "SITE_URL=https://demo.example.com",
  "",
].join("\n");
const DECRYPTED = {
  DOTENV_PUBLIC_KEY_PRODUCTION: "02ab",
  NEXT_PUBLIC_API_URL: "https://api.example.com",
  VITE_TITLE: "it's `a` $HOME \"title\"",
  DATABASE_URL: "mongodb://user:pw@db.example.com/app",
  STRIPE_SECRET_KEY: "sk_live_x",
  SITE_URL: "https://demo.example.com",
};

expect("public-build-env: public and plaintext values pass, secrets do not", () => {
  const r = writeBuildEnv(DECRYPTED, ENV_FILE);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.out.includes("export NEXT_PUBLIC_API_URL='https://api.example.com'"));
  assert.ok(r.out.includes("export SITE_URL='https://demo.example.com'"));
  assert.ok(!r.out.includes("DATABASE_URL") && !r.out.includes("STRIPE"), r.out);
  assert.ok(!r.out.includes("DOTENV_PUBLIC_KEY"));
  // The log names what was selected and never prints a value.
  assert.ok(r.stdout.includes("2 secret(s) withheld"), r.stdout);
  assert.ok(!r.stdout.includes("api.example.com") && !r.stdout.includes("sk_live"));
});

expect("public-build-env: the file sources back to the exact values", () => {
  const dir = mkdtempSync(join(tmpdir(), "hk-build-env-src-"));
  try {
    const r = writeBuildEnv(DECRYPTED, ENV_FILE);
    const file = join(dir, "build.env");
    writeFileSync(file, r.out);
    const title = execFileSync("sh", ["-c", `. "${file}" && printf %s "$VITE_TITLE"`], {
      encoding: "utf-8",
      env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent" },
    });
    assert.equal(title, DECRYPTED.VITE_TITLE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

expect("public-build-env: BUILD_ENV_KEYS lets a named secret through, and only that", () => {
  const r = writeBuildEnv(DECRYPTED, ENV_FILE, { BUILD_ENV_KEYS: "DATABASE_URL" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.out.includes("export DATABASE_URL='mongodb://user:pw@db.example.com/app'"));
  assert.ok(!r.out.includes("STRIPE"));
  const missing = writeBuildEnv(DECRYPTED, ENV_FILE, { BUILD_ENV_KEYS: "NOT_THERE" });
  assert.equal(missing.status, 1);
  assert.ok(missing.stderr.includes("NOT_THERE"));
});

expect("public-build-env: fails when nothing was decrypted", () => {
  const failed = writeBuildEnv("fail", ENV_FILE);
  assert.equal(failed.status, 1);
  assert.equal(failed.out, "", "a build environment was written anyway");
  // dotenvx without --strict exits 0 and returns the ciphertext.
  const still = writeBuildEnv({ ...DECRYPTED, NEXT_PUBLIC_API_URL: "encrypted:AAAA" }, ENV_FILE);
  assert.equal(still.status, 1);
  assert.ok(still.stderr.includes("still encrypted"), still.stderr);
  assert.equal(still.out, "");
});

console.log("");
if (failures.length > 0) {
  console.error(`  ${failures.length} test(s) failed:`);
  for (const f of failures) console.error(`    · ${f}`);
  process.exit(1);
} else {
  console.log("  all tests passed");
}
