/*
 * Pure decisions for `hatchkit mac-runner` (./command.ts does the I/O).
 *
 * The Apple jobs of a workflow run on `${{ vars.APPLE_RUNNER || 'macos-15' }}`.
 * With the variable unset they run on GitHub's macOS runners, as before.
 * With it set to a label, they wait for a runner with that label — this Mac,
 * which registers a just-in-time runner only while `mac-runner serve` runs.
 * Nothing listens otherwise, so no job can start here unasked.
 *
 * What a job can reach. It is a process of the logged-in user, so nothing
 * here is a sandbox: a job can open any file of that user by its full path
 * and talk to what that user's session runs (the unlocked login keychain,
 * Tailscale, a local Docker). Two things narrow that:
 *   - runnerEnv gives it a throwaway home and no tokens, so no tool finds the
 *     operator's gh login, git or npm config, hatchkit config or keychain
 *     search list where it looks by default (ssh is the exception: OpenSSH
 *     takes the home from the account, so it still reads ~/.ssh);
 *   - runRefusal keeps serve to runs the operator caused, so the code that
 *     runs here is code the operator pushed or dispatched.
 * A hard boundary is a second macOS account or a VM; see the docs.
 */

export const RUNNER_VARIABLE = "APPLE_RUNNER";
export const DEFAULT_LABEL = "hatchkit-mac";

/** Run states in which a run can still create or start a job. */
const ACTIVE_RUN_STATES = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

export function isActiveRun(status: string | null | undefined): boolean {
  return ACTIVE_RUN_STATES.has(status ?? "");
}

/** One custom label. Not a GitHub-hosted label (a job would silently go to
 *  GitHub) and not `self-hosted` (every self-hosted runner has it). */
export function labelProblem(label: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(label)) {
    return "a label is 1-64 letters, digits, '.', '_' or '-'";
  }
  const lower = label.toLowerCase();
  if (lower === "self-hosted" || lower === "macos" || lower === "arm64" || lower === "x64") {
    return `"${label}" is a default runner label; pick one only this Mac has`;
  }
  if (/^(macos|ubuntu|windows)-/.test(lower)) {
    return `"${label}" is a GitHub-hosted runner label; the jobs would run on GitHub`;
  }
  return null;
}

/** owner/name from an https or ssh GitHub remote URL. */
export function repoFromRemote(url: string): string | null {
  const match = url.trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return match ? `${match[1]}/${match[2]}` : null;
}

export function isRepoSlug(value: string): boolean {
  return /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(value);
}

/** The runner package for this Mac. */
export function runnerPackage(version: string, arch: string): { name: string; platform: string } {
  const platform = arch === "arm64" ? "osx-arm64" : "osx-x64";
  return { name: `actions-runner-${platform}-${version}.tar.gz`, platform };
}

/** The SHA-256 that actions/runner publishes in its release notes, between
 *  `<!-- BEGIN SHA osx-arm64 -->` and `<!-- END SHA osx-arm64 -->`. */
export function releaseSha(body: string, platform: string): string | null {
  const escaped = platform.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = body.match(
    new RegExp(`<!-- BEGIN SHA ${escaped} -->\\s*([0-9a-f]{64})\\s*<!-- END SHA ${escaped} -->`),
  );
  return match ? match[1] : null;
}

/** `security list-keychains -d user` output, one quoted path per line. */
export function parseKeychainList(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trim().replace(/^"/, "").replace(/"$/, ""))
    .filter((line) => line.length > 0);
}

/** The search list without the temporary keychains a job left under `root`
 *  (a job that was stopped before its cleanup step). Null: nothing to drop.
 *  Only paths under `root` are removed, so the login keychain and anything
 *  else the user added stay where they are. */
export function scrubKeychains(list: string[], root: string): string[] | null {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  const kept = list.filter((path) => !path.startsWith(prefix));
  return kept.length === list.length ? null : kept;
}

/** `-f key=value` pairs for `gh workflow run`. */
export function parseFields(values: string[]): { fields: string[]; problem: string | null } {
  for (const value of values) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*=/.test(value)) {
      return { fields: [], problem: `expected key=value, got "${value}"` };
    }
  }
  return { fields: values, problem: null };
}

/** The run id in `gh workflow run` output (`…/<repo>/actions/runs/<id>`),
 *  when this gh prints one and it is for this repo. */
export function runIdFromDispatchOutput(output: string, repo: string): number | null {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = output.match(new RegExp(`github\\.com/${escaped}/actions/runs/(\\d+)`));
  return match ? Number(match[1]) : null;
}

export interface RunSummary extends RunOrigin {
  created_at: string;
  head_branch: string | null;
}

/** The run a dispatch just created: the newest workflow_dispatch run of this
 *  actor on `ref`, created no earlier than a few seconds before the dispatch
 *  (GitHub's clock and this one disagree a little). */
