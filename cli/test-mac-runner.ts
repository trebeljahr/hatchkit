/**
 * `hatchkit mac-runner` decisions (src/mac-runner/plan.ts).
 *
 * The rules that fail quietly if broken:
 *   - a label that is also a GitHub-hosted label sends the Apple jobs back
 *     to GitHub, billed, with nothing saying so;
 *   - the keychain scrub must only ever drop paths under the runner
 *     directory — dropping the login keychain from the search list breaks
 *     every app that signs or reads a password;
 *   - the jobs' environment must not carry the operator's tokens, and their
 *     home must not be the operator's (HOME and CFFIXED_USER_HOME both);
 *   - serve must refuse a run the operator did not cause: a missing field
 *     must count against the run, never as a match;
 *   - the runner package is only trusted with the SHA-256 from its release.
 *
 * Run: pnpm --filter hatchkit test:mac-runner
 */
import assert from "node:assert/strict";
import {
  DEFAULT_LABEL,
  isActiveRun,
  isLogin,
  JOB_HOME_DIRS,
  jobsForLabel,
  jobsOnRunners,
  labelProblem,
  parseFields,
  parseKeychainList,
  pickDispatchedRun,
  releaseSha,
  repoFromRemote,
  runIdFromDispatchOutput,
  runnerEnv,
  runnerPackage,
  runRefusal,
  scrubKeychains,
} from "./src/mac-runner/plan.js";

const failures: string[] = [];
function check(label: string, fn: () => void): void {
  try {
    fn();
    console.log(`  ✓ ${label}`);
  } catch (err) {
    failures.push(`  ✗ ${label}: ${(err as Error).message}`);
  }
}

check("the default label is a valid custom label", () => {
  assert.equal(labelProblem(DEFAULT_LABEL), null);
});

check("GitHub-hosted and default runner labels are refused", () => {
  for (const label of [
    "macos-15",
    "macos-latest",
    "ubuntu-24.04",
    "self-hosted",
    "macOS",
    "ARM64",
  ]) {
    assert.notEqual(labelProblem(label), null, label);
  }
  assert.notEqual(labelProblem("has space"), null);
  assert.notEqual(labelProblem(""), null);
});

check("repo slugs come from https and ssh remotes", () => {
  assert.equal(
    repoFromRemote("git@github.com:trebeljahr/mesozoic-protocol.git"),
    "trebeljahr/mesozoic-protocol",
  );
  assert.equal(repoFromRemote("https://github.com/trebeljahr/tiao.git\n"), "trebeljahr/tiao");
  assert.equal(repoFromRemote("https://github.com/trebeljahr/ricos.site"), "trebeljahr/ricos.site");
  assert.equal(repoFromRemote("https://gitlab.com/a/b.git"), null);
});

check("the runner package matches the Mac's architecture", () => {
  assert.deepEqual(runnerPackage("2.338.0", "arm64"), {
    name: "actions-runner-osx-arm64-2.338.0.tar.gz",
    platform: "osx-arm64",
  });
  assert.equal(runnerPackage("2.338.0", "x64").platform, "osx-x64");
});

check("the SHA-256 is read for the asked platform only", () => {
  const arm = "a".repeat(64);
  const x64 = "b".repeat(64);
  const body = [
    "- OSX x64 <!-- BEGIN SHA osx-x64 -->",
    `${x64}<!-- END SHA osx-x64 -->`,
    `- OSX arm64 <!-- BEGIN SHA osx-arm64 -->${arm}<!-- END SHA osx-arm64 -->`,
  ].join("\n");
  assert.equal(releaseSha(body, "osx-arm64"), arm);
  assert.equal(releaseSha(body, "osx-x64"), x64);
  assert.equal(releaseSha(body, "linux-x64"), null);
  assert.equal(
    releaseSha("<!-- BEGIN SHA osx-arm64 -->nothex<!-- END SHA osx-arm64 -->", "osx-arm64"),
    null,
  );
});

check("the keychain scrub drops only temporary keychains under the runner directory", () => {
  const root = "/Users/me/Library/Caches/hatchkit/mac-runner";
  const output = [
    `    "${root}/slots/123-1/_work/_temp/build.keychain"`,
    '    "/Users/me/Library/Keychains/login.keychain-db"',
    `    "${root}-other/x.keychain"`,
    '    "/Library/Keychains/System.keychain"',
  ].join("\n");
  const list = parseKeychainList(output);
  assert.equal(list.length, 4);
  assert.deepEqual(scrubKeychains(list, root), [
    "/Users/me/Library/Keychains/login.keychain-db",
    `${root}-other/x.keychain`,
    "/Library/Keychains/System.keychain",
  ]);
  assert.equal(scrubKeychains(list.slice(1), root), null, "nothing to drop → no write");
  assert.equal(scrubKeychains(list, `${root}/`)?.length, 3, "trailing slash is the same root");
});

