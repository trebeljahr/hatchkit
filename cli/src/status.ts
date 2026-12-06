import { additionsForSurface } from "./features/additions.js";
import { isKeychainUnavailable } from "./utils/keychain-access.js";
/*
 * Shared status collection — what's configured, what's blocked, what's
 * next. Used by the top-level menu, `hatchkit status`, `hatchkit doctor`,
 * and the MCP server.
 *
 * Returns structured data (no chalk, no side-effects). The caller picks
 * a renderer (human/json).
 */

import chalk from "chalk";
import {
  type BackupProviderMeta,
  describeStripeMeta,
  getConfig,
  getConfigPath,
  getMlServices,
} from "./config.js";
import {
  clientWorkerName,
  isRoutedWorkerSite,
  siteWorkerMap,
} from "./deploy/routed-worker-site.js";
import type { Feature } from "./prompts.js";
import {
  type DeferredStepView,
  readDeferredStepViews,
  recordedTextLine,
} from "./provision/deferrals.js";
import {
  manifestHostnames,
  type ProjectManifest,
  readManifestWithMigrationInfo,
} from "./scaffold/manifest.js";
import { getCliVersion } from "./utils/version.js";

export interface ProviderSnapshot {
  key: string;
  label: string;
  configured: boolean;
  detail?: string;
  /** If not configured, how to configure it. */
  configureCommand?: string;
  /** Live credential check from `verifyProviderCredentials`: false when
   *  the stored credential is configured but the provider rejects it.
   *  Absent when no live check ran. */
  verified?: boolean;
  verification?: "ok" | "failed" | "blocked" | "unavailable";
  /** Why `verified` is false. */
  problem?: string;
}

export interface StatusSnapshot {
  version: string;
  configPath: string;
  providers: ProviderSnapshot[];
  mlServiceCount: number;
  mlServices: Array<{ name: string; endpoint: string; platform: string }>;
  /** One-line next-best-step based on what's missing. */
  nextStep: string;
  /** Ordered suggestions for discoverability in the menu. */
  suggestions: Array<{ command: string; why: string }>;
  /** Project whose `.hatchkit.json` supplied `deferredSteps`. Null when
   *  status ran outside a Hatchkit project — the provider rows above
   *  are global, these two fields are not.
   *
   *  `features` is the project's opt-in feature set and
   *  `addableFeatures` the ones `hatchkit update` could still layer on.
   *  Without them the read-only surface — and so `hatchkit_status` over
   *  MCP — could say which PROVIDERS were configured but not which
   *  FEATURES the project in front of it had; an agent had to open
   *  `.hatchkit.json` by hand, and every feature answer it gave before
   *  doing so was a guess. `signing` reports whether the installer and
   *  store-upload pipeline has been wired, which was likewise recorded
   *  in the manifest and surfaced nowhere. */
  project: {
    name: string;
    dir: string;
    features: Feature[];
    addableFeatures: Feature[];
    signing: boolean;
    /** Intended policy only; live installation and recovery must be checked on the host. */
    backups?: ProjectManifest["backups"];
    /** Where the project runs, from the manifest. An agent reads this
     *  before running a command that writes Coolify, DNS or the Worker's
     *  repo files: `mode` other than `coolify` means nothing on Coolify,
     *  `clientHost: "cloudflare"` means an assets-only Worker on Workers
     *  routes (`worker`), and `clientRelease: "repo"` means the repo's CI,
     *  not hatchkit, writes the wrangler config, `_headers` and the
     *  release workflow. */
    deployment: ProjectDeployment;
  } | null;
  /** Optional steps the user skipped during create / adopt / add, each
   *  with the exact command that finishes it. Always an array (empty
   *  outside a project), so `--json` consumers never have to nullcheck. */
  deferredSteps: DeferredStepView[];
}

export interface ProjectDeployment {
  mode: NonNullable<ProjectManifest["deploymentMode"]>;
  /** Manifest `clientHost`; null when absent. */
  clientHost: NonNullable<ProjectManifest["clientHost"]> | null;
  /** Worker serving the client, when `clientHost` is `cloudflare`. With
   *  `workers`, the Worker of every host that map does not name. */
  worker?: string;
  /** A site with no server whose hosts are not all on one Worker
   *  (manifest `clientWorkers`): each host → its Worker, null for a host
   *  the zone redirects, then each extra route pattern → its Worker. */
  workers?: Record<string, string | null>;
  /** Hostnames the project serves, primary first. */
  hosts: string[];
  clientRelease: NonNullable<ProjectManifest["clientRelease"]>;
}