export function pickDispatchedRun(
  runs: RunSummary[],
  opts: { since: number; ref: string; actor: string },
): RunSummary | null {
  const branch = opts.ref.replace(/^refs\/(heads|tags)\//, "");
  const candidates = runs.filter(
    (run) =>
      run.event === "workflow_dispatch" &&
      Date.parse(run.created_at) >= opts.since - 10_000 &&
      (run.head_branch === branch || run.head_branch === null) &&
      (run.actor?.login ?? opts.actor) === opts.actor,
  );
  candidates.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return candidates[0] ?? null;
}

export interface JobSummary {
  name: string;
  status: string;
  labels: string[];
  runner_name: string | null;
}

/** Jobs of a run that are waiting for, or running on, a runner with `label`. */
export function jobsForLabel(
  jobs: JobSummary[],
  label: string,
): {
  queued: string[];
  running: string[];
} {
  const mine = jobs.filter((job) => job.labels.includes(label));
  return {
    queued: mine
      .filter((job) => job.status === "queued" || job.status === "waiting")
      .map((j) => j.name),
    running: mine.filter((job) => job.status === "in_progress").map((j) => j.name),
  };
}

/** Folders a job's throwaway home starts with. `security` writes the
 *  keychain search list to Library/Preferences/com.apple.security.plist and
 *  reports success without writing when the folder is missing; the signing
 *  step's identity is then never found. Everything else (DerivedData, the
 *  SwiftPM and pnpm caches, provisioning profiles) is created by its tool. */
export const JOB_HOME_DIRS = ["Library/Preferences", "Library/Keychains"];

/** The environment a job sees. The runner hands its own environment to every
 *  step, so it gets a minimal one: the tools the Apple jobs call, none of
 *  the operator's tokens (a GH_TOKEN would outrank the job's own token), and
 *  a home directory that is not the operator's.
 *
 *  `jobHome` is set twice: `security`, git, ssh, gh, node and most CLIs read
 *  HOME; Foundation (xcodebuild, altool, notarytool) ignores HOME and reads
 *  the account's home unless CFFIXED_USER_HOME names another.
 *
 *  `rust` is the operator's own Rust install, when there is one: its
 *  toolchains are tools like /opt/homebrew, so its proxies stay on PATH and
 *  RUSTUP_HOME points at them. CARGO_HOME stays in the job's home, so
 *  ~/.cargo/credentials.toml is not what cargo reads. */
export function runnerEnv(
  env: NodeJS.ProcessEnv,
  jobHome: string,
  rust?: { cargoBin: string; rustupHome: string },
): Record<string, string> {
  const out: Record<string, string> = {
    HOME: jobHome,
    CFFIXED_USER_HOME: jobHome,
    PATH: [
      `${jobHome}/.cargo/bin`,
      ...(rust ? [rust.cargoBin] : []),
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ].join(":"),
    LANG: env.LANG || "en_US.UTF-8",
  };
  if (rust) {
    out.RUSTUP_HOME = rust.rustupHome;
    out.CARGO_HOME = `${jobHome}/.cargo`;
  }
  for (const key of ["USER", "LOGNAME", "SHELL", "TMPDIR", "DEVELOPER_DIR"]) {
    const value = env[key];
    if (value) out[key] = value;
  }
  return out;
}

/** Events serve hosts: the two a person with write access causes directly. A
 *  pull request, a schedule, a workflow_run chain or a comment trigger can
 *  start with someone else. */
export const ACCEPTED_EVENTS = ["workflow_dispatch", "push"];

export interface RunOrigin {
  id: number;
  event: string;
  actor?: { login: string } | null;
  triggering_actor?: { login: string } | null;
  repository?: { full_name: string } | null;
  head_repository?: { full_name: string } | null;
}

/** Why serve does not host this run; null when it does. A run is hosted when
 *  it belongs to the repo serve was started for, its commit is in that repo
 *  (not a fork), its event is one of ACCEPTED_EVENTS, and both the person who
 *  caused it and the person who last re-ran it are the gh user or a login the
 *  operator named. A field GitHub left out counts against the run. */
export function runRefusal(
  run: RunOrigin,
  opts: { repo: string; actors: string[] },
): string | null {
  const repo = opts.repo.toLowerCase();
  const home = run.repository?.full_name?.toLowerCase();
  if (home !== repo) return `it belongs to ${run.repository?.full_name ?? "an unknown repo"}`;
  const head = run.head_repository?.full_name?.toLowerCase();
  if (head !== repo) {
    return `its commit is in ${run.head_repository?.full_name ?? "a repo that no longer exists"}`;
  }
  if (!ACCEPTED_EVENTS.includes(run.event)) return `its event is ${run.event || "unknown"}`;
  const allowed = new Set(opts.actors.map((a) => a.toLowerCase()));
  for (const [role, who] of [
    ["started", run.actor?.login],
    ["re-run", run.triggering_actor?.login],
  ] as const) {
    if (!who) return `GitHub does not say who ${role === "started" ? "started" : "re-ran"} it`;
    if (!allowed.has(who.toLowerCase())) return `it was ${role} by ${who}`;
  }
  return null;
}

/** Jobs of a run serve refused that a runner of this serve picked up anyway:
 *  GitHub hands a queued job to any runner with the label, and a job can be
 *  queued in the seconds after serve last looked. */
export function jobsOnRunners(jobs: JobSummary[], runnerNames: string[]): JobSummary[] {
  const mine = new Set(runnerNames);
  return jobs.filter(
    (job) => job.status !== "completed" && job.runner_name !== null && mine.has(job.runner_name),
  );
}

/** A GitHub login, for --allow-actor (`dependabot[bot]` style included). */
export function isLogin(value: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(value);
}