check("the jobs' environment carries no tokens and not the operator's home", () => {
  const jobHome = "/Users/me/Library/Caches/hatchkit/mac-runner/homes/4242";
  const env = runnerEnv(
    {
      GH_TOKEN: "ghp_x",
      GITHUB_TOKEN: "ghp_y",
      CLOUDFLARE_API_TOKEN: "cf",
      AWS_SECRET_ACCESS_KEY: "aws",
      SSH_AUTH_SOCK: "/private/tmp/agent.sock",
      HOME: "/Users/me",
      CFFIXED_USER_HOME: "/Users/me",
      USER: "me",
      SHELL: "/bin/zsh",
      PATH: "/Users/me/.nvm/versions/node/v20/bin:/usr/bin",
    },
    jobHome,
  );
  assert.deepEqual(Object.keys(env).sort(), [
    "CFFIXED_USER_HOME",
    "HOME",
    "LANG",
    "PATH",
    "SHELL",
    "USER",
  ]);
  // Both: `security` and most CLIs read HOME, Foundation (xcodebuild) reads
  // CFFIXED_USER_HOME and otherwise the account's real home.
  assert.equal(env.HOME, jobHome);
  assert.equal(env.CFFIXED_USER_HOME, jobHome);
  assert.ok(env.PATH.startsWith(`${jobHome}/.cargo/bin:/opt/homebrew/bin`), env.PATH);
  assert.ok(!env.PATH.includes(".nvm"), "the operator's PATH is not inherited");
  for (const value of Object.values(env)) {
    assert.ok(
      !/^\/Users\/me(\/(?!Library\/Caches\/hatchkit\/)|$)/.test(value) &&
        !value.includes(":/Users/me/."),
      `no value points into the operator's home: ${value}`,
    );
  }
});

check("the operator's Rust toolchains are tools; cargo's credentials are not", () => {
  const jobHome = "/runner/homes/1";
  const env = runnerEnv({}, jobHome, {
    cargoBin: "/Users/me/.cargo/bin",
    rustupHome: "/Users/me/.rustup",
  });
  assert.equal(env.RUSTUP_HOME, "/Users/me/.rustup");
  assert.equal(env.CARGO_HOME, `${jobHome}/.cargo`, "credentials.toml is read from the job home");
  assert.ok(env.PATH.startsWith(`${jobHome}/.cargo/bin:/Users/me/.cargo/bin:/opt/homebrew/bin`));
  assert.equal(env.HOME, jobHome);
  assert.equal(runnerEnv({}, jobHome).RUSTUP_HOME, undefined);
});

check("the job home starts with the folder the keychain search list is written to", () => {
  // Without it `security list-keychains -s` exits 0 and writes nothing.
  assert.ok(JOB_HOME_DIRS.includes("Library/Preferences"));
  for (const dir of JOB_HOME_DIRS) assert.ok(!dir.startsWith("/") && !dir.includes(".."), dir);
});

check("serve hosts only runs of its repo that the operator caused", () => {
  const opts = { repo: "acme/app", actors: ["operator"] };
  const run = (extra: Partial<Parameters<typeof runRefusal>[0]> = {}) => ({
    id: 1,
    event: "workflow_dispatch",
    actor: { login: "operator" },
    triggering_actor: { login: "operator" },
    repository: { full_name: "acme/app" },
    head_repository: { full_name: "acme/app" },
    ...extra,
  });
  assert.equal(runRefusal(run(), opts), null);
  assert.equal(runRefusal(run({ event: "push" }), opts), null);
  assert.equal(
    runRefusal(run({ repository: { full_name: "Acme/App" }, actor: { login: "Operator" } }), opts),
    null,
    "GitHub names are case-insensitive",
  );
  for (const event of [
    "pull_request",
    "pull_request_target",
    "schedule",
    "workflow_run",
    "issue_comment",
    "repository_dispatch",
    "",
  ]) {
    assert.match(runRefusal(run({ event }), opts) ?? "", /event/, event);
  }
  assert.match(runRefusal(run({ actor: { login: "someone" } }), opts) ?? "", /started by someone/);
  assert.match(
    runRefusal(run({ triggering_actor: { login: "someone" } }), opts) ?? "",
    /re-run by someone/,
    "a re-run by another person runs with that person's intent",
  );
  assert.match(
    runRefusal(run({ head_repository: { full_name: "fork/app" } }), opts) ?? "",
    /fork\/app/,
  );
  assert.match(runRefusal(run({ repository: { full_name: "acme/other" } }), opts) ?? "", /other/);
  // A field GitHub left out never counts as a match.
  assert.notEqual(runRefusal(run({ actor: null }), opts), null);
  assert.notEqual(runRefusal(run({ triggering_actor: undefined }), opts), null);
  assert.notEqual(runRefusal(run({ head_repository: null }), opts), null);
  assert.notEqual(runRefusal(run({ repository: undefined }), opts), null);
  // --allow-actor adds a person; it does not widen the events.
  const wider = { repo: "acme/app", actors: ["operator", "release-bot[bot]"] };
  const bot = {
    actor: { login: "release-bot[bot]" },
    triggering_actor: { login: "release-bot[bot]" },
  };
  assert.equal(runRefusal(run({ event: "push", ...bot }), wider), null);
  assert.notEqual(runRefusal(run({ event: "pull_request", ...bot }), wider), null);
  assert.notEqual(runRefusal(run(bot), opts), null);
});