export function describeDeployment(
  manifest: ProjectManifest,
  projectDir: string,
): ProjectDeployment {
  return {
    mode: manifest.deploymentMode ?? "coolify",
    clientHost: manifest.clientHost ?? null,
    ...(manifest.clientHost === "cloudflare"
      ? { worker: clientWorkerName(manifest, projectDir) }
      : {}),
    ...siteWorkersField(manifest, projectDir),
    // Hand-written and early manifests may carry no domain.
    hosts: manifest.domain ? manifestHostnames(manifest) : [],
    clientRelease: manifest.clientRelease ?? "hatchkit",
  };
}

function siteWorkersField(
  manifest: ProjectManifest,
  projectDir: string,
): Pick<ProjectDeployment, "workers"> {
  if (!manifest.clientWorkers || !isRoutedWorkerSite(manifest)) return {};
  try {
    return { workers: siteWorkerMap(manifest, projectDir) };
  } catch {
    // A map that does not fit the hosts: `doctor` names the entry.
    return {};
  }
}

/** "root@a, root@b": the backup hosts, from `hosts` or a single-host
 *  config written before multi-host support. Never throws. */
function backupTargets(backups: BackupProviderMeta): string {
  const hosts = backups.hosts ?? (backups.host ? { host: backups.host } : {});
  return (
    Object.values(hosts)
      .map((host) => host?.target)
      .filter(Boolean)
      .join(", ") || "no host"
  );
}

export function collectStatus(projectDir: string = process.cwd()): StatusSnapshot {
  const config = getConfig();
  const providers: ProviderSnapshot[] = [];
  const googleSearchConsole = config.providers.googleSearchConsole;
  const googleSearchConsoleConfigured =
    !!googleSearchConsole &&
    googleSearchConsole.status === "configured" &&
    (googleSearchConsole.oauthMode !== "hatchkit-pkce" ||
      (!!process.env.HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_ID &&
        !!process.env.HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET));

  providers.push({
    key: "github",
    label: "GitHub (gh CLI)",
    configured: config.providers.github.status === "configured",
    configureCommand: "hatchkit setup",
  });
  providers.push({
    key: "coolify",
    label: "Coolify",
    configured: config.providers.coolify?.status === "configured",
    detail: config.providers.coolify?.url,
    configureCommand: "hatchkit config add coolify",
  });
  providers.push({
    key: "hetzner",
    label: "Hetzner Cloud",
    configured: config.providers.hetzner?.status === "configured",
    configureCommand: "hatchkit config add hetzner",
  });
  providers.push({
    key: "cloudflare",
    label: "Cloudflare (operator token)",
    configured: config.providers.cloudflare?.status === "configured",
    detail: config.providers.cloudflare?.accountId,
    configureCommand: "hatchkit config add cloudflare",
  });
  providers.push({
    key: "dns",
    label: "DNS",
    configured: config.providers.dns?.status === "configured",
    detail: config.providers.dns?.provider,
    configureCommand: "hatchkit config add dns",
  });

  providers.push({
    key: "cloudflare-workers",
    label: "Cloudflare Workers",
    configured: config.providers.cloudflareWorkers?.status === "configured",
    detail: config.providers.cloudflareWorkers?.accountId,
    configureCommand: "hatchkit config add cloudflare-workers",
  });

  const s3Providers = Object.keys(config.providers.s3);
  providers.push({
    key: "backups",
    label: "Project backups (R2)",
    configured: config.providers.backups?.status === "configured",
    detail: config.providers.backups
      ? `scheduled backups; retention is set per host policy (default 30 verified generations); ${backupTargets(config.providers.backups)}; verify with hatchkit backup status`
      : undefined,
    configureCommand: "hatchkit backup configure --config <provider-config.json>",
  });
  providers.push({
    key: "s3",
    label: "S3",
    configured: s3Providers.length > 0,
    detail: s3Providers.length > 0 ? s3Providers.join(", ") : undefined,
    configureCommand: "hatchkit config add s3",
  });

  const gpuProviders = Object.keys(config.providers.gpu);
  providers.push({
    key: "gpu",
    label: "GPU",
    configured: gpuProviders.length > 0,
    detail: gpuProviders.length > 0 ? gpuProviders.join(", ") : undefined,
    configureCommand: "hatchkit config add modal",
  });

  providers.push({
    key: "glitchtip",
    label: "GlitchTip (errors)",
    configured: !!config.providers.glitchtip && config.providers.glitchtip.status === "configured",
    configureCommand: "hatchkit config add glitchtip",
  });
  providers.push({
    key: "plausible",
    label: "Plausible (analytics)",
    configured: !!config.providers.plausible && config.providers.plausible.status === "configured",
    detail: config.providers.plausible?.url,
    configureCommand: "hatchkit config add plausible",
  });
  providers.push({
    key: "listmonk",
    label: "Listmonk (newsletter)",
    configured: config.providers.listmonk?.status === "configured",
    detail: config.providers.listmonk?.url,
    configureCommand: "hatchkit config add listmonk",
  });
  providers.push({
    key: "search-console",
    label: "Google Search Console",
    configured: googleSearchConsoleConfigured,
    detail: googleSearchConsole
      ? [
          googleSearchConsole.oauthMode === "hatchkit-pkce" ? "Hatchkit OAuth" : "BYO OAuth",
          googleSearchConsole.scopes?.length ? `${googleSearchConsole.scopes.length} scopes` : null,
        ]
          .filter(Boolean)
          .join(", ")
      : undefined,
    configureCommand: "hatchkit config add search-console",
  });
  providers.push({
    key: "stripe",
    label: "Stripe (payments)",
    configured: !!config.providers.stripe && config.providers.stripe.status === "configured",
    detail: describeStripeMeta(config.providers.stripe),
    configureCommand: "hatchkit config add stripe",
  });

  const services = getMlServices();
  const mlServiceList = Object.entries(services).map(([name, entry]) => ({
    name,
    endpoint: entry.endpoint,
    platform: entry.platform,
  }));

  // Project-local deferrals. Silently empty outside a Hatchkit project
  // so `hatchkit status` from $HOME keeps reporting global state only.
  let project: StatusSnapshot["project"] = null;
  let deferredSteps: DeferredStepView[] = [];
  try {
    const manifest = readManifestWithMigrationInfo(projectDir)?.manifest;
    if (manifest) {
      const features = manifest.features ?? [];
      project = {
        name: manifest.name,
        dir: projectDir,
        features,
        addableFeatures: additionsForSurface(manifest.surfaces).filter(
          (f) => !features.includes(f),
        ),
        signing: manifest.signing !== undefined,
        ...(manifest.backups ? { backups: manifest.backups } : {}),
        deployment: describeDeployment(manifest, projectDir),
      };
      deferredSteps = readDeferredStepViews(projectDir);
    }
  } catch {
    // A malformed manifest is doctor's problem, not status'.
  }

  const nextStep = computeNextStep(providers, deferredSteps);
  const suggestions = computeSuggestions(providers, deferredSteps);
  if (project?.backups) {
    suggestions.push({
      command: "hatchkit backup plan --json",
      why: "Review the intended backup policy and register live data sources on the backup host.",
    });
  }

  return {
    version: getCliVersion(),
    configPath: getConfigPath(),
    providers,
    mlServiceCount: mlServiceList.length,
    mlServices: mlServiceList,
    nextStep,
    suggestions,
    project,
    deferredSteps,
  };
}

export interface CredentialProbes {
  /** The stored Listmonk credential, or null when its token is missing. */
  listmonk?: () => Promise<{ url: string; apiUser: string; apiToken: string } | null>;
}

/**
 * Authenticate the stored credentials that `collectStatus` only reads
 * from config. A provider whose API user was deleted still reads as
 * "configured" there; this marks it `verified: false` and puts the fix
 * first in `suggestions`.
 *
 * Covers Listmonk (`GET /api/profile`, which any API user may read about
 * itself). `hatchkit doctor` checks every provider; this is the cheap
 * subset `hatchkit status` runs.
 */
export async function verifyProviderCredentials(
  s: StatusSnapshot,
  probes: CredentialProbes = {},
): Promise<StatusSnapshot> {
  const row = s.providers.find((p) => p.key === "listmonk");
  if (!row?.configured) return s;
  const load = probes.listmonk ?? (async () => (await import("./config.js")).getListmonkConfig());
  let problem: string | undefined;
  try {
    const auth = await load();
    if (!auth) {
      problem = "API token missing from the keychain";
    } else {
      const { listmonkAuthHeader, normalizeListmonkUrl } = await import("./provision/listmonk.js");
      const res = await fetch(`${normalizeListmonkUrl(auth.url)}/api/profile`, {
        headers: { Authorization: listmonkAuthHeader(auth) },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401 || res.status === 403) {
        problem = `API user "${auth.apiUser}" rejected (HTTP ${res.status}): deleted, disabled, or token changed`;
      } else if (!res.ok) {
        row.verification = "unavailable";
        delete row.verified;
        row.problem = `GET /api/profile answered HTTP ${res.status}; credentials were not verified.`;
        return s;
      }
    }
  } catch (err) {
    row.verification = isKeychainUnavailable(err) ? "blocked" : "unavailable";
    delete row.verified;
    row.problem = isKeychainUnavailable(err)
      ? "Credential check blocked: keychain access is unavailable; credentials were not verified."
      : "Provider could not be reached; credentials were not verified.";
    return s;
  }
  row.verified = !problem;
  row.verification = problem ? "failed" : "ok";
  if (!problem) delete row.problem;
  if (problem) {
    row.problem = problem;
    s.suggestions.unshift({
      command: "hatchkit config add listmonk",
      why: `Listmonk credential is broken (${problem}); \`hatchkit doctor\` has the fix steps`,
    });
  }
  return s;
}

function computeNextStep(
  providers: ProviderSnapshot[],
  deferredSteps: readonly DeferredStepView[] = [],
): string {
  const required = ["github", "coolify", "hetzner", "dns"];
  const firstMissing = providers.find((p) => required.includes(p.key) && !p.configured);
  if (firstMissing) {
    return `Run \`${firstMissing.configureCommand}\` — ${firstMissing.label} is required for full scaffolds.`;
  }
  // Deferred steps outrank the generic "try create" nudge: the user is
  // already mid-project and asked to finish these later.
  const first = deferredSteps[0];
  if (first) {
    const n = deferredSteps.length;
    const head = `${n} step${n === 1 ? "" : "s"} deferred`;
    const runnable = deferredSteps.find((step) => step.command);
    return runnable
      ? `${head} — finish ${runnable === first ? "the first" : runnable.label} with \`${runnable.command}\`.`
      : `${head} — hatchkit has no follow-up command for ${n === 1 ? "it" : "them"}; \`hatchkit doctor\` in the project lists what was recorded.`;
  }
  return "You're set up. Try `hatchkit create` to scaffold a new project.";
}

function computeSuggestions(
  providers: ProviderSnapshot[],
  deferredSteps: readonly DeferredStepView[] = [],
): Array<{ command: string; why: string }> {
  const out: Array<{ command: string; why: string }> = [];
  const has = (k: string) => providers.find((p) => p.key === k)?.configured;

  // Deferred follow-ups first — they're the concrete unfinished work.
  for (const step of deferredSteps) {
    // Only commands hatchkit built: a suggestion is something an agent runs.
    if (step.command) {
      out.push({ command: step.command, why: `deferred: ${step.label} — ${step.reason}` });
    }
  }

  if (!has("github") || !has("coolify") || !has("hetzner") || !has("dns")) {
    out.push({
      command: "hatchkit setup",
      why: "first-time onboarding wires up GitHub + Coolify + Hetzner + DNS at once",
    });
  }
  if (has("coolify") && has("hetzner") && has("dns")) {
    out.push({ command: "hatchkit create", why: "scaffold and (optionally) deploy a new project" });
  }
  if (has("github") && !has("cloudflare-workers")) {
    out.push({
      command: "hatchkit config add cloudflare-workers",
      why: "needed for the `cloudflare` deployment mode (static sites, free unmetered asset requests)",
    });
  }
  out.push({
    command: "hatchkit doctor",
    why: "health-check every configured provider with contextual fix hints",
  });
  out.push({
    command: "hatchkit add <project>",
    why: "add per-project GlitchTip / Plausible / Listmonk + SES / Search Console services",
  });
  out.push({
    command: "hatchkit explain",
    why: "one-page mental model of how the pieces fit together",
  });
  return out;
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

/** One line: what serves the project and who releases it. */
function deploymentLine(d: ProjectDeployment): string {
  const hosts = d.hosts.join(", ");
  const release = d.clientRelease === "repo" ? ", released by the repo's CI" : "";
  if (d.workers) {
    const each = Object.entries(d.workers).map(([key, w]) =>
      w === null ? `${key} redirected` : `${key} → ${w}`,
    );
    return `no server, Workers on Workers routes (${each.join(", ")})${release}`;
  }
  if (d.clientHost === "cloudflare") {
    const api = d.mode === "coolify" ? "API on Coolify, " : "no server, ";
    return `${api}Worker ${d.worker} on Workers routes (${hosts})${release}`;
  }
  return `${d.mode} (${hosts})${release}`;
}

export function renderStatusHuman(s: StatusSnapshot): string {
  const lines: string[] = [];
  lines.push(chalk.bold("  Provider Status:"));
  lines.push("");
  for (const p of s.providers) {
    const broken = p.configured && p.verified === false;
    const unverified = p.verification === "blocked" || p.verification === "unavailable";
    const icon = unverified
      ? chalk.yellow("?")
      : broken
        ? chalk.red("✗")
        : p.configured
          ? chalk.green("✓")
          : chalk.dim("·");
    const detail = p.detail ? chalk.dim(` (${p.detail})`) : "";
    const hint = unverified
      ? chalk.yellow(`  — ${p.problem}`)
      : broken
        ? chalk.red(`  — ${p.problem}; run hatchkit doctor`)
        : p.configured
          ? ""
          : chalk.dim(`  — ${p.configureCommand ?? "not configured"}`);
    lines.push(`  ${icon} ${p.label.padEnd(24)}${detail}${hint}`);
  }
  lines.push("");
  lines.push(
    `  ML Services: ${
      s.mlServiceCount > 0 ? chalk.green(`${s.mlServiceCount} registered`) : chalk.dim("none")
    }`,
  );
  for (const m of s.mlServices) {
    lines.push(chalk.dim(`    ${m.name}: ${m.endpoint} (${m.platform})`));
  }
  // The project's feature set, alongside the provider rows. Without it
  // `hatchkit status` described the machine and said nothing about the
  // project standing in front of it.
  if (s.project) {
    lines.push(`  ${chalk.bold("Project")}: ${s.project.name}`);
    lines.push(
      `    Features: ${
        s.project.features.length > 0
          ? chalk.green(s.project.features.join(", "))
          : chalk.dim("none")
      }`,
    );
    if (s.project.addableFeatures.length > 0) {
      lines.push(
        chalk.dim(
          `    Can add:  ${s.project.addableFeatures.join(", ")}  (hatchkit update --dry-run)`,
        ),
      );
    }
    lines.push(
      `    Signing:  ${s.project.signing ? chalk.green("configured") : chalk.dim("not configured")}`,
    );
    lines.push(`    Deploy:   ${deploymentLine(s.project.deployment)}`);
    lines.push("");
  }
  if (s.deferredSteps.length > 0) {
    lines.push(
      `  ${chalk.bold(chalk.yellow(`Deferred steps: ${s.deferredSteps.length}`))}${
        s.project ? chalk.dim(`  (${s.project.name})`) : ""
      }`,
    );
    for (const step of s.deferredSteps) {
      lines.push(`    ${chalk.yellow("»")} ${step.label} ${chalk.dim(`— ${step.reason}`)}`);
      if (step.command) {
        lines.push(`      ${chalk.dim("→")} ${chalk.cyan(step.command)}`);
      } else {
        lines.push(`      ${chalk.dim(recordedTextLine(step) ?? "no follow-up command")}`);
      }
    }
    lines.push("");
  }
  lines.push(`  ${chalk.bold("Next:")} ${s.nextStep}`);
  lines.push(chalk.dim(`  Config: ${s.configPath}`));
  lines.push("");
  return lines.join("\n");
}

export function renderMenu(s: StatusSnapshot): string {
  const lines: string[] = [];
  const configured = s.providers.filter((p) => p.configured).length;
  const total = s.providers.length;
  lines.push(`  ${chalk.bold("Hatchkit")} — scaffold, deploy, and provision full-stack projects`);
  lines.push(
    `  ${chalk.dim(`${configured}/${total} providers configured`)}  ${chalk.dim("·")}  ${chalk.dim(
      s.version ? `v${s.version}` : "",
    )}`,
  );
  if (s.deferredSteps.length > 0) {
    lines.push(
      `  ${chalk.yellow(`${s.deferredSteps.length} step${s.deferredSteps.length === 1 ? "" : "s"} deferred`)}${
        s.project ? chalk.dim(` in ${s.project.name}`) : ""
      }`,
    );
  }
  lines.push("");
  lines.push(`  ${chalk.bold("Next:")} ${s.nextStep}`);
  lines.push("");
  lines.push(chalk.bold("  Suggested commands:"));
  for (const sug of s.suggestions) {
    lines.push(`    ${chalk.cyan(sug.command.padEnd(28))} ${chalk.dim(sug.why)}`);
  }
  lines.push("");
  lines.push(
    chalk.dim(
      "  Run `hatchkit help <command>` for detail, or `hatchkit explain` for the mental model.",
    ),
  );
  lines.push("");
  return lines.join("\n");
}