check("a refused run's job on one of this serve's runners is found by runner name", () => {
  const jobs = [
    { name: "ios", status: "in_progress", labels: ["hatchkit-mac"], runner_name: "mac-77-1-123" },
    { name: "old", status: "completed", labels: ["hatchkit-mac"], runner_name: "mac-77-1-123" },
    { name: "other", status: "in_progress", labels: ["hatchkit-mac"], runner_name: "mac-99-1-5" },
    { name: "queued", status: "queued", labels: ["hatchkit-mac"], runner_name: null },
  ];
  assert.deepEqual(
    jobsOnRunners(jobs, ["mac-77-1-123"]).map((j) => j.name),
    ["ios"],
  );
  assert.deepEqual(jobsOnRunners(jobs, []), []);
});

check("--allow-actor takes a login", () => {
  for (const ok of ["operator", "a-b", "dependabot[bot]", "X1"]) assert.ok(isLogin(ok), ok);
  for (const bad of ["", "-a", "a b", "a/b", "a;rm", "[bot]", "x".repeat(41)]) {
    assert.ok(!isLogin(bad), bad);
  }
});

check("the dispatched run is this actor's newest dispatch on the ref, after the dispatch", () => {
  const since = Date.parse("2026-10-19T12:00:00Z");
  const run = (
    id: number,
    at: string,
    extra: Partial<Parameters<typeof pickDispatchedRun>[0][0]> = {},
  ) => ({
    id,
    created_at: at,
    head_branch: "main",
    event: "workflow_dispatch",
    actor: { login: "rico" },
    ...extra,
  });
  const runs = [
    run(1, "2026-10-19T11:50:00Z"),
    run(2, "2026-10-19T12:00:04Z", { actor: { login: "someone" } }),
    run(3, "2026-10-19T12:00:03Z", { head_branch: "other" }),
    run(4, "2026-10-19T12:00:02Z", { event: "push" }),
    run(5, "2026-10-19T11:59:55Z"),
  ];
  assert.equal(pickDispatchedRun(runs, { since, ref: "main", actor: "rico" })?.id, 5);
  assert.equal(pickDispatchedRun(runs, { since, ref: "refs/heads/other", actor: "rico" })?.id, 3);
  assert.equal(pickDispatchedRun(runs.slice(0, 1), { since, ref: "main", actor: "rico" }), null);
});

check("jobs are matched to the label, not to any self-hosted runner", () => {
  const jobs = [
    { name: "macos / build", status: "queued", labels: ["hatchkit-mac"], runner_name: null },
    { name: "ios / build", status: "in_progress", labels: ["hatchkit-mac"], runner_name: "mac-1" },
    { name: "linux / build", status: "queued", labels: ["ubuntu-latest"], runner_name: null },
    { name: "done", status: "completed", labels: ["hatchkit-mac"], runner_name: "mac-1" },
  ];
  assert.deepEqual(jobsForLabel(jobs, "hatchkit-mac"), {
    queued: ["macos / build"],
    running: ["ios / build"],
  });
});

check("the run id comes from gh's dispatch output, for this repo only", () => {
  const out = "https://github.com/trebeljahr/mesozoic-protocol/actions/runs/39185284478\n";
  assert.equal(runIdFromDispatchOutput(out, "trebeljahr/mesozoic-protocol"), 39185284478);
  assert.equal(runIdFromDispatchOutput(out, "trebeljahr/tiao"), null);
  assert.equal(runIdFromDispatchOutput("Created workflow_dispatch event", "a/b"), null);
});

check("run states", () => {
  for (const s of ["queued", "in_progress", "waiting", "requested", "pending"])
    assert.ok(isActiveRun(s), s);
  assert.equal(isActiveRun("completed"), false);
  assert.equal(isActiveRun(null), false);
});

check("workflow inputs are key=value", () => {
  assert.equal(parseFields(["upload=true", "demo=false"]).problem, null);
  assert.notEqual(parseFields(["upload"]).problem, null);
  assert.notEqual(parseFields(["=x"]).problem, null);
});

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("mac-runner: all checks passed");
