#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { confirm } from "@inquirer/prompts";
import chalk from "chalk";
import { ALERTS_USAGE, runAlertsCommand } from "./alerts/command.js";
import { AUDIT_USAGE, runAuditCommand } from "./audit/command.js";
import { AUTH_USAGE } from "./auth-providers/usage.js";
import { BACKUP_USAGE, runBackupCommand } from "./backups/command.js";
import {
  clearProviderPause,
  ensureCoolify,
  ensureDns,
  ensureGitHub,
  ensureHetzner,
  ensureS3,
  getConfig,
  getConfigPath,
  getCoolifyConfig,
  getGhcrConfig,
  getMlServices,
  getProviderPauses,
  isFirstRun,
  isPausableProvider,
  PAUSABLE_PROVIDERS,
  reconfigureProvider,
  resetConfig,
  runOnboarding,
  setProviderPause,
} from "./config.js";
import { runCoolifySetup } from "./deploy/coolify.js";
import { setupGitHub } from "./deploy/github.js";
import { deployMlServices } from "./deploy/gpu.js";
import {
  pushProjectKeyToCoolify,
  pushProjectKeyToGh,
  rotateProjectKey,
  setProjectKey,
  showProjectKey,
} from "./deploy/keys.js";
import { handleCreateFailure, runRollback } from "./deploy/rollback.js";
import { requireCloudflareZoneForTerraform, runTerraform } from "./deploy/terraform.js";
import { printReleaseUsage } from "./features/release/command.js";
import { type HelpTopic, helpTopicForCommand, isHelpRequest } from "./help-routing.js";
import { HOST_USAGE, runHostCommand } from "./host/integrity.js";
import { runUpdatesCommand, UPDATES_USAGE } from "./host/updates.js";
import { INFRA_USAGE, runInfraCommand } from "./infra/command.js";
import { MAC_RUNNER_USAGE, runMacRunnerCommand } from "./mac-runner/command.js";
import { MAP_USAGE } from "./map/usage.js";
import {
  collectProjectConfig,
  describeDeployNow,
  docsSitePromptApplies,
  docsSiteUrl,
  type Feature,
  type GpuPlatform,
  type ProjectConfig,
  summarizeEmailForwarding,
  summarizeEmailIntent,
} from "./prompts.js";
import {
  type DeferredStep,
  deferralForStep,
  labelForService,
  persistDeferredSteps,
  renderDeferralSummary,
  STANDALONE_STEP_KEYS,
} from "./provision/deferrals.js";
import {
  type ProvisionedEvent,
  type ProvisionService,
  runProvision,
  runUnprovision,
  type SurfaceMode,
} from "./provision/index.js";
import { STRIPE_USAGE } from "./provision/stripe-usage.js";
import { scaffoldApp } from "./scaffold/app.js";
import { scaffoldInfra } from "./scaffold/infra.js";
import { MANIFEST_FILENAME, type ProjectManifest, readManifest } from "./scaffold/manifest.js";
import { mlEnvVarName, printMlSummary, resolveMlServices } from "./scaffold/ml-client.js";
import { runUpdate, SUPPORTED_ADDITIONS } from "./scaffold/update.js";
import { prepareInfrastructureRoot, resolveAssetRoot } from "./utils/asset-root.js";
import {
  installCancelHandler,
  isCancelInProgress,
  uninstallCancelHandler,
} from "./utils/cancel-handler.js";
import { parseGithubVisibility, signingProjectArgument } from "./utils/command-input.js";
import { exec, execOk } from "./utils/exec.js";
import {
  KNOWN_ANALYTICS_PROVIDERS,
  KNOWN_DB_ENGINES,
  KNOWN_DB_PROVIDERS,
  KNOWN_DEPLOY_TARGETS,
  KNOWN_DEPLOYMENT_MODES,
  KNOWN_EMAIL_INTENTS,
  KNOWN_FEATURES,
  KNOWN_GITHUB_VISIBILITIES,
  KNOWN_GPU_PLATFORMS,
  KNOWN_ML_SERVICES,
  KNOWN_PROVISION_SERVICES,
  KNOWN_S3_PROVIDERS,
  KNOWN_SERVER_LOCATIONS,
  KNOWN_SERVER_SIZES,
  KNOWN_SURFACES,
  parseCreateFlags,
} from "./utils/flags.js";
import { configureHttpTimeouts } from "./utils/http-timeouts.js";
import { RunLedger } from "./utils/run-ledger.js";
import { SECRET_KEYS } from "./utils/secrets.js";
import { getCliVersion } from "./utils/version.js";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

configureHttpTimeouts();

const args = process.argv.slice(2);
const command = args[0];

// Source commands use the checkout. Compiled commands use the template bundle shipped in the npm package.
// STARTER_ROOT is resolved inside scaffold/app.ts (not here) — it's
// only needed from that module.
const MONOREPO_ROOT = resolveAssetRoot();
const INFRA_ROOT = join(MONOREPO_ROOT, "infra");
const SERVICES_ROOT = join(MONOREPO_ROOT, "services");
function runtimeAssetRoot(): string {
  if (args.includes("--dry-run") || args.includes("--recipe")) return MONOREPO_ROOT;
  return prepareInfrastructureRoot(join(dirname(getConfigPath()), "templates", getCliVersion()));
}

async function main(): Promise<void> {
  // --version / -v short-circuit before the banner and any config work.
  if (command === "--version" || command === "-v") {
    console.log(getCliVersion());
    return;
  }

  const isJson = args.includes("--json");

  // Suppress the banner for machine-readable output so stdout is pure JSON.
  if (!isJson) {
    console.log(chalk.bold(`\n  hatchkit v${getCliVersion()}\n`));
  }

  // Global --help / help subcommand (with optional topic).
  //
  // A named topic goes through printCommandHelp when it isn't in the
  // HelpTopic table: `provision`, `signing`, `i18n` and `ses` are absent
  // from that table on purpose (they own their own usage blocks), so
  // handing their name straight to printHelp answered with the ROOT help
  // — `hatchkit help signing` documented every other command instead.
  // An unrecognised word still lands on the root help, which is what a
  // typo deserves.
  if (command === "--help" || command === "-h" || command === "help") {
    const topic = command === "help" ? args[1] : undefined;
    if (topic !== undefined && helpTopicForCommand(topic) === undefined) {
      printCommandHelp(topic);
      return;
    }
    printHelp(topic as HelpTopic | undefined);
    return;
  }

  // Any other `--help` / `-h`, at any position. Checked here, once,
  // ahead of the dispatch — never per case. The per-case checks each
  // only saw their own bare form, so every subcommand fell through to
  // the real work: `hatchkit provision s3 --help` created an R2 bucket,
  // a custom domain and an account API token before printing nothing.
  // See ./help-routing.ts.
  if (isHelpRequest(args)) {
    printCommandHelp(command);
    return;
  }

  switch (command) {
    case "backup":
      await runBackupCommand(args.slice(1));
      break;
    case "host":
      if (args[1] === "updates") await runUpdatesCommand(args.slice(2));
      else await runHostCommand(args.slice(1));
      break;
    case "audit":
      await runAuditCommand(args.slice(1));
      break;
    case "alerts":
      await runAlertsCommand(args.slice(1));
      break;
    case "map": {
      const { runMapCommand } = await import("./map/command.js");
      await runMapCommand(args.slice(1));
      break;
    }
    case "auth": {
      const { runAuthCommand } = await import("./auth-providers/command.js");
      const result = await runAuthCommand(args.slice(1));
      if (result.exitCode !== 0) process.exit(result.exitCode);
      break;
    }
    case "mac-runner":
      await runMacRunnerCommand(args.slice(1));
      break;
    case "infra":
      await runInfraCommand(args.slice(1), { infraRoot: join(runtimeAssetRoot(), "infra") });
      break;
    case "init":
    case "setup":
      await runOnboarding();
      break;
    case "config":
      await handleConfig();
      break;
    case "status": {
      const { collectStatus, renderStatusHuman, verifyProviderCredentials } = await import(
        "./status.js"
      );
      // `--offline` skips the live credential check (one request with a
      // 10 s timeout) and reports stored config only.
      const s = args.includes("--offline")
        ? collectStatus()
        : await verifyProviderCredentials(collectStatus());
      if (isJson) {
        console.log(JSON.stringify(s, null, 2));
      } else {
        console.log(renderStatusHuman(s));
      }
      break;
    }
    case "explain": {
      const { renderExplain } = await import("./explain.js");
      console.log(renderExplain({ json: isJson }));
      break;
    }
    case "completion": {
      const { renderCompletion } = await import("./completion.js");
      const shell = (args[1] ?? "").toLowerCase();
      if (shell !== "zsh" && shell !== "bash" && shell !== "fish") {
        console.log("Usage: hatchkit completion <zsh|bash|fish>");
        process.exit(1);
      }
      console.log(renderCompletion(shell));
      break;
    }
    case "create":
      await handleCreate();
      break;
    case undefined:
      await handleNoArgs();
      break;
    case "update":
      await handleUpdate();
      break;
    case "server":
      await handleServer();
      break;
    case "keys":
      await handleKeys();
      break;
    case "secrets":
      await handleSecrets();
      break;
    case "add":
      await handleAdd();
      break;
    case "remove":
      await handleRemove();
      break;
    case "adopt": {
      const { runAdopt } = await import("./adopt.js");
      await runAdopt(resolve("."), {
        resume: args.includes("--resume"),
        regeneratePipeline: args.includes("--regenerate-pipeline"),
        githubVisibility: parseGithubVisibility(flagValue("--github-visibility")),
      });
      break;
    }
    case "destroy":
      await handleDestroy();
      break;
    case "rename-domain": {
      const { runRenameDomainCli } = await import("./deploy/rename-domain.js");
      await runRenameDomainCli(args.slice(1), runtimeAssetRoot());
      break;
    }
    case "migrate-domain": {
      const { runMigrateDomainCli } = await import("./migrate/index.js");
      await runMigrateDomainCli(args.slice(1), runtimeAssetRoot());
      break;
    }
    case "migrate-runtime": {
      const { runMigrateRuntimeCli } = await import("./deploy/migrate-runtime.js");
      await runMigrateRuntimeCli(args.slice(1));
      break;
    }
    case "migrate-client": {
      const { runMigrateClientCli } = await import("./deploy/migrate-client.js");
      await runMigrateClientCli(args.slice(1));
      break;
    }
    case "set-description": {
      const { runSetDescriptionCli } = await import("./deploy/set-description.js");
      await runSetDescriptionCli(args.slice(1));
      break;
    }
    case "rename-project": {
      const { runRenameProjectCli } = await import("./deploy/rename-project.js");
      await runRenameProjectCli(args.slice(1), runtimeAssetRoot());
      break;
    }
    case "sync": {
      const { runSyncCli } = await import("./deploy/sync.js");
      await runSyncCli(args.slice(1));
      break;
    }
    case "regen-infra": {
      const { runRegenInfraCli } = await import("./deploy/regen-infra.js");
      await runRegenInfraCli(args.slice(1), runtimeAssetRoot());
      break;
    }
    case "signing": {
      const sub = args[1];
      if (sub === "help") {
        printSigningUsage();
        break;
      }
      if (sub === "org-init") {
        const { runSigningOrgInit } = await import("./features/signing/index.js");
        const only = (flagValue("--only") ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s === "apple" || s === "google" || s === "azure") as Array<
          "apple" | "google" | "azure"
        >;
        await runSigningOrgInit(only.length > 0 ? { only } : {});
        break;
      }
      if (sub === "apply" || sub === undefined) {
        const { runSigningSetup } = await import("./features/signing/index.js");
        const projectDir = resolve(signingProjectArgument(args.slice(2)));
        const noSigning = args.includes("--no-signing");
        const dryRun = args.includes("--dry-run");
        const platformsFlag = flagValue("--platforms");
        const platforms = platformsFlag
          ? (platformsFlag
              .split(",")
              .map((p) => p.trim())
              .filter((p) => p === "windows" || p === "ios" || p === "android") as Array<
              "windows" | "ios" | "android"
            >)
          : undefined;
        const projectName = basename(projectDir);
        const audit = await runSigningSetup({
          mode: "add",
          projectDir,
          projectName,
          platforms,
          skip: noSigning,
          dryRun,
          bundleId: flagValue("--bundle-id"),
          appName: flagValue("--app-name"),
          ghRepoSlug: flagValue("--repo"),
        });
        if (!audit.ok) process.exitCode = 1;
        break;
      }
      printSigningUsage();
      break;
    }
    case "doctor": {
      const { runDoctor } = await import("./doctor.js");
      await runDoctor({
        json: isJson,
        fix: args.includes("--fix"),
        yes: args.includes("--yes") || args.includes("-y"),
      });
      break;
    }
    case "overview": {
      const { runOverview } = await import("./overview.js");
      await runOverview({ json: isJson, all: args.includes("--all") });
      break;
    }
    case "inventory": {
      const { runInventory } = await import("./inventory.js");
      const nameFlag = flagValue("--name");
      const domainFlag = flagValue("--domain");
      const repoFlag = flagValue("--repo");
      const inputOverride: { name?: string; domain?: string; repo?: string } = {};
      if (nameFlag) inputOverride.name = nameFlag;
      if (domainFlag) inputOverride.domain = domainFlag;
      if (repoFlag) inputOverride.repo = repoFlag;
      await runInventory(resolve("."), {
        json: isJson,
        yes: args.includes("--yes") || args.includes("-y"),
        save: args.includes("--save"),
        noSave: args.includes("--no-save"),
        input: Object.keys(inputOverride).length > 0 ? inputOverride : undefined,
      });
      break;
    }
    case "provision": {
      const sub = args[1];
      if (sub === "s3" && args[2] === "cache-rule") {
        await handleProvisionS3CacheRule();
        break;
      }
      if (sub === "s3") {
        await handleProvisionS3();
        break;
      }
      printProvisionUsage();
      process.exit(1);
      break;
    }
    case "assets": {
      const { handleAssets } = await import("./assets/index.js");
      const code = await handleAssets(args.slice(1));
      if (code !== 0) process.exit(code);
      break;
    }
    case "dns": {
      await handleDns();
      break;
    }
    case "release": {
      const { handleReleaseCommand } = await import("./features/release/command.js");
      const code = await handleReleaseCommand(args.slice(1));
      if (code !== 0) process.exit(code);
      break;
    }
    case "plausible": {
      await handlePlausible();
      break;
    }
    case "email": {
      const { handleEmailCommand } = await import("./email/index.js");
      await handleEmailCommand(args.slice(1));
      break;
    }
    case "ses": {
      await handleSesCommand(args.slice(1));
      break;
    }
    case "listmonk": {
      await handleListmonkCommand(args.slice(1));
      break;
    }
    case "stripe": {
      const { runStripeCli } = await import("./provision/stripe-sync-cli.js");
      try {
        await runStripeCli(args.slice(1));
      } catch (err) {
        console.log(chalk.red(`\n  ${(err as Error).message.split("\n").join("\n  ")}\n`));
        process.exitCode = 1;
      }
      break;
    }
    case "gh-pages":
    case "pages": {
      if (command === "pages") {
        console.log(
          chalk.yellow("  Note: `hatchkit pages` has been renamed to `hatchkit gh-pages`."),
        );
      }
      if (args.includes("--undo")) {
        const { runPagesUndo } = await import("./deploy/pages.js");
        await runPagesUndo(resolve("."), {
          dryRun: args.includes("--dry-run"),
          yes: args.includes("--yes") || args.includes("-y"),
        });
        break;
      }
      const { runPagesSetup } = await import("./deploy/pages.js");
      await runPagesSetup(resolve("."));
      break;
    }
    case "cloudflare": {
      if (args.includes("--help")) return printHelp("cloudflare");
      if (args[1] === "https") {
        const action = args[2];
        if (action !== "add" && action !== "remove") {
          throw new Error("Usage: hatchkit cloudflare https add|remove <host…> [--dry-run]");
        }
        const rest = args.slice(3);
        const unknown = rest.filter((a) => a.startsWith("--") && a !== "--dry-run");
        if (unknown.length) throw new Error(`Unknown option ${unknown[0]}`);
        const { runCloudflareHttps } = await import("./deploy/cloudflare.js");
        const ok = await runCloudflareHttps(
          action,
          rest.filter((a) => !a.startsWith("--")),
          { dryRun: rest.includes("--dry-run") },
        );
        if (!ok) process.exitCode = 1;
        break;
      }
      if (args[1] === "routes") {
        const rest = args.slice(2);
        const unknown = rest.filter((a) => a !== "--dry-run" && a !== "--remove");
        if (unknown.length) throw new Error(`Unknown option ${unknown[0]}`);
        const { runCloudflareRoutes } = await import("./deploy/cloudflare.js");
        const ok = await runCloudflareRoutes(resolve("."), {
          remove: rest.includes("--remove"),
          dryRun: rest.includes("--dry-run"),
        });
        if (!ok) process.exitCode = 1;
        break;
      }
      if (args[1] === "redirect") {
        const action = args[2];
        const rest = args.slice(3);
        const statusAt = rest.indexOf("--status");
        const status = statusAt >= 0 ? Number(rest[statusAt + 1]) : 301;
        const positional = rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--status");
        if (
          (action !== "add" && action !== "remove") ||
          !positional[0] ||
          ![301, 302, 307, 308].includes(status)
        ) {
          throw new Error(
            "Usage: hatchkit cloudflare redirect add <host> <https-origin|https-page> [--status 301|308] [--dry-run] | remove <host> [--dry-run]",
          );
        }
        const { runCloudflareRedirect } = await import("./deploy/cloudflare.js");
        const ok = await runCloudflareRedirect(action, positional[0], positional[1], {
          status: status as 301 | 302 | 307 | 308,
          dryRun: rest.includes("--dry-run"),
        });
        if (!ok) process.exitCode = 1;
        break;
      }
      if (args[1] === "token") {
        const { parseCloudflareTokenArgs, runCloudflareToken } = await import(
          "./deploy/cloudflare.js"
        );
        const ok = await runCloudflareToken(resolve("."), parseCloudflareTokenArgs(args.slice(2)));
        if (!ok) process.exitCode = 1;
        break;
      }
      if (args.includes("--undo")) {
        const { runCloudflareUndo } = await import("./deploy/cloudflare.js");
        await runCloudflareUndo(resolve("."), {
          dryRun: args.includes("--dry-run"),
          yes: args.includes("--yes") || args.includes("-y"),
        });
        break;
      }
      const { runCloudflareSetup } = await import("./deploy/cloudflare.js");
      await runCloudflareSetup(resolve("."));
      break;
    }
    default:
      printHelp();
  }
}

/** No-args: show the status-aware menu. If stdin is a TTY, also offer
 *  to kick off the most likely next step (setup or create). Agents
 *  running non-interactively just get the menu + exit 0. */
async function handleNoArgs(): Promise<void> {
  const { collectStatus, renderMenu } = await import("./status.js");
  const s = collectStatus();
  console.log(renderMenu(s));

  if (!process.stdin.isTTY) return;

  const hasCore =
    s.providers.find((p) => p.key === "coolify")?.configured &&
    s.providers.find((p) => p.key === "hetzner")?.configured &&
    s.providers.find((p) => p.key === "dns")?.configured &&
    s.providers.find((p) => p.key === "github")?.configured;

  if (!hasCore) {
    const ok = await confirm({ message: "Run `hatchkit setup` now?", default: true });
    if (ok) await runOnboarding();
    return;
  }
  const ok = await confirm({
    message: "Scaffold a new project now (`hatchkit create`)?",
    default: true,
  });
  if (ok) await handleCreate();
}

async function handleKeys(): Promise<void> {
  const sub = args[1];
  const projectName = args[2];
  if (!sub || !projectName) {
    console.log("Usage: hatchkit keys <show|check|set|rotate|push> <project-name> [flags]");
    process.exit(1);
  }
  const isJson = args.includes("--json");
  const dryRun = args.includes("--dry-run");
  const keyFlag = flagValue("--key");
  // The legacy `keys push` had no `--target` and always meant Coolify
  // — keep that for back-compat. Anything explicit (`--target=gh|both`)
  // overrides the default.
  const target = (flagValue("--target") ?? "coolify") as "coolify" | "gh" | "both";
  if (!["coolify", "gh", "both"].includes(target)) {
    console.log(`Invalid --target=${target}. Valid: coolify, gh, both`);
    process.exit(1);
  }
  const pushCoolify = args.includes("--push-coolify");
  const pushGh = flagValue("--push-gh");
  const repoArg = flagValue("--repo");

  switch (sub) {
    case "show":
      await showProjectKey(projectName, { json: isJson });
      break;
    case "check": {
      // Where the key is and whether it fits, never the key. This is the
      // command the MCP server runs.
      const { checkProjectKey } = await import("./deploy/keys.js");
      const result = await checkProjectKey(projectName, { projectDir: flagValue("--dir") });
      if (isJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      const yn = (v: boolean | null) =>
        v === null ? chalk.dim("not checked") : v ? chalk.green("yes") : chalk.red("no");
      console.log(`  Store:                  ${result.store} (${result.location})`);
      console.log(
        `  Stored:                 ${yn(result.found)}${result.storeError ? chalk.dim(`  ${result.storeError}`) : ""}`,
      );
      console.log(
        `  .env.production:        ${result.envProduction.path ?? chalk.dim("not found")}`,
      );
      console.log(`  Fits its public key:    ${yn(result.storedKeyMatchesPublicKey)}`);
      console.log(
        `  .env.keys:              ${result.envKeys.path ?? chalk.dim("not found")}${result.envKeys.entries > 1 ? chalk.yellow(`  (${result.envKeys.entries} keys on the line)`) : ""}`,
      );
      console.log(`  .env.keys fits:         ${yn(result.envKeys.matchesPublicKey)}`);
      console.log(`  .env.keys = stored key: ${yn(result.envKeys.matchesStoredKey)}`);
      break;
    }
    case "set": {
      // `--stdin` is explicit. We avoid auto-detecting via
      // `!process.stdin.isTTY` because npm/pnpm wrappers (and CI
      // runners) replace stdin even when the user didn't pipe
      // anything — that would falsely trigger a "stdin is empty" error
      // and skip the autoread-from-`.env.keys` default.
      const fromStdin = args.includes("--stdin");
      const result = await setProjectKey(projectName, {
        key: keyFlag,
        fromStdin,
        dryRun,
      });
      if (isJson) {
        process.stdout.write(`${JSON.stringify({ project: projectName, ...result })}\n`);
        return;
      }
      const verb = result.written ? "Updated" : result.changed ? "Would update" : "No change —";
      const sourceLabel =
        result.source === "flag"
          ? "--key flag"
          : result.source === "stdin"
            ? "stdin"
            : `${result.envKeysPath}`;
      console.log(chalk.green(`  ${verb} keychain entry ${chalk.cyan(result.account)}`));
      console.log(chalk.dim(`  source: ${sourceLabel}`));
      if (!result.changed) {
        console.log(chalk.dim("  (keychain already held this value)"));
      }
      break;
    }
    case "rotate": {
      // Default is propagate-everywhere — the prior bug pattern (rotate
      // locally, forget Coolify + GHA, runtime decrypt fails silently)
      // is too easy to hit if push is opt-in. `--no-push` exists for
      // the rare "I want to rotate but not propagate yet" case.
      // Legacy `--push-coolify` is accepted as a no-op (still default).
      const noPush = args.includes("--no-push");
      const result = await rotateProjectKey(projectName, {
        noPush,
        ghRepo: pushGh,
        dryRun,
      });
      if (isJson) {
        process.stdout.write(`${JSON.stringify({ project: projectName, ...result })}\n`);
        return;
      }
      if (dryRun) {
        console.log(chalk.yellow("  --dry-run — nothing was rotated."));
      } else {
        console.log(chalk.green(`  Rotated dotenvx keypair for ${result.envProductionPath}`));
        if (result.prunedStaleKeys > 0) {
          console.log(
            chalk.dim(
              `  Pruned ${result.prunedStaleKeys} stale key${result.prunedStaleKeys === 1 ? "" : "s"} from .env.keys`,
            ),
          );
        }
        console.log(chalk.green(`  Updated keychain entry ${chalk.cyan(result.set.account)}`));
      }
      if (result.pushedCoolify) {
        console.log(chalk.green(`  Pushed to Coolify (${result.pushedCoolify.uuid})`));
      } else if (result.skippedCoolify) {
        console.log(chalk.dim(`  Coolify push skipped (${result.skippedCoolify})`));
      }
      if (result.pushedGh) {
        console.log(chalk.green(`  Pushed to GitHub repo ${result.pushedGh.repo}`));
      } else if (result.skippedGh) {
        console.log(chalk.dim(`  GitHub push skipped (${result.skippedGh})`));
      }
      // Silence the `pushCoolify` / `pushGh` reads so unused-var lint
      // stays quiet — they're parsed for back-compat but no longer act.
      void pushCoolify;
      break;
    }
    case "push": {
      if (dryRun) {
        const plan = {
          project: projectName,
          dryRun: true,
          target,
          repo: repoArg ?? null,
          actions: [
            ...(target === "coolify" || target === "both"
              ? ["Set DOTENV_PRIVATE_KEY_PRODUCTION on the matching Coolify app"]
              : []),
            ...(target === "gh" || target === "both"
              ? ["Set DOTENV_PRIVATE_KEY_PRODUCTION as a GitHub Actions secret"]
              : []),
          ],
        };
        console.log(
          isJson
            ? JSON.stringify(plan)
            : `Dry run: ${plan.actions.join("; ")}. No credentials read or changes made.`,
        );
        break;
      }
      const repo = repoArg ?? (target === "coolify" ? undefined : await detectRepoSlug());
      if ((target === "gh" || target === "both") && !repo) {
        throw new Error("Couldn't infer GitHub repo for --target=gh. Pass --repo <owner/repo>.");
      }
      if (target === "coolify" || target === "both") {
        await pushProjectKeyToCoolify(projectName);
      }
      if (target === "gh" || target === "both") {
        await pushProjectKeyToGh(projectName, repo!);
      }
      break;
    }
    default:
      console.log(`Unknown keys subcommand: ${sub}`);
      console.log("Valid: show, set, rotate, push");
      process.exit(1);
  }
}

/** `hatchkit secrets <sub> <project>` dispatch. Only `rotate` is wired
 *  today — the orchestrators at `./secrets/orchestrator.ts` (one
 *  project) and `./secrets/global/orchestrator.ts` (`--global`, shared
 *  credentials) own every upstream call, env-file write, deploy-target
 *  push, keychain rollback bookkeeping, and audit emission. This handler
 *  is intentionally thin: parse flags, run an orchestrator, exit.
 *  Modeled after `handleKeys`. */
async function handleSecrets(): Promise<void> {
  const sub = args[1];
  const usage =
    "Usage: hatchkit secrets rotate <project-name> [flags]\n       hatchkit secrets rotate --global <ses|listmonk> [flags]\n       hatchkit secrets isolate <project> | --all [--app <uuid>[:client|:server]] [--dry-run] [--rotate] [--json]";
  if (!sub) {
    console.log(usage);
    process.exit(1);
  }

  switch (sub) {
    case "isolate": {
      // Take hatchkit's Coolify token out of the project: per-app deploy
      // hooks, promote-in-GHCR workflows, token secrets deleted. See
      // secrets/isolate.ts.
      const { runSecretsIsolate } = await import("./secrets/isolate.js");
      const code = await runSecretsIsolate(args.slice(1));
      if (code !== 0) process.exit(code);
      break;
    }
    case "rotate": {
      const isJson = args.includes("--json");
      const dryRun = args.includes("--dry-run");
      const keysRotated = args.includes("--keys-rotated");

      if (args.includes("--global") || args.some((a) => a.startsWith("--global="))) {
        await handleGlobalSecretsRotate({ isJson, dryRun, keysRotated, usage });
        break;
      }

      const projectName = args[2];
      if (!projectName || projectName.startsWith("--")) {
        console.log(usage);
        process.exit(1);
      }

      // `--env` is reserved for future scoping; only `production` is
      // supported today (Coolify + gh secrets are production-only).
      const envFlag = (flagValue("--env") ?? "production").toLowerCase();
      if (envFlag !== "production") {
        console.log(`Invalid --env=${envFlag}. Only 'production' is supported today.`);
        process.exit(1);
      }

      // Lazy-import so the registry side-effects (adapter registration
      // via the barrel) only run when the user actually invokes this
      // path. Matches the lazy-import convention used elsewhere in
      // this router (doctor, inventory, overview, dns, email, ...).
      const { runSecretsRotate } = await import("./secrets/orchestrator.js");
      const { all: listAdapters } = await import("./secrets/registry.js");

      // `--providers` is a comma list of adapter names, or 'all'.
      // Validated against the live registry so a typo errors cleanly
      // rather than silently rotating zero adapters.
      const providersFlag = flagValue("--providers");
      let only: string[] | undefined;
      if (providersFlag && providersFlag.toLowerCase() !== "all") {
        const requested = providersFlag
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const known = new Set(listAdapters().map((a) => a.name));
        const unknown = requested.filter((n) => !known.has(n));
        if (unknown.length > 0) {
          console.log(
            `Unknown --providers entries: ${unknown.join(", ")}. ` +
              `Known: ${[...known].join(", ") || "(none registered)"}.`,
          );
          process.exit(1);
        }
        only = requested;
      }

      // `--push-targets` is a comma list of coolify|gh|github, or 'both'.
      // 'github' is accepted as a friendly alias for the canonical 'gh'.
      const pushTargetsFlag = flagValue("--push-targets");
      let pushTargets: ("coolify" | "gh")[] | undefined;
      let noPush = false;
      if (pushTargetsFlag) {
        const raw = pushTargetsFlag.toLowerCase();
        if (raw === "both") {
          pushTargets = ["coolify", "gh"];
        } else if (raw === "none") {
          noPush = true;
        } else {
          const requested = raw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          const normalized = requested.map((t) => (t === "github" ? "gh" : t));
          const valid = new Set(["coolify", "gh"]);
          const invalid = normalized.filter((t) => !valid.has(t));
          if (invalid.length > 0) {
            console.log(
              `Invalid --push-targets entries: ${invalid.join(", ")}. ` +
                "Valid: coolify, gh, github, both, none.",
            );
            process.exit(1);
          }
          pushTargets = normalized as ("coolify" | "gh")[];
        }
      }

      // `--revoke-old=after-verify|never|immediate`. Default
      // `after-verify` matches the orchestrator's default and the
      // safety-guards section of the design.
      const revokeFlag = (flagValue("--revoke-old") ?? "after-verify").toLowerCase();
      const validRevoke = new Set(["after-verify", "never", "immediate"]);
      if (!validRevoke.has(revokeFlag)) {
        console.log(`Invalid --revoke-old=${revokeFlag}. Valid: after-verify, never, immediate.`);
        process.exit(1);
      }
      const revokePolicy = revokeFlag as "after-verify" | "never" | "immediate";

      const ghRepo = flagValue("--push-gh") ?? flagValue("--repo");

      try {
        await runSecretsRotate({
          projectName,
          projectDir: resolve("."),
          dryRun,
          noPush,
          pushTargets,
          revokePolicy,
          only,
          json: isJson,
          ghRepo,
          keysRotated,
        });
      } catch (err) {
        // Orchestrator throws on captureOld/createNew failures (rollback
        // blob preserved) and on the pre-flight guards
        // (assertManifest, assertEnvKeysNotTracked). Surface the
        // already-redacted message and exit non-zero so CI catches it.
        const message = err instanceof Error ? err.message : String(err);
        if (isJson) {
          process.stdout.write(`${JSON.stringify({ project: projectName, error: message })}\n`);
        } else {
          console.error(chalk.red(`  ${message}`));
        }
        process.exit(1);
      }
      break;
    }
    default:
      console.log(`Unknown secrets subcommand: ${sub}`);
      console.log("Valid: rotate");
      process.exit(1);
  }
}

/** `hatchkit secrets rotate --global <ses|listmonk>`: one shared
 *  credential, fanned out to every project and Coolify app holding it. */
async function handleGlobalSecretsRotate(flags: {
  isJson: boolean;
  dryRun: boolean;
  keysRotated: boolean;
  usage: string;
}): Promise<void> {
  const name = (flagValue("--global") ?? "").toLowerCase();
  if (name !== "ses" && name !== "listmonk") {
    console.log(`--global needs a credential name: ses or listmonk.\n${flags.usage}`);
    process.exit(1);
  }
  if (args[2] && !args[2].startsWith("--")) {
    console.log(
      `--global rotates a shared credential across projects; drop the project name (${args[2]}).`,
    );
    process.exit(1);
  }

  const revokeFlag = (flagValue("--revoke-old") ?? "after-verify").toLowerCase();
  if (!["after-verify", "never", "immediate"].includes(revokeFlag)) {
    console.log(`Invalid --revoke-old=${revokeFlag}. Valid: after-verify, never, immediate.`);
    process.exit(1);
  }

  let pushTargets: ("coolify" | "gh")[] = ["coolify", "gh"];
  const pushFlag = flagValue("--push-targets")?.toLowerCase();
  if (pushFlag && pushFlag !== "both") {
    const requested =
      pushFlag === "none"
        ? []
        : pushFlag
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
            .map((t) => (t === "github" ? "gh" : t));
    const invalid = requested.filter((t) => t !== "coolify" && t !== "gh");
    if (invalid.length > 0) {
      console.log(
        `Invalid --push-targets entries: ${invalid.join(", ")}. Valid: coolify, gh, github, both, none.`,
      );
      process.exit(1);
    }
    pushTargets = requested as ("coolify" | "gh")[];
  }

  const list = (flag: string): string[] | undefined =>
    flagValue(flag)
      ?.split(",")
      .map((v) => v.trim())
      .filter(Boolean);
  const projectRoots = list("--projects-root")?.map((p) =>
    resolve(p.replace(/^~(?=$|\/)/, homedir())),
  );

  const { runGlobalRotate } = await import("./secrets/global/orchestrator.js");
  try {
    const audit = await runGlobalRotate({
      credential: name,
      dryRun: flags.dryRun,
      json: flags.isJson,
      revokePolicy: revokeFlag as "after-verify" | "never" | "immediate",
      projectRoots,
      exclude: list("--exclude"),
      pushTargets,
      keysRotated: flags.keysRotated,
      resume: args.includes("--resume"),
      yes: args.includes("--yes") || args.includes("-y"),
    });
    if (!["done", "planned", "cancelled"].includes(audit.outcome)) process.exit(1);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (flags.isJson) {
      process.stdout.write(`${JSON.stringify({ credential: name, error: message })}\n`);
    } else {
      console.error(chalk.red(`  ${message}`));
    }
    process.exit(1);
  }
}

/** `--flag=value` or `--flag value` lookup. Returns undefined when
 *  absent. The first form is preferred in user-facing examples (no
 *  ambiguity with positional args), but both forms parse cleanly. */
function flagValue(name: string): string | undefined {
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return undefined;
}

function provisionSurfaceModeFromManifest(manifest: ProjectManifest | null): SurfaceMode {
  if (manifest?.surfaces === "backend") return "backend";
  if (manifest?.surfaces === "static") return "static";
  if (manifest?.surfaces === "split") return "split";
  return "fullstack";
}

/** Resolve the GitHub `owner/repo` slug from the cwd's git origin.
 *  Returns undefined when no remote is set or it's not a GitHub URL. */
async function detectRepoSlug(): Promise<string | undefined> {
  const { repoSlugFromRemote } = await import("./deploy/gh-actions-secrets.js");
  const res = await exec("git", ["remote", "get-url", "origin"], { silent: true });
  if (res.exitCode !== 0) return undefined;
  return repoSlugFromRemote(res.stdout.trim());
}

/** Walk up from `serverEnvDir` looking for the closest `.hatchkit.json`,
 *  capped at 4 levels so we never escape a project tree. Used by the
 *  non-interactive `hatchkit add` path to find the manifest without
 *  forcing the user to pass `--project-dir` explicitly when the env
 *  dir already lives inside the project (`packages/server`,
 *  `apps/web`, etc.). Returns undefined when no manifest is found —
 *  callers fall back to "skip s3" with a hint. */
function inferProjectDir(startDir: string | undefined): string | undefined {
  if (!startDir) return undefined;
  let cur = startDir;
  for (let i = 0; i < 4; i++) {
    if (existsSync(join(cur, ".hatchkit.json"))) return cur;
    const up = dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return undefined;
}

/** Best-effort server-env directory for a project root. Mirrors the
 *  candidate list `resolveSurfaces` uses in the provisioner so
 *  `hatchkit add <project> stripe` writes to the same files the create
 *  flow does. Falls back to the project root when no conventional
 *  server package exists (single-package repos). */
function resolveServerEnvDir(projectDir: string): string {
  const candidates = [
    "packages/server",
    "apps/server",
    "apps/api",
    "server",
    "api",
    "packages/backend",
  ];
  for (const rel of candidates) {
    if (existsSync(join(projectDir, rel))) return join(projectDir, rel);
  }
  return projectDir;
}

function looksLikeProjectDir(dir: string): boolean {
  return [
    "package.json",
    ".git",
    "CNAME",
    "public/CNAME",
    "static/CNAME",
    "docs/CNAME",
    "site/CNAME",
  ].some((relPath) => existsSync(join(dir, relPath)));
}

async function promptForProjectDir(baseName: string): Promise<string> {
  const { input } = await import("@inquirer/prompts");
  const namedProjectDir = resolve(baseName);
  const defaultDir = existsSync(namedProjectDir)
    ? `./${baseName}`
    : looksLikeProjectDir(process.cwd())
      ? "."
      : `./${baseName}`;
  const answer = await input({
    message: "Project directory (relative to cwd):",
    default: defaultDir,
    validate: (value) => {
      const trimmed = value.trim();
      if (!trimmed) return "Enter a project directory.";
      const abs = resolve(trimmed);
      return existsSync(abs) ? true : `No such directory: ${abs}`;
    },
  });
  return resolve(answer.trim());
}

function manifestBucketEntries(
  manifest: ProjectManifest | null,
): Array<{ name: string; tokenId?: string }> {
  const buckets = manifest?.s3Buckets;
  if (!buckets) return [];
  const out: Array<{ name: string; tokenId?: string }> = [];
  for (const [key, value] of Object.entries(buckets)) {
    if (key === "tokenId" || key === "accountId") continue;
    if (value && typeof value === "object" && "name" in value) {
      out.push(value as { name: string; tokenId?: string });
    }
  }
  return out;
}

function readIfExists(path: string): string {
  if (!existsSync(path)) return "";
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}

function readProjectEnvText(projectDir: string | undefined, baseName: string | undefined): string {
  const chunks: string[] = [];
  if (projectDir) {
    for (const dir of [
      ".",
      "packages/server",
      "packages/client",
      "packages/web",
      "apps/server",
      "apps/api",
      "apps/web",
      "apps/client",
      "server",
      "client",
      "web",
    ]) {
      const abs = resolve(projectDir, dir);
      chunks.push(readIfExists(join(abs, ".env.production")));
      chunks.push(readIfExists(join(abs, ".env.development")));
      chunks.push(readIfExists(join(abs, ".env.development.local")));
    }
  }
  if (baseName) {
    const provisionedDir = join(dirname(getConfigPath()), "provisioned");
    if (existsSync(provisionedDir)) {
      for (const file of readdirSync(provisionedDir)) {
        if (file.startsWith(`${baseName}.`) && file.endsWith(".env")) {
          chunks.push(readIfExists(join(provisionedDir, file)));
        }
      }
    }
  }
  return chunks.join("\n");
}

function servicesAlreadyAdded(args: {
  baseName?: string;
  projectDir?: string;
  manifest: ProjectManifest | null;
}): Set<ProvisionService> {
  const text = readProjectEnvText(args.projectDir, args.baseName);
  const added = new Set<ProvisionService>();
  if (/(^|\n)(PUBLIC_)?GLITCHTIP_DSN=/m.test(text)) added.add("glitchtip");
  if (/(^|\n)(NEXT_PUBLIC_|PUBLIC_)?PLAUSIBLE_DOMAIN=/m.test(text)) added.add("plausible");
  // SES_SMTP_HOST for env files written before hatchkit stopped writing
  // the SMTP login into projects; SES_FROM_EMAIL since.
  if (/(^|\n)LISTMONK_URL=/m.test(text) && /(^|\n)SES_(SMTP_HOST|FROM_EMAIL)=/m.test(text)) {
    added.add("listmonk-ses");
  }
  if (/(^|\n)R2(_[A-Z0-9]+)?_ACCESS_KEY_ID=/m.test(text)) added.add("s3");
  if (manifestBucketEntries(args.manifest).some((bucket) => bucket.tokenId)) added.add("s3");
  if (args.manifest?.integrations?.email) added.add("email");
  if (args.manifest?.integrations?.searchConsole) added.add("search-console");
  return added;
}

function servicesImpossibleForProject(manifest: ProjectManifest | null): Set<ProvisionService> {
  const blocked = new Set<ProvisionService>();
  if (!manifest) return blocked;
  if (!manifest.domain) {
    blocked.add("email");
  }
  if (manifest.surfaces === "backend") blocked.add("plausible");
  if (manifest.surfaces === "static") {
    blocked.add("listmonk-ses");
    blocked.add("s3");
  }
  if (manifestBucketEntries(manifest).length === 0) blocked.add("s3");
  return blocked;
}

function addPositionals(rawArgs: string[]): string[] {
  const valueFlags = new Set([
    "--server-dir",
    "--client-dir",
    "--project-dir",
    "--domain",
    "--name",
    "--surfaces",
  ]);
  const positional: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (valueFlags.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    positional.push(arg);
  }
  return positional;
}

function recordProvisionedEvent(ledger: RunLedger, event: ProvisionedEvent): void {
  if (event.service === "glitchtip") {
    ledger.record({
      kind: "glitchtip",
      project: event.project,
      baseUrl: event.baseUrl,
      organizationSlug: event.organizationSlug,
    });
  }
  if (event.service === "plausible" && event.created) {
    ledger.record({
      kind: "plausible",
      project: event.project,
      baseUrl: event.baseUrl,
      domain: event.domain,
    });
  }
  if (event.service === "sesDomain") {
    ledger.record({ kind: "sesDomain", domain: event.domain });
  }
  if (
    event.service === "sesDns" &&
    (event.createdRecords.length > 0 || event.mergedSpf.length > 0)
  ) {
    ledger.record({
      kind: "sesDns",
      domainName: event.domainName,
      zoneId: event.zoneId,
      zoneName: event.zoneName,
      records: event.createdRecords,
      mergedSpf: event.mergedSpf,
    });
  }
  if (event.service === "sesMailFromConfigured") {
    // MAIL FROM DNS records reuse the generic cloudflareDnsRecord
    // ledger kind so destroy / rollback paths already handle deletion.
    // Only entries this run *created* land here — the orchestrator
    // pre-filters updates + unchanged rows out of `createdRecords`.
    for (const r of event.createdRecords) {
      ledger.record({
        kind: "cloudflareDnsRecord",
        zoneId: event.zoneId,
        recordId: r.id,
        name: r.name,
        type: r.type,
      });
    }
  }
  if (event.service === "sesFeedback" && event.topicArn && event.typesSetThisRun.length > 0) {
    ledger.record({
      kind: "sesNotificationTopics",
      identity: event.identity,
      topicArn: event.topicArn,
      types: event.typesSetThisRun,
    });
  }
  if (event.service === "listmonkList" && event.createdThisRun) {
    ledger.record({
      kind: "listmonkList",
      listmonkUrl: event.listmonkUrl,
      listName: event.listName,
      listId: event.listId,
    });
  }
  if (event.service === "listmonkRole" && event.createdThisRun) {
    ledger.record({
      kind: "listmonkRole",
      listmonkUrl: event.listmonkUrl,
      roleType: event.roleType,
      name: event.name,
      roleId: event.roleId,
    });
  }
  if (event.service === "listmonkApiUser" && event.createdThisRun) {
    ledger.record({
      kind: "listmonkApiUser",
      listmonkUrl: event.listmonkUrl,
      username: event.username,
      userId: event.userId,
    });
    if (event.keychainAccount) ledger.record({ kind: "keychain", account: event.keychainAccount });
  }
  if (event.service === "s3" && event.minted) {
    ledger.record({
      kind: "r2Token",
      tokenId: event.tokenId,
      accountId: event.accountId,
      audience: "account",
    });
  }
  if (event.service === "search-console" && event.dnsRecord?.created) {
    ledger.record({
      kind: "cloudflareDnsRecord",
      zoneId: event.dnsRecord.zoneId,
      recordId: event.dnsRecord.id,
      name: event.dnsRecord.name,
      type: event.dnsRecord.type,
    });
  }
  if (event.service === "dotenvxKey") {
    ledger.record({ kind: "keychain", account: event.account });
  }
  if (event.service === "email") {
    if (event.destinationCreatedThisRun) {
      ledger.record({
        kind: "cloudflareEmailDestination",
        accountId: event.accountId,
        destinationId: event.destinationId,
        email: event.destinationEmail,
      });
    }
    // Before the DNS records: the reverse-order undo deletes hatchkit's
    // own records first, then lets Cloudflare drop the MX it locked.
    if (event.routingSubdomain) {
      ledger.record({
        kind: "cloudflareEmailRoutingSubdomain",
        zoneId: event.zoneId,
        zoneName: event.routingSubdomain.zoneName,
        name: event.routingSubdomain.name,
      });
    }
    for (const dns of event.dnsRecords) {
      ledger.record({
        kind: "cloudflareDnsRecord",
        zoneId: event.zoneId,
        recordId: dns.id,
        name: dns.name,
        type: dns.type,
      });
    }
    for (const rule of event.rules) {
      if (!rule.created) continue;
      ledger.record({
        kind: "cloudflareEmailRoutingRule",
        zoneId: event.zoneId,
        ruleId: rule.id,
        address: rule.address,
      });
    }
  }
}

async function handleAdd(): Promise<void> {
  // Positional args are optional — anything missing is prompted for.
  //   hatchkit add                             (fully interactive)
  //   hatchkit add raptor-runner               (prompts for services)
  //   hatchkit add raptor-runner all
  //   hatchkit add raptor-runner glitchtip,listmonk-ses
  //   hatchkit add signing                     (apply signing to cwd)
  //   hatchkit add <project> signing           (apply signing to project)
  //   hatchkit add i18n                        (add a language to cwd)
  //   hatchkit add <project> i18n              (add a language to project)
  //   hatchkit add <project> lead-magnet --key <key> …   (newsletter magnets.json)

  // Signing has a totally different shape from the env-var-emitting
  // services routed through runProvision (workflow files, native
  // config edits, ASC API). Special-case it BEFORE the dispatcher so
  // the rest of the handler doesn't have to know about it.
  const positional0 = args.slice(1).filter((a) => !a.startsWith("-"));

  // Paid unlock writes runtime files into the project and edits its
  // unlocks.json — local files only, like lead-magnet below. Checked
  // before `stripe` so a flag value can never route it there.
  const wantsPaidUnlock = positional0[0] === "paid-unlock" || positional0[1] === "paid-unlock";
  if (wantsPaidUnlock) {
    const { applyPaidUnlock, printPaidUnlockResult } = await import(
      "./features/paid-unlock/index.js"
    );
    const projectDirArg = positional0[0] === "paid-unlock" ? undefined : positional0[0];
    const projectDir = projectDirArg ? resolve(projectDirArg) : resolve(".");
    const dryRun = args.includes("--dry-run");
    const runtime = flagValue("--runtime");
    if (runtime !== undefined && runtime !== "worker" && runtime !== "server") {
      console.log(chalk.red("  --runtime must be worker or server."));
      process.exitCode = 1;
      return;
    }
    const result = applyPaidUnlock({
      projectDir,
      runtime,
      key: flagValue("--key"),
      name: flagValue("--name"),
      description: flagValue("--description"),
      kind: flagValue("--kind"),
      price: flagValue("--price"),
      min: flagValue("--min"),
      suggested: flagValue("--suggested"),
      interval: flagValue("--interval"),
      files: flagValue("--files"),
      email: flagValue("--email"),
      subject: flagValue("--subject"),
      taxCode: flagValue("--tax-code"),
      active: args.includes("--inactive") ? false : args.includes("--active") ? true : undefined,
      remove: args.includes("--remove"),
      dryRun,
    });
    printPaidUnlockResult(result, dryRun);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  // Stripe, like signing, doesn't fit the env-bucket shape the
  // `ProvisionService` fan-out assumes (it writes both env files and
  // mints webhook endpoints per mode). Special-case it here so the
  // `hatchkit add <project> stripe` command printed by a deferral
  // summary actually resolves to the same wiring `create` runs.
  const wantsStripe = positional0[0] === "stripe" || positional0[1] === "stripe";
  if (wantsStripe) {
    const projectDirArg = positional0[0] === "stripe" ? undefined : positional0[0];
    const projectDir = projectDirArg ? resolve(projectDirArg) : resolve(".");
    const manifest = readManifest(projectDir);
    if (!manifest) {
      console.log(chalk.red(`  No ${MANIFEST_FILENAME} in ${projectDir}.`));
      console.log(chalk.dim("  Run `hatchkit adopt` first, or pass the project directory."));
      process.exit(1);
    }
    if (manifest.surfaces === "static") {
      console.log(
        chalk.red("  Stripe needs a server runtime — this project's surface mode is `static`."),
      );
      process.exit(1);
    }
    const serverEnvDir = resolveServerEnvDir(projectDir);
    const { wireStripeForProject } = await import("./provision/stripe-wiring.js");
    const { appendLedgerStep } = await import("./utils/run-ledger.js");
    const result = await wireStripeForProject({
      projectName: manifest.name,
      domain: manifest.domain,
      serverEnvDir,
      envLabelPrefix: relative(projectDir, serverEnvDir) || ".",
      accounts: manifest.stripe?.accounts,
      // `hatchkit destroy` deletes the endpoints this run creates.
      onLedgerStep: (step) => {
        try {
          appendLedgerStep(manifest.name, step);
        } catch (err) {
          console.log(chalk.yellow(`  ! ${(err as Error).message}`));
        }
      },
    });
    const { saveStripeAccounts } = await import("./provision/stripe-setup.js");
    saveStripeAccounts(projectDir, result.accounts);
    persistDeferredSteps(
      projectDir,
      result.deferred ? [result.deferred] : [],
      result.configured ? [STANDALONE_STEP_KEYS.stripe] : [],
    );
    const block = renderDeferralSummary({
      configured: result.configured ? ["Stripe (payments)"] : [],
      deferred: result.deferred ? [result.deferred] : [],
      title: `Optional steps — ${manifest.name}`,
    });
    if (block) console.log(block);
    return;
  }

  const wantsSigning = positional0[0] === "signing" || positional0[1] === "signing";
  if (wantsSigning) {
    const { runSigningSetup } = await import("./features/signing/index.js");
    const projectDirArg = positional0[0] === "signing" ? undefined : positional0[0];
    const projectDir = projectDirArg ? resolve(projectDirArg) : resolve(".");
    const projectName = basename(projectDir);
    const platformsFlag = flagValue("--platforms");
    const platforms = platformsFlag
      ? (platformsFlag
          .split(",")
          .map((p) => p.trim())
          .filter((p) => p === "windows" || p === "ios" || p === "android") as Array<
          "windows" | "ios" | "android"
        >)
      : undefined;
    const audit = await runSigningSetup({
      mode: "add",
      projectDir,
      projectName,
      platforms,
      skip: args.includes("--no-signing"),
      dryRun: args.includes("--dry-run"),
      bundleId: flagValue("--bundle-id"),
      appName: flagValue("--app-name"),
      ghRepoSlug: flagValue("--repo"),
    });
    if (!audit.ok) process.exitCode = 1;
    return;
  }

  // A lead magnet is an entry in the newsletter's magnets.json — a local
  // file edit plus read-only env checks, no provider call — so it skips
  // the provisioning dispatcher like i18n below. Rollback: `git checkout`.
  const wantsLeadMagnet = positional0[0] === "lead-magnet" || positional0[1] === "lead-magnet";
  if (wantsLeadMagnet) {
    const { applyLeadMagnet, printLeadMagnetResult } = await import(
      "./features/lead-magnet/index.js"
    );
    const projectDirArg = positional0[0] === "lead-magnet" ? undefined : positional0[0];
    const projectDir = projectDirArg ? resolve(projectDirArg) : resolve(".");
    const dryRun = args.includes("--dry-run");
    const result = applyLeadMagnet({
      projectDir,
      key: flagValue("--key"),
      title: flagValue("--title"),
      object: flagValue("--object"),
      url: flagValue("--url"),
      filename: flagValue("--filename"),
      remove: args.includes("--remove"),
      dryRun,
    });
    printLeadMagnetResult(result, dryRun);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  // i18n is the same shape as signing — a feature generator, not an
  // env-bucket provisioner — so it gets the same pre-dispatch
  // special case. Unlike every other `add` target it touches NO
  // provider: it writes files into the project and edits a handful of
  // the ones the starter shipped. Nothing reaches DNS, Coolify,
  // Terraform, GitHub or the keychain, so there is no rollback to
  // arrange beyond `git checkout`.
  const wantsI18n = positional0[0] === "i18n" || positional0[1] === "i18n";
  if (wantsI18n) {
    const { runI18nSetup } = await import("./features/i18n/index.js");
    const projectDirArg = positional0[0] === "i18n" ? undefined : positional0[0];
    const projectDir = projectDirArg ? resolve(projectDirArg) : resolve(".");
    // The frozen identifier set supplies the app's display name, so this
    // command and `hatchkit create` bake the same one into the catalogs.
    // Absent for a repo hatchkit never scaffolded, where the generator
    // falls back to reading a name out of the project.
    const { readManifest: readI18nManifest } = await import("./scaffold/manifest.js");
    const { legacyIdentifiers: legacyI18nIdentifiers } = await import("./scaffold/identifiers.js");
    const i18nManifest = readI18nManifest(projectDir);
    const i18nIdentifiers = i18nManifest
      ? (i18nManifest.identifiers ?? legacyI18nIdentifiers(i18nManifest.name))
      : undefined;
    const source = flagValue("--source-locale");
    const targets = flagValue("--target-locales");
    const audit = await runI18nSetup({
      projectDir,
      mode: "add",
      dryRun: args.includes("--dry-run"),
      identifiers: i18nIdentifiers,
      presets: {
        ...(source ? { sourceLocale: source } : {}),
        ...(targets
          ? {
              targetLocales: targets
                .split(",")
                .map((code) => code.trim())
                .filter((code) => code.length > 0),
            }
          : {}),
        ...(args.includes("--no-public-pages") ? { publicPages: false } : {}),
        ...(args.includes("--no-server-catalogs") ? { serverCatalogs: false } : {}),
        ...(args.includes("--no-pseudo-locale") ? { pseudoLocale: false } : {}),
        ...(args.includes("--yes") || args.includes("-y") ? { confirm: true } : {}),
      },
    });
    if (!audit.ok) process.exitCode = 1;
    return;
  }

  const allServices: ProvisionService[] = [
    "glitchtip",
    "plausible",
    "listmonk-ses",
    "s3",
    "email",
    "search-console",
  ];
  const isServiceExpr = (value: string | undefined): boolean => {
    if (!value) return false;
    if (value === "all") return true;
    return value
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .every((s) => (allServices as readonly string[]).includes(s));
  };

  const nameFlag = flagValue("--name");
  const domainFlag = flagValue("--domain");
  const serverDirFlag = flagValue("--server-dir");
  const clientDirFlag = flagValue("--client-dir");
  const projectDirFlag = flagValue("--project-dir");
  const surfaceFlag = flagValue("--surfaces");
  const projectDirFromFlag = projectDirFlag ? resolve(projectDirFlag) : undefined;
  if (projectDirFromFlag && !existsSync(projectDirFromFlag)) {
    console.log(chalk.red(`  --project-dir does not exist: ${projectDirFromFlag}`));
    process.exit(1);
  }

  const positional = addPositionals(args.slice(1));
  const firstArgIsService = isServiceExpr(positional[0]);
  const positionalProjectName = firstArgIsService ? undefined : positional[0];
  let inferredProjectDir =
    projectDirFromFlag ??
    (positionalProjectName && existsSync(resolve(positionalProjectName))
      ? resolve(positionalProjectName)
      : inferProjectDir(process.cwd()));
  let inferredManifest = inferredProjectDir ? readManifest(inferredProjectDir) : null;
  let baseName = positionalProjectName ?? nameFlag ?? inferredManifest?.name;
  const rawService = firstArgIsService ? positional[0] : positional[1];

  if (!baseName) {
    if (!process.stdin.isTTY) {
      console.log(chalk.red("  Project name is required. Pass <project-name> or --name <name>."));
      process.exit(1);
    }
    const { input } = await import("@inquirer/prompts");
    const { validateProjectName } = await import("./utils/validate.js");
    baseName = await input({
      message: "Project name (e.g. raptor-runner):",
      validate: validateProjectName,
    });
  }

  if (!inferredProjectDir) {
    const namedProjectDir = resolve(baseName);
    if (existsSync(namedProjectDir)) {
      inferredProjectDir = namedProjectDir;
      inferredManifest = readManifest(namedProjectDir);
    }
  }

  const alreadyAdded = servicesAlreadyAdded({
    baseName,
    projectDir: inferredProjectDir,
    manifest: inferredManifest,
  });
  const impossible = servicesImpossibleForProject(inferredManifest);
  // Reuse resources that already exist upstream instead of refusing to
  // run. Without this, a project that exists on the provider is a dead
  // end: `add` won't run, so its DSN / client id never reaches the env
  // files. `--reuse` is accepted as the more obvious synonym.
  const adoptExisting = args.includes("--adopt") || args.includes("--reuse");
  // GlitchTip with --adopt re-reads the existing project's DSN and writes
  // it under every name and to Coolify + the repo variable: the repair
  // for a project wired before `add` wrote SENTRY_DSN.
  const rerunnableServices = new Set<ProvisionService>([
    "search-console",
    ...(adoptExisting ? (["glitchtip"] as const) : []),
  ]);
  const addableServices = allServices.filter(
    (service) => !alreadyAdded.has(service) && !impossible.has(service),
  );

  let services: ProvisionService[];
  if (!rawService) {
    if (addableServices.length === 0) {
      console.log(
        chalk.green(`  Nothing to add — ${baseName} already has every supported service.`),
      );
      return;
    }
    const { multiselect } = await import("./utils/multiselect.js");
    // Listmonk + SES is reached via the opinionated email-intent
    // prompt below, not the generic service multi-select. The order
    // here is: ask email-intent first (only when the listmonk-ses
    // service is still addable), then the multi-select for the
    // remaining non-email services.
    const emailServicesAddable: ProvisionService[] = (
      ["listmonk-ses"] as ProvisionService[]
    ).filter((s) => addableServices.includes(s));
    let emailIntentServices: ProvisionService[] = [];
    if (emailServicesAddable.length > 0) {
      const { askEmailIntent, emailIntentToProvisionServices } = await import("./prompts.js");
      const intent = await askEmailIntent({
        current: inferredManifest?.email,
      });
      emailIntentServices = emailIntentToProvisionServices(intent).filter((s) =>
        emailServicesAddable.includes(s),
      );
    }
    const serviceChoices: Array<{ name: string; value: ProvisionService; checked: boolean }> = [
      { name: "GlitchTip (error tracking)", value: "glitchtip", checked: false },
      { name: "Plausible (web analytics)", value: "plausible", checked: false },
      {
        name: "S3 / R2 (per-bucket scoped credentials from .hatchkit.json)",
        value: "s3",
        checked: false,
      },
      {
        name: "Email forwarding (Cloudflare Email Routing — MX/SPF/DMARC + rules)",
        value: "email",
        checked: false,
      },
      {
        name: "Google Search Console (DNS verification + domain property)",
        value: "search-console",
        checked: false,
      },
    ];
    const remainingChoices = serviceChoices.filter((choice) =>
      addableServices.includes(choice.value),
    );
    const extra =
      remainingChoices.length > 0
        ? await multiselect<ProvisionService>({
            message: "Other services to add?",
            choices: remainingChoices,
            required: emailIntentServices.length === 0,
          })
        : [];
    services = [...emailIntentServices, ...extra];
    if (services.length === 0) {
      console.log(chalk.dim("  Nothing selected — exiting."));
      return;
    }
  } else if (rawService === "all") {
    services = addableServices;
    if (services.length === 0) {
      console.log(
        chalk.green(`  Nothing to add — ${baseName} already has every supported service.`),
      );
      return;
    }
  } else {
    const requested = rawService.split(",").map((s) => s.trim().toLowerCase());
    const invalid = requested.filter((s) => !(allServices as readonly string[]).includes(s));
    if (invalid.length > 0) {
      console.log(chalk.red(`  Unknown service(s): ${invalid.join(", ")}`));
      console.log(chalk.dim(`  Valid: ${allServices.join(", ")}, or 'all'`));
      process.exit(1);
    }
    const skipped = requested.filter((service) => {
      const svc = service as ProvisionService;
      return impossible.has(svc) || (alreadyAdded.has(svc) && !rerunnableServices.has(svc));
    });
    if (skipped.length > 0) {
      console.log(
        chalk.red(
          `  Refusing to add already-present/unavailable service(s): ${skipped.join(", ")}`,
        ),
      );
      console.log(
        chalk.dim("  Run `hatchkit remove` first if you want Hatchkit to recreate them."),
      );
      process.exit(1);
    }
    services = requested.filter((service) => {
      const svc = service as ProvisionService;
      return !impossible.has(svc) && (!alreadyAdded.has(svc) || rerunnableServices.has(svc));
    }) as ProvisionService[];
    if (services.length === 0) {
      console.log(
        chalk.green(`  Nothing to add — requested service(s) are already present or unavailable.`),
      );
      return;
    }
  }

  // Flag parsing:
  //   --no-write                      → never write; print a cache summary only
  //   --enable-dev-obs                → also populate .env.development.local with observability creds
  //   --surfaces=<fullstack|split|backend|static>
  //   --server-dir <path>             → absolute or project-relative env dir for the server
  //   --client-dir <path>             → same for the client
  //   --domain <domain>               → site/domain-scoped services (Plausible/Search Console)
  //   --name <name>                   → project name when no positional/manifest name exists
  //   (no surface flags)              → prompt interactively
  const noWrite = args.includes("--no-write");
  const enableDevObs = args.includes("--enable-dev-obs");

  const validSurfaceModes = ["fullstack", "split", "backend", "static"] as const;
  const noEnvServices = new Set<ProvisionService>(["email", "search-console"]);
  const onlyNoEnvServices = services.every((service) => noEnvServices.has(service));
  let surfaces: Parameters<typeof runProvision>[0]["surfaces"];
  if (noWrite) {
    surfaces = false;
  } else if (onlyNoEnvServices) {
    let projectDir = inferredProjectDir;
    if (!projectDir) {
      if (!process.stdin.isTTY) {
        console.log(
          chalk.red(
            "  A project directory is required for no-env services. Pass --project-dir <path>.",
          ),
        );
        process.exit(1);
      }
      projectDir = await promptForProjectDir(baseName);
      inferredProjectDir = projectDir;
      inferredManifest = readManifest(projectDir);
    }
    surfaces = {
      mode: provisionSurfaceModeFromManifest(inferredManifest),
      projectDir,
    };
  } else if (surfaceFlag || serverDirFlag || clientDirFlag || projectDirFlag) {
    // Non-interactive surface config: require every field we need.
    if (!surfaceFlag || !(validSurfaceModes as readonly string[]).includes(surfaceFlag)) {
      console.log(
        chalk.red(
          `  --surfaces=<mode> is required when --server-dir/--client-dir/--project-dir is passed.\n  Valid: ${validSurfaceModes.join(", ")}`,
        ),
      );
      process.exit(1);
    }
    const mode = surfaceFlag as (typeof validSurfaceModes)[number];
    const needsServer = mode !== "static";
    const needsClient = mode !== "backend";
    if (needsServer && !serverDirFlag) {
      console.log(chalk.red("  --server-dir <path> is required for this --surfaces mode."));
      process.exit(1);
    }
    if (needsClient && !clientDirFlag) {
      console.log(chalk.red("  --client-dir <path> is required for this --surfaces mode."));
      process.exit(1);
    }
    surfaces = {
      mode,
      serverEnvDir: needsServer ? resolve(serverDirFlag as string) : undefined,
      clientEnvDir: needsClient ? resolve(clientDirFlag as string) : undefined,
      // --project-dir is optional in the flag path. It points at the
      // project root used for manifest/package/CNAME inference (and for
      // s3Buckets). When absent and the serverEnvDir is a
      // `packages/server` style subdir, we infer it by walking up two
      // segments.
      projectDir: projectDirFlag
        ? resolve(projectDirFlag)
        : inferProjectDir(needsServer ? resolve(serverDirFlag as string) : undefined),
    };
  }

  const ledger = RunLedger.resumeOrStart(baseName);
  const provisioned = await runProvision({
    baseName,
    services,
    surfaces,
    enableDevObs,
    domain: domainFlag,
    failIfExists: true,
    adoptExisting,
    listmonkRegenerateToken: args.includes("--regenerate-listmonk-token"),
    onProvisioned: (event) => recordProvisionedEvent(ledger, event),
  });
  ledger.complete();

  // The env files alone don't reach a deployed app: an empty Coolify
  // SENTRY_DSN wins over .env.production, and the client build reads
  // the repo variable. See provision/glitchtip-delivery.ts. A delivery
  // that leaves nothing open also clears the deferral create recorded.
  if (provisioned.glitchtip) {
    const { deliverProvisionedDsn } = await import("./provision/glitchtip-delivery.js");
    const { followUp } = await deliverProvisionedDsn({
      project: baseName,
      projectDir: provisioned.glitchtip.projectDir ?? inferredProjectDir,
      server: provisioned.glitchtip.server,
      client: provisioned.glitchtip.client,
      write: !noWrite,
    });
    if (followUp?.kind === "failed") process.exitCode = 1;
  }
  // Same gap for Plausible: the client build reads the repo variables,
  // never .env.production. See provision/plausible-delivery.ts.
  if (provisioned.plausible) {
    const { deliverProvisionedPlausible } = await import("./provision/plausible-delivery.js");
    const outcomes = await deliverProvisionedPlausible(provisioned.plausible, {
      projectDir: inferredProjectDir,
      write: !noWrite,
    });
    if (outcomes.some((o) => o.status === "failed")) process.exitCode = 1;
  }
}

async function handleProvisionS3(): Promise<void> {
  // `hatchkit provision s3` — create the public+private bucket pair
  // for the adopted project in cwd, write credentials/URLs into its
  // encrypted .env.production, and record bucket names in
  // .hatchkit.json. Idempotent across re-runs.
  const projectDir = resolve(".");
  const { provisionS3ForProject } = await import("./provision/s3-buckets.js");
  const { getSecret, SECRET_KEYS: SK } = await import("./utils/secrets.js");
  const { validateS3KeyPair } = await import("./config.js");

  // Optional flags — keep minimal; the function reads everything else
  // from the manifest + global config + keychain.
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const provider = flag("--provider");
  if ((args.includes("--provider") && provider === undefined) || (provider && provider !== "r2")) {
    throw new Error("Bucket auto-provisioning supports only --provider r2 (the default).");
  }
  const assetsBucketName = flag("--assets-bucket");
  const stateBucketName = flag("--state-bucket");
  // State bucket is opt-in. Default: only the public assets bucket is
  // created — that's all a typical Next-only frontend needs. Pass
  // --with-state-bucket (or --state-bucket <name>) when there's a
  // server reading/writing private state files.
  const includeStateBucket = args.includes("--with-state-bucket") || stateBucketName !== undefined;
  const publicHostnameFlag = flag("--public-hostname");
  const skipCustomDomain = args.includes("--no-custom-domain");
  const envPrefixFlag = flag("--env-prefix");
  const envPrefix =
    envPrefixFlag === "R2" || envPrefixFlag === "S3" || envPrefixFlag === "AWS"
      ? envPrefixFlag
      : undefined;
  const generateCronSecret = !args.includes("--no-cron-secret");

  // CORS: --cors-origin is repeatable (`--cors-origin a --cors-origin b`),
  // --cors-allow-all sets the rule to ["*"] (mutually exclusive with the
  // above), --no-cors skips the reconcile step and pins the manifest's
  // `cors.skipped` so re-runs respect the choice.
  const corsExtraOrigins: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--cors-origin" && args[i + 1]) {
      corsExtraOrigins.push(args[i + 1]);
      i++;
    } else if (args[i].startsWith("--cors-origin=")) {
      corsExtraOrigins.push(args[i].slice("--cors-origin=".length));
    }
  }
  const corsAllowAll = args.includes("--cors-allow-all");
  const skipCors = args.includes("--no-cors");
  if (corsAllowAll && corsExtraOrigins.length > 0) {
    console.error(
      chalk.red("  --cors-allow-all and --cors-origin are mutually exclusive — pick one."),
    );
    process.exit(1);
  }
  if (skipCors && (corsAllowAll || corsExtraOrigins.length > 0)) {
    console.error(
      chalk.red(
        "  --no-cors disables the CORS step entirely — drop it if you want --cors-origin or --cors-allow-all to take effect.",
      ),
    );
    process.exit(1);
  }

  // Cloudflare token check. hatchkit's operator token (or, before
  // migration, the legacy `s3:r2:admin-token`) creates buckets, attaches
  // custom domains and MINTS per-project S3 credentials scoped to this
  // project's buckets (CloudflareApi.createR2AccountToken). The user
  // never pastes per-project keys.
  //
  // If it's missing, defer to `ensureS3("r2")` — the same global setup
  // path `hatchkit config add s3 r2` runs, which asks for the operator
  // token and verifies every grant. This command only does per-project
  // work; the token is a global concern.
  const { getCloudflareTokenValue } = await import("./utils/secrets.js");
  const existingAdmin = await getCloudflareTokenValue("r2");
  if (!existingAdmin) {
    console.log(
      chalk.yellow(
        "\n  Cloudflare token not configured — running global setup first (same as `hatchkit config add cloudflare`).",
      ),
    );
    await ensureS3("r2");
  }

  // Migrate away from the legacy account-wide S3 access/secret pair.
  // Old hatchkit stored a single shared pair under `s3:<provider>:access-key`
  // / `:secret-key` and wrote it into every project's .env.production.
  // The new model issues per-project scoped credentials, so the
  // account-wide pair is unused (and was corrupt for some users due to
  // a paste-collision bug — same value in both slots). Delete it on
  // first run, surface what happened so the user can confirm.
  const provName = flag("--provider") ?? "r2";
  const legacyAccess = await getSecret(SK.s3AccessKey(provName));
  const legacySecret = await getSecret(SK.s3SecretKey(provName));
  if (legacyAccess || legacySecret) {
    const issue =
      legacyAccess && legacySecret
        ? validateS3KeyPair(provName, legacyAccess, legacySecret)
        : "incomplete pair";
    const { deleteSecret } = await import("./utils/secrets.js");
    await deleteSecret(SK.s3AccessKey(provName));
    await deleteSecret(SK.s3SecretKey(provName));
    console.log(
      chalk.dim(
        `  · Removed legacy account-wide ${provName} S3 keys (${issue ?? "unused now"}); per-project tokens supersede them.`,
      ),
    );
  }

  // Resolve the custom-domain choice. Precedence:
  //   --no-custom-domain                → null (skip, use r2.dev)
  //   --public-hostname <host>          → <host>
  //   stdin is a TTY, no flags          → prompt with sensible default
  //                                       (re-using the existing custom
  //                                       domain on re-run, otherwise
  //                                       `assets.<project-domain>`). Empty
  //                                       answer → null (skip).
  //   non-TTY, no flags                 → undefined (function falls back
  //                                       to its built-in default)
  let publicHostname: string | null | undefined = publicHostnameFlag;
  if (skipCustomDomain) {
    publicHostname = null;
  } else if (publicHostname === undefined) {
    // Reuse the manifest's recorded custom hostname when present —
    // re-running provision shouldn't re-prompt for a value the user
    // already settled on. Pass `--public-hostname=<host>` to change
    // it explicitly (or `--no-custom-domain` to switch to managed
    // r2.dev). Only on first run, when nothing's recorded yet, do we
    // prompt with `assets.<domain>` as the default.
    const { defaultBucketHostname, existingCustomHostname } = await import(
      "./provision/s3-buckets.js"
    );
    const { readManifest } = await import("./scaffold/manifest.js");
    const m = readManifest(projectDir);
    const recorded = m ? existingCustomHostname(m) : null;
    if (recorded) {
      publicHostname = recorded;
    } else if (process.stdin.isTTY) {
      const { input } = await import("@inquirer/prompts");
      const def = m ? defaultBucketHostname(m.domain) : undefined;
      const answer = (
        await input({
          message:
            "Custom domain for the public assets bucket (leave empty to use the managed r2.dev URL):",
          default: def,
        })
      ).trim();
      publicHostname = answer === "" ? null : answer;
    }
  }

  console.log(chalk.bold("\n  hatchkit provision s3"));
  const result = await provisionS3ForProject({
    projectDir,
    provider,
    assetsBucketName,
    stateBucketName,
    includeStateBucket,
    publicHostname,
    envPrefix,
    generateCronSecret,
    corsExtraOrigins: corsExtraOrigins.length > 0 ? corsExtraOrigins : undefined,
    corsAllowAll: corsAllowAll || undefined,
    skipCors: skipCors || undefined,
    skipCacheRule: args.includes("--no-cache-rule") || undefined,
    trustBuckets: args.includes("--trust-buckets") || undefined,
  });

  const provisionedManifest = readManifest(projectDir);
  if (
    provisionedManifest &&
    (result.assets.created || result.state?.created || result.tokenCreated)
  ) {
    const ledger = RunLedger.resumeOrStart(provisionedManifest.name);
    for (const bucket of [result.assets, result.state]) {
      if (bucket?.created)
        ledger.record({ kind: "r2Bucket", bucketName: bucket.name, accountId: result.accountId });
    }
    if (result.tokenCreated) {
      ledger.record({
        kind: "r2Token",
        tokenId: result.tokenCreated.tokenId,
        accountId: result.accountId,
        audience: result.tokenCreated.audience,
      });
    }
    ledger.complete();
  }

  console.log();
  console.log(chalk.green(result.state ? "  ✓ Buckets ready" : "  ✓ Bucket ready"));
  console.log(
    `    assets: ${chalk.cyan(result.assets.name)} → ${chalk.cyan(result.assets.publicUrl)}`,
  );
  if (result.state) {
    console.log(`    state:  ${chalk.cyan(result.state.name)}  ${chalk.dim("(private)")}`);
  } else {
    console.log(
      chalk.dim(
        "    (no private state bucket — pass --with-state-bucket if you need one for server-side files)",
      ),
    );
  }
  if (result.assets.cors?.skipped) {
    console.log(
      chalk.dim(
        "    cors:   skipped (--no-cors / manifest opt-out) — browser fetch() against the bucket will be CORS-blocked",
      ),
    );
  } else if (result.assets.cors?.origins?.length) {
    const list = result.assets.cors.origins;
    const preview = list.slice(0, 3).join(", ");
    const tail = list.length > 3 ? `, +${list.length - 3} more` : "";
    console.log(`    cors:   ${chalk.dim(`${list.length} origin(s) — ${preview}${tail}`)}`);
  }
  if (result.envWritten.length > 0) {
    console.log(
      chalk.green(`\n  ✓ Wrote ${result.envWritten.length} encrypted entries to .env.production:`),
    );
    for (const k of result.envWritten) console.log(`    · ${k}`);
  }
  if (result.envKept.length > 0) {
    console.log(
      chalk.dim(`  · Kept ${result.envKept.length} existing entries: ${result.envKept.join(", ")}`),
    );
  }
  console.log();
}

async function handleProvisionS3CacheRule(): Promise<void> {
  // `hatchkit provision s3 cache-rule` — only the edge Cache Rule step of
  // `provision s3`, for a project whose bucket and custom domain already
  // exist. Touches nothing but hatchkit's own rule in the zone's
  // http_request_cache_settings phase (and, with --purge, the host's
  // cached files). See provision/r2-cache-rule.ts.
  const projectDir = resolve(".");
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const dryRun = args.includes("--dry-run");
  const purge = args.includes("--purge");
  const overrideBypass = args.includes("--override-bypass");
  const { existingCustomHostname } = await import("./provision/s3-buckets.js");
  const { applyR2CacheRule, CacheRuleConflictError } = await import("./provision/r2-cache-rule.js");
  const manifest = readManifest(projectDir);
  const host = flag("--public-hostname") ?? (manifest ? existingCustomHostname(manifest) : null);
  if (!host) {
    throw new Error(
      "No custom domain recorded for the assets bucket (.hatchkit.json s3Buckets.assets.publicUrl). Pass --public-hostname <host>, or run `hatchkit provision s3` first.",
    );
  }
  const { getDnsConfig } = await import("./config.js");
  const { getCloudflareTokenValue } = await import("./utils/secrets.js");
  const token = (await getDnsConfig())?.apiToken ?? (await getCloudflareTokenValue("r2"));
  if (!token) {
    throw new Error("Cloudflare token not configured. Run `hatchkit config add cloudflare` first.");
  }
  const { CloudflareApi } = await import("./utils/cloudflare-api.js");
  console.log(chalk.bold(`\n  hatchkit provision s3 cache-rule${dryRun ? " --dry-run" : ""}`));
  try {
    const r = await applyR2CacheRule(new CloudflareApi({ token }), host, {
      dryRun,
      purge,
      overrideBypass,
    });
    for (const c of r.conflicts) {
      console.log(
        chalk.yellow(
          `  ! Bypass rule may match ${host}: ${c.description || "(no description)"}: ${c.expression}`,
        ),
      );
    }
    console.log(
      `  ${r.action.startsWith("would") ? "·" : chalk.green("✓")} Cache Rule "hatchkit: cache ${host}" on ${r.zoneName}: ${r.action}`,
    );
    if (!r.statusCodeTtl) {
      console.log(
        chalk.yellow(
          "  ! The zone refused status-code TTLs; error answers (404) follow Cloudflare's default TTLs.",
        ),
      );
    }
    if (r.purged) console.log(`  ${chalk.green("✓")} Purged cached files of ${host}`);
    else if (purge && dryRun) console.log(`  · Would purge cached files of ${host}`);
    if (!dryRun) {
      console.log(
        chalk.dim(
          `  · Check with GET, not HEAD (HEAD stays DYNAMIC): curl -s -o /dev/null -D - https://${host}/<object>, twice; the second says cf-cache-status: HIT (allow ~1 min for the rule to reach the edge)`,
        ),
      );
    }
  } catch (err) {
    if (err instanceof CacheRuleConflictError) {
      console.error(chalk.red(`\n  ${err.message.split("\n").join("\n  ")}`));
      process.exit(1);
    }
    throw err;
  }
}

async function handleDestroy(): Promise<void> {
  // `hatchkit destroy <project> [--yes] [--recipe]`
  //   destroy reads the run ledger written by `hatchkit create` and
  //   reverses the recorded steps. With --recipe it just prints the
  //   shell-command rollback recipe and exits (no execution).
  const positional = args.slice(1).filter((a) => !a.startsWith("--"));
  const skipConfirm = args.includes("--yes") || args.includes("-y");
  const recipeOnly = args.includes("--recipe");

  let name = positional[0];
  if (!name) {
    const { input } = await import("@inquirer/prompts");
    const { validateProjectName } = await import("./utils/validate.js");
    name = await input({
      message: "Project name to destroy:",
      validate: validateProjectName,
    });
  }

  const ledger = RunLedger.load(name);
  if (!ledger) {
    console.log(
      chalk.yellow(
        `  No run ledger found for "${name}". Either it was never created via \`hatchkit create\` or the ledger was already cleaned up.`,
      ),
    );
    process.exit(1);
  }

  const { printRecipe } = await import("./deploy/rollback.js");
  printRecipe(ledger);
  // Backup sources that read the deleted containers would fail every
  // nightly run from now on. Collected before rollback rewrites the ledger.
  const deletedUuids = ledger.steps.flatMap((step) =>
    step.kind === "coolifyApp" || step.kind === "coolifyDb" ? [step.uuid] : [],
  );
  if (deletedUuids.length && getConfig().providers.backups?.status === "configured") {
    console.log(
      chalk.dim(
        "  Backups: sources reading these Coolify resources are removed once the host confirms the containers are gone (snapshots stay in the bucket).\n" +
          `           Check by hand: hatchkit backup sources --project ${name}\n`,
      ),
    );
  }

  if (recipeOnly) return;

  if (!skipConfirm) {
    const ok = await confirm({
      message: `Roll back ${ledger.steps.length} step(s) for ${chalk.cyan(name)}?`,
      default: false,
    });
    if (!ok) {
      console.log(chalk.dim("  Aborted. Ledger left in place."));
      return;
    }
  }

  await runRollback(ledger, { yes: skipConfirm });

  const { reconcileBackupsAfterRemoval } = await import("./backups/sources.js");
  const backups = await reconcileBackupsAfterRemoval({
    uuids: deletedUuids,
    dryRun: false,
    settleMs: 30_000,
  });
  for (const line of backups.lines)
    console.log(backups.failed ? chalk.yellow(`  ${line}`) : chalk.dim(`  ${line}`));
}

async function handleRemove(): Promise<void> {
  // Mirrors handleAdd: `hatchkit remove [<name>] [<services>] [--dry-run] [--yes]`
  //   hatchkit remove                             (fully interactive)
  //   hatchkit remove raptor-runner               (prompts for services)
  //   hatchkit remove raptor-runner all
  //   hatchkit remove raptor-runner glitchtip,listmonk-ses
  //   hatchkit remove raptor-runner all --yes     (skip confirmation)
  const positional = args.slice(1).filter((a) => !a.startsWith("-"));
  const dryRun = args.includes("--dry-run");
  const skipConfirm = args.includes("--yes") || args.includes("-y");
  let baseName = positional[0];
  const rawService = positional[1];

  const allServices: ProvisionService[] = [
    "glitchtip",
    "plausible",
    "listmonk-ses",
    "s3",
    "email",
    "search-console",
  ];

  if (!baseName) {
    const { input } = await import("@inquirer/prompts");
    const { validateProjectName } = await import("./utils/validate.js");
    baseName = await input({
      message: "Project name to remove (e.g. raptor-runner):",
      validate: validateProjectName,
    });
  }

  let services: ProvisionService[];
  if (!rawService) {
    const { multiselect } = await import("./utils/multiselect.js");
    services = await multiselect<ProvisionService>({
      message: "Which services to remove?",
      choices: [
        { name: "GlitchTip (deletes recorded owned projects)", value: "glitchtip", checked: true },
        { name: "Plausible (deletes recorded owned sites)", value: "plausible", checked: false },
        {
          name: "Listmonk + SES (deletes owned lists, API users and roles; keeps SES)",
          value: "listmonk-ses",
          checked: true,
        },
        {
          name: "S3 / R2 (revokes recorded owned tokens; keeps buckets)",
          value: "s3",
          checked: false,
        },
        {
          name: "Email forwarding (deletes owned rules; keeps DNS and destination)",
          value: "email",
          checked: false,
        },
        {
          name: "Google Search Console (preserved; property ownership is not recorded)",
          value: "search-console",
          checked: false,
        },
      ],
      required: true,
    });
  } else if (rawService === "all") {
    services = allServices;
  } else {
    const requested = rawService.split(",").map((s) => s.trim().toLowerCase());
    const invalid = requested.filter((s) => !(allServices as readonly string[]).includes(s));
    if (invalid.length > 0) {
      console.log(chalk.red(`  Unknown service(s): ${invalid.join(", ")}`));
      console.log(chalk.dim(`  Valid: ${allServices.join(", ")}, or 'all'`));
      process.exit(1);
    }
    services = requested as ProvisionService[];
  }

  // Confirmation — deletion is permanent upstream. Skip on --yes or --dry-run.
  if (!skipConfirm && !dryRun) {
    const { confirm } = await import("@inquirer/prompts");
    const ok = await confirm({
      message: `Delete recorded owned resources for "${baseName}" from ${services.join(", ")}? This can't be undone. Adopted and untracked resources stay.`,
      default: false,
    });
    if (!ok) {
      console.log(chalk.dim("  Cancelled."));
      return;
    }
  }

  // The ledger identifies remote resources. A matching local manifest
  // is used only to clear exact R2 token IDs after successful revocation.
  let projectDir: string | undefined;
  if (services.includes("s3")) {
    const guess = resolve(baseName);
    if (existsSync(join(guess, ".hatchkit.json"))) {
      projectDir = guess;
    } else if (existsSync(join(process.cwd(), ".hatchkit.json"))) {
      projectDir = process.cwd();
    }
  }

  await runUnprovision({ baseName, services, dryRun, projectDir });
}

async function handleDns(): Promise<void> {
  const sub = args[1];
  switch (sub) {
    case "link-to-cloudflare": {
      const rest = args.slice(2);
      const dryRun = rest.includes("--dry-run");
      const activationCheck = !rest.includes("--no-activation-check");
      const domains = rest.filter((a) => !a.startsWith("--"));
      const { runDnsLinkToCloudflare } = await import("./dns.js");
      await runDnsLinkToCloudflare({ domains, dryRun, activationCheck });
      break;
    }
    case "publish": {
      const rest = args.slice(2);
      const dirFlag = flagValue("--dir");
      const { runDnsPublish } = await import("./dns.js");
      await runDnsPublish({
        projectDir: dirFlag ? resolve(dirFlag) : process.cwd(),
        dryRun: rest.includes("--dry-run"),
        server: flagValue("--server"),
        overwriteDns: rest.includes("--overwrite-dns"),
      });
      break;
    }
    default:
      printHelp("dns");
  }
}

// `hatchkit plausible rename <old> <new>` — move a Plausible site to a
// new domain (stats history survives; Plausible keeps the old domain
// as a redirect alias for a transition window). Used when a deployed
// project changes its canonical hostname — e.g. after adding aliases
// and flipping which one is primary.
//
// `hatchkit plausible merge <old> <new>` — the Community Edition path:
// fold the old site into a new site that already exists, in the
// databases on the backup host (see host/plausible-merge.ts).
async function handlePlausible(): Promise<void> {
  const sub = args[1];
  if (sub === "merge") {
    const { runPlausibleMerge } = await import("./host/plausible-merge.js");
    await runPlausibleMerge(args.slice(2));
    return;
  }
  if (sub !== "rename") {
    printHelp("plausible");
    if (sub !== undefined) process.exit(1);
    return;
  }
  const positionals = args.slice(2).filter((a) => !a.startsWith("-"));
  const [oldDomain, newDomain] = positionals;
  if (!oldDomain || !newDomain) {
    console.log(chalk.red("  Usage: hatchkit plausible rename <old-domain> <new-domain>"));
    process.exit(1);
  }
  const { renamePlausibleSite, updateCachedPlausibleDomain } = await import(
    "./provision/plausible.js"
  );
  const result = await renamePlausibleSite(oldDomain, newDomain);
  console.log(chalk.green(`  ✓ Plausible site renamed: ${result.oldDomain} → ${result.newDomain}`));
  console.log(
    chalk.dim(
      `    Stats history is preserved; ${result.baseUrl}/${encodeURIComponent(result.newDomain)} is the new dashboard URL.`,
    ),
  );

  // Keep the per-project domain cache in step so a later `hatchkit add
  // <project> plausible` doesn't try to recreate the old site. The
  // project is taken from --project, falling back to the cwd manifest.
  const projectName = flagValue("--project") ?? readManifest(process.cwd())?.name;
  if (projectName) {
    const updated = await updateCachedPlausibleDomain(
      projectName,
      result.oldDomain,
      result.newDomain,
    );
    if (updated) {
      console.log(chalk.dim(`    Updated cached site domain for project "${projectName}".`));
    }
  }
  console.log(
    chalk.dim(
      "    Remember to update PLAUSIBLE_DOMAIN / data-domain in the deployed app to the new domain.",
    ),
  );
}

// SES sub-commands.
//
// `hatchkit ses verify <email>` is the everyday-use command: register a
// recipient address so sandbox-mode test sends can reach it. SES mails
// the user a confirm link; they click; status flips to verified. AWS
// requires this per-address while the account is in sandbox.
//
// `hatchkit ses status` is the cheat-sheet view: region, sandbox flag,
// daily/per-second send caps, count of verified identities. Cheap call
// (one GetAccount + one ListEmailIdentities page).
//
// `hatchkit ses list` mirrors `aws sesv2 list-email-identities` but
// pulls auth from hatchkit's keychain so it works without aws CLI config.
async function handleListmonkCommand(rest: string[]): Promise<void> {
  if (rest[0] === "isolation-plan") {
    const { runListmonkIsolationPlan } = await import("./provision/listmonk-isolation-plan.js");
    await runListmonkIsolationPlan(rest.slice(1));
    return;
  }
  if (rest[0] === "broker") {
    const { runListmonkBrokerCli } = await import("./listmonk-broker/command.js");
    try {
      await runListmonkBrokerCli(rest.slice(1));
    } catch (err) {
      console.log(chalk.red(`\n  ${(err as Error).message.split("\n").join("\n  ")}\n`));
      process.exitCode = 1;
    }
    return;
  }
  if (rest[0] === "list") {
    const { runListmonkListCli } = await import("./provision/listmonk-project-list.js");
    try {
      await runListmonkListCli(rest.slice(1));
    } catch (err) {
      console.log(chalk.red(`\n  ${(err as Error).message.split("\n").join("\n  ")}\n`));
      process.exitCode = 1;
    }
    return;
  }
  if (rest[0] !== "user") {
    printListmonkUsage();
    if (rest[0] !== undefined) process.exitCode = 1;
    return;
  }
  const { runListmonkUserCli } = await import("./provision/listmonk-user-cli.js");
  try {
    await runListmonkUserCli(rest.slice(1));
  } catch (err) {
    console.log(chalk.red(`\n  ${(err as Error).message.split("\n").join("\n  ")}\n`));
    process.exitCode = 1;
  }
}

/** `hatchkit ses webhook-auth`: the Traefik labels that require the SNS
 *  endpoint's basic-auth credentials on Listmonk's `/webhooks/service`.
 *  Generates the credentials on first use; prints only the user and a
 *  bcrypt hash, never the password. */
async function printSesWebhookAuth(): Promise<void> {
  const { ensureListmonk } = await import("./config.js");
  const { ensureWebhookCredentials, traefikBasicAuthLabels } = await import(
    "./provision/ses-feedback.js"
  );
  const listmonk = await ensureListmonk();
  const host = new URL(listmonk.url).host;
  const { credentials, created } = await ensureWebhookCredentials();
  const escapeDollars = args.includes("--escape-dollars");
  const labels = traefikBasicAuthLabels({
    host,
    credentials,
    service: flagValue("--service"),
    certResolver: flagValue("--cert-resolver"),
    escapeDollars,
  });
  console.log(chalk.bold(`\n  Basic auth for ${host}/webhooks/service (Traefik labels)\n`));
  if (created) {
    console.log(
      chalk.dim("  · Generated the SNS endpoint credentials and stored them in the keychain."),
    );
  }
  console.log(
    chalk.dim(
      escapeDollars
        ? "  Add these to the Listmonk container's labels and redeploy. `$` is doubled for a\n  plain compose file.\n"
        : '  Add these to the Listmonk container\'s labels and redeploy. In Coolify, keep\n  "Escape special characters in labels" on; for a plain compose file, pass\n  --escape-dollars.\n',
    ),
  );
  for (const l of labels) console.log(`      - ${l}`);
  console.log(
    chalk.dim(
      "\n  Then re-run `hatchkit add <project> listmonk-ses` or `hatchkit doctor --fix`, so the\n" +
        "  SNS subscription uses the credentialed endpoint and the older one is removed.\n",
    ),
  );
}

async function handleSesCommand(rest: string[]): Promise<void> {
  const sub = rest[0];
  if (!sub) {
    printSesUsage();
    return;
  }
  if (sub === "operator-plan") {
    const { runSesOperatorPlan } = await import("./provision/ses-operator-cli.js");
    await runSesOperatorPlan(rest.slice(1));
    return;
  }
  if (sub === "verify-policy") {
    const { runSesPolicyVerification } = await import("./provision/ses-policy-verification-cli.js");
    await runSesPolicyVerification(rest.slice(1));
    return;
  }
  if (sub === "domain") {
    const { runSesDomainCli } = await import("./provision/ses-domain-cli.js");
    await runSesDomainCli(rest.slice(1));
    return;
  }
  if (sub === "isolate") {
    const { runSesSenderCli } = await import("./provision/ses-sender-cli.js");
    await runSesSenderCli(rest.slice(1));
    return;
  }
  if (sub === "webhook-auth") {
    await printSesWebhookAuth();
    return;
  }

  const { ensureSes } = await import("./config.js");
  const cfg = await ensureSes();
  const auth = {
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
  };

  switch (sub) {
    case "verify": {
      const email = rest[1];
      if (!email || !/.+@.+\..+/.test(email)) {
        console.log(chalk.red("  Usage: hatchkit ses verify <email>"));
        process.exit(1);
      }
      const { verifySesEmailAddress } = await import("./provision/ses.js");
      const r = await verifySesEmailAddress(email, auth);
      if (r.verified) {
        console.log(chalk.green(`  ✓ ${email} already verified.`));
      } else {
        console.log(
          chalk.green(
            `  ✓ Verification email sent to ${email}. Click the AWS link in the inbox to flip it to verified.`,
          ),
        );
      }
      break;
    }
    case "unverify": {
      const email = rest[1];
      if (!email) {
        console.log(chalk.red("  Usage: hatchkit ses unverify <email>"));
        process.exit(1);
      }
      const { deleteSesEmailAddress } = await import("./provision/ses.js");
      const r = await deleteSesEmailAddress(email, auth);
      console.log(
        r === "deleted"
          ? chalk.green(`  ✓ ${email} unverified.`)
          : chalk.dim(`  · ${email} was not in the account.`),
      );
      break;
    }
    case "list": {
      const filter = rest[1];
      const { listSesDomains } = await import("./provision/ses.js");
      const all = await listSesDomains(auth);
      const isEmail = (s: string) => s.includes("@");
      const domains = all.filter((s) => !isEmail(s));
      const emails = all.filter(isEmail);
      if (!filter || filter === "domains") {
        console.log(chalk.bold(`\n  Domain identities (${domains.length}):`));
        for (const d of domains) console.log(`    ${d}`);
        if (domains.length === 0) console.log(chalk.dim("    (none)"));
      }
      if (!filter || filter === "emails") {
        console.log(chalk.bold(`\n  Email-address identities (${emails.length}):`));
        for (const e of emails) console.log(`    ${e}`);
        if (emails.length === 0) console.log(chalk.dim("    (none)"));
      }
      break;
    }
    case "smtp": {
      // The SMTP login Listmonk sends through. Projects no longer carry
      // it in their env, so this is where a hand paste into Listmonk →
      // Settings → SMTP gets it. The password only on request.
      const { sesSmtpCredentials } = await import("./provision/ses.js");
      const smtp = sesSmtpCredentials(auth);
      const show = rest.includes("--show-password");
      console.log(chalk.bold("\n  SES SMTP relay (for Listmonk → Settings → SMTP)\n"));
      console.log(`  Host:      ${chalk.cyan(smtp.host)}`);
      console.log(`  Port:      ${chalk.cyan(String(smtp.port))} (STARTTLS, auth login)`);
      console.log(`  Username:  ${chalk.cyan(smtp.username)}`);
      console.log(
        `  Password:  ${show ? smtp.password : chalk.dim("(hidden — pass --show-password to print it)")}`,
      );
      console.log("");
      break;
    }
    case "status": {
      const { getSesAccountInfo, listSesDomains } = await import("./provision/ses.js");
      const info = await getSesAccountInfo(auth);
      const ids = await listSesDomains(auth);
      console.log(chalk.bold("\n  SES account status\n"));
      console.log(`  Region:               ${chalk.cyan(cfg.region)}`);
      console.log(
        `  Production access:    ${
          info.productionAccessEnabled
            ? chalk.green("yes (out of sandbox)")
            : chalk.yellow("no (sandbox — verified recipients only)")
        }`,
      );
      console.log(
        `  Sending enabled:      ${info.sendingEnabled ? chalk.green("yes") : chalk.red("no (suspended)")}`,
      );
      if (info.max24HourSend !== undefined) {
        console.log(
          `  24h send cap:         ${info.max24HourSend === -1 ? chalk.green("unlimited") : info.max24HourSend}`,
        );
      }
      if (info.maxSendRate !== undefined) {
        console.log(`  Max send rate (/s):   ${info.maxSendRate}`);
      }
      if (info.enforcementStatus) {
        console.log(`  Enforcement:          ${chalk.yellow(info.enforcementStatus)}`);
      }
      console.log(`  Identities:           ${ids.length}`);
      if (!info.productionAccessEnabled) {
        console.log(
          chalk.dim(
            `\n  Lift the sandbox at:  https://console.aws.amazon.com/ses/home?region=${cfg.region}#/account\n`,
          ),
        );
      }
      break;
    }
    default:
      console.log(chalk.red(`  Unknown sub-command: ${sub}`));
      console.log(chalk.dim("  Run `hatchkit ses --help` for the list."));
      process.exit(1);
  }
}

async function configureGhcrForCreate(
  repoUrl: string,
  isPrivateRepo: boolean,
  ledger: RunLedger | null,
): Promise<void> {
  const { repoSlugFromRemote } = await import("./deploy/gh-actions-secrets.js");
  const slug = repoSlugFromRemote(repoUrl);
  if (!slug) {
    console.log(
      chalk.dim("  · Couldn't resolve owner/repo from GitHub URL — skipping GHCR pull setup."),
    );
    return;
  }

  const coolify = await getCoolifyConfig();
  if (!coolify) {
    console.log(chalk.dim("  · Coolify not configured — skipping GHCR pull setup."));
    return;
  }

  const { CoolifyApi } = await import("./utils/coolify-api.js");
  const { makeGhcrPackagePublic, registerGhcrCredsWithCoolify } = await import("./deploy/ghcr.js");
  if (!isPrivateRepo) {
    const result = await makeGhcrPackagePublic({ repoSlug: slug });
    if (result.kind === "public-set") return;
    if (result.kind === "skipped" || result.kind === "failed") {
      console.log(chalk.yellow(`  GHCR public-image setup skipped: ${result.reason}`));
      console.log(chalk.dim(result.recovery.map((line: string) => `  ${line}`).join("\n")));
    }
    return;
  }

  const ghcrConfig = await getGhcrConfig();
  const api = new CoolifyApi({ url: coolify.url, token: coolify.token });
  const result = await registerGhcrCredsWithCoolify({
    api,
    repoSlug: slug,
    pullToken: ghcrConfig?.pullToken,
    username: ghcrConfig?.username,
    coolifyUrl: coolify.url,
    manual: ghcrConfig?.manual === true,
  });

  if (result.kind === "private-registered") {
    for (const h of result.hosts) {
      if (!h.newlyLoggedIn) continue;
      ledger?.record({
        kind: "coolifyGhcrSshLogin",
        serverUuid: h.serverUuid,
        host: h.host,
        user: h.user,
        port: h.port,
      });
    }
    return;
  }

  if (result.kind === "skipped" || result.kind === "failed") {
    console.log(chalk.yellow(`  GHCR private-image pull setup skipped: ${result.reason}`));
    console.log(chalk.dim(result.recovery.map((line: string) => `  ${line}`).join("\n")));
  }
}

/** Before anything is written: a repo that already exists makes `gh
 *  repo create` fail halfway through create (Coolify then gets an empty
 *  GITHUB_REPO_URL). Say so up front, and with `--reuse-github-repo`
 *  check the existing repo fits. Read-only `gh` calls. */
async function checkGithubRepoName(config: ProjectConfig): Promise<void> {
  const { inspectReusableGithubRepo } = await import("./deploy/github.js");
  if (config.reuseGithubRepo) {
    const repo = await inspectReusableGithubRepo(config);
    console.log(
      chalk.dim(
        `  GitHub: reusing ${repo.slug}` +
          (repo.baseBranch
            ? ` — the scaffold goes on main on top of ${repo.baseBranch}, old commits kept`
            : " — empty repo"),
      ),
    );
    return;
  }
  const slug = config.githubOwner ? `${config.githubOwner}/${config.name}` : config.name;
  const view = await exec("gh", ["repo", "view", slug, "--json", "isEmpty,visibility"], {
    silent: true,
  });
  if (view.exitCode !== 0) return;
  const existing = JSON.parse(view.stdout) as { isEmpty: boolean; visibility: string };
  // An empty repo of the asked visibility is the leftover of a failed
  // earlier create; setupGitHub takes it over (reuseEmptyRepo).
  const leftover =
    existing.isEmpty &&
    existing.visibility.toLowerCase() === (config.githubRepoVisibility ?? "public");
  if (!leftover) {
    throw new Error(
      `GitHub repo ${slug} already exists. Pass --reuse-github-repo to build the scaffold on top of its history, or pick another --name.`,
    );
  }
}

function isCreatedGithubRepoPrivate(config: ProjectConfig): boolean {
  return config.createGithubRepo && (config.githubRepoVisibility ?? "public") === "private";
}

function createProvisionServices(config: ProjectConfig): ProvisionService[] {
  const services = (config as ProjectConfig & { provisionServices?: ProvisionService[] })
    .provisionServices;
  if (services !== undefined) return services;
  if (config.features.includes("analytics")) return config.analyticsProviders ?? ["glitchtip"];
  return [];
}

const createPreflightDeferrals: DeferredStep[] = [];

async function ensureCreateProvisionProviders(config: ProjectConfig): Promise<void> {
  const services = createProvisionServices(config);
  if (services.length === 0) return;
  const unique = new Set(services);
  const {
    ensureDefaultForwardingEmail,
    ensureGlitchtip,
    ensureGoogleSearchConsole,
    ensureListmonk,
    ensurePlausible,
    ensureSes,
  } = await import("./config.js");

  const {
    classifyOptionalStepError,
    deferralForService,
    confirmConfigureOrDefer,
    labelForService,
    setupCommandsForService,
  } = await import("./provision/deferrals.js");
  const deferred: DeferredStep[] = [];
  const active = new Set(services);
  for (const service of unique) {
    if (!["glitchtip", "plausible", "listmonk-ses", "email", "search-console"].includes(service))
      continue;
    try {
      const provider =
        service === "search-console"
          ? "googleSearchConsole"
          : service === "listmonk-ses"
            ? "listmonk"
            : service === "email"
              ? "dns"
              : service;
      await confirmConfigureOrDefer({
        label: labelForService(service),
        configured:
          getConfig().providers?.[provider as keyof ReturnType<typeof getConfig>["providers"]]
            ?.status === "configured",
        setupCommands: setupCommandsForService(service),
      });
      if (service === "glitchtip") await ensureGlitchtip();
      if (service === "plausible") await ensurePlausible();
      if (service === "listmonk-ses") {
        await ensureSes();
        await ensureListmonk();
      }
      if (service === "email") {
        await ensureDns();
        await ensureDefaultForwardingEmail();
      }
      if (service === "search-console") {
        await ensureGoogleSearchConsole();
        await ensureDns();
      }
    } catch (error) {
      const outcome =
        error instanceof Error && error.name === "ExitPromptError"
          ? { kind: "declined" as const, reason: "Optional credential setup cancelled." }
          : classifyOptionalStepError(error);
      if (!outcome) throw error;
      active.delete(service);
      const step = deferralForService({ service, project: config.name, ...outcome });
      deferred.push(step);
      console.log(chalk.yellow(`  » ${step.label} deferred. Finish later: ${step.command}`));
    }
  }
  config.provisionServices = [...active];
  createPreflightDeferrals.push(...deferred);
}

// ---------------------------------------------------------------------------
// Provider pre-flights
// ---------------------------------------------------------------------------

/** Walk up from `cwd` to find the enclosing git repo root via
 *  `git rev-parse --show-toplevel`. Returns `undefined` when not inside
 *  a git repo or when git isn't installed. Used by `hatchkit create`
 *  to decide whether the "scaffold into a subfolder of this repo"
 *  prompt is even worth asking — outside a repo it's a non-option. */
async function findEnclosingGitRoot(cwd: string): Promise<string | undefined> {
  try {
    const res = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, silent: true });
    if (res.exitCode !== 0) return undefined;
    const top = res.stdout.trim();
    if (!top || !existsSync(top)) return undefined;
    return top;
  } catch {
    return undefined;
  }
}

/** Ensure all providers required by the current config are configured.
 *  Idempotent — already-configured providers return instantly. Called
 *  before the review loop (so credentials are collected pre-"Proceed")
 *  and again after each in-review edit that might add new providers. */
async function deferCreateProvider(
  config: ProjectConfig,
  error: unknown,
  service: "s3" | "stripe",
): Promise<void> {
  const { classifyOptionalStepError, deferralForService, deferralForStripe } = await import(
    "./provision/deferrals.js"
  );
  const outcome =
    error instanceof Error && error.name === "ExitPromptError"
      ? { kind: "declined" as const, reason: "Optional credential setup cancelled." }
      : classifyOptionalStepError(error);
  if (!outcome) throw error;
  const step =
    service === "stripe"
      ? deferralForStripe({ project: config.name, ...outcome })
      : deferralForService({ service, project: config.name, ...outcome });
  createPreflightDeferrals.push(step);
  console.log(chalk.yellow(`  » ${step.label} deferred. Finish later: ${step.command}`));
}

async function ensureRequiredProviders(config: ProjectConfig): Promise<void> {
  if (config.deploymentMode === "coolify" && config.runDeployment && !config.dryRun) {
    const dns = await ensureDns();
    await requireCloudflareZoneForTerraform(config.baseDomain, dns);
  }

  if (
    config.deploymentMode === "coolify" &&
    (config.deployTarget === "existing" || config.runDeployment)
  ) {
    await ensureCoolify();
  }

  if (config.createGithubRepo || config.deploymentMode === "gh-pages") {
    await ensureGitHub();
  }

  if (config.scaffoldRepo && config.createGithubRepo) {
    await checkGithubRepoName(config);
  }

  if (
    config.deploymentMode === "coolify" &&
    config.deployTarget === "new" &&
    config.runDeployment
  ) {
    await ensureHetzner();
  }

  if (
    config.features.includes("s3") &&
    config.s3Provider !== "existing" &&
    config.s3Provider !== "none"
  ) {
    if (
      config.s3Provider === "hetzner" ||
      config.s3Provider === "aws" ||
      config.s3Provider === "r2"
    ) {
      try {
        const { confirmConfigureOrDefer } = await import("./provision/deferrals.js");
        await confirmConfigureOrDefer({
          label: "S3",
          configured: getConfig().providers.s3?.[config.s3Provider]?.status === "configured",
        });
        await ensureS3(config.s3Provider);
      } catch (error) {
        await deferCreateProvider(config, error, "s3");
        config.s3Provider = "none";
        config.provisionServices = createProvisionServices(config).filter((s) => s !== "s3");
      }
    }
  }

  if (!config.dryRun) await ensureCreateProvisionProviders(config);

  // Stripe needs a server runtime; a static project never wires it.
  if (
    config.features.includes("stripe") &&
    config.surfaces !== "static" &&
    !createPreflightDeferrals.some((s) => s.key === "stripe")
  ) {
    try {
      // Which key creates each mode's webhook. When none is set up yet,
      // the subflow shows what to create in the Stripe dashboard and
      // waits for it, or lets the user skip a mode. Its answers hold for
      // the rest of the run, so the wiring step does not ask again.
      const { ensureStripeForProject } = await import("./provision/stripe-setup.js");
      const plan = await ensureStripeForProject({ project: config.name });
      if (plan.modes.test === "skip" && plan.modes.live === "skip") {
        const { deferStep } = await import("./provision/deferrals.js");
        deferStep("Stripe skipped at the key setup");
      }
      // Pre-collect per-project Stripe keys so execution doesn't prompt.
      // Keys are cached in keychain — subsequent calls return instantly.
      const { collectPerProjectKeys } = await import("./provision/stripe.js");
      for (const mode of ["test", "live"] as const) {
        if (plan.modes[mode] === "skip") continue;
        await collectPerProjectKeys({ projectName: config.name, mode, reprompt: false });
      }
    } catch (error) {
      await deferCreateProvider(config, error, "stripe");
    }
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function handleCreate(): Promise<void> {
  createPreflightDeferrals.length = 0;
  // Parse CLI flags. `--yes` (with optional `--config <path>`) turns
  // the flow non-interactive; otherwise we still prompt for anything
  // not supplied via flags / config file.
  const flags = parseCreateFlags(args);
  const {
    yes: nonInteractive,
    dryRun,
    presets,
    forceNoGithub,
    forceNoDeploy,
    forceNoInstall,
  } = flags;

  // Check if first run (skip onboarding when non-interactive — the
  // onboarding prompts would stall automation).
  if (!nonInteractive && (await isFirstRun())) {
    await runOnboarding();
  }

  // Collect project config via interactive prompts (or presets).
  // The beforeReview hook ensures all provider credentials are collected
  // BEFORE the user clicks "Proceed" in the review loop — making post-
  // Proceed execution fully non-interactive.
  const config = await collectProjectConfig({
    dryRun,
    presets,
    nonInteractive,
    beforeReview: nonInteractive ? undefined : ensureRequiredProviders,
  });
  if (forceNoGithub) config.createGithubRepo = false;
  if (forceNoDeploy) {
    config.runDeployment = false;
    config.plannedDeployment = false;
  }
  if (forceNoInstall) config.installDeps = false;

  // In non-interactive mode the beforeReview hook doesn't run (no review
  // loop), so we still need the provider pre-flight here. For interactive
  // mode this is a no-op — credentials are already configured.
  await ensureRequiredProviders(config);

  const provisionServices = createProvisionServices(config);
  const infraRoot =
    config.deploymentMode === "coolify" && !config.dryRun
      ? join(runtimeAssetRoot(), "infra")
      : INFRA_ROOT;

  // Resolve where this new project lives on disk. Default: fresh
  // directory at `./<name>`. When cwd is inside an existing git
  // repo, offer to scaffold into a subfolder of that repo instead —
  // grows a CLI / monorepo with a deployable marketing site without
  // having to clone twice. Non-interactive falls back to the
  // default; automation sets `projectSubdir` on the preset directly.
  let appDir = resolve(config.name);
  if (config.projectSubdir) {
    const enclosingRepo = await findEnclosingGitRoot(process.cwd());
    if (!enclosingRepo)
      throw new Error(
        "config.projectSubdir requires an existing git repo. Run git init or unset projectSubdir.",
      );
    appDir = join(enclosingRepo, config.projectSubdir);
  }

  // Resolve ML services (reuse or deploy)
  const { reuse, deploy } = await resolveMlServices(config);
  if (config.mlServices.length > 0) {
    printMlSummary(reuse, deploy);
  }

  // Summary before execution
  console.log(chalk.bold("\n  ── Summary ───────────────────────────────────────────────\n"));
  console.log(`  Project:    ${chalk.cyan(config.name)}`);
  if (config.description) {
    console.log(`  Descr.:     ${chalk.cyan(config.description)}`);
  }
  console.log(`  Domain:     ${chalk.cyan(config.domain)}`);
  console.log(`  Type:       ${chalk.cyan(config.surfaces)}`);
  if (config.deploymentMode === "gh-pages") {
    console.log(`  Deploy to:  ${chalk.cyan("GitHub Pages (static)")}`);
  } else if (config.deploymentMode === "cloudflare") {
    console.log(`  Deploy to:  ${chalk.cyan("Cloudflare Workers (static assets)")}`);
  } else if (config.deploymentMode === "scaffold-only") {
    console.log(`  Deploy to:  ${chalk.dim("scaffold only (no deploy)")}`);
  } else {
    console.log(
      `  Deploy to:  ${config.deployTarget === "existing" ? `existing server (${config.serverIpv4 ?? config.serverIp ?? "?"}${config.serverIpv6 ? ` · ${config.serverIpv6}` : ""})` : `new Hetzner ${config.serverSize}`}`,
    );
  }
  console.log(`  Features:   ${config.features.length > 0 ? config.features.join(", ") : "none"}`);
  if (docsSitePromptApplies(config)) {
    console.log(
      `  Docs site:  ${config.docsSite === false ? "no (--no-docs)" : docsSiteUrl(config.domain)}`,
    );
  }
  console.log(
    `  Services:   ${provisionServices.length > 0 ? provisionServices.join(", ") : "none"}`,
  );
  console.log(
    `  ML:         ${config.mlServices.length > 0 ? config.mlServices.join(", ") : "none"}${
      config.mlServices.length > 0 ? ` → ${(config.gpuPlatforms ?? ["modal"]).join(", ")}` : ""
    }`,
  );
  if (config.surfaces !== "static" && config.deploymentMode !== "gh-pages") {
    const dbEngine = config.dbEngine === "postgres" ? "Postgres" : "MongoDB";
    const dbProvider = config.dbProvider ?? config.mongodbProvider ?? "coolify";
    console.log(`  Database:   ${dbEngine} (${dbProvider})`);
  }
  console.log(`  Email:      ${summarizeEmailIntent(config.email)}`);
  console.log(`  Forwarding: ${summarizeEmailForwarding(config.emailForwarding)}`);
  console.log(`  Scaffold:   ${config.scaffoldRepo ? "yes" : "no"}`);
  console.log(
    `  GitHub:     ${config.createGithubRepo ? `${config.reuseGithubRepo ? "reuse existing repo" : "yes"} (${config.githubRepoVisibility ?? "public"})` : "no"}`,
  );
  console.log(`  Install:    ${config.installDeps ? "yes (pnpm install)" : "no"}`);
  console.log(`  Deploy now: ${describeDeployNow(config)}`);

  if (config.dryRun) {
    console.log(chalk.yellow("\n  [dry-run mode — no changes will be made]\n"));
  }

  // Run ledger — append-only record of what each step accomplished, so
  // a mid-run failure can offer a tailored cleanup recipe + auto-undo.
  // Skipped for dry-run (nothing to undo) and when the user opted out of
  // both scaffolding and deployment (also nothing to undo).
  const useLedger = !config.dryRun && (config.scaffoldRepo || config.runDeployment);
  const ledger = useLedger ? RunLedger.start(config.name) : null;

  // Intercept Ctrl+C so the user gets the recipe + rollback prompt
  // instead of leaving partial state stranded. Paired with
  // `uninstallCancelHandler()` in the finally block below.
  if (ledger) installCancelHandler(ledger, "create");

  // Hoisted across the try-block boundary so the success summary below
  // can read them. Declared with let so they can be reassigned inside.
  let scaffoldResult: Awaited<ReturnType<typeof scaffoldApp>> | undefined;
  let installedDeps = false;
  // The DSNs the provisioning step below produced. They reach Coolify
  // and the repo variable only at Step 6.4, once both exist.
  let provisionedGlitchtip: Awaited<ReturnType<typeof runProvision>>["glitchtip"];
  let provisionedPlausible: Awaited<ReturnType<typeof runProvision>>["plausible"];
  // The Coolify apps Step 6 set up. Step 6.45 pushes the production env
  // onto them, once every value this run writes is in .env.production.
  let coolifyApps: Awaited<ReturnType<typeof runCoolifySetup>>["apps"] = [];
  // Optional-step bookkeeping. Every deferrable step appends here
  // instead of throwing, so the run always reaches the Done banner and
  // the user gets one list of what's still outstanding plus the exact
  // command per item.
  const configuredSteps: string[] = [];
  const deferredSteps: DeferredStep[] = createPreflightDeferrals.map((step) => ({
    ...step,
    command: step.command.replace(/^hatchkit add \S+ /, `hatchkit add ${config.name} `),
  }));
  /** Deferral keys this run *completed* — cleared out of the manifest
   *  so a resumed create doesn't keep reporting a step as pending. */
  const resolvedStepKeys: string[] = [];

  try {
    // Step 1: Scaffold app repo
    if (config.scaffoldRepo) {
      scaffoldResult = await scaffoldApp(config, appDir);
      ledger?.record({ kind: "scaffold", path: appDir });
      if (scaffoldResult.dotenvx) {
        ledger?.record({
          kind: "keychain",
          account: SECRET_KEYS.dotenvxPrivateKey(config.name),
        });
      }
      const { ports } = scaffoldResult;
      console.log(
        chalk.dim(
          `  Ports: server=${ports.server}, client=${ports.client}` +
            (ports.nativeHmr ? `, native HMR=${ports.nativeHmr}` : ""),
        ),
      );
      if (scaffoldResult.dotenvx) {
        const { printDotenvxSummary } = await import("./scaffold/dotenvx.js");
        printDotenvxSummary(scaffoldResult.dotenvx, config.name);
      }

      // Auto-provision selected project-scoped services
      // through the same machinery used by `hatchkit add`, so create,
      // adopt, and existing-project provisioning stay aligned.
      //
      // Optional services never abort the create: runProvision turns a
      // declined credential prompt or a failing provider call into a
      // deferral (recorded in .hatchkit.json + reported below) and
      // carries on with the next one. Only genuinely fatal problems
      // still throw out to the ledger/rollback handler.
      if (provisionServices.length > 0 && !config.dryRun) {
        try {
          const provisionResult = await runProvision({
            baseName: config.name,
            services: provisionServices,
            domain: config.domain,
            surfaces: {
              mode: config.surfaces,
              projectDir: appDir,
              serverEnvDir:
                config.surfaces === "static" ? undefined : join(appDir, "packages/server"),
              clientEnvDir:
                config.surfaces === "backend" ? undefined : join(appDir, "packages/client"),
            },
            emailForwarding: config.emailForwarding?.enabled
              ? {
                  addresses: config.emailForwarding.addresses,
                  catchAll: config.emailForwarding.catchAll,
                }
              : undefined,
            // One combined "what got configured / what's still pending"
            // block is printed at the very end of create instead.
            printSummary: false,
            onProvisioned: (event) => {
              if (ledger) recordProvisionedEvent(ledger, event);
            },
          });
          configuredSteps.push(...provisionResult.configured.map((s) => labelForService(s)));
          deferredSteps.push(...provisionResult.deferred);
          provisionedGlitchtip = provisionResult.glitchtip;
          provisionedPlausible = provisionResult.plausible;
        } catch (err) {
          console.log(
            chalk.yellow(`  Couldn't auto-provision services: ${(err as Error).message}`),
          );
          console.log(
            chalk.dim(
              `  Run \`hatchkit add ${config.name} ${provisionServices.join(",")}\` once providers are reachable.`,
            ),
          );
        }
      }

      // Stripe: walk the user through pasting per-project keys (sk + pk
      // for test + live), create a webhook endpoint per mode in the
      // project's own account (its key, or the organization key), and
      // persist:
      //   · sandbox creds  → .env.development.local (plaintext, gitignored)
      //   · live creds     → .env.production  (dotenvx-encrypted)
      // Each created endpoint goes on the run ledger so destroy deletes
      // it. Skipped for static (no server runtime).
      //
      // Optional throughout: skipping the key prompts (or a Stripe API
      // failure) writes CHANGE_ME placeholders + a recipe comment and
      // records a deferral. The same helper backs
      // `hatchkit add <project> stripe`, so the follow-up command in
      // the summary resumes exactly here.
      if (
        config.features.includes("stripe") &&
        config.surfaces !== "static" &&
        !deferredSteps.some((step) => step.key === "stripe")
      ) {
        const { wireStripeForProject } = await import("./provision/stripe-wiring.js");
        const stripeResult = await wireStripeForProject({
          projectName: config.name,
          domain: config.domain,
          serverEnvDir: join(appDir, "packages/server"),
          envLabelPrefix: "packages/server",
          onLedgerStep: (step) => ledger?.record(step),
        });
        const { saveStripeAccounts } = await import("./provision/stripe-setup.js");
        saveStripeAccounts(appDir, stripeResult.accounts);
        if (stripeResult.configured) {
          configuredSteps.push("Stripe (payments)");
          resolvedStepKeys.push(STANDALONE_STEP_KEYS.stripe);
        }
        if (stripeResult.deferred) deferredSteps.push(stripeResult.deferred);
      }
    }

    if (config.dryRun) {
      // Coolify mode previews the Terraform tfvars + Coolify env that
      // would be written. The static hosts and scaffold-only have
      // nothing equivalent — neither reads env, and scaffold-only
      // writes no infra.
      if (config.deploymentMode === "coolify") {
        scaffoldInfra(config, infraRoot, {
          serverPort: scaffoldResult?.ports.server,
          clientPort: scaffoldResult?.ports.client,
        });
      } else if (config.deploymentMode === "cloudflare") {
        console.log(
          chalk.dim(
            "  · cloudflare mode — would write `wrangler.jsonc`, `.node-version`,\n" +
              "    `packages/client/public/_headers` and `.github/workflows/deploy.yml`,\n" +
              "    set the CLOUDFLARE_* repo secrets, and attach the custom domain only if\n" +
              "    the hostname has no existing DNS records.",
          ),
        );
      } else if (config.deploymentMode === "gh-pages") {
        console.log(
          chalk.dim(
            "  · gh-pages mode — would write `.github/workflows/gh-pages.yml`, patch `next.config`,\n" +
              "    write CNAME, enable Pages, configure DNS, and wait for the Let's Encrypt cert.",
          ),
        );
      }
      console.log(chalk.green("\n  ✓ Dry run complete. No changes were made.\n"));
      return;
    }

    // Step 2: Install deps. The decision was captured upfront (in the
    // stepper) so the user can walk away — no mid-scaffold prompt here.
    // Required for the initial commit to pick up the lockfile delta and
    // for the user to `pnpm dev` immediately.
    if (config.scaffoldRepo && config.installDeps) {
      const hasPnpm = await execOk("pnpm", ["--version"]);
      if (!hasPnpm) {
        console.log(
          chalk.yellow(
            "  pnpm not found on PATH — skipping install step. Install deps with your preferred tool once available.",
          ),
        );
      } else {
        const res = await exec("pnpm", ["install"], {
          cwd: appDir,
          spinner: "Installing dependencies...",
        });
        if (res.exitCode === 0) {
          installedDeps = true;
        } else {
          console.log(chalk.yellow("  pnpm install failed — continuing anyway."));
        }
      }
    } else if (config.scaffoldRepo && (await execOk("pnpm", ["--version"]))) {
      // No install, but the lockfile still has to match: features add
      // dependencies the starter's lockfile lacks, and the first CI run
      // installs with --frozen-lockfile. Resolving only, no node_modules.
      const res = await exec("pnpm", ["install", "--lockfile-only", "--ignore-scripts"], {
        cwd: appDir,
        spinner: "Updating pnpm-lock.yaml (no install)...",
      });
      if (res.exitCode !== 0) {
        console.log(
          chalk.yellow(
            "  Could not update pnpm-lock.yaml — run `pnpm install` before the first push, or CI's frozen install fails.",
          ),
        );
      }
    }

    // The project's own tRPC contract snapshot. It runs before the initial
    // commit, so the first commit carries it. The scaffold removed the
    // starter's copy, which records a different router, and only the installed
    // project can write this one. See features/client-core/snapshot.ts.
    if (installedDeps && config.features.includes("client-core")) {
      const { emitContractSnapshot } = await import("./features/client-core/index.js");
      if (!(await emitContractSnapshot(appDir))) {
        console.log(chalk.yellow("  contract:emit failed — continuing anyway."));
      }
    }

    // Step 3: Git + GitHub — must run BEFORE scaffoldInfra so the repo
    // URL can be threaded into the Coolify env (GITHUB_REPO_URL).
    let repoUrl: string | null = null;
    if (config.scaffoldRepo) {
      repoUrl = await setupGitHub(config, appDir);
      // A reused repo existed before this run: never ledger it, or
      // `hatchkit destroy` would `gh repo delete` someone's history.
      if (repoUrl && !config.reuseGithubRepo) {
        // Strip the https://github.com/ prefix so the recorded value is
        // gh-CLI-friendly (`gh repo delete <owner>/<repo>`).
        const slug = repoUrl.replace(/^https?:\/\/github\.com\//, "");
        ledger?.record({ kind: "github", repo: slug });
      }
    }

    // Step 4: Generate infra configs (with repo URL + ports baked in).
    const infraResult = scaffoldInfra(config, infraRoot, {
      repoUrl: repoUrl ?? undefined,
      serverPort: scaffoldResult?.ports.server,
      clientPort: scaffoldResult?.ports.client,
    });
    if (infraResult.tfvarsPath) {
      ledger?.record({ kind: "tfvars", path: infraResult.tfvarsPath });
    }
    if (infraResult.coolifyEnvPath) {
      ledger?.record({ kind: "coolifyEnv", path: infraResult.coolifyEnvPath });
    }

    // Step 5: Terraform (DNS + optionally server). Coolify-only —
    // gh-pages handles its own DNS via `runPagesSetupProgrammatic`
    // a few steps down, and `scaffold-only` skips deploy entirely.
    if (config.runDeployment && config.deploymentMode === "coolify") {
      const tfResult = await runTerraform(config, infraRoot);
      if (tfResult.applied) {
        ledger?.record({
          kind: "terraformApplied",
          stackDir: tfResult.applied.stackDir,
          tfvarsPath: tfResult.applied.tfvarsPath,
        });
      }
    }

    // Step 6: Coolify setup. Only runs in coolify mode; gh-pages has
    // no Coolify app to provision (the site lives on GitHub's CDN).
    if (config.runDeployment && config.deploymentMode === "coolify") {
      const coolifyResult = await runCoolifySetup(config, {
        repoUrl: repoUrl ?? undefined,
        serverPort: scaffoldResult?.ports.server,
        clientPort: scaffoldResult?.ports.client,
        isPrivateRepo: isCreatedGithubRepoPrivate(config),
        preresolvedGithubSource: config.coolifyGithubSource,
        // Lets routing read the scaffolded compose file so it can only
        // ever name services that exist — a phantom service name is
        // accepted by Coolify and then 503s every request.
        projectDir: appDir,
        // `--yes` accepts the native-client TRUSTED_ORIGINS diff too.
        assumeYes: nonInteractive,
      });
      const backupDatabases: Array<{ uuid: string; kind: "postgres" | "mongo" | "redis" }> = [];
      let backupDatabaseProvisioningFailed = false;
      // Order matters: rollback iterates the ledger in REVERSE, so we
      // record parent-before-child (project before app). Otherwise
      // reverse iteration tries to delete the project before the app
      // and Coolify rejects with `Project has resources, so it cannot
      // be deleted.` Same invariant applied in adopt.ts.
      if (coolifyResult.projectCreated) {
        ledger?.record({ kind: "coolifyProject", uuid: coolifyResult.projectUuid });
      }
      // Record EVERY app the run created (split topology creates two);
      // recording only the primary would strand the other on rollback.
      for (const app of coolifyResult.apps) {
        if (app.created) ledger?.record({ kind: "coolifyApp", uuid: app.uuid });
      }
      coolifyApps = coolifyResult.apps;

      // Terraform owns the bare domain's DNS record. Anything the
      // topology adds on top (api.<domain> under `split`) isn't in the
      // tfvars, so surface it rather than letting the user discover a
      // dead subdomain after the first deploy.
      if (coolifyResult.extraDnsHostnames.length > 0) {
        console.log(
          chalk.yellow(
            `\n  ⚠ ${config.topology ?? "single-origin"} topology needs extra DNS records:`,
          ),
        );
        for (const host of coolifyResult.extraDnsHostnames) {
          console.log(
            chalk.dim(
              `      A ${host}  →  ${config.serverIpv4 ?? "<Coolify server public IP>"}  (proxied ON)`,
            ),
          );
        }
        console.log(chalk.dim(`      Verify: dig +short ${coolifyResult.extraDnsHostnames[0]}`));
      }

      // Provision a per-project DB container on Coolify when the user
      // picked that path. Best-effort: a failure here doesn't undo the
      // app deploy — we surface clear instructions instead. Engine
      // dispatch follows config.dbEngine (default "mongodb"); the
      // legacy `mongodbProvider` field is read as a fallback for
      // pre-postgres presets.
      // `split` forces Coolify-managed datastores: the two apps sit on
      // separate Docker networks, so a mongo/redis declared in either
      // half's compose is unreachable from the other. The generated
      // per-half compose files reflect that — the server reads
      // MONGODB_URI / REDIS_URL from env with no in-stack fallback —
      // so provisioning them is not optional here.
      // The image runtime forces them too: Coolify runs no compose file
      // for an image app, so there is nowhere for an in-stack mongo to
      // live. See `needsManagedDatastores` in deploy/routing.ts.
      const { needsManagedDatastores } = await import("./deploy/routing.js");
      const managedOnly = needsManagedDatastores({
        topology: config.topology,
        runtime: config.coolifyRuntime,
        surfaces: config.surfaces,
      });
      const dbProvider = managedOnly ? "coolify" : (config.dbProvider ?? config.mongodbProvider);
      if (managedOnly && (config.dbProvider ?? config.mongodbProvider) !== "coolify") {
        console.log(
          chalk.dim(
            config.topology === "split"
              ? "  · split topology: provisioning Coolify-managed datastores (the two apps don't share a Docker network)."
              : "  · image runtime: provisioning Coolify-managed datastores (each app is one container; there is no compose stack).",
          ),
        );
      }
      if (dbProvider === "coolify" && config.scaffoldRepo) {
        try {
          const serverEnvDir = join(appDir, "packages/server");
          if (config.dbEngine === "postgres") {
            const { provisionCoolifyPostgres } = await import("./deploy/coolify-postgres.js");
            const pgResult = await provisionCoolifyPostgres(config, serverEnvDir);
            ledger?.record({ kind: "coolifyDb", uuid: pgResult.databaseUuid });
            backupDatabases.push({ uuid: pgResult.databaseUuid, kind: "postgres" });
          } else {
            const { provisionCoolifyMongo } = await import("./deploy/coolify-mongo.js");
            const mongoResult = await provisionCoolifyMongo(config, serverEnvDir);
            ledger?.record({ kind: "coolifyDb", uuid: mongoResult.databaseUuid });
            backupDatabases.push({ uuid: mongoResult.databaseUuid, kind: "mongo" });
          }
          // Redis is only provisioned when the datastores must be
          // managed — under a compose `single-origin` it's a service in
          // the project's own compose, reachable at redis://redis:6379
          // with nothing to create.
          if (
            managedOnly &&
            config.features.some((feature) => feature === "websocket" || feature === "client-core")
          ) {
            const { provisionCoolifyRedis } = await import("./deploy/coolify-redis.js");
            const redisResult = await provisionCoolifyRedis(config, serverEnvDir);
            ledger?.record({ kind: "coolifyDb", uuid: redisResult.databaseUuid });
            backupDatabases.push({ uuid: redisResult.databaseUuid, kind: "redis" });
          }
        } catch (err) {
          const engineLabel = config.dbEngine === "postgres" ? "Postgres" : "MongoDB";
          backupDatabaseProvisioningFailed = true;
          const uriVar = config.dbEngine === "postgres" ? "POSTGRES_URL" : "MONGODB_URI";
          console.log(
            chalk.yellow(`  Couldn't auto-provision ${engineLabel}: ${(err as Error).message}`),
          );
          console.log(
            chalk.dim(
              `  Create one manually in Coolify: New → Database → ${engineLabel},\n` +
                `  then set ${uriVar} on the app's env (or run\n` +
                `  \`dotenvx set ${uriVar} <url> -f packages/server/.env.production\`).`,
            ),
          );
        }
      }

      if (config.scaffoldRepo && config.surfaces !== "static") {
        const {
          createBackupProject,
          registerBackupProject,
          saveBackupRegistration,
          shouldRegisterBackups,
        } = await import("./backups/register.js");
        if (shouldRegisterBackups(coolifyResult.serverUuid)) {
          let recoveryCommand = "hatchkit backup plan --json";
          try {
            if (dbProvider !== "coolify")
              throw new Error(
                "External database selected; register its actual data source explicitly before claiming backup coverage.",
              );
            if (backupDatabaseProvisioningFailed)
              throw new Error(
                "Database provisioning did not finish; complete it before registering backups.",
              );
            const { readComposeFile } = await import("./utils/compose.js");
            const project = createBackupProject({
              name: config.name,
              managed: backupDatabases,
              ...(!managedOnly
                ? {
                    composeAppUuid: coolifyResult.appUuid,
                    composeServices: readComposeFile(appDir)?.services,
                  }
                : {}),
            });
            const policyPath = saveBackupRegistration(project, coolifyResult.serverUuid);
            recoveryCommand = `hatchkit backup register --config '${policyPath.replace(/'/g, "'\\''")}'`;
            await registerBackupProject(project, { serverUuid: coolifyResult.serverUuid });
            console.log(
              chalk.green(
                "  ✓ Daily R2 backups registered; first successful run remains pending deployment.",
              ),
            );
          } catch (error) {
            deferredSteps.push(
              deferralForStep({
                key: "project-backups",
                label: "Project data backups",
                kind: "failed",
                reason: (error as Error).message,
                command: recoveryCommand,
              }),
            );
            console.log(
              chalk.yellow(`  Backup registration needs attention: ${(error as Error).message}`),
            );
          }
        } else {
          deferredSteps.push(
            deferralForStep({
              key: "project-backups",
              label: "Project data backups",
              kind: "failed",
              reason: "Automatic backups are not configured for this server.",
              command: "hatchkit backup plan --json",
            }),
          );
          console.log(
            chalk.yellow("  Backups pending: configure this server and register its data sources."),
          );
        }
      }

      // Push the dotenvx private key to Coolify so the starter's server
      // can decrypt .env.production at runtime. Best-effort — if the
      // Coolify app doesn't exist yet (race with the stack script), we
      // print the manual command instead of failing the whole flow.
      if (scaffoldResult?.dotenvx) {
        try {
          // Every app this run provisioned except a client half. The
          // keychain key is the server's (packages/server/.env.keys), and
          // the client image never decrypts anything: its .dockerignore
          // keeps every .env.* out. A client holding the key would hold
          // every server secret the committed ciphertext carries.
          for (const app of coolifyResult.apps) {
            if (app.role === "client") continue;
            await pushProjectKeyToCoolify(config.name, { appName: app.name });
          }
        } catch (err) {
          console.log(chalk.yellow(`  Couldn't auto-push dotenvx key: ${(err as Error).message}`));
          deferredSteps.push(
            deferralForStep({
              key: "keys-push-coolify",
              label: "dotenvx key → Coolify",
              kind: "failed",
              reason: (err as Error).message,
              command: `hatchkit keys push ${config.name}`,
            }),
          );
        }
      }

      // Set the GH Actions deploy secrets so the starter's
      // build-and-deploy.yml workflow can hit Coolify on push.
      // Mirrors the same flow `hatchkit adopt` runs: discover the
      // matching Coolify app(s) by name, mint each one's deploy hook and
      // push COOLIFY_BASE_URL + the per-app uuid/secret/repo/branch. No
      // Coolify API token goes to the repo.
      // Best-effort — failures print a manual recipe.
      if (repoUrl && config.scaffoldRepo) {
        try {
          const { findCoolifyAppsForProject } = await import("./deploy/coolify-app.js");
          const {
            deployAppsFromRouted,
            ghSecretExists,
            repoSlugFromRemote,
            setCoolifyDeploySecrets,
          } = await import("./deploy/gh-actions-secrets.js");
          const slug = repoSlugFromRemote(repoUrl);
          // The apps this run just created or reconciled, with their roles.
          // Looking them up by name again went by topology alone and found
          // only the server of an image-runtime `single-origin` project,
          // which routes its client as a second app: the client then never
          // received a deploy trigger and answered 503.
          const apps =
            coolifyApps.length > 0
              ? deployAppsFromRouted(coolifyApps)
              : await findCoolifyAppsForProject(config.name, config);
          if (slug) {
            if (apps.length > 0) {
              await setCoolifyDeploySecrets({
                projectDir: appDir,
                repoSlug: slug,
                apps,
              });
            } else {
              console.log(
                chalk.dim(
                  `  · No Coolify app named "${config.name}" / "${config.name}-server" / "${config.name}-client" / "${config.name}-web" found — skipping Coolify deploy secret push.`,
                ),
              );
            }
            // A static scaffold has no server env, so it has a dotenvx key
            // only when a provisioner minted one for the client's env
            // (Plausible's tracker config, say). No key there is the
            // expected state, not a failure to report.
            const { getSecret } = await import("./utils/secrets.js");
            const hasKey =
              config.surfaces !== "static" ||
              Boolean(await getSecret(SECRET_KEYS.dotenvxPrivateKey(config.name)));
            if (hasKey) {
              const secretName = "DOTENV_PRIVATE_KEY_PRODUCTION";
              const preExisted = await ghSecretExists(appDir, slug, secretName);
              await pushProjectKeyToGh(config.name, slug);
              if (!preExisted) {
                ledger?.record({ kind: "ghActionsSecret", repo: slug, name: secretName });
              }
            } else {
              console.log(
                chalk.dim(
                  "  · Static project with no dotenvx key — no DOTENV_PRIVATE_KEY_PRODUCTION to set.",
                ),
              );
            }
          }
        } catch (err) {
          console.log(
            chalk.yellow(`  Couldn't push GH Actions deploy secrets: ${(err as Error).message}`),
          );
        }
      }
    }

    // Step 6.25 (gh-pages only): run Pages setup. Writes the
    // .github/workflows/gh-pages.yml + CNAME file locally and wires
    // the remote side (enable Pages, register cname, configure DNS,
    // poll for the Let's Encrypt cert, flip https_enforced). Must
    // happen BEFORE push so the new files land in the first push and
    // the workflow runs immediately.
    if (
      config.deploymentMode === "gh-pages" &&
      config.scaffoldRepo &&
      config.runDeployment &&
      repoUrl
    ) {
      const { runPagesSetupProgrammatic } = await import("./deploy/pages.js");
      const { exec: bashExec } = await import("./utils/exec.js");
      // The scaffold's `pruneToClientOnly` rewrites the root build
      // script to `pnpm --filter @starter/shared run build && pnpm
      // --filter @starter/client run build` — runs from the repo
      // root, outputs to `packages/client/out/` (after the Pages-
      // mode Next config patch sets `output: "export"`).
      const detected = {
        kind: "node-build" as const,
        publishDir: "packages/client/out",
        packageManager: "pnpm" as const,
        buildScript: "build",
        workDir: "",
      };
      const slug = repoUrl.replace(/^https?:\/\/github\.com\//, "");
      try {
        const { pageUrl } = await runPagesSetupProgrammatic(appDir, {
          detected,
          domain: config.domain,
        });
        ledger?.record({
          kind: "ghPages",
          repo: slug,
          projectDir: appDir,
          cname: config.domain,
        });
        // Commit the workflow + CNAME file before the push step
        // below picks up the staged changes. Empty diffs (e.g. re-
        // running on an idempotent state) just produce a no-op commit.
        const { stageAllSafely } = await import("./utils/git-safety.js");
        await stageAllSafely(appDir, { project: config.name });
        const status = await bashExec("git", ["status", "--porcelain"], {
          cwd: appDir,
          silent: true,
        });
        if (status.stdout.trim()) {
          await bashExec("git", ["commit", "-m", "ci: GitHub Pages setup"], {
            cwd: appDir,
            silent: true,
          });
        }
        console.log(chalk.green(`  ✓ GitHub Pages will publish at ${pageUrl}`));
      } catch (err) {
        console.log(chalk.yellow(`  Couldn't auto-wire GitHub Pages: ${(err as Error).message}`));
        deferredSteps.push(
          deferralForStep({
            key: "gh-pages",
            label: "GitHub Pages wiring",
            kind: "failed",
            reason: (err as Error).message,
            command: `cd ${appDir} && hatchkit gh-pages`,
          }),
        );
      }
    }

    // Step 6.3 (cloudflare only): wire Cloudflare Workers. Writes
    // wrangler.jsonc / .node-version / _headers / deploy.yml (the
    // scaffold already did, so these are no-ops) and pushes the repo
    // secrets the workflow needs. Must happen BEFORE the push so the
    // workflow's first run already has its credentials — otherwise it
    // fails once and needs a manual re-run.
    if (
      config.deploymentMode === "cloudflare" &&
      config.scaffoldRepo &&
      config.runDeployment &&
      repoUrl
    ) {
      const { runCloudflareSetupProgrammatic } = await import("./deploy/cloudflare.js");
      const { exec: bashExec } = await import("./utils/exec.js");
      try {
        const { siteUrl } = await runCloudflareSetupProgrammatic(appDir, {
          domain: config.domain,
          workerName: config.name,
          ledger: ledger ?? undefined,
        });
        const { stageAllSafely } = await import("./utils/git-safety.js");
        await stageAllSafely(appDir, { project: config.name });
        const status = await bashExec("git", ["status", "--porcelain"], {
          cwd: appDir,
          silent: true,
        });
        if (status.stdout.trim()) {
          await bashExec("git", ["commit", "-m", "ci: Cloudflare Workers setup"], {
            cwd: appDir,
            silent: true,
          });
        }
        console.log(chalk.green(`  ✓ Cloudflare will publish at ${siteUrl}`));
      } catch (err) {
        console.log(chalk.yellow(`  Couldn't auto-wire Cloudflare: ${(err as Error).message}`));
        console.log(
          chalk.dim(`  Run \`hatchkit cloudflare\` from ${appDir} once the issue is resolved.`),
        );
      }
    }

    // Step 6.4: GlitchTip DSN → Coolify SENTRY_DSN on the server app
    // and the NEXT_PUBLIC_SENTRY_DSN repo variable. The env files alone
    // don't reach production: the compose file gives Coolify an EMPTY
    // SENTRY_DSN, which hides .env.production, and the client build
    // reads the repo variable. Not at Step 1, where the DSN is minted:
    // neither the server app nor the repo exists there. Before the push,
    // so the first build and the first boot already carry it. A target
    // left without it (no deploy this run, no GitHub repo, a failed
    // write) becomes one deferred step. See provision/glitchtip-delivery.ts.
    if (provisionedGlitchtip) {
      const { deliverProvisionedDsn } = await import("./provision/glitchtip-delivery.js");
      const { followUp } = await deliverProvisionedDsn({
        project: config.name,
        projectDir: provisionedGlitchtip.projectDir ?? appDir,
        server: provisionedGlitchtip.server,
        client: provisionedGlitchtip.client,
        write: true,
        firstDeployPending: true,
      });
      if (followUp) deferredSteps.push(deferralForStep(followUp));
    }
    // The Plausible site, likewise: the client build reads the repo
    // variables, so they are set before the first push builds it. See
    // provision/plausible-delivery.ts.
    if (provisionedPlausible) {
      const { deliverProvisionedPlausible } = await import("./provision/plausible-delivery.js");
      await deliverProvisionedPlausible(provisionedPlausible, { projectDir: appDir, write: true });
    }

    // Step 6.45: commit what the steps after the initial commit wrote
    // (the database URL in .env.production, manifest updates), then push
    // the production env onto every Coolify app. Both before the push:
    // the image does not contain .env.production, so the first deploy's
    // server boots with Coolify's env or with nothing. Without this a
    // fresh fullstack project died at boot on its missing MONGODB_URI
    // and failed its first CI deploy. See deploy/env-push.ts.
    if (config.scaffoldRepo) {
      const { commitDeployWiring } = await import("./deploy/github.js");
      try {
        const files = await commitDeployWiring(appDir, config.name);
        if (files.length > 0) {
          console.log(
            chalk.green(`  ✓ Committed ${files.length} file(s) the deploy wiring wrote`) +
              chalk.dim(` (${files.join(", ")})`),
          );
        }
      } catch (err) {
        console.log(
          chalk.yellow(`  Couldn't commit the deploy wiring's files: ${(err as Error).message}`),
        );
        deferredSteps.push(
          deferralForStep({
            key: "commit-deploy-wiring",
            label: "Commit files written after the initial commit",
            kind: "failed",
            reason: (err as Error).message,
            command: `cd ${appDir} && git status`,
            hint: [
              "Commit the changed files (never .env.keys or a *.local env file), then `git push`.",
            ],
          }),
        );
      }
    }
    if (coolifyApps.length > 0) {
      const envFollowUp = `cd ${appDir} && hatchkit sync --deploy`;
      try {
        const { pushProductionEnv } = await import("./deploy/env-push.js");
        const { CoolifyApi } = await import("./utils/coolify-api.js");
        const coolifyCfg = await getCoolifyConfig();
        if (!coolifyCfg) throw new Error("Coolify is not configured.");
        const outcome = await pushProductionEnv({
          api: new CoolifyApi({ url: coolifyCfg.url, token: coolifyCfg.token }),
          projectDir: appDir,
          project: { name: config.name, domain: config.domain, surfaces: config.surfaces },
          apps: coolifyApps,
        });
        if (outcome && outcome.errors.length > 0) {
          deferredSteps.push(
            deferralForStep({
              key: "coolify-env",
              label: "Production env → Coolify",
              kind: "failed",
              reason: outcome.errors.join("; "),
              command: envFollowUp,
            }),
          );
        } else if (outcome) {
          configuredSteps.push(`Production env → Coolify (${outcome.relPath})`);
        }
      } catch (err) {
        console.log(chalk.yellow(`  Couldn't push the production env: ${(err as Error).message}`));
        deferredSteps.push(
          deferralForStep({
            key: "coolify-env",
            label: "Production env → Coolify",
            kind: "failed",
            reason: (err as Error).message,
            command: envFollowUp,
          }),
        );
      }
    }

    // Step 6.5: push the working branch to origin. Done AFTER Coolify
    // wiring + Actions-secret upserts so the workflow's first run
    // already has the secrets it needs to deploy. setupGitHub above
    // created the repo + `origin` but deliberately skipped the push.
    if (config.scaffoldRepo && config.createGithubRepo && repoUrl) {
      const { pushInitialBranch } = await import("./deploy/github.js");
      const pushed = await pushInitialBranch(appDir, {
        makeDefaultBranch: config.reuseGithubRepo === true,
      });
      if (pushed && config.deploymentMode === "coolify") {
        await configureGhcrForCreate(repoUrl, isCreatedGithubRepoPrivate(config), ledger);
      }
    }

    // Email forwarding (Cloudflare Email Routing) is now wired through
    // the standard provision pipeline at Step 1's runProvision call
    // when the planning-phase Email forwarding step set
    // `config.emailForwarding.enabled = true` (which also adds `"email"`
    // to provisionServices). No mid-exec confirm — answers are
    // collected up-front so the rest of `create` runs unattended.

    // Step 7: Deploy ML services
    if (
      config.runDeployment &&
      deploy.length > 0 &&
      config.gpuPlatforms &&
      config.gpuPlatforms.length > 0
    ) {
      const endpoints = await deployMlServices(
        deploy,
        config.gpuPlatforms,
        SERVICES_ROOT,
        config.customHfModelId,
      );

      // Print env vars to set
      if (Object.keys(endpoints).length > 0) {
        const { mlPlatformUrlEnv } = await import("./scaffold/ml-client.js");
        const knownServices = [
          "3d-extraction",
          "subtitles",
          "image-recognition",
          "background-removal",
          "custom-hf",
        ] as const;
        type KnownService = (typeof knownServices)[number];

        console.log(chalk.bold("\n  ML service endpoints (add to Coolify env):"));
        console.log(chalk.dim(`    ML_BACKEND=${config.gpuPlatforms[0]}`));
        for (const [service, byPlatform] of Object.entries(endpoints)) {
          if (!(knownServices as readonly string[]).includes(service)) continue;
          const svc = service as KnownService;
          // Per-platform URL — the runtime config picks one based on ML_BACKEND.
          for (const [platform, url] of Object.entries(byPlatform)) {
            if (!url) continue;
            console.log(chalk.dim(`    ${mlPlatformUrlEnv(svc, platform as GpuPlatform)}=${url}`));
          }
          // Legacy ENDPOINT for back-compat — points at the default platform.
          const defaultUrl = byPlatform[config.gpuPlatforms[0]];
          if (defaultUrl) {
            console.log(chalk.dim(`    ${mlEnvVarName(svc)}=${defaultUrl}`));
          }
        }
      }
    }
    ledger?.complete();
  } catch (err) {
    // Ctrl+C path: the SIGINT handler is already driving the
    // recipe/rollback flow and will call process.exit when its prompt
    // resolves. Don't run a second cleanup or race it to the exit.
    if (isCancelInProgress()) return;
    if (ledger) {
      await handleCreateFailure(ledger, err);
    } else {
      console.log(chalk.red(`\n  ✗ ${err instanceof Error ? err.message : String(err)}\n`));
    }
    process.exit(1);
  } finally {
    uninstallCancelHandler();
  }

  // What the operational features wrote but could not finish: a
  // repository variable to set, an image-pin variable to create once on
  // the platform, a DNS record for the API host. Printed as its own
  // block because each one is a thing that makes a generated file work,
  // and the per-file lines they came from scrolled off long ago.
  if (scaffoldResult && scaffoldResult.manualSteps.length > 0) {
    console.log(chalk.bold(`\n  Operational layer — ${config.name}`));
    console.log(chalk.dim("  Generated and wired up. These are the parts only you can do:\n"));
    for (const step of scaffoldResult.manualSteps) {
      console.log(`  ${chalk.yellow("·")} ${step}`);
    }
  }

  // Final summary. The deferral block goes first so "what's still
  // outstanding" isn't buried under the next-steps hints — and so a run
  // that skipped three optional steps still reads as a success with a
  // to-do list, not as a half-failure.
  if (configuredSteps.length > 0 || deferredSteps.length > 0) {
    // Fold the create-level steps (Stripe) into the manifest alongside
    // whatever runProvision already recorded, so `hatchkit status` sees
    // the complete picture.
    persistDeferredSteps(appDir, deferredSteps, resolvedStepKeys);
    const block = renderDeferralSummary({
      configured: configuredSteps,
      deferred: deferredSteps,
      title: `Optional steps — ${config.name}`,
    });
    if (block) console.log(block);
  }

  console.log(chalk.bold("\n  ── Done! ─────────────────────────────────────────────────\n"));
  console.log(`  App:       ${chalk.cyan(`https://${config.domain}`)}`);
  // Skip the API line for static — there's no backend, so showing a
  // "/api" URL just confuses the user (and falsely implies a service
  // is listening at that path).
  if (config.surfaces !== "static") {
    console.log(`  API:       ${chalk.cyan(`https://${config.domain}/api`)}`);
  }
  if (config.deploymentMode === "gh-pages") {
    console.log(
      chalk.dim(
        `  Hosting:   GitHub Pages — first build kicks off on push, https cert provisions over the next few minutes.`,
      ),
    );
  }
  if (config.deploymentMode === "cloudflare") {
    console.log(
      chalk.dim(
        `  Hosting:   Cloudflare Workers — first deploy kicks off on push. Click through the\n` +
          `             *.workers.dev preview before pointing the domain at it.`,
      ),
    );
  }
  console.log(`  App dir:   ${chalk.dim(appDir)}`);
  console.log(`  Config:    ${chalk.dim(getConfigPath())}`);

  if (config.scaffoldRepo) {
    if (installedDeps) {
      console.log(chalk.yellow(`\n  Next: cd ${config.name} && pnpm dev`));
    } else {
      console.log(chalk.yellow(`\n  Next: cd ${config.name} && pnpm install && pnpm dev`));
    }
  }

  // No install, or a failed emit: the server's contract test fails until the
  // snapshot exists, so say so here rather than on the first `pnpm test`.
  if (config.scaffoldRepo && config.features.includes("client-core")) {
    const { CONTRACT_SNAPSHOT_PATH } = await import("./features/client-core/index.js");
    if (!existsSync(join(appDir, CONTRACT_SNAPSHOT_PATH))) {
      console.log(
        chalk.yellow(
          "\n  Next (client-core): write the tRPC contract snapshot once, then commit it:",
        ),
      );
      console.log(chalk.dim("    pnpm run contract:emit"));
    }
  }

  if (config.features.includes("mobile")) {
    console.log(chalk.yellow("\n  Next (mobile): generate native projects once:"));
    console.log(chalk.dim("    pnpm cap:add:ios       # requires Xcode"));
    console.log(chalk.dim("    pnpm cap:add:android   # requires Android Studio / SDK"));
  }

  if (config.features.includes("workspaces")) {
    console.log(chalk.yellow("\n  Next (workspaces): tenants, members, roles and invitations."));
    console.log(
      chalk.dim("    Members screen at /members; the invite page is the public /invite/?id=<id>."),
    );
    console.log(
      chalk.dim(
        "    better-auth's /api/auth/organization/* endpoints answer 404 on purpose — the app's",
      ),
    );
    console.log(
      chalk.dim(
        "    own API over packages/server/src/services/membership/ is the only way membership changes.",
      ),
    );
    console.log(
      chalk.dim(
        "    With no mail transport, an invitation still works: the UI shows a copyable link.",
      ),
    );
  }

  if (config.features.includes("desktop")) {
    console.log(
      chalk.yellow("\n  Next (desktop): replace build/icon.png with a 512×512 logo, then:"),
    );
    console.log(chalk.dim("    pnpm icons:desktop     # cross-platform (icon-gen)"));
    console.log(
      chalk.dim("    NEXT_PUBLIC_API_URL=… pnpm electron:preview   # unpacked app in release/"),
    );
    const ids = config.identifiers;
    if (ids) {
      const origin = `${ids.desktopOrigin.scheme}://${ids.desktopOrigin.host}`;
      console.log(
        chalk.yellow("\n  Desktop names that are permanent once you ship a version to anyone:"),
      );
      console.log(
        chalk.dim(
          `    origin ${origin}, profile directory "${ids.slug}", env vars ${ids.envPrefix}_*.\n` +
            "    They key local storage, the single-instance lock and the server's TRUSTED_ORIGINS,\n" +
            "    so changing one later strands every installed copy. See docs: Desktop App.",
        ),
      );
    }
  }

  if (config.features.includes("desktop") || config.features.includes("mobile")) {
    console.log(
      chalk.yellow(
        "\n  Server CORS: native-client origins are in .env.example and, on a Coolify deploy,",
      ),
    );
    console.log(
      chalk.dim(
        "  merged into TRUSTED_ORIGINS on the server app. `hatchkit sync --dry-run` shows the live diff.",
      ),
    );
    // Note: file:// sends Origin: null — not safe with credentials. A
    // custom Electron protocol (app://-) is what needs to be trusted.

    console.log(chalk.yellow("\n  Next (signing): wire installers + store uploads:"));
    console.log(chalk.dim(`    cd ${config.name} && hatchkit signing apply`));
    console.log(
      chalk.dim(
        "  (one-time prereq: hatchkit signing org-init — collects Apple .p12 / .p8, Play SA JSON, Azure SP)",
      ),
    );
  }

  if (config.features.includes("i18n")) {
    console.log(chalk.yellow("\n  Next (i18n): the scaffold shipped English → German."));
    console.log(
      chalk.dim(
        `    ${config.name}/packages/client/src/i18n/messages/de/ holds the German catalogs — read GLOSSARY.de.md first.`,
      ),
    );
    console.log(chalk.dim(`    ${config.name}/docs/i18n.md — the first-paint gate, the`));
    console.log(chalk.dim("    monolingual surfaces, and what never gets localised."));
    console.log(chalk.dim(`    cd ${config.name} && hatchkit add i18n   # add another language`));
  }

  console.log();
}

async function handleUpdate(): Promise<void> {
  const projectDir = resolve(".");
  const dryRun = args.includes("--dry-run");
  const json = args.includes("--json");

  // `--features` makes the one question `update` asks answerable from
  // the command line, the way `hatchkit create --features` already is,
  // so the stepper and the flags can describe the same feature set.
  // Unset means "prompt". An empty value is rejected rather than read as
  // "remove everything" — update never removes.
  const featuresArg = flagValue("--features");
  let desiredFeatures: Feature[] | undefined;
  if (featuresArg !== undefined) {
    const parts = featuresArg
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    const unknown = parts.filter((f) => !KNOWN_FEATURES.includes(f as Feature));
    if (unknown.length > 0) {
      console.error(
        chalk.red(
          `Unknown --features value(s): ${unknown.join(", ")}. Known: ${KNOWN_FEATURES.join(", ")}`,
        ),
      );
      process.exit(1);
    }
    desiredFeatures = parts as Feature[];
  }

  // `--auth-options` answers the account-security multiselect, which a
  // headless run otherwise had no way to reach.
  const authOptionsArg = flagValue("--auth-options");
  let authSecurityOptions: string[] | undefined;
  if (authOptionsArg !== undefined) {
    const { parseAuthSecurityOptionList } = await import(
      "./features/auth-account-security/types.js"
    );
    const parsed = parseAuthSecurityOptionList(authOptionsArg);
    if ("error" in parsed) {
      console.error(chalk.red(parsed.error));
      process.exit(1);
    }
    authSecurityOptions = parsed.options;
  }

  const yes = args.includes("--yes") || args.includes("-y");
  // Presets suppress the prompts. `--yes` on its own still needs a
  // feature set to act on, so it keeps the project's current one — a
  // no-op addition that still applies the unconditional retrofits.
  const presets =
    desiredFeatures !== undefined || yes || authSecurityOptions !== undefined
      ? {
          ...(desiredFeatures !== undefined ? { desiredFeatures } : {}),
          confirmAddFeatures: true,
          ...(authSecurityOptions !== undefined ? { authSecurityOptions } : {}),
        }
      : undefined;

  const result = await runUpdate(projectDir, {
    dryRun,
    // `--force` only widens what a feature ADD may replace in package.json
    // (scripts, dependency pins). Owned operational files and recognized security migrations can be refreshed.
    force: args.includes("--force"),
    ...(presets ? { presets } : {}),
  });

  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (result.dryRun) return;
  if (result.added.length > 0) {
    console.log(chalk.green(`\n  ✓ Added features: ${result.added.join(", ")}`));
    console.log(chalk.yellow("  Run `pnpm install` to pick up the new dependencies."));
  }
  if (result.removed.length > 0) {
    console.log(chalk.yellow(`  ⚠ Removal requested but skipped: ${result.removed.join(", ")}`));
  }
  // The same pointer `hatchkit create` prints for the same feature set.
  // A wrapper reached through `update` ships the identical unsigned
  // release workflow, so it needs the identical next step.
  if (result.added.some((f) => f === "desktop" || f === "mobile")) {
    console.log(chalk.bold("\n  Next (signing): wire installers + store uploads"));
    console.log(chalk.dim("    hatchkit signing apply"));
  }
}

async function handleServer(): Promise<void> {
  const sub = args[1];
  if (sub !== "add") {
    console.log("Usage: hatchkit server add [--yes] [--dry-run] [--server-dir <path>]");
    console.log("Run `hatchkit help server` for details.");
    process.exit(1);
  }
  const { runServerAdd } = await import("./scaffold/server-add.js");
  const result = await runServerAdd(resolve("."), {
    yes: args.includes("--yes") || args.includes("-y"),
    dryRun: args.includes("--dry-run"),
    serverDir: flagValue("--server-dir"),
    sharedDir: flagValue("--shared-dir"),
  });

  if (args.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (result.dryRun) {
    console.log(chalk.yellow("  --dry-run — no files were changed."));
  }
  if (result.created.length > 0) {
    console.log(chalk.green(`  ✓ Created: ${result.created.join(", ")}`));
  }
  if (result.updated.length > 0) {
    console.log(chalk.green(`  ✓ Updated: ${result.updated.join(", ")}`));
  }
  if (result.reused.length > 0) {
    console.log(chalk.dim(`  · Reused existing: ${result.reused.join(", ")}`));
  }
  for (const warning of result.warnings) {
    console.log(chalk.yellow(`  ! ${warning}`));
  }
  if (result.skipped.length > 0 && !result.changed) {
    console.log(chalk.dim(`  · ${result.skipped.join(", ")}`));
  }
  if (result.nextSteps.length > 0) {
    console.log(chalk.bold("\n  Next:"));
    for (const step of result.nextSteps) console.log(`    ${step}`);
  }
}

async function handleConfig(): Promise<void> {
  const subcommand = args[1];

  switch (subcommand) {
    case "add": {
      const provider = args[2];
      if (!provider) {
        console.log("Usage: hatchkit config add <provider>");
        console.log(
          "Providers: coolify, coolify-github-app, ghcr, hetzner, cloudflare, dns, cloudflare-workers, s3, modal, runpod, hf, replicate, glitchtip, plausible, listmonk, ses, search-console, stripe",
        );
        return;
      }
      // Handle provider setup based on name
      const gpuPlatforms = ["modal", "runpod", "hf", "replicate"] as const;
      type GpuPlatformName = (typeof gpuPlatforms)[number];
      const isGpuPlatform = (p: string): p is GpuPlatformName =>
        (gpuPlatforms as readonly string[]).includes(p);

      switch (provider) {
        case "coolify":
        case "coolify-github-app":
        case "hetzner":
        case "dns":
        case "cloudflare":
        case "cloudflare-workers":
        case "glitchtip":
        case "plausible":
        case "ses":
        case "search-console":
        case "stripe":
          await reconfigureProvider(provider);
          break;
        case "ghcr": {
          // `--manual` forces the legacy paste flow for users who want a
          // machine PAT separate from the gh CLI session (e.g. an SSO'd
          // org token, or a CI machine where gh isn't logged in).
          // Otherwise hatchkit derives the pull token from `gh` directly.
          const manual = args.includes("--manual");
          await reconfigureProvider("ghcr", { manual });
          break;
        }
        case "listmonk": {
          // `hatchkit config add listmonk --deploy` walks the user
          // through deploying Listmonk on Coolify before the regular
          // URL/api-user/token prompts. Plumbed via the opts arg on
          // reconfigureProvider rather than a parallel path so the
          // wipe-then-ensure invariant stays in one place.
          //
          // `--default-from <sender>` only stores the neutral instance
          // default sender; it leaves the credential alone.
          const defaultFrom = flagValue("--default-from");
          if (defaultFrom !== undefined) {
            const { setListmonkDefaultFromEmail } = await import("./config.js");
            setListmonkDefaultFromEmail(defaultFrom);
            console.log(
              defaultFrom.trim()
                ? chalk.green(`  ✓ Listmonk default sender: ${defaultFrom.trim()}`)
                : chalk.green("  ✓ Listmonk default sender cleared"),
            );
            console.log(
              chalk.dim(
                "  Listmonk itself is unchanged. `hatchkit doctor --fix` puts it into Settings → General when the current default is unset or a project's sender.",
              ),
            );
            break;
          }
          const deploy = args.includes("--deploy");
          await reconfigureProvider("listmonk", { deploy });
          break;
        }
        case "s3": {
          // Accept the sub-provider as a positional arg so doctor's
          // recovery hint (`hatchkit config add s3 r2`) is a one-line
          // copy-paste — no interactive picker between the user and
          // re-pasting the rotated token. Falls back to the picker
          // when omitted, for parity with the no-arg menu.
          const sub = args[3];
          const validSubs = ["hetzner", "aws", "r2"] as const;
          type S3Sub = (typeof validSubs)[number];
          let p: S3Sub;
          if (sub && (validSubs as readonly string[]).includes(sub)) {
            p = sub as S3Sub;
          } else if (sub) {
            console.log(chalk.red(`  Unknown S3 sub-provider: ${sub}`));
            console.log(chalk.dim(`  Valid: ${validSubs.join(", ")}`));
            return;
          } else {
            const { select } = await import("@inquirer/prompts");
            p = await select({
              message: "S3 provider:",
              choices: [
                { name: "Hetzner", value: "hetzner" as const },
                { name: "AWS", value: "aws" as const },
                { name: "R2 (Cloudflare)", value: "r2" as const },
              ],
            });
          }
          await reconfigureProvider(`s3.${p}`);
          break;
        }
        default:
          if (!isGpuPlatform(provider)) {
            console.log(chalk.red(`  Unknown provider: ${provider}`));
            console.log(
              chalk.dim(
                "  Valid: coolify, coolify-github-app, ghcr, hetzner, cloudflare, dns, cloudflare-workers, s3, modal, runpod, hf, replicate, glitchtip, plausible, listmonk, ses, search-console, stripe",
              ),
            );
            return;
          }
          await reconfigureProvider(`gpu.${provider}`);
      }
      break;
    }
    case "pause":
    case "resume": {
      const provider = args[2];
      const valid = Object.keys(PAUSABLE_PROVIDERS).join(", ");
      if (!provider || !isPausableProvider(provider)) {
        if (provider) console.log(chalk.red(`  Unknown provider: ${provider}`));
        console.log(
          subcommand === "pause"
            ? '  Usage: hatchkit config pause <provider> --reason "<why>" [--since YYYY-MM-DD]'
            : "  Usage: hatchkit config resume <provider>",
        );
        console.log(chalk.dim(`  Providers: ${valid}`));
        process.exitCode = 1;
        return;
      }
      if (subcommand === "resume") {
        console.log(
          clearProviderPause(provider)
            ? chalk.green(`  ✓ ${provider} resumed — \`hatchkit doctor\` checks it again.`)
            : chalk.dim(`  ${provider} was not paused.`),
        );
        return;
      }
      const reason = flagValue("--reason")?.trim();
      const since = flagValue("--since") ?? new Date().toISOString().slice(0, 10);
      if (!reason) {
        console.log(chalk.red('  --reason "<why>" is required, so doctor can say why it skips.'));
        process.exitCode = 1;
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || Number.isNaN(Date.parse(since))) {
        console.log(chalk.red(`  --since must be a date as YYYY-MM-DD, got ${since}.`));
        process.exitCode = 1;
        return;
      }
      setProviderPause(provider, { reason, since });
      console.log(
        chalk.green(`  ✓ ${provider} paused since ${since}: ${reason}`) +
          chalk.dim(`\n  doctor skips it until \`hatchkit config resume ${provider}\`.`),
      );
      return;
    }
    case "reset": {
      const ok = await confirm({
        message: "Clear ALL CLI config (providers, tokens, ML registry)?",
        default: false,
      });
      if (ok) {
        await resetConfig();
        console.log(chalk.green("  ✓ Config cleared."));
      } else {
        console.log(chalk.dim("  Cancelled."));
      }
      break;
    }
    default: {
      // Show current config status
      const config = getConfig();
      console.log(chalk.bold("\n  Provider Status:\n"));
      console.log(
        `  GitHub:   ${config.providers.github.status === "configured" ? chalk.green("✓") : chalk.red("✗")}`,
      );
      console.log(
        `  Coolify:  ${config.providers.coolify?.status === "configured" ? chalk.green("✓") : chalk.red("✗")}`,
      );
      console.log(
        `  GHCR:     ${config.providers.ghcr?.status === "configured" ? chalk.green(`✓ (${config.providers.ghcr.username ?? ""})`) : chalk.dim("not configured (only needed for private adopt)")}`,
      );
      console.log(
        `  Hetzner:  ${config.providers.hetzner?.status === "configured" ? chalk.green("✓") : chalk.red("✗")}`,
      );
      console.log(
        `  DNS:      ${config.providers.dns?.status === "configured" ? chalk.green(`✓ (${config.providers.dns.provider})`) : chalk.red("✗")}`,
      );

      const s3Providers = Object.keys(config.providers.s3);
      console.log(
        `  S3:       ${s3Providers.length > 0 ? chalk.green(`✓ (${s3Providers.join(", ")})`) : chalk.dim("not configured")}`,
      );

      const gpuProviders = Object.keys(config.providers.gpu);
      console.log(
        `  GPU:      ${gpuProviders.length > 0 ? chalk.green(`✓ (${gpuProviders.join(", ")})`) : chalk.dim("not configured")}`,
      );

      const pauses = Object.entries(getProviderPauses());
      if (pauses.length > 0) {
        console.log(chalk.bold("\n  Paused (doctor skips these):"));
        for (const [id, p] of pauses) {
          console.log(chalk.dim(`    ${id}: since ${p?.since} — ${p?.reason}`));
        }
      }

      const services = getMlServices();
      const serviceCount = Object.keys(services).length;
      console.log(
        `\n  ML Services: ${serviceCount > 0 ? chalk.green(`${serviceCount} registered`) : chalk.dim("none")}`,
      );
      for (const [name, entry] of Object.entries(services)) {
        console.log(chalk.dim(`    ${name}: ${entry.endpoint} (${entry.platform})`));
      }

      console.log(chalk.dim(`\n  Config: ${getConfigPath()}\n`));
    }
  }
}

// Rendered value lists for `printHelp("create")`. Derived from the flag
// parser's allowed sets so the documented values can't drift from the
// ones actually accepted.
const SURFACE_VALUES = KNOWN_SURFACES.join("|");
const DEPLOYMENT_MODE_VALUES = KNOWN_DEPLOYMENT_MODES.join("|");
const DEPLOY_TARGET_VALUES = KNOWN_DEPLOY_TARGETS.join("|");
const SERVER_SIZE_VALUES = KNOWN_SERVER_SIZES.join("|");
const SERVER_LOCATION_VALUES = KNOWN_SERVER_LOCATIONS.join("|");
const DB_ENGINE_VALUES = KNOWN_DB_ENGINES.join("|");
const DB_PROVIDER_VALUES = KNOWN_DB_PROVIDERS.join("|");
const S3_PROVIDER_VALUES = KNOWN_S3_PROVIDERS.join("|");
const EMAIL_INTENT_VALUES = KNOWN_EMAIL_INTENTS.join("|");
const GITHUB_VISIBILITY_VALUES = KNOWN_GITHUB_VISIBILITIES.join("|");
const FEATURE_VALUES = KNOWN_FEATURES.join(", ");
const ANALYTICS_VALUES = KNOWN_ANALYTICS_PROVIDERS.join(", ");
const PROVISION_SERVICE_VALUES = KNOWN_PROVISION_SERVICES.join(", ");
const ML_SERVICE_VALUES = KNOWN_ML_SERVICES.join(", ");
const GPU_PLATFORM_VALUES = KNOWN_GPU_PLATFORMS.join(", ");

/** Help for whatever `command` is, without running any of it. Most
 *  commands are `printHelp` topics; `provision`, `signing`, `i18n` and
 *  `ses` own their usage text, so they are routed by hand. An unmapped
 *  command gets the root help, which is what a typo deserves. */
function printCommandHelp(cmd: string | undefined): void {
  if (cmd === "add" && args.includes("i18n")) {
    printI18nUsage();
    return;
  }
  switch (cmd) {
    case "backup":
      console.log(BACKUP_USAGE);
      return;
    case "host":
      console.log(HOST_USAGE);
      console.log(UPDATES_USAGE);
      return;
    case "audit":
      console.log(AUDIT_USAGE);
      return;
    case "alerts":
      console.log(ALERTS_USAGE);
      return;
    case "map":
      console.log(MAP_USAGE);
      return;
    case "auth":
      console.log(AUTH_USAGE);
      return;
    case "mac-runner":
      console.log(MAC_RUNNER_USAGE);
      return;
    case "infra":
      console.log(INFRA_USAGE);
      return;
    case "provision":
      printProvisionUsage();
      return;
    case "signing":
      printSigningUsage();
      return;
    case "release":
      printReleaseUsage();
      return;
    case "i18n":
      printI18nUsage();
      return;
    case "ses":
      printSesUsage();
      return;
    case "listmonk":
      printListmonkUsage();
      return;
    case "stripe":
      console.log(STRIPE_USAGE);
      return;
    default:
      printHelp(helpTopicForCommand(cmd));
  }
}

function printProvisionUsage(): void {
  console.log("Usage: hatchkit provision s3 [flags]");
  console.log("Provisions Cloudflare R2 buckets for the project in the current directory.\n");
  console.log("Flags:");
  console.log("  --provider r2             Bucket provider (R2 only; defaults to r2)");
  console.log("  --assets-bucket <name>     Override default <project>-assets name");
  console.log("  --with-state-bucket        Also create the private <project>-state bucket");
  console.log(
    "  --state-bucket <name>      Create state bucket with this name (implies --with-state-bucket)",
  );
  console.log(
    "  --public-hostname <host>   Custom domain for the assets bucket (default assets.<domain>)",
  );
  console.log(
    "  --no-custom-domain         Skip custom-domain attempt; use the managed r2.dev URL",
  );
  console.log("  --env-prefix R2|S3|AWS     Override auto-detected env-var prefix");
  console.log("  --no-cron-secret           Skip CRON_SECRET generation");
  console.log(
    "  --cors-origin <url>        Add an origin to the assets-bucket CORS rule (repeatable)",
  );
  console.log(
    '  --cors-allow-all           Set CORS origins to ["*"] (mutually exclusive with --cors-origin)',
  );
  console.log("  --no-cors                  Skip the CORS reconcile step entirely");
  console.log("  --no-cache-rule            Skip the edge Cache Rule for the custom domain");
  console.log(
    "  --trust-buckets            Accept a bucket that already exists as this repository's,",
  );
  console.log(
    "                             once. Without it (or a yes at the prompt) provision stops",
  );
  console.log(
    "                             before changing or minting keys for a bucket that neither",
  );
  console.log(
    "                             hatchkit's run ledger nor its config ties to this repository.",
  );
  console.log("\nUsage: hatchkit provision s3 cache-rule [flags]");
  console.log(
    'Only ensures the zone\'s Cache Rule "hatchkit: cache <host>" for the recorded custom domain',
  );
  console.log(
    "(edge cache eligible, origin cache-control respected, 4xx/5xx never stored). Other rules stay untouched.\n",
  );
  console.log(
    "  --public-hostname <host>   Host to cache (default: the manifest's assets publicUrl)",
  );
  console.log("  --dry-run                  Read the zone's Cache Rules and report; write nothing");
  console.log("  --purge                    Purge the host's cached files after the rule");
  console.log(
    "  --override-bypass          Add the rule even when a bypass rule may match the host",
  );
  console.log(
    "Needs Zone → Cache Rules → Edit (and Zone → Cache Purge → Purge for --purge) on the token.",
  );
}

function printSigningUsage(): void {
  console.log("Usage:");
  console.log("  hatchkit signing org-init [--only apple,google,azure]");
  console.log(
    "  hatchkit signing apply [project-dir] [--platforms windows,ios,android] [--bundle-id <id>] [--app-name <name>] [--repo <owner/repo>] [--no-signing] [--dry-run]",
  );
}

function printI18nUsage(): void {
  console.log(`
  ${chalk.bold("hatchkit add i18n")} — give a scaffolded project a second language

  ${chalk.bold("Usage:")}
    hatchkit add i18n [flags]                 ${chalk.dim("# current directory")}
    hatchkit add <project-dir> i18n [flags]

  ${chalk.bold("What it writes")} ${chalk.dim("(local files only — no provider, DNS, Coolify, Terraform or keychain call)")}:
    packages/client/src/i18n/       locale store, useT, one formatting module,
                                    typed catalogs per namespace per language
    packages/client/src/app/        the pre-paint script + its agreement test
    packages/shared/src/            the one locale resolver + the byte-stable
                                    duration/number helpers
    packages/server/src/i18n/       per-document catalogs for email + PDFs
    docs/i18n.md                    the project's own long-form register
    i18n/GLOSSARY.<locale>.md       voice, terms and false friends, per language

  It also makes a handful of idempotent edits to files the starter ships:
  the root layout (pre-paint script + gate wrapper), globals.css (the gate
  rule), the shared barrel, and the profile schema/model/router so the
  preference syncs per account. Each edit bails when its anchor is missing
  and reports the file as skipped — a hand-edited project degrades to a
  documented manual step, never a corrupted file.

  ${chalk.bold("Flags:")}
    --source-locale <code>       Language the code is written in (default en)
    --target-locales <a,b>       Languages to add. Comma-separated.
    --no-public-pages            Skip the per-language prerendered public pages
    --no-server-catalogs         Skip the email / document catalogs
    --no-pseudo-locale           Skip the development-only pseudo-locale
    --dry-run                    Print the plan, write nothing
    --yes, -y                    Take the defaults for anything not passed

  ${chalk.bold("Safety:")} re-runs are diff-before-write, so a second run reports
  everything unchanged. Your landing page is never overwritten — the
  localised version lands beside it as \`page.i18n.tsx.example\` with a note.
  ${chalk.cyan("docs/i18n.md")} in the generated project explains the first-paint gate,
  which surfaces stay monolingual, and why.
`);
}

function printListmonkUsage(): void {
  console.log(`
  ${chalk.bold("hatchkit listmonk")} — Listmonk helpers

  ${chalk.bold("Subcommands:")}
    ${chalk.cyan("isolation-plan <dir> --account <id> --region <region> --url <https-origin>")}
                       --dry-run prints an offline plan; --output <new-directory>
                       writes a dedicated Listmonk/database/SES-relay staging bundle.
                       --from <mailbox> pins the sender; --reply-to <mailbox> pins replies.
                       No credentials, subscribers, deployments or provider writes.

    ${chalk.cyan("broker [--hostname <host>] [--dry-run]")}
                       Set up the confirm broker once per instance: Listmonk
                       role + API user ${chalk.cyan("hatchkit-confirm-broker")} (subscribers:get_all,
                       subscribers:manage, lists:manage_all) and the Cloudflare
                       Worker hatchkit-listmonk-broker. It adds an existing subscriber
                       to a list the calling project manages, as confirmed, when the
                       project's own add got 403 (the address is on another project's
                       list). --hostname serves it on a Custom Domain in one of your
                       zones (needed behind a WAF rule that admits only your zones'
                       Workers to Listmonk /api/*). Set LISTMONK_CONFIRM_BROKER_URL in
                       each project after.
                       Needs the admin credential and the Cloudflare operator token.

    ${chalk.cyan("user [<project>] [flags]")}
                       Give a project its own Listmonk API user. Creates, or
                       finds by name, a user role ${chalk.cyan("<project>")} (tx:send,
                       subscribers:get_all, subscribers:manage, campaigns:manage),
                       a list role ${chalk.cyan("<project>")} (get + manage on the project's
                       live and test lists) and an API user ${chalk.cyan("<project>")} with
                       both. Writes LISTMONK_API_USER + LISTMONK_API_TOKEN into the
                       project's .env.production (encrypted) and, when dev uses
                       Listmonk, .env.development.local. Removes SES_SMTP_* lines
                       that nothing in the project reads. Never pushes to Coolify:
                       run ${chalk.cyan("hatchkit sync")} after.

                       Needs the admin credential: Listmonk API user hatchkit-admin
                       (role Super Admin), its token in the keychain (service
                       hatchkit, account listmonk:admin-api-token).

  ${chalk.bold("Flags for user:")}
    --project-dir <path>   Project root (default: <project> as a path, else the
                           project around the current directory)
    --server-dir <path>    Directory of the server's .env.production, when it is
                           not where hatchkit looks (packages/server, apps/server, root)
    --transactional-only   Grant tx:send only; no mailing lists or list role required
    --env-file <path>      Local plaintext env destination, relative to project root
                           (e.g. server/.env). Writes URL, user and token only;
                           preserves other settings. Cannot combine with --server-dir.
    --name <name>          Role and user name (default: the manifest's name)
    --dry-run              Print what would change; write nothing
    --regenerate-token     The user exists but no working token is stored: delete
                           and recreate it without asking. The deployed old token
                           stops working until the app redeploys.
    --keep-ses-smtp        Leave SES_SMTP_* in the env files

    ${chalk.cyan("list <project> <key> [--name <live list name>] [--dry-run]")}
                       One more mailing list pair for a project that has its own
                       API user: the live list (${chalk.cyan("--name")}, else ${chalk.cyan("<project>-<key>")})
                       and ${chalk.cyan("<project>-<key>-test")}, both private and double
                       opt-in, and get + manage on both for list role ${chalk.cyan("<project>")}.
                       Reuses a list that exists by name and never changes it.
                       Prints the two ids; writes no env file. Needs the admin
                       credential, like user.
`);
}

function printSesUsage(): void {
  console.log(`
  ${chalk.bold("hatchkit ses")} — Amazon SES helpers

  ${chalk.bold("Subcommands:")}
    ${chalk.cyan("verify <email>")}     Register a recipient address. SES mails a
                       one-time confirm link to that address; clicking it
                       flips it to verified. Required for every test
                       recipient while your SES account is in sandbox.

    ${chalk.cyan("unverify <email>")}   Drop a verified address (sesv2:DeleteEmailIdentity).
                       404-tolerant.

    ${chalk.cyan("list [domains|emails]")}
                       List identities. Without a filter, prints both.

    ${chalk.cyan("status")}             Region, sandbox state, send caps, identity
                       count. Run this first when something fails.

    ${chalk.cyan("operator-plan --account <id> --region <region> --operator-user <name> [--output <new-dir>] [--json]")}
      Offline one-time operator/bootstrap plan for every future project in this region.
      No credentials or AWS writes. Administrator reviews and installs the policies.

    ${chalk.cyan("verify-policy <dir> --account <id> --region <region> [--dry-run | --profile <name>]")}
      Read-only AWS IAM simulation; dry-run needs no credentials. No email or writes.

    ${chalk.cyan("domain [<project-directory>] [--dry-run]")}
                       The sending domain for a project with direct SES and no
                       Listmonk: identity mail.<domain>, DKIM CNAMEs and custom
                       MAIL FROM rows in Cloudflare. Recorded in the run ledger
                       for destroy. Run isolate --activate once it is verified.

    ${chalk.cyan("isolate [<project-directory>] [--dry-run] [--from <mailboxes>]")}
                       Prepare an AWS-restricted project sender and tenant.
                       Writes encrypted local env only; transport stays unchanged.
                       --activate selects direct SES after runtime review.
                       --acknowledge-listmonk-gap acknowledges retained shared
                       relay/subscriber authority; full isolation stays incomplete.
                       --rotate keeps the old key; --retire-previous revokes it
                       only after a verified rollout. --recipe prints rollback.

    ${chalk.cyan("smtp [--show-password]")}
                       The SMTP relay login derived from hatchkit's SES key,
                       for pasting into Listmonk → Settings → SMTP. The
                       password prints only with --show-password.

    ${chalk.cyan("webhook-auth [--service <name>] [--cert-resolver <name>] [--escape-dollars]")}
                       Traefik labels that require basic auth on Listmonk's
                       /webhooks/service, matching the credentials hatchkit
                       puts in the SNS subscription URL. Generates them on
                       first use; prints a bcrypt hash, never the password.
`);
}

function printHelp(topic?: HelpTopic): void {
  if (topic === "create") {
    console.log(`
  ${chalk.bold("hatchkit create")} — scaffold a new project

  ${chalk.bold("Usage:")}
    hatchkit create [flags]

  ${chalk.bold("What it does (interactively):")}
    1. Prompts for project name, domain, surfaces, deployment mode, features, services, ML
    2. Copies the starter template and strips unselected features
    3. Assigns unique ports per project (server, client, native HMR)
    4. Runs \`pnpm install\` (if pnpm is present and you opt in)
    5. Initializes git, optionally creates a GitHub repo
    6. Optionally provisions GlitchTip/Plausible, Listmonk + SES, Email Routing, Search Console
    7. Generates Terraform tfvars + Coolify .env (Coolify mode)
    8. Deploys: Terraform → Coolify → ML  ${chalk.dim("OR")}  GitHub Pages setup
    9. GlitchTip: writes the DSN to ${chalk.cyan("SENTRY_DSN")} on the server's Coolify app and
       to the ${chalk.cyan("NEXT_PUBLIC_SENTRY_DSN")} repo variable before the first push, so
       the first build and boot read it. A target it can't reach (no app
       with --no-deploy, no GitHub repo) is listed as deferred, with
       \`hatchkit add <name> glitchtip --adopt\` to finish it.

  ${chalk.bold("Flags and prompts:")}
    Every question above has a matching flag. Anything you pass is used
    as-is and its prompt is ${chalk.bold("skipped")}; anything you leave out is still
    asked. Partial flag sets are the normal case.
    Add ${chalk.cyan("--yes")} (alias ${chalk.cyan("--non-interactive")}) to take defaults for whatever
    is still unset and fail — naming the missing flag — instead of
    prompting. That makes the command CI-safe.

  ${chalk.bold("Deployment modes:")}
    ${chalk.cyan("coolify")}        Full-stack on Hetzner — DB, providers, Docker. Default.
    ${chalk.cyan("gh-pages")}       Static-only on GitHub Pages. Only offered when surfaces
                   is ${chalk.dim("static")}; the scaffold's Next config is patched to
                   ${chalk.dim('`output: "export"`')} and the gh-pages workflow is written.
    ${chalk.cyan("cloudflare")}     Static-only on Cloudflare Workers Static Assets. Also
                   requires ${chalk.dim("static")}. Asset requests are free and unmetered.
                   Writes ${chalk.dim("wrangler.jsonc")}, ${chalk.dim(".node-version")}, ${chalk.dim("public/_headers")} and a
                   wrangler-action workflow. See ${chalk.cyan("hatchkit help cloudflare")}.
    ${chalk.cyan("scaffold-only")}  Write files, skip deploy. Pick this to defer setup.

  ${chalk.bold("Run mode:")}
    --yes, -y, --non-interactive   Never prompt; defaults for unset values, hard-fail
                                   when a required one has no default
    --dry-run                      Print the fully-resolved plan, write nothing
    --config <path>                JSON file of Partial<ProjectConfig> overrides.
                                   Individual flags win over the file.
    --help                         Show this help

  ${chalk.bold("Project:")}
    --name <name>                  Project name (required with --yes)
    --domain <host>                Public domain. Defaults to <name>.<your root domain>
    --description <text>           One-liner for package.json + Coolify. Pass empty to skip.
    --surfaces <${SURFACE_VALUES}>
                                   ${chalk.dim("fullstack")}/${chalk.dim("split")}=server/client/shared workspace;
                                   fullstack shares observability, split separates it;
                                   ${chalk.dim("backend")}=API/worker only, ${chalk.dim("static")}=no server runtime
    --topology <single-origin|split>  Coolify app layout (default: single-origin)

  ${chalk.bold("Deployment:")}
    --deployment-mode <${DEPLOYMENT_MODE_VALUES}>
    --coolify-runtime <image|compose>
                                   ${chalk.dim("image")} (default)=one Docker Image app per service, rolling
                                   deploys with no downtime; ${chalk.dim("compose")}=one Docker Compose app,
                                   restarted (site down) on every deploy
    --deploy-target <${DEPLOY_TARGET_VALUES}>     ${chalk.dim("new")} provisions a Hetzner box, ${chalk.dim("existing")} reuses one
    --server-size <${SERVER_SIZE_VALUES}>  Hetzner size for --deploy-target new
    --server-location <${SERVER_LOCATION_VALUES}> Hetzner region for --deploy-target new
    --server <name|uuid>           Existing Coolify server to deploy to; resolves its
                                   uuid and public IPs. Without it (and without
                                   --server-id/--server-ip), the only server is used
    --server-id <id>               Coolify server id (--deploy-target existing)
    --server-ip <ip>               Coolify server IP (--deploy-target existing)
    --deploy / --no-deploy         Run the deploy after scaffolding, or skip it

  ${chalk.bold("Stack:")}
    --features <list>              ${FEATURE_VALUES}
                                   Comma-separated. Pass empty for none. The two
                                   desktop wrappers are mutually exclusive.
    --analytics-providers <list>   ${ANALYTICS_VALUES}
    --services <list>              ${PROVISION_SERVICE_VALUES}
    --db-engine <${DB_ENGINE_VALUES}>     Database engine for the scaffolded server
    --db-provider <${DB_PROVIDER_VALUES}>   ${chalk.dim("coolify")} provisions a container, ${chalk.dim("external")} means you supply a URI
    --docs / --no-docs             Ship the Docusaurus docs site (docs-site/, served at
                                   https://<domain>/docs/), or leave it out. Default: ship it.
                                   Only fullstack/split scaffolds have it.

  ${chalk.bold("Storage:")}
    --s3-provider <${S3_PROVIDER_VALUES}>
    --s3-endpoint <url>            Required with --s3-provider existing
    --s3-bucket <name>             Required with --s3-provider existing
    --s3-access-key <key>          Required with --s3-provider existing
    --s3-secret-key <key>          Required with --s3-provider existing ${chalk.dim("(prefer --config)")}
    --s3-region <region>           Defaults to us-east-1

  ${chalk.bold("Email:")}
    --email <${EMAIL_INTENT_VALUES}>
                                   What the project sends. Both map to Listmonk + SES.
    --email-forwarding <off|addr[,addr…]>
                                   Cloudflare Email Routing local-parts to forward to
                                   your inbox, or ${chalk.dim("off")} to disable
    --email-catch-all              Also forward *@domain (default when addresses given)
    --no-email-catch-all           Forward only the listed addresses

  ${chalk.bold("ML / GPU:")}
    --ml-services <list>           ${ML_SERVICE_VALUES}
    --gpu-platforms <list>         ${GPU_PLATFORM_VALUES}
                                   First entry becomes the default ML_BACKEND
    --custom-hf-model <owner/model>    Required with --ml-services custom-hf
    --custom-hf-gpu-type <type>        GPU type for the custom HF endpoint

  ${chalk.bold("Repo:")}
    --scaffold / --no-scaffold     Write the app repo, or skip straight to provisioning
    --github / --no-github         Create the GitHub remote, or skip it
    --github-visibility <${GITHUB_VISIBILITY_VALUES}>  Visibility for the created repo
    --public / --private           Shorthands for --github-visibility
    --reuse-github-repo            The repo <owner>/<name> already exists: commit the
                                   scaffold on its main, on top of its history (a
                                   clean-slate commit first). destroy never deletes it.
    --install / --no-install       Run \`pnpm install\` after scaffolding

  ${chalk.bold("Examples:")}
    ${chalk.dim("# Hybrid — name + stack from flags, everything else still prompted")}
    hatchkit create --name blog --surfaces static --deployment-mode gh-pages

    ${chalk.dim("# Fully non-interactive, CI-safe")}
    hatchkit create --yes --name blog --domain blog.example.com \\
      --surfaces fullstack --deployment-mode coolify --deploy-target new \\
      --features analytics,s3 --analytics-providers glitchtip \\
      --db-engine postgres --db-provider coolify \\
      --email transactional --email-forwarding hello,support \\
      --ml-services "" --public

    ${chalk.dim("# See the resolved plan without touching anything")}
    hatchkit create --yes --name blog --dry-run
`);
    return;
  }
  if (topic === "init" || topic === "setup") {
    console.log(`
  ${chalk.bold("hatchkit setup")} — one-time onboarding ${chalk.dim("(alias: init)")}

  Interactively wires up every credential hatchkit needs:
    - GitHub (via gh CLI)
    - Coolify (URL + token)
    - Hetzner Cloud, DNS provider, S3 (optional)
    - GlitchTip, Plausible, Listmonk + SES, Search Console (optional)

  Tokens go to the OS keychain; metadata to
  ${chalk.dim(getConfigPath())}.
  Any skipped providers are prompted for on first use.
`);
    return;
  }
  if (topic === "keys") {
    console.log(`
  ${chalk.bold("hatchkit keys")} — manage per-project dotenvx private keys

  ${chalk.bold("Subcommands:")}
    keys show <project>     Print DOTENV_PRIVATE_KEY_PRODUCTION from the
                            OS keychain. Useful for piping into pbcopy
                            or pasting into Coolify / CI secret stores.
    keys check <project>    Say where the key is stored, whether it is
                            there, and whether it fits the project's
                            DOTENV_PUBLIC_KEY_PRODUCTION and .env.keys.
                            Never prints the key. ${chalk.cyan("--dir <project-dir>")},
                            ${chalk.cyan("--json")}.
    keys set <project>      Upsert the key into the OS keychain. Source
                            (in priority order): ${chalk.cyan("--key=…")}, ${chalk.cyan("--stdin")},
                            or auto-read from ${chalk.cyan("./.env.keys")}'s
                            DOTENV_PRIVATE_KEY_PRODUCTION line. Idempotent.
    keys rotate <project>   Run \`dotenvx rotate -f .env.production\`,
                            prune ${chalk.cyan(".env.keys")} back to the new key,
                            update the keychain, AND ${chalk.bold("by default")} push
                            to Coolify + the detected GitHub repo. Pass
                            ${chalk.cyan("--no-push")} to skip propagation.
    keys push <project>     Mirror the keychain copy to a deploy target.

  ${chalk.bold("Flags (apply to set / rotate / push):")}
    --key=<value>           Direct value for ${chalk.cyan("keys set")}.
    --stdin                 (set) Read the key from stdin (e.g. \`cat key | hatchkit keys set …\`).
    --target={coolify|gh|both}  Where ${chalk.cyan("keys push")} mirrors to. Default
                            ${chalk.dim("coolify")} for back-compat.
    --repo <owner/repo>     GH repo for ${chalk.cyan("keys push --target=gh|both")}.
                            Inferred from ${chalk.dim("git remote origin")} when omitted.
    --no-push               (rotate) Skip Coolify + GitHub propagation.
                            Use only when you intend to handle the
                            fan-out yourself (rare — the default is
                            ${chalk.bold("push everywhere previously configured")}).
    --push-gh <owner/repo>  (rotate) Override the auto-detected GitHub
                            repo for the DOTENV_PRIVATE_KEY_PRODUCTION
                            Actions secret push.
    --push-coolify          (rotate) Accepted for back-compat — Coolify
                            is now pushed to by default. No-op.
    --dry-run               Print what would change, don't write.
    --json                  Machine-readable output.

  ${chalk.bold("Examples:")}
    hatchkit keys rotate raptor-runner
    hatchkit keys rotate raptor-runner --no-push
    cat .env.keys | hatchkit keys set raptor-runner --stdin
    hatchkit keys push raptor-runner --target=both --repo acme/raptor

  The key is generated at scaffold time and lives in macOS Keychain /
  libsecret under the "hatchkit" service. Never written to git.
`);
    return;
  }
  if (topic === "secrets") {
    console.log(`
  ${chalk.bold("hatchkit secrets")} — rotate provider credentials

  ${chalk.bold("Subcommands:")}
    secrets rotate <project>   Mint fresh upstream credentials for every
                               detected provider in one project, write
                               them to ${chalk.cyan(".env.production")} (encrypted),
                               update deploy targets that already hold
                               them, verify, then revoke the old
                               credential. A verify failure leaves the
                               OLD credential live and stashes a
                               rollback blob in the keychain.
    secrets rotate --global <ses|listmonk>
                               Rotate a credential SHARED across
                               projects: mint once, then update every
                               copy — local projects' env files, Coolify
                               apps that carry the key name, and
                               ListMonk's SMTP settings (ses).

    secrets isolate <project> | --all [--app <uuid>[:client|:server]]
                    [--dry-run] [--rotate]
                               Take hatchkit's Coolify token out of a
                               project. Each Coolify app gets its own
                               signed deploy webhook (a secret that can
                               deploy that one app and nothing else), the
                               deploy workflow promotes ${chalk.cyan(":live")} in GHCR and
                               signs the webhook, and COOLIFY_API_TOKEN /
                               COOLIFY_TOKEN / COOLIFY_WEBHOOK_URL are
                               deleted from the repo. Deploys pause until
                               the rewritten workflow is pushed.
                               A Docker Image app's git_repository (Coolify
                               stores a placeholder) is set to the repo's
                               origin, after the watch path is in place.
                               Worker repos get a per-Worker Editor token
                               with no DNS or zone grants. Per-Worker scope
                               failure stops; there is no broad fallback.
                               A Worker repo with its API on Coolify
                               (${chalk.cyan("--app")}, or clientHost "cloudflare") gets both:
                               the Worker token, then hooks for those apps.
                               A role in ${chalk.cyan("--app")} picks the COOLIFY_<ROLE>_* set
                               and deletes the unprefixed one; a run whose
                               set no workflow reads stops before writing.
                               A workflow that signs a hook itself is
                               never rewritten. ${chalk.cyan("--dry-run")} prints the secrets
                               the real run sets and deletes.
                               ${chalk.cyan("--rotate")} replaces the recorded deploy credential.

  ${chalk.bold("Providers (per project):")}
    ${chalk.cyan("r2")}              R2 account token → <R2|S3|AWS>[_<BUCKET>]_ACCESS_KEY_ID
                    + _SECRET_ACCESS_KEY. Same bucket scope; verified with
                    ListObjectsV2; old token deleted; manifest tokenId updated.
    ${chalk.cyan("local-secrets")}   CRON_SECRET, NEWSLETTER_TOKEN_SECRET, BETTER_AUTH_SECRET,
                    AUTH_SECRET — only those already in .env.production.
                    New value: 32 random bytes (hex). Side effects: the
                    auth secret signs users out; the newsletter secret
                    breaks confirm/unsubscribe links already sent.
    ${chalk.cyan("glitchtip")}       GLITCHTIP_DSN, PUBLIC_GLITCHTIP_DSN, and SENTRY_DSN /
                    NEXT_PUBLIC_SENTRY_DSN when they hold this GlitchTip's DSN
                    (or a CHANGE_ME_ placeholder). Pushed to a Coolify env and
                    the repo VARIABLE of the same name; a name not in
                    .env.production only where it holds the old DSN.

  ${chalk.bold("Global credentials (--global):")}
    ${chalk.cyan("ses")}             IAM user hatchkit-ses → SES_SMTP_USERNAME / SES_SMTP_PASSWORD,
                    keychain ses:*, ListMonk SMTP login. Needs IAM rights
                    over its own keys (the command prints the policy to
                    attach) or a one-off admin key pasted at the prompt.
    ${chalk.cyan("listmonk")}        API user → LISTMONK_API_USER + LISTMONK_API_TOKEN, keychain
                    listmonk:api-token. ListMonk cannot regenerate a token,
                    and renaming an API user wipes it (v4.0–v6.1): hatchkit
                    creates <name>-rotate-<stamp> with the same role, writes
                    the new name and token everywhere, deletes the old user
                    and checks both. Needs a one-off admin API user
                    (users:get + users:manage).

  ${chalk.bold("Flags (rotate):")}
    --providers <list>         Per project: comma list of adapter names,
                               or ${chalk.cyan("all")} (default).
    --push-targets <list>      ${chalk.cyan("coolify")}, ${chalk.cyan("gh")} (alias ${chalk.cyan("github")}), ${chalk.cyan("both")} (default) or
                               ${chalk.cyan("none")}. Only keys a target already holds
                               are updated; nothing new is created there.
    --revoke-old=<policy>      ${chalk.cyan("after-verify")} (default): revoke the OLD
                               credential after verify (global: after
                               every consumer is updated).
                               ${chalk.cyan("never")}: leave it live.
                               ${chalk.cyan("immediate")}: per project, revoke before
                               verify; global, right after verify and
                               before the fan-out.
    --keys-rotated             You rotated the dotenvx keypair after a
                               ${chalk.cyan(".env.keys")} reached git history. Lets an
                               undecidable history through; a committed
                               key that is still current always refuses.
    --push-gh <owner/repo>     Per project: override the GitHub repo.
                               (alias: ${chalk.cyan("--repo")})
    --projects-root <dirs>     Global: comma list of directories whose
                               direct children are scanned for projects.
                               Default: ${chalk.dim("$HATCHKIT_PROJECTS_ROOTS")}, else
                               ${chalk.dim("~/projects")} and ${chalk.dim("~/work")}.
    --exclude <names>          Global: project slugs or Coolify app names
                               to leave alone.
    --resume                   Global: finish an interrupted or held
                               rotation (remaining consumers, then revoke).
                               A project skipped for a leaked dotenvx key
                               holds the revoke until then.
    --yes                      Global: skip the confirmation prompt.
    --env production           Per project. Only ${chalk.cyan("production")} today.
    --dry-run                  Print the plan (providers or consumers,
                               env-key names, targets, side effects)
                               without minting, writing or pushing.
    --json                     One NDJSON line of the audit on stdout.
                               Names + outcomes only — never values.

  ${chalk.bold("Examples:")}
    hatchkit secrets rotate raptor-runner --dry-run
    hatchkit secrets rotate raptor-runner --providers=r2
    hatchkit secrets rotate raptor-runner --revoke-old=immediate
    hatchkit secrets rotate --global ses --dry-run
    hatchkit secrets rotate --global listmonk
    hatchkit secrets rotate --global ses --resume

  ${chalk.bold("Safety:")}
    REFUSES if ${chalk.cyan(".env.keys")} is tracked by git, or if a committed
    ${chalk.cyan(".env.keys")} (any ref, any path) holds the key that encrypts
    ${chalk.cyan(".env.production")} today: a new value would be readable from
    history. Run ${chalk.cyan("hatchkit keys rotate <project>")} first. A global run
    skips such a project instead.
    Plaintext ${chalk.cyan(".env.development")} copies are rewritten only when git
    ignores the file.
    hatchkit never pushes: the run ends with the repos to commit and
    the apps to redeploy. Until they redeploy, apps keep the old value.
    A failed verify leaves the OLD credential live; rollback blobs sit
    under keychain account ${chalk.dim("secrets-rollback:<project|@global>:<name>")}.
    A pasted one-off admin credential is checked first: its shape, then
    the identity it authenticates as. A mismatch stops the run.
    The Stripe webhook secret has no API roll (dashboard only), so it
    is not rotated here.
`);
    return;
  }
  if (topic === "update") {
    console.log(`
  ${chalk.bold("hatchkit update")} — add features to an already-scaffolded project

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit update [flags]

  ${chalk.bold("Flags:")}
    ${chalk.cyan("--features <list>")}  ${FEATURE_VALUES}
                       The feature set you want the project to have.
                       Comma-separated. Skips the interactive picker.
    ${chalk.cyan("--auth-options <list>")}
                       Parts of auth-account-security to switch on when it is
                       added (two-factor, email-verification, credentials,
                       google-oauth, apple-oauth, github-oauth, discord-oauth,
                       generic-oauth, steam-openid, guest-accounts,
                       username-sign-in, account-deletion, profile-pictures,
                       email-otp, magic-link, passkeys). Skips its multiselect.
    ${chalk.cyan("--dry-run")}          Print what would be added and change nothing.
    ${chalk.cyan("--yes")}, ${chalk.cyan("-y")}          Don't prompt; accept the additions.
    ${chalk.cyan("--json")}             Print the result as JSON.
    ${chalk.cyan("--force")}            Replace package.json scripts / dependency pins the
                       project has changed. Owned-file refresh runs independently.

  ${chalk.bold("What it does:")}
    Reads the project's .hatchkit.json manifest, lets you pick a new
    feature set, and copies the additive pieces from the starter.
    Preserves user feature files and changed package.json entries. It also
    regenerates Hatchkit-owned operational files and applies recognized
    security migrations; inspect the reported changes and git diff.
    ${chalk.cyan("--force")} replaces package.json scripts and dependency pins; it
    does not authorize blanket file replacement.
    Currently supported additions: ${chalk.cyan(SUPPORTED_ADDITIONS.join(", "))}.

    ${chalk.cyan("workspaces")} adds tenants, members, roles and invitations. It only
    writes new files and wires them in; it never rewrites your own code,
    and a file you have edited is left alone and reported.

    ${chalk.cyan("client-core")} adds packages/core: the offline queue, the sync
    client and the client/server version handshake. Files it cannot place
    safely are listed in .hatchkit/post-client-core.md rather than guessed at.

    ${chalk.cyan("extension")} writes an MV3 browser extension (a development, a
    Chrome and a Firefox target), the web-app bridge that keeps it
    signed in, and the two-store release workflow. It needs the shared
    client core and a server runtime, so it is refused on a
    ${chalk.cyan("static")} or ${chalk.cyan("backend")} surface. Its origin has to be in the
    server's ${chalk.dim("TRUSTED_ORIGINS")} before it can make a single request
    (${chalk.cyan("pnpm run extension:id")} prints it); the Firefox build's origin is
    random per install, so that one needs ${chalk.dim("TRUST_EXTENSION_ORIGINS=true")}.
    ${chalk.bold("Server platform:")} ${chalk.cyan("server-migrations")}, ${chalk.cyan("scheduler")}, ${chalk.cyan("public-api")}.
    These write into ${chalk.dim("packages/server")} and are the same writer
    ${chalk.cyan("hatchkit create")} runs, so a project that skipped one at scaffold
    picks it up here with no diffing. Re-running is a no-op: a file whose
    contents already match is left alone, and a file you have edited is
    reported and NOT overwritten.

      ${chalk.cyan("server-migrations")}  numbered, append-only migrations under a lease
                         + index preparation, both before the server
                         serves traffic. Adds an ${chalk.dim("admin migrate")} script.
      ${chalk.cyan("scheduler")}          recurring jobs claimed by an atomic
                         find-and-update, so N replicas run each job once
                         per interval. Gated by ${chalk.dim("SCHEDULER_ENABLED")}.
      ${chalk.cyan("public-api")}         token-authenticated ${chalk.dim("/api/v1")} that calls the
                         same services the typed router does, an OpenAPI
                         document generated from the same schemas the
                         handlers validate with, and signed webhooks.

    A server platform feature needs a server package — it reports
    ${chalk.dim("skipped")} on a ${chalk.cyan("static")} surface and is not recorded in the manifest,
    so ${chalk.cyan("hatchkit server add")} then ${chalk.cyan("hatchkit update")} picks it up.

    Adding a native shell also flips ${chalk.dim("packages/client/next.config.ts")} to
    ${chalk.dim('output: "export"')} — the shell loads ${chalk.dim("packages/client/out")}, which a
    standalone build never writes. A config you've edited is left alone
    with a note saying what to add.

    ${chalk.cyan("raycast")} adds packages/raycast, a launcher extension published to
    the Raycast Store from a generated standalone copy, and ${chalk.cyan("mcp")} adds
    packages/mcp, a stdio MCP server that speaks the ${chalk.dim("/api/v1")} surface
    ${chalk.cyan("public-api")} scaffolds. Both need ${chalk.cyan("client-core")} and pull it in;
    ${chalk.cyan("mcp")} needs ${chalk.cyan("public-api")} too. Each is a new workspace package,
    so run ${chalk.cyan("pnpm install")} afterwards.

    ${chalk.cyan("i18n")} writes a second language: typed catalogs per namespace
    per language, one formatting module, the first-paint gate, the
    per-language public pages and the per-document catalogs for email and
    PDFs. It is the one addition that copies nothing out of the starter,
    which is single-language. Alongside the new files it makes a handful of
    idempotent edits to files you already have (the root layout, globals.css,
    the shared barrel, the profile schema/model/router); each one bails and
    reports the file as skipped when its anchor is missing, so a hand-edited
    project degrades to a documented manual step rather than a corrupted
    file. Your landing page is never overwritten. Needs a client surface.

    ${chalk.cyan("i18n")} copies nothing from the starter — it generates a second
    language and edits a few files the project already has. Run it
    directly for the flags: ${chalk.cyan("hatchkit add i18n")} (${chalk.cyan("hatchkit help i18n")}).

    A native shell loads the client from its own origin, which the
    deployed server rejects (${chalk.dim("403 INVALID_ORIGIN")}) until ${chalk.dim("TRUSTED_ORIGINS")}
    on its Coolify server app names it. After adding one, update shows
    the merge diff and asks before writing it (same as ${chalk.cyan("hatchkit sync")});
    the server then needs a redeploy (${chalk.cyan("hatchkit sync --deploy")}).

  ${chalk.bold("Removal is not supported.")} Removing features could delete
    user code — remove manually + edit the manifest.
`);
    return;
  }
  if (topic === "server") {
    console.log(`
  ${chalk.bold("hatchkit server add")} — retrofit a server into a static project

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit server add
    cd <project-dir> && hatchkit server add --yes

  ${chalk.bold("What it does:")}
    Reads .hatchkit.json, copies the Hatchkit server package from the
    starter, restores shared server types, updates root scripts/workspace
    files, flips manifest surfaces from ${chalk.cyan("static")} to
    ${chalk.cyan("fullstack")}, and switches gh-pages projects back to coolify.

  ${chalk.bold("What it does not do:")}
    No provider calls. No Coolify, DNS, GitHub, keychain, or Terraform
    mutation. To wire deploy infra after the local scaffold:

      hatchkit adopt --resume --regenerate-pipeline

  ${chalk.bold("Options:")}
    --server-dir <path>   Destination for the server package. Default:
                          ${chalk.dim("packages/server")}.
    --shared-dir <path>   Destination for the shared package. Default:
                          ${chalk.dim("packages/shared")}.
    --yes, -y             Skip confirmation.
    --dry-run             Show planned local changes without writing.
    --json                Machine-readable result.
`);
    return;
  }
  if (topic === "cloudflare") {
    console.log(`
  ${chalk.bold("hatchkit cloudflare")} — serve a static repo from Cloudflare Workers

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit cloudflare
    cd <project-dir> && hatchkit cloudflare --undo [--dry-run] [--yes]
    cd <project-dir> && hatchkit cloudflare token [--worker <name>] [--also-worker <name>…] [--create-worker] [--rotate] [--dry-run]
    cd <project-dir> && hatchkit cloudflare routes [--remove] [--dry-run]
    hatchkit cloudflare https add|remove <host…> [--dry-run]
    hatchkit cloudflare redirect add <host> <https-origin|https-page> [--status 301|308] [--dry-run]
    hatchkit cloudflare redirect remove <host> [--dry-run]

  ${chalk.bold("redirect")} sends a host that only redirects (a project that moved domains) to another
  origin from the zone, path and query kept, so its Coolify app can retire. A target
  with a path (https://new.example/section) sends every request to that one page.

  ${chalk.bold("routes")} makes the Workers routes a routed Worker site's .hatchkit.json names
  (clientWorkers), specific routes before <host>/*, after a preflight per Worker
  (proxied records, nothing foreign, each Worker deployed, the HTTPS rule in place).
  --remove deletes them, <host>/* first: the way back to the origin.

  ${chalk.bold("https")} edits hatchkit's one HTTP→HTTPS redirect rule per zone (hosts a Worker serves;
  /.well-known/ excluded). It reads the rule back after each write and fails when a
  concurrent edit lost a host. Never the zone's Always Use HTTPS (see deploy/client-host.ts).

  ${chalk.bold("token")} mints this repo's own deploy token for one Worker (Workers Scripts Edit on
  that Worker only) and sets CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID — nothing
  else. For a Coolify project whose client or docs deploy to a Worker. The Worker
  name defaults to wrangler.jsonc's; it must exist unless --create-worker.
  --also-worker (repeatable) names a further Worker the same CI uploads, such as an
  API Worker on more specific routes: the one token then names exactly those Workers.

  ${chalk.bold("Why:")}
    Workers Static Assets serves asset requests free and unmetered. Only
    Worker script invocations count against the free plan's daily quota,
    and a pure static site runs none.

  ${chalk.bold("What it does:")}
    1. Reads the repo via \`gh repo view\`.
    2. Prompts for the Cloudflare account id + operator token if not stored
       (${chalk.dim("hatchkit config add cloudflare")}).
    3. Writes what's missing, idempotently:
         ${chalk.cyan("wrangler.jsonc")}                  assets dir, 404 handling, workers_dev
         ${chalk.cyan(".node-version")}                   toolchain pin for CI
         ${chalk.cyan("packages/client/public/_headers")} immutable caching for hashed output
         ${chalk.cyan(".github/workflows/deploy.yml")}    build + cloudflare/wrangler-action@v4
    4. Sets ${chalk.dim("CLOUDFLARE_API_TOKEN")} + ${chalk.dim("CLOUDFLARE_ACCOUNT_ID")} as ${chalk.bold("repo")} secrets.
       Creates an empty Worker if needed, then mints its own Editor token.
       The provisioner stays local. No account-wide fallback or token output.
    5. Custom domain — see below.

  ${chalk.bold("Custom domain: automated only when it's safe")}
    Cloudflare creates the DNS record and certificate for a Worker custom
    domain itself, and refuses to attach one over existing records
    (${chalk.dim("code: 100117")}). Clearing them first means the hostname serves
    nothing until the attach lands.

    ${chalk.cyan("No records at the hostname")} — a new project. Nothing is serving,
      there's no window to fall into. hatchkit attaches it for you.
    ${chalk.cyan("Records already there")} — a live site. hatchkit prints the current
      records (your rollback), the cutover order, and stops. Taking a
      live site down is your call to time, not a CLI's.

  ${chalk.bold("Provisioner permissions (local keychain only):")}
    Account → Account API Tokens → Edit
    Account → Workers            → Admin
    Zone    → Workers Routes     → Edit
    Zone    → DNS                → Edit
    Scope zone grants to domains you serve. Doctor runs read probes;
    these do not prove write access. CI gets Editor on one Worker only.
    Editor can add bindings to other same-account KV namespaces and read them.
    Worker scope does not isolate project data, even with no current bindings.
    ${chalk.cyan("hatchkit secrets isolate <dir> --dry-run")} plans an existing repo's migration.

  ${chalk.bold("Undo (--undo):")}
    Revokes the recorded deploy token and removes matching repo secrets.
    Detaches custom domains bound to this Worker and removes the
    ${chalk.dim("wrangler.jsonc")} + ${chalk.dim("deploy.yml")} hatchkit wrote. The Worker itself and
    its uploaded assets stay — delete those with ${chalk.dim("pnpm dlx wrangler delete")}.
    ${chalk.dim("--dry-run")} prints the plan. ${chalk.dim("--yes")} skips the confirm.

  ${chalk.bold("Limits (free tier):")}
    20,000 files and 25 MiB per file. Watch 3D assets and press kits.
`);
    return;
  }
  if (topic === "gh-pages") {
    console.log(`
  ${chalk.bold("hatchkit gh-pages")} — wire GitHub Pages for the current repo

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit gh-pages
    cd <project-dir> && hatchkit gh-pages --undo [--dry-run] [--yes]

  ${chalk.bold("What it does:")}
    1. Reads the repo via \`gh repo view\` (must be a GitHub repo you own).
    2. Scans the repo root + ${chalk.dim("docs/ site/ www/ web/")} for candidate sites:
         - ${chalk.cyan("jekyll")}      (Gemfile + _config.yml)
         - ${chalk.cyan("node-build")}  (package.json with a \`build\` script)
         - ${chalk.cyan("static")}      (index.html)
       If multiple sites are found, prompts you to pick. If none are
       found, prompts for kind + location manually.
    3. Enables Pages via the GitHub API with ${chalk.dim("build_type=workflow")}.
    4. Writes ${chalk.cyan(".github/workflows/gh-pages.yml")} tailored to the site kind.
       Refuses to overwrite any existing Pages workflow in the repo.
    5. Optionally registers a custom domain + wires DNS:
         - Cloudflare: auto-configured via API (uses your stored token)
         - INWX / manual: prints the records you need to add
       Also writes a ${chalk.cyan("CNAME")} file into the published folder (or
       ${chalk.dim("public/")} for build-step projects).

  ${chalk.bold("After running:")}
    git add -A && git commit -m "ci: deploy to GitHub Pages" && git push

  ${chalk.bold("Undo (--undo):")}
    Reverses what the command put in place:
      - Disables Pages via ${chalk.dim("DELETE /repos/<owner>/<repo>/pages")} (clears the cname too).
      - Deletes Cloudflare records that point at GitHub's Pages IPs / ${chalk.dim("<user>.github.io")}
        for the registered domain (only when a Cloudflare token is configured + the
        zone is in this account).
      - Removes ${chalk.cyan(".github/workflows/gh-pages.yml")} (only the file hatchkit writes
        — hand-written Pages workflows are left untouched).
      - Removes any ${chalk.cyan("CNAME")} files whose content matches the registered domain.
    ${chalk.dim("--dry-run")} prints the plan without changing anything. ${chalk.dim("--yes")} skips the confirm.

  ${chalk.bold("Notes:")}
    - Private repos need a paid GitHub plan for Pages. Free-tier repos
      must be made public first.
    - For ${chalk.dim("node-build")} sites, confirm the detected publish dir matches what
      your build tool actually outputs (Vite → dist, CRA → build, etc).
    - Monorepos / hybrids: if both the root and ${chalk.dim("docs/")} have sites, you'll
      be prompted to pick one. Run the command twice if you want both.
`);
    return;
  }
  if (topic === "dns") {
    console.log(`
  ${chalk.bold("hatchkit dns")} — DNS reconciliation helpers

  ${chalk.bold("Subcommands:")}
    publish [--dry-run] [--dir <path>] [--server <name|uuid>] [--overwrite-dns]
        Read ${chalk.cyan(".hatchkit.json")} (primary ${chalk.dim("domain")} + ${chalk.dim("aliases[]")}), resolve the
        Coolify server's public IPv4/IPv6, and upsert an A (and AAAA
        when available) record per hostname into the covering
        Cloudflare zone. Each hostname resolves its own zone, so
        aliases under a different apex work. Idempotent — records
        already pointing at the box are reported as unchanged.

        ${chalk.dim("--dry-run")}  → classify (would create / would update / unchanged)
                     without writing.
        ${chalk.dim("--dir")}      → project root (defaults to cwd).
        ${chalk.dim("--server")}   → pick the Coolify server when several exist.
        ${chalk.dim("--overwrite-dns")}
                     → replace existing records hatchkit has no record
                       of for this project. A missing record is always
                       created. An existing one that points elsewhere is
                       replaced only when hatchkit's run ledger or config
                       ties the hostname to this repository; otherwise it
                       is shown and you are asked (no terminal: left
                       alone, exit 1). A yes is remembered.

        Pairs with ${chalk.cyan("hatchkit sync")}: sync teaches Coolify/Traefik about
        the hostnames; publish makes the hostnames reach the box.

    link-to-cloudflare [domain...]
        For each Cloudflare zone, push its nameservers to INWX as the
        registrar delegation. Use after adding a domain to Cloudflare:
        the zone stays ${chalk.dim("pending")} until this push lands, and that is
        the case this command is for. Then it queues a Cloudflare
        activation check; activation takes minutes to a few hours.

        ${chalk.dim("pending")}  → delegated (or unchanged if INWX already matches).
        ${chalk.dim("active")}   → unchanged when INWX lists the same NS, else re-pushed.
        Skipped with the reason: ${chalk.dim("initializing")} (finish setup first),
        ${chalk.dim("moved")} (delegation was changed away; not undone), ${chalk.dim("deleted")},
        ${chalk.dim("purged")}, and partial (CNAME-setup) zones.

        No args  → processes every zone the token can see.
        Args     → space-separated domain names, filters to those.
        ${chalk.dim("--dry-run")}             → read Cloudflare only; no INWX calls, no writes.
        ${chalk.dim("--no-activation-check")} → don't ask Cloudflare to re-check pending zones.
        ${chalk.dim("INWX_SANDBOX=1")}        → use the OTE sandbox instead of production.

  ${chalk.bold("Prerequisites:")}
    Run ${chalk.cyan("hatchkit config add dns")} (Cloudflare-only). ${chalk.dim("link-to-cloudflare")}
    additionally needs INWX registrar credentials — answer ${chalk.cyan("yes")} to
    "Is INWX your domain registrar?" when prompted.

    ${chalk.bold("INWX with 2FA:")} store the base32 TOTP secret at the same prompt
    (or set ${chalk.dim("INWX_TOTP_SECRET")}); hatchkit runs account.unlock for you.
    One-off: ${chalk.dim("INWX_TOTP")}=<current 6-digit code>.
`);
    return;
  }
  if (topic === "plausible") {
    console.log(`
  ${chalk.bold("hatchkit plausible")} — Plausible Analytics site helpers

  ${chalk.bold("Subcommands:")}
    rename <old-domain> <new-domain> [--project <name>]
        Change a Plausible site's domain via the Sites API (PUT).
        Stats history is preserved, and Plausible keeps the old domain
        working as a redirect alias for a transition window. Use when
        a deployed project moves to a new canonical hostname.

        ${chalk.dim("--project")} → also update hatchkit's cached site-domain for
                    that project (defaults to the cwd manifest's name),
                    so a later ${chalk.cyan("hatchkit add <project> plausible")} doesn't
                    recreate the old site.

    merge <old-domain> <new-domain> [--dry-run] [--allow-overlap]
          [--host <name>] [--service <uuid>] [--yes] [--json]
        Community Edition, where rename cannot reach (no Sites API) or the
        new domain already has a site: fold the old site into the new one
        in Postgres and ClickHouse on the backup host that runs Plausible
        (Tailscale SSH, containers plausible-<uuid>, plausible-db-<uuid>,
        plausible-events-db-<uuid>). In order:
          1. checks — both sites exist; their event time ranges do not
             overlap (a pageview tracked by both would count twice;
             ${chalk.dim("--allow-overlap")} accepts it); the old site's events do not
             all come after the new site's (swapped domains); the old site
             holds no imported data; no earlier merge left backup tables
          2. backups — pg_dump -Fc to /root/plausible-site-merge-<date>/,
             both sites' rows to premerge_<date>_site<old>_* tables
          3. copy the old site's events_v2, sessions_v2, ingest_counters
             rows to the new site id (and checks the copy)
          4. the new site's native_stats_start_at / stats_start_date move
             back to the old site's when those are earlier
          5. goals the new site lacks, via Plausible.Goals.create
          6. delete the old site (Plausible.Site.Removal.run/1), then its
             ClickHouse rows (mutations_sync = 2)
          7. events, sessions (sum of sign) and visitors before and after
        Production write: run ${chalk.dim("--dry-run")} first (every read and check,
        the planned writes, nothing written). It asks before writing;
        ${chalk.dim("--yes")} skips the prompt. ${chalk.dim("--host")} picks the backup host (default:
        the one that runs Plausible), ${chalk.dim("--service")} the Plausible service
        when one host runs several.

  ${chalk.bold("After renaming or merging:")}
    Update PLAUSIBLE_DOMAIN / the script tag's ${chalk.dim("data-domain")} in the
    deployed app — the tracker must report the NEW domain.

  ${chalk.bold("Prerequisites:")}
    rename: ${chalk.cyan("hatchkit config add plausible")} (API key with Sites API access).
    merge: a backup host (${chalk.cyan("hatchkit backup hosts")}) that runs Plausible.
    Creating sites is ${chalk.cyan("hatchkit add <project> plausible")}; deleting is
    ${chalk.cyan("hatchkit remove")}.
`);
    return;
  }
  if (topic === "email") {
    console.log(`
  ${chalk.bold("hatchkit email")} — Cloudflare Email Routing + SES MAIL FROM

  ${chalk.bold("Subcommands:")}
    setup            Configure Email Routing + DNS (MX, SPF, DMARC) for a domain
    forward <address>  Add one forwarding address to a receiving domain
    status           Print current routing state (read-only)
    ses-mail-from    Manage SES Custom MAIL FROM Domain for this project
                     ${chalk.dim("(subcommands: setup | status | remove)")}

  ${chalk.bold("Flags (setup):")}
    --domain <fqdn>           Override the project domain
    --to <email>              Forwarding destination (saved globally on first use)
    --addresses <list>        Comma-separated local parts (skips picker)
    --all-defaults            Use every default preset; skip picker
    --no-catch-all            Don't set the *@domain catch-all rule
    --dmarc <none|quarantine|reject>  DMARC policy (default: quarantine)
    --no-resend-spf           Skip auto-merging _spf.resend.com

  ${chalk.bold("What it sets:")}
    · Email Routing enabled on the zone
    · Destination address verified at Cloudflare (verification email sent)
    · MX records → route1/route2/route3.mx.cloudflare.net
    · SPF TXT (single record, merged with SES if detected)
    · DMARC TXT at _dmarc.<domain> (default p=quarantine sp=none)
    · One forwarding rule per picked address
    · Optional catch-all rule (*@<domain>)

  ${chalk.bold("Prerequisites:")}
    DNS must be on Cloudflare (${chalk.cyan("hatchkit config add dns")}). The token
    needs Zone:DNS:Edit + Zone:Zone Settings:Edit + Zone:Email Routing
    Rules:Edit + Account:Email Routing Addresses:Edit. Without them
    Cloudflare answers "10000: Authentication error"; hatchkit checks for
    that first and names the call refused and the permission it needs.
`);
    return;
  }
  if (topic === "doctor") {
    console.log(`
  ${chalk.bold("hatchkit doctor")} — verify every configured provider

  Runs a read-only API call against each provider whose credentials are
  stored (Coolify /version, Hetzner /servers, Cloudflare /tokens/verify,
  Listmonk /api/lists, …). Reports ok / fail / warn / not-configured per
  provider and exits non-zero if any check fails; warnings print their fix
  but don't fail the run. Safe to run repeatedly.

  With Coolify configured it also reads every compose app's source file and
  warns about ghcr images on a mutable tag (:latest, :main) without
  ${chalk.cyan("pull_policy: always")} — those can keep serving the previous build
  after a green deploy. It also warns about apps whose ${chalk.cyan("SENTRY_DSN")} is set
  but empty: the empty value hides the DSN in .env.production.

  The GlitchTip row fails when the DSNs the server hands out point at a
  host other than the configured URL (its GLITCHTIP_DOMAIN is wrong).

  Inside a static-site project it warns when the Dockerfile's final stage
  runs nginx with its stock config, which 404s on reload of any deep link.
  Projects adopted before hatchkit wrote nginx.conf have that Dockerfile.

  With SES and Listmonk configured it checks the bounce feedback path:
  every verified SES identity sends Bounce + Complaint notifications to
  the ses-feedback-listmonk SNS topic, the topic's subscription to
  Listmonk's SES webhook is confirmed, account suppression covers
  BOUNCE + COMPLAINT, and Listmonk's bounce settings are on.

  ${chalk.bold("Flags:")}
    --json    Machine-readable report. Always read-only.
    --fix     After the report, offer the repairs doctor can apply itself,
              one y/N prompt each (default No). Today: a project's Listmonk
              tx template that HTML-escapes the email body, and each broken
              piece of the SES bounce feedback path. Exits 0 when every
              failure was repaired. Ignored with --json.
    --yes     With --fix, apply every offered repair without prompting.
`);
    return;
  }
  if (topic === "overview") {
    console.log(`
  ${chalk.bold("hatchkit overview")} — fleet-level view of every configured provider

  Distinct from ${chalk.cyan("status")} (which providers do I have credentials for?),
  ${chalk.cyan("doctor")} (are those credentials valid?), and ${chalk.cyan("inventory")} (what does THIS
  project have?). ${chalk.cyan("overview")} answers "what does my whole hatchkit
  footprint look like, across every configured provider?" — no name or
  domain filter, just a roll-up of top-level resources.

  ${chalk.bold("What it lists:")}
    · Coolify              applications, projects, databases
    · Cloudflare DNS       zones
    · R2                   buckets (whole account)
    · Hetzner S3 / AWS S3  credential presence (bucket listing not implemented)
    · GlitchTip            projects in the configured org
    · Stripe               webhook endpoints (test + live)

  ${chalk.bold("Cross-references:")}
    After listing every provider, ${chalk.cyan("overview")} cross-references the
    raw data to flag fleet-level inconsistencies — the kind of bitrot
    that a single-provider lens can't see:

      · Coolify app deploys from a repo \`gh\` can't find (deleted/renamed)
      · App fqdn references an apex with no Cloudflare zone
      · R2 bucket follows the \`<project>-<role>\` convention but has no
        matching Coolify app (orphan from a destroyed project)
      · GlitchTip / Plausible project/site with no Coolify app counterpart
      · Cloudflare zone with no Coolify app pointing into it

  ${chalk.bold("Flags:")}
    --all                Print every resource per provider (default: 6-line preview)
    --json               Machine-readable OverviewReport (non-interactive)

  Read-only — every call is a GET. Safe to run repeatedly.
`);
    return;
  }
  if (topic === "inventory") {
    console.log(`
  ${chalk.bold("hatchkit inventory")} — survey what already exists for this project

  Inverse of ${chalk.cyan("doctor")}: instead of "are my credentials valid?", asks
  "given THIS project (cwd / name / domain / repo), what resources
  already exist across every configured provider — and is anything
  out of sync?"

  ${chalk.bold("Inference (cwd → identity):")}
    · .hatchkit.json            — name, domain
    · package.json              — name, description
    · git remote                — GitHub owner/repo
    · CNAME file                — gh-pages custom domain
    · .env.production dotenvx   — encryption state
    · .github/workflows/        — gh-pages / Coolify deploy workflows

  Asks interactively for anything that couldn't be inferred. Confirms
  inferred values unless ${chalk.cyan("--yes")} is passed.

  ${chalk.bold("Scans (parallel, read-only):")}
    · Coolify    — projects, applications (with fqdn + git source)
    · DNS        — Cloudflare zone + relevant records (apex/www/api/s3/…)
    · R2         — buckets (manifest + naming-convention candidates) + CORS
    · GitHub     — repo visibility, Pages status, relevant repo secrets
    · GlitchTip  — projects in the configured org
    · Stripe     — webhook endpoints whose URL contains the project domain

  ${chalk.bold("Drift detection (cross-references):")}
    · Coolify app fqdn vs DNS A record (and the linked server's public IP)
    · Coolify app git source vs local git remote (renamed repo gotcha)
    · Manifest s3Buckets entries vs live R2 buckets
    · Bucket CORS — manifest origins vs live policy
    · gh-pages workflow on disk vs Pages enabled on repo (and CNAME ↔ Pages cname)
    · dotenvx encrypted locally but no DOTENV_PRIVATE_KEY_PRODUCTION secret in GH

  ${chalk.bold("Flags:")}
    --name <project>     Override inferred project name
    --domain <domain>    Override inferred domain
    --repo <owner/name>  Override inferred GitHub repo
    --yes, -y            Skip confirm-inferred-value prompts
    --save               Write a minimal .hatchkit.json without prompting
    --no-save            Suppress the end-of-run save prompt
    --json               Machine-readable InventoryReport (non-interactive)

  ${chalk.bold("Persisting identity:")}
    After an interactive run, when ${chalk.cyan(".hatchkit.json")} doesn't yet exist
    and both name + domain are inferred, hatchkit offers to write a
    minimal manifest. The manifest carries the right schema for every
    other command (adopt, update, sync, keys), with conservative defaults
    for fields inventory can't infer (features=[], s3Provider="none",
    deployTarget="existing", ports={server:3000,client:5173}). Run
    ${chalk.cyan("hatchkit adopt --resume")} afterwards to flesh out the rest via
    the adopt stepper.
`);
    return;
  }
  if (topic === "add") {
    console.log(`
  ${chalk.bold("hatchkit add")} — provision per-project clients and write env files

  ${chalk.bold("Usage:")}
    hatchkit add [<project-name>] [<services>] [flags]
    hatchkit add [<services>] --name <project-name> [flags]
    hatchkit add [<services>] [flags]   ${chalk.dim("(inside a project with .hatchkit.json)")}

  ${chalk.bold("What it does:")}
    · GlitchTip: ${chalk.bold("one project per product")}, events tagged by
      \`environment\` so dev / staging / prod share the same dashboard.
      The DSN also goes where the deployed app reads it: ${chalk.cyan("SENTRY_DSN")} on the
      server's Coolify app (an empty value there hides .env.production), and
      the ${chalk.cyan("NEXT_PUBLIC_SENTRY_DSN")} repo variable the client build reads
      (\`gh variable set\`). Each is read back; a value holding another
      tracker's DSN is kept. Refuses a DSN whose host isn't the configured
      GlitchTip URL (the server's GLITCHTIP_DOMAIN is wrong).
    · Plausible: one site for the public project domain, with browser tracker env.
      Observability values are written to ${chalk.cyan(".env.production")} only — dev noise pollutes real metrics.
      Pass ${chalk.cyan("--enable-dev-obs")} to populate ${chalk.cyan(".env.development.local")} too.
    · Listmonk + SES: verifies the SES sending identity for
      ${chalk.cyan("mail.<projectDomain>")}, publishes DKIM into Cloudflare, creates
      per-project ${chalk.cyan("<project>")} + ${chalk.cyan("<project>-test")} Listmonk lists,
      seeds passthrough tx + campaign templates, gives the project its own
      Listmonk API user ${chalk.cyan("<project>")} (needs the hatchkit-admin credential,
      see \`hatchkit listmonk --help\`; without it the project gets hatchkit's
      own user), and writes LISTMONK_* + SES_FROM_EMAIL / SES_REGION into the
      server env. The SES SMTP login stays in Listmonk's settings.
    · Search Console: verifies the project domain via Cloudflare DNS TXT,
      then adds the ${chalk.cyan("sc-domain:<domain>")} property to your Google account.
      No runtime env is written.
    · ${chalk.cyan(".env.production")} is dotenvx-encrypted — commit-safe.
      Dev values go to ${chalk.cyan(".env.development.local")}: plaintext, gitignored
      (${chalk.cyan(".env.*.local")}), loaded over the committed ${chalk.cyan(".env.development")}.
      ${chalk.cyan(".env.development")} itself is committed and holds only local defaults;
      hatchkit never writes a credential there, and moves any it finds.
    · A 0600 cache of every value is saved under
      ${chalk.dim("<config-dir>/provisioned/<project>.*.env")} for recoverability.
      ${chalk.dim("Secret values never hit stdout.")}
    · The interactive menu only shows services not already present for the
      current project, starts with nothing selected, and refuses explicit
      requests that would recreate known resources.
    · Before creating provider resources, add runs read-only existence probes
      for the selected services and stops on conflicts so cleanup stays safe.

  ${chalk.bold("Surfaces:")}
    hatchkit asks which surfaces your project has. Options:
      · ${chalk.cyan("fullstack")}  — server/client/shared workspace, server runtime, one obs project (recommended)
      · ${chalk.cyan("split")}      — separate server + client packages, one obs project per surface
      · ${chalk.cyan("backend")}    — API / CLI / worker, no UI bundle
      · ${chalk.cyan("static")}     — gh-pages / S3+CDN / SPA, no server runtime

    Env for each surface is written to its own directory (e.g.
    ${chalk.dim("packages/server/.env.production")}, ${chalk.dim("packages/client/.env.production")}).

  ${chalk.bold("Services:")}
    glitchtip   SENTRY_DSN + GLITCHTIP_DSN (server) /
                NEXT_PUBLIC_SENTRY_DSN + PUBLIC_GLITCHTIP_DSN (client),
                plus Coolify SENTRY_DSN and the NEXT_PUBLIC_SENTRY_DSN repo variable
    plausible   NEXT_PUBLIC_PLAUSIBLE_DOMAIN / *_SCRIPT_URL (client only),
                plus the two repo variables of the same name the client build reads
    listmonk-ses
                LISTMONK_URL / _API_USER / _API_TOKEN / _FROM /
                _LIVE_LIST_ID / _TEST_LIST_ID / _TX_TEMPLATE_ID /
                _CAMPAIGN_TEMPLATE_ID + SES_FROM_EMAIL / SES_REGION
                (server only)
    search-console
                Google Search Console domain property (DNS verification; no env)
    s3          R2_<BUCKET>_ACCESS_KEY_ID / *_SECRET_ACCESS_KEY / *_BUCKET / R2_ENDPOINT
                — mints a per-bucket scoped Cloudflare R2 API token for every
                  bucket declared in .hatchkit.json (s3Buckets). Single-bucket
                  projects also get unprefixed R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
                  aliases. Buckets must already exist (s3Provider: "existing").

  ${chalk.bold("Standalone targets")} ${chalk.dim("(not part of `all` — run them by name)")}:
    stripe      Per-project sk/pk pairs + a webhook endpoint per mode.
                Same wiring \`hatchkit create\` runs, so it's the follow-up
                for a Stripe step deferred during create.
    signing     Installer signing + store uploads (see \`hatchkit help signing\`).
    i18n        A second language for the scaffolded app: typed catalogs, the
                first-paint gate, per-language public pages (see
                \`hatchkit help i18n\`). Local files only — no provider call.
    paid-unlock Sell a page, a download or an email through Stripe Checkout,
                one-time or as a subscription. Writes the runtime (--runtime
                worker: workers/unlock/, a Cloudflare Worker on the site's
                routes; server: services/unlock/ in the Express app) and,
                with --key, adds or changes a product in unlocks.json:
                --key <k> --name <n> --kind page|download|email
                (--price <9.00> | --min <3> [--suggested <8>])
                [--interval month|year] [--files <object[:name]>,…]
                [--email <file.html>] [--subject <s>] [--tax-code <txcd_…>]
                [--inactive|--active] [--remove] [--dry-run]. Local files
                only; \`hatchkit stripe sync\` creates the Stripe side.
    lead-magnet A free file the newsletter emails after a signup confirms:
                adds, changes or removes an entry in the newsletter's
                magnets.json (no flags: lists them). --key <key> --title <t>
                (--object <bucket key> | --url <https url>) [--filename <f>]
                [--remove] [--dry-run]. Local file only; warns when the env
                lacks what a delivery needs. Uploading the file is yours.

  ${chalk.bold("Deferred steps:")}
    Every service above is optional. Declining its credential prompt — or a
    provider erroring mid-run — skips just that service, records it in
    ${chalk.cyan(".hatchkit.json")} under ${chalk.cyan("deferred[]")}, and lets the rest of the run finish.
    The end-of-run summary prints the exact command per skipped item;
    ${chalk.cyan("hatchkit status")} and ${chalk.cyan("hatchkit doctor")} keep reporting them until they're done.
    Re-running the command clears the entry — nothing is provisioned twice.

  ${chalk.bold("Flags:")}
    --adopt, --reuse            Reuse resources that already exist on the provider
                                instead of refusing to run: nothing is created, and
                                the existing GlitchTip DSN is
                                written into your env files. Adopted resources are
                                not recorded in the run ledger, so \`hatchkit remove\`
                                will not delete something Hatchkit didn't create.
                                \`glitchtip --adopt\` also re-runs on a project that
                                already has it, to rewrite the DSN everywhere.
    --enable-dev-obs            Also populate .env.development.local with obs creds.
    --no-write                  Skip writing; save 0600 cache only. Prints the
                                \`gh variable set NEXT_PUBLIC_SENTRY_DSN …\` command
                                instead of running it.
    --regenerate-listmonk-token The project's Listmonk API user exists but no working
                                token is stored: delete and recreate it without
                                asking. Its deployed old token stops working.
    --surfaces=<mode>           shared | server-only | client-only | separate
    --server-dir <path>         Server env directory (skips prompt when set).
    --client-dir <path>         Client env directory (skips prompt when set).
    --project-dir <path>        Project root for manifest/package/CNAME inference
                                (needed for s3 and non-Hatchkit Search Console onboarding;
                                inferred from --server-dir or prompted if omitted).
    --name <name>               Project name when no positional or manifest name exists.
    --domain <domain>           Site/domain-scoped services (Plausible, Search Console);
                                prompted for Search Console when omitted.

  ${chalk.bold("Examples:")}
    hatchkit add
    hatchkit add search-console
    hatchkit add raptor-runner
    hatchkit add raptor-runner all --enable-dev-obs
    hatchkit add search-console --name asteroids --domain asteroids.example.com \\
        --project-dir ~/projects/asteroid-game
    hatchkit add my-app search-console --domain app.example.com --project-dir ./my-app
    hatchkit add fractal-garden search-console --domain fractal.garden
    hatchkit add raptor-runner glitchtip,listmonk-ses --no-write
    hatchkit add raptor-runner glitchtip --adopt   ${chalk.dim("(GlitchTip project already exists)")}
    hatchkit add raptor-runner stripe
    hatchkit add raptor-runner all --surfaces=shared \\
        --server-dir ./raptor-runner/packages/server \\
        --client-dir ./raptor-runner/packages/client
`);
    return;
  }
  if (topic === "adopt") {
    console.log(`
  ${chalk.bold("hatchkit adopt")} — bring an existing project under hatchkit management

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit adopt

  ${chalk.bold("What it does:")}
    Inverse of \`hatchkit create\`. Inspects the current directory,
    detects what's already there (package.json name, repo layout,
    .env state, dotenvx encryption, Coolify app match, git origin,
    feature flags inferable from deps), then runs a stepper-style
    review. On confirm:

      · ${chalk.cyan("Initialize dotenvx")} — generates an encrypted
        \`.env.production\` + \`.env.keys\` if missing, or re-encrypts
        an existing plain file. The keypair is what every other
        hatchkit step depends on, so this defaults to ON.
      · Imports DOTENV_PRIVATE_KEY_PRODUCTION into the OS keychain.
      · Writes \`.hatchkit.json\` so \`update\`, \`add\`, \`keys\` recognise
        the project.
      · ${chalk.cyan("GitHub remote")} — \`git init\` (if needed),
        commit, \`gh repo create --private|--public --source=. --push\`.
        Visibility is prompted (default private) or set with
        \`--github-visibility private|public\`. Skipped when an \`origin\`
        is already set.
      · ${chalk.cyan("Coolify + DNS")} — direct REST-API calls into the
        Coolify and Cloudflare you already configured (no Terraform,
        no submodule). Finds or creates the Coolify project, picks
        the server (single-server setups auto-resolve), creates the
        application from the GitHub repo (private repos use a
        Coolify GitHub App source), pushes the baseline env
        (DOTENV_PRIVATE_KEY_PRODUCTION + GITHUB_REPO_URL), upserts an
        A record \`<domain> → <server-ip>\` on Cloudflare, and triggers
        the first deploy. Defaults ON when no matching app exists.
      · Optionally provisions GlitchTip / Plausible / Listmonk + SES,
        Email Routing, and Search Console (same machinery as \`hatchkit add\`).
        GlitchTip's DSN also goes to ${chalk.cyan("SENTRY_DSN")} on the server's Coolify
        app and to the ${chalk.cyan("NEXT_PUBLIC_SENTRY_DSN")} repo variable (redeploy the
        app afterwards). A target it can't reach is listed under Caveats,
        with \`hatchkit add <name> glitchtip --adopt\` to finish it.
      · Optionally pushes the dotenvx private key to Coolify
        (redundant when the Coolify+DNS step ran — it already does).

  ${chalk.bold("Limitations:")}
    · Cloudflare only for DNS automation. INWX / manual users get a
      "create the A record yourself" hint with the exact target IP.
    · Doesn't provision new Hetzner servers — the Coolify wiring
      assumes the server is already in your Coolify dashboard.

  ${chalk.bold("When to use:")}
    The project wasn't created by hatchkit but you want it managed
    going forward.

  ${chalk.bold("Refuses to run twice — unless you ask:")}
    If \`.hatchkit.json\` already exists, adopt exits with a hint
    pointing at \`hatchkit update\` / \`hatchkit add\`. When a previous
    adopt run failed mid-way (e.g. Coolify rejected something) and
    you want to retry, pass \`--resume\` to re-run over the existing
    manifest. Already-finished steps (encrypted .env, configured
    git origin, existing Coolify app) auto-skip; only the unfinished
    bits actually run. GlitchTip is skipped when its names are already
    in .env.production; the resume then reads the DSN from there and
    still writes ${chalk.cyan("SENTRY_DSN")} on Coolify and the repo variable (only a
    DSN on the configured GlitchTip host).

  ${chalk.bold("--regenerate-pipeline")}
    Re-render the build pipeline files (Dockerfile, docker-compose.yml,
    .github/workflows/deploy.yml, and nginx.conf for a static site)
    over the existing copies. Useful when the templates picked up a fix
    you want — e.g. the Node base-image auto-detection, newer GitHub
    Actions versions, deep links that 404 on reload. Pre-existing files
    that get overwritten are NOT recorded in the rollback ledger,
    so a later \`hatchkit destroy\` won't surprise-delete them.
    Combine with \`--resume\` if the project is already adopted:
      hatchkit adopt --resume --regenerate-pipeline
`);
    return;
  }
  if (topic === "remove") {
    console.log(`
  ${chalk.bold("hatchkit remove")} — remove recorded owned service resources

  ${chalk.bold("Usage:")}
    hatchkit remove [<project-name>] [<services>] [--dry-run] [--yes]

  Both positional args are optional — anything missing is prompted for.
  ${chalk.dim("(<services> is 'all', a single service, or a comma-separated list.)")}

  ${chalk.bold("What it does:")}
    Reads the project's run ledger and deletes only resources recorded as
    created by Hatchkit, using their exact provider identities. Adopted and
    untracked resources stay. Legacy entries missing an exact identity need
    manual review; current names, manifests and caches do not prove ownership.
    Successful deletions retire only their own ledger entries. Failed and
    skipped entries remain for retry. Missing resources are already gone.

    Keeps env files, cached env, local credentials, buckets, SES identities,
    DNS and email destinations. Review local service settings before reuse.
    Matching R2 token IDs are cleared from a matching local project manifest.

  ${chalk.bold("Services:")}
    glitchtip   Deletes recorded GlitchTip projects at the recorded provider/org
    plausible   Deletes recorded Plausible domains at the recorded provider
    listmonk-ses
                Deletes owned lists by ID and, with hatchkit-admin, owned API
                users and roles. Roles still held by users stay. Keeps SES.
    email       Deletes owned Email Routing rules by zone and rule ID
    s3          Revokes recorded R2 tokens; keeps buckets and their contents
    search-console
                Preserves properties: creation ownership is not recorded.
                Review property removal in the Search Console dashboard.

  ${chalk.bold("Options:")}
    --dry-run   Print what would be deleted; hit no APIs, remove no files.
    --yes, -y   Skip the interactive confirmation prompt.

  ${chalk.bold("Examples:")}
    hatchkit remove raptor-runner all
    hatchkit remove raptor-runner glitchtip,listmonk-ses --dry-run
    hatchkit remove raptor-runner all --yes
`);
    return;
  }
  if (topic === "destroy") {
    console.log(`
  ${chalk.bold("hatchkit destroy")} — undo a project that ${chalk.cyan("hatchkit create")} or ${chalk.cyan("hatchkit adopt")} set up

  ${chalk.bold("Usage:")}
    hatchkit destroy [<project-name>] [--yes] [--recipe]

  Reads the run ledger written by ${chalk.cyan("hatchkit create")} / ${chalk.cyan("hatchkit adopt")} and
  reverses only the resources hatchkit actually created — pre-existing
  files, repos, Coolify apps and DNS records the user had before the
  run are NEVER touched. Destructive operations (rm -rf the local repo,
  gh repo delete, terraform destroy, gitInit removal, Coolify app/project
  delete, Cloudflare record delete) prompt per-step unless ${chalk.dim("--yes")} is passed.

  ${chalk.bold("What it can undo:")}
    create-only:
    - local project directory                  ${chalk.dim("rm -rf")}
    - generated tfvars + Coolify .env files    ${chalk.dim("rm")}
    - Terraform-applied resources              ${chalk.dim("terraform destroy")}

    create + adopt:
    - GitHub repo                              ${chalk.dim("gh repo delete")}
    - dotenvx private key in secret store      ${chalk.dim("deletePassword")}
    - GlitchTip / Plausible / Listmonk + SES ${chalk.dim("DELETE")} per-vendor
    - Coolify app / project / database         ${chalk.dim("DELETE /api/v1/...")}
    - Stripe webhook endpoints                 ${chalk.dim("DELETE /v1/webhook_endpoints/<id>")}
                                                (also from add … stripe and stripe sync;
                                                in the project's account; products stay)

    adopt-only (fine-grained, never wider than what adopt itself wrote):
    - .hatchkit.json + .env.keys               ${chalk.dim("rm")}
    - Dockerfile / compose / GH Actions yml    ${chalk.dim("rm")} (only files adopt wrote)
    - .git directory                            ${chalk.dim("rm -rf")} (only when adopt ran git init)
    - Cloudflare DNS records                   ${chalk.dim("DELETE /zones/.../dns_records")}
                                                (only records adopt CREATED, never updated)

  ${chalk.bold("Options:")}
    --yes, -y   Skip per-step confirmation on destructive operations.
    --recipe    Print the rollback recipe (bash commands) and exit. No execution.

  ${chalk.bold("Examples:")}
    hatchkit destroy ai-playground
    hatchkit destroy ai-playground --recipe   ${chalk.dim("# just print the recipe")}
    hatchkit destroy ai-playground --yes      ${chalk.dim("# no confirmations")}
`);
    return;
  }
  if (topic === "set-description") {
    console.log(`
  ${chalk.bold("hatchkit set-description")} — update a project's description across every surface

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit set-description --to "New blurb"
    hatchkit set-description --dir <project-dir> --to "New blurb" --dry-run
    hatchkit set-description --clear

  ${chalk.bold("What it updates:")}
    ${chalk.cyan(".hatchkit.json")}      manifest.description
    ${chalk.cyan("package.json")}        description field (root)
    ${chalk.cyan("Coolify")}             project + application description (PATCH)
    ${chalk.cyan("GitHub")}              ${chalk.dim("gh repo edit <slug> --description …")}

  ${chalk.bold("Options:")}
    --to <text>     New description (prompted if omitted). Positional
                    arg works too: ${chalk.dim('hatchkit set-description "New blurb"')}.
    --clear         Write an empty description everywhere. Mutually
                    exclusive with --to.
    --dir <path>    Project dir (defaults to cwd).
    --no-coolify    Skip the two Coolify PATCHes.
    --no-github     Skip ${chalk.dim("gh repo edit")}.
    --dry-run       Show the plan; don't write.
    --yes, -y       Skip the confirmation prompt.

  ${chalk.bold("Notes:")}
    · Each provider step is best-effort — a failed Coolify or GitHub
      call logs a warning but the other surfaces still get updated.
    · Coolify is auto-skipped when not configured; GitHub is auto-skipped
      when the repo has no GitHub ${chalk.dim("origin")} remote.

  ${chalk.bold("Example:")}
    cd ~/src/my-project
    hatchkit set-description --to "Realtime collab whiteboard" --dry-run
    hatchkit set-description --to "Realtime collab whiteboard"
`);
    return;
  }
  if (topic === "rename-domain") {
    console.log(`
  ${chalk.bold("hatchkit rename-domain")} — move a project to a new domain

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit rename-domain --to <new-domain>
    hatchkit rename-domain --dir <project-dir> --to <new-domain> --dry-run

  ${chalk.bold("What it rewrites:")}
    ${chalk.cyan(".hatchkit.json")}                                (manifest domain)
    ${chalk.cyan("infra/terraform/stacks/<stack>/<name>.tfvars")}  (domain + subdomain keys)
    ${chalk.cyan("infra/stacks/<name>.env")}                       (APP_DOMAIN +
                                                     any line that mentions the
                                                     old full domain; skips
                                                     COOLIFY_URL)

  ${chalk.bold("What it does NOT touch (you run these manually):")}
    - ${chalk.dim("terraform apply")} — review the plan before destroying old records.
    - Coolify app FQDN + redeploy — UI or API. New TLS cert: 1-3 min.
    - ${chalk.dim("hatchkit dns link-to-cloudflare")} if NS flip is needed.
    - OAuth redirect URIs, Stripe webhooks, app-code references.

  ${chalk.bold("Options:")}
    --to <domain>   Target domain (prompted if omitted).
    --dir <path>    Project dir (defaults to cwd).
    --dry-run       Show the plan; don't write.
    --yes, -y       Skip the confirmation prompt.

  ${chalk.bold("Example:")}
    cd ~/src/my-project
    hatchkit rename-domain --to my-project.com --dry-run
    hatchkit rename-domain --to my-project.com
`);
    return;
  }
  if (topic === "migrate-client") {
    console.log(`
  ${chalk.bold("hatchkit migrate-client")} — serve the client from Cloudflare Workers, keep the API on Coolify

  ${chalk.bold("Usage:")}
    hatchkit migrate-client --dry-run      ${chalk.dim("# plan, client scan, live probes — writes nothing")}
    hatchkit migrate-client --repo-only    ${chalk.dim("# write the repo files and stop (no provider touched)")}
    hatchkit migrate-client                ${chalk.dim("# the move (asks first)")}
    hatchkit migrate-client --rollback     ${chalk.dim("# delete the routes: Coolify serves the client again")}
    hatchkit migrate-client --cleanup      ${chalk.dim("# after the soak: delete the Coolify client app")}

  Run in the project directory (or ${chalk.cyan("--dir")}). Needs ${chalk.dim('coolifyRuntime: "image"')} and a
  client that builds as a static export.

  ${chalk.bold("What it does:")}
    1. Writes wrangler.jsonc (assets only), _headers, _redirects (from next.config
       redirects()), scripts/carry-static.mjs, the record-ship action and the
       workflow rewrite. Not committed.
    2. Creates the Worker, its own deploy token and the repo's CLOUDFLARE_* secrets.
    3. Builds HEAD as a static export locally and uploads it as the first version.
    4. Adds the hosts to hatchkit's HTTP→HTTPS redirect rule on the zone.
    5. Creates the no-Worker routes (<domain>/api/*, the ACME path), then
       <domain>/* → the Worker. Checks page, /version.json, /api/health, the
       sign-in origin probe, /api/ws, a 404 and http→https against a baseline
       taken before; any failure deletes the Worker route again.
    6. Writes clientHost "cloudflare" into .hatchkit.json.
  The Coolify client app is not touched: it keeps running unrouted for --rollback.

  ${chalk.bold("Options:")}
    --worker <name>        Worker name (default: wrangler.jsonc name, else <name>-client)
    --origin-path <path>   Path that stays on Coolify (repeatable; default /api under
                           single-origin, none under split). /trpc keeps /trpc/*;
                           /trpc* also keeps the bare /trpc (a WebSocket there)
    --yes                  Don't ask
    --skip-soak            --cleanup before the 7-day soak is over
    --keep-package         --cleanup keeps the GHCR client image package

  ${chalk.bold("--cleanup")} deletes only what it checked: the site answers from the Worker
  (/release-assets.json names the /version.json commit, no x-powered-by), <domain>/*
  routes to the Worker, and the Coolify app still carries the domain. It then deletes
  that app (volumes kept), the GHCR <repo>-client package and the COOLIFY_CLIENT_* secrets,
  verifies each delete and that the site still answers. It never touches DNS, the server
  app, databases, or the /api/* and ACME routes.
`);
    return;
  }
  if (topic === "migrate-runtime") {
    console.log(`
  ${chalk.bold("hatchkit migrate-runtime")} — stop deploys from taking the site down

  ${chalk.bold("Usage:")}
    hatchkit migrate-runtime [app…] --dry-run        ${chalk.dim("# show the plan, change nothing")}
    hatchkit migrate-runtime [app…]                  ${chalk.dim("# migrate (asks first)")}
    hatchkit migrate-runtime [app…] --rollback       ${chalk.dim("# back to the compose app")}
    hatchkit migrate-runtime [app…] --cleanup        ${chalk.dim("# delete the stopped compose app")}

  With no app named, migrates the compose app(s) of the project whose
  .hatchkit.json is in the current directory (or ${chalk.cyan("--dir")}).

  ${chalk.bold("Why:")}
    A Coolify ${chalk.dim("Docker Compose")} app is redeployed by stopping its container and
    starting the new one, so the site is down on every push. Coolify only does
    rolling updates for ${chalk.dim("Docker Image")} (and Dockerfile/Nixpacks) apps with a
    health check: the old container serves until the new one is healthy, and
    a new one that never gets healthy is discarded with the old one still up.

  ${chalk.bold("What it does:")}
    1. Renames ${chalk.dim("<app>")} to ${chalk.dim("<app>-legacy-compose")}.
    2. Creates a Docker Image app per compose service with the same image,
       env, port and hostnames, plus a health check. Deploys it while the old
       app keeps serving, and checks it through Traefik.
    3. Stops the old app (kept for --rollback), repoints the repo's
       COOLIFY_*_RESOURCE_UUID secret, and records the move in .hatchkit.json.
    Any failure before step 3 leaves the old app serving and untouched.

  ${chalk.bold("Refuses")} apps that hold data (a mongo/postgres/redis service or any
  volume in the compose): that data would not follow. Move it to a
  Coolify-managed database first (${chalk.cyan("hatchkit add")}).

  ${chalk.bold("A named volume can follow")} when you ask for it by name:
    hatchkit migrate-runtime --carry-volume client=auth-data \\
      --same-json client=/api/health:databaseId --dry-run
  The new app mounts the same Docker volume (${chalk.dim("<compose app uuid>_<volume>")}). No data
  is copied. ${chalk.yellow("Two containers then write the volume at once:")} during verification,
  until the compose app stops, and for the overlap of every later rolling
  deploy. Use it only for an app built for that (SQLite in WAL mode with a
  busy timeout, jobs that tolerate a second runner).
  Coolify 4.0.0-beta.469 cannot create a storage through its API. The run
  pauses once and asks you to add a Volume Mount in the dashboard; it then
  renames that storage to the Docker volume, reads it back, and deploys.
  ${chalk.cyan("--rollback")} and ${chalk.cyan("--cleanup")} keep the volume. Deleting the new app in the
  Coolify dashboard with "Delete volumes" ticked deletes it.

  ${chalk.bold("Options:")}
    --dry-run                     Plan only
    --yes                         Don't ask before migrating / deleting
    --health-path <svc>=/path     Health endpoint for one compose service
                                  (default /api/health for server/api/backend, else /)
    --image <svc>=<repo>@sha256:<digest>
                                  Use a reviewed replacement from the same repository
                                  (requires --keep-live-tag and --rollback-commit)
    --rollback-commit <full-sha>  Reviewed legacy source commit, already pinned in Coolify
    --no-secrets                  Leave the GitHub Actions secrets alone
    --keep-live-tag               Stay on the deployed sha tag instead of the branch tag —
                                  for repos whose workflow already pins image tags
    --strip-prefix-safe <svc>     The service answers \`/api/x\` and \`/x\` alike, so go on when
                                  Coolify won't turn Strip Prefix off (public probes still gate)
    --image-user <svc>=<uid:gid>  The replacement image itself runs as this user (check its
                                  config); lets a matching compose \`user\` through
    --drop-no-new-privileges <svc>
                                  Accept losing \`security_opt: no-new-privileges\`, which an
                                  image app cannot set (strip setuid/setgid files first)
    --carry-volume <svc>=<volume> Mount this compose named volume on the new app instead of
                                  refusing the move. Repeat per volume. Bind mounts, read-only
                                  mounts and volumes with compose options are still refused
    --same-json <svc>=/path:<field>
                                  Before any traffic moves, GET the path on production and on
                                  the new app and require the same JSON field value (dot path).
                                  A difference stops the run with the compose app serving
    --dir <path>                  Project directory (default: cwd)

  ${chalk.bold("Traefik checks")} send each readiness GET straight to Traefik, with the
  app's hostname as the Host header. The address, first that applies:
    1. ${chalk.cyan("HATCHKIT_TRAEFIK_ADDRESS")}=<ip|host>   an explicit choice
    2. the tailnet IPv4 of the backup host (${chalk.dim("providers.backups.hosts")}, read with
       ${chalk.dim("tailscale ip -4")}) when that host is this app's Coolify server
    3. the server's public IPv4
  The run prints the one it uses; --dry-run also checks that Traefik answers
  there. A server whose public 80/443 accept only Cloudflare needs 1 or 2.

  A compose \`cap_drop\` is carried over as Coolify run options (\`--cap-drop=…\`).

  With --image, retain the old image digest in the legacy Compose file and pin
  its Git source commit before cutover. Rollback fetches that source again;
  an unchanged mutable tag is not an immutable rollback guarantee.

  The deploy workflow must pin ${chalk.dim("docker_registry_image_tag")} for an image app.
  Workflows scaffolded by this version do; an older one keeps working because
  the app is left on its branch tag (${chalk.dim(":main")} / ${chalk.dim(":latest")}), which each push updates.
`);
    return;
  }
  if (topic === "migrate-domain") {
    console.log(`
  ${chalk.bold("hatchkit migrate-domain")} — move a LIVE project to a new domain

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit migrate-domain --to <new-domain> --dry-run
    hatchkit migrate-domain --to <new-domain>                     ${chalk.dim("# prepare")}
    hatchkit migrate-domain --to <new-domain> --from <old-domain> --phase cutover
    hatchkit migrate-domain --to <new-domain> --from <old-domain> --phase cleanup

  ${chalk.bold("How it differs from rename-domain:")}
    ${chalk.cyan("rename-domain")} rewrites local files and stops. ${chalk.cyan("migrate-domain")} runs that
    rewrite as its first step, then moves the provider identities that
    carry the domain and cannot simply be renamed — the SES sending
    identity, the R2 assets custom domain, the Search Console property,
    the Stripe webhook URLs (starter and paid unlock), the Coolify
    routing.

  ${chalk.bold("Three phases, and why:")}
    ${chalk.green("prepare")}  Additive. Creates the new SES identity beside the old one and
             gives it the old identity's Bounce + Complaint SNS topics
             (any type the old one doesn't route goes to Listmonk's
             ses-feedback-listmonk topic), attaches the new R2 custom
             domain beside the old one, adds the new Search Console
             property, publishes DNS, sets up Cloudflare Email Routing on
             the new domain (inbound mail such as imprint@<new>), and
             keeps the old origin on the assets bucket's CORS rule.
             Nothing that works today stops working. This is the default.
    ${chalk.yellow("cutover")}  Moves the pointers: FROM address (manifest + SES_FROM_EMAIL /
             LISTMONK_FROM in the env files), assets URL, webhook URLs,
             Coolify FQDN. Every step re-checks a gate first (is SES
             verified? is the certificate issued?) and refuses rather
             than half-moving. Listmonk's default sender (app.from_email)
             is shared by every project on the instance, so it moves only
             when it still names this project's old identity; any other
             value is left alone.
    ${chalk.red("cleanup")}  Retires the old identities. Explicitly invoked, never
             implied — run it after you have watched the new domain work.

  ${chalk.bold("Options:")}
    --to <domain>     Target domain (prompted if omitted).
    --from <domain>   The domain you are leaving. Inferred while the manifest
                      still names it; required once cutover has moved every
                      recorded field (i.e. for cleanup).
    --phase <p>       prepare ${chalk.dim("(default)")} | cutover | cleanup
    --only <provider> Retry one provider: files, dns, coolify, ses,
                      email-routing, listmonk, r2, plausible,
                      search-console, stripe.
    --dir <path>      Project dir (defaults to cwd).
    --dry-run         Print the full plan for every phase; write nothing.
    --yes, -y         Skip the confirmation prompt.
    --forward-to <address>
                      Accept a mail forwarding destination that
                      .hatchkit.json names and that is not your saved
                      default (repeatable). Without it the address is
                      shown and confirmed at a terminal; with no terminal
                      the email-routing step stops.
    --overwrite-dns   Let the DNS step replace existing A/AAAA records
                      hatchkit has no record of for this project.

  ${chalk.bold("What it can't do (printed as a checklist each run):")}
    - Create the Cloudflare zone. There is no API path for it with a
      standard hatchkit token; add the zone in the dashboard first.
    - OAuth redirect URIs at Google / GitHub / Discord.
    - A www → apex redirect rule (needs Rulesets:Edit).

  ${chalk.bold("Resuming:")}
    A gated or failed step lands in ${chalk.cyan(".hatchkit.json")} under ${chalk.cyan("deferred[]")} with
    the exact retry command. Re-running any phase re-plans from current
    state, so a half-migrated project only gets the parts still behind.
    When the SES IAM user may not set notification topics, the run
    prints the exact ${chalk.cyan("aws ses set-identity-notification-topic")} commands
    and records them there too.

  ${chalk.bold("Example:")}
    cd ~/src/tracktime
    hatchkit migrate-domain --to trackyourtime.dev --dry-run
    hatchkit migrate-domain --to trackyourtime.dev
    ${chalk.dim("# ...wait for SES to verify + the R2 cert to issue...")}
    hatchkit migrate-domain --to trackyourtime.dev --from tracktime.trebeljahr.com --phase cutover
    ${chalk.dim("# ...watch the new domain work for a few days...")}
    hatchkit migrate-domain --to trackyourtime.dev --from tracktime.trebeljahr.com --phase cleanup
`);
    return;
  }
  if (topic === "rename-project") {
    console.log(`
  ${chalk.bold("hatchkit rename-project")} — change a scaffolded project's slug

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit rename-project --to <new-name>
    hatchkit rename-project --dir <project-dir> --to <new-name> --dry-run

  ${chalk.bold("What it rewrites (locally):")}
    ${chalk.cyan(".hatchkit.json")}                                (manifest name)
    ${chalk.cyan("package.json")}                                  (top-level name +
                                                     ${chalk.dim("<old>-{dev,prod,e2e,assets}")} refs)
    ${chalk.cyan("docker-compose.dev.yml, playwright.config.ts,")}
    ${chalk.cyan("packages/server/.env.*, packages/server/src/config/env.ts")}
                                                    (${chalk.dim("<old>-{dev,e2e,assets}")} swap)
    ${chalk.cyan("README.md")}                                     (literal occurrences)
    ${chalk.cyan("infra/terraform/stacks/<stack>/<old>.tfvars")}   (file rename +
                                                     server_name + s3_bucket_name)
    ${chalk.cyan("infra/stacks/<old>.env")}                        (file rename +
                                                     PROJECT_NAME / APP_NAME /
                                                     S3_BUCKET)
    ${chalk.cyan("<configDir>/runs/<old>.json")}                   (ledger file rename +
                                                     name + local-file step paths)
    ${chalk.cyan("<configDir>/provisioned/<old>.*.env")}            (cached provisioned env
                                                     blocks renamed)
    ${chalk.cyan("docker-compose.yml")}                             (${chalk.dim("ghcr.io/<owner>/<old>-*")}
                                                     image refs — when an origin
                                                     remote points at GitHub)

  ${chalk.bold("Opt-in remote / keychain ops (off by default):")}
    --gh            ${chalk.dim("gh repo rename")} + ${chalk.dim("git remote set-url origin")}; rewrites
                    github / ghActionsSecret / ghPages step.repo entries in
                    the ledger. Same-owner only — no cross-owner transfers.
    --coolify       PATCH /projects/{uuid} {name}. Apps stay ${chalk.dim("<old>-server")}
                    etc. (Coolify API has no rename for applications);
                    cosmetic only, deploys still work because lookups
                    are uuid-keyed.
    --keys          Re-key every per-project keychain entry (dotenvx,
                    per-project s3, plausible, stripe-per-project)
                    from ${chalk.dim("<old>")} to ${chalk.dim("<new>")}. Set-before-delete; refuses
                    to clobber an existing target with a different value.
    --ci            Dispatch ${chalk.dim("build-and-deploy.yml")} so new GHCR images
                    publish at ${chalk.dim("ghcr.io/<owner>/<new>-*")} before redeploy.
    --all           Shorthand for --gh --coolify --keys --ci.

  ${chalk.bold("Still your job (no rename API or destructive):")}
    - Cloudflare R2 buckets ${chalk.dim("<old>-assets / <old>-state")} — R2 has no
      rename; create new, copy objects, update manifest, delete old.
    - GlitchTip / Plausible project slugs + Listmonk list
      names — no rename API. Recreating drops history; leave them or
      ${chalk.dim("hatchkit add <new> <svc>")} + ${chalk.dim("hatchkit remove <old> <svc>")}.
    - The project directory itself (${chalk.dim("mv ../<old> ../<new>")} if you want it).
    - Old GHCR images at ${chalk.dim("ghcr.io/<owner>/<old>-*")} — left in registry by
      design (easy rollback). Delete recipe printed in the checklist.

  ${chalk.bold("Options:")}
    --to <name>     New project name (prompted if omitted; slug rules).
    --dir <path>    Project dir (defaults to cwd).
    --dry-run       Show the plan; don't write, don't call APIs.
    --yes, -y       Skip the confirmation prompt.

  ${chalk.bold("Examples:")}
    hatchkit rename-project --to my-app --dry-run
    hatchkit rename-project --to my-app
    hatchkit rename-project --to my-app --all          ${chalk.dim("# full automation")}
    hatchkit rename-project --to my-app --gh --keys    ${chalk.dim("# GitHub + keychain only")}
`);
    return;
  }
  if (topic === "sync") {
    console.log(`
  ${chalk.bold("hatchkit sync")} — push the manifest's view of the project onto Coolify

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit sync [--dry-run] [--deploy] [--json]
    hatchkit sync --dir <project-dir>

  ${chalk.bold("What it does:")}
    Reads ${chalk.cyan(".hatchkit.json")} from the project root, finds the matching
    Coolify application(s) by name, creates missing apps, and reconciles
    routing, ports, environment variables, DNS and deployment secrets.
    These writes are enabled by default; use --dry-run to inspect them.
    Apps already in sync are reported and skipped.

    Multi-hostname projects: the manifest's primary ${chalk.dim("domain")} plus any
    ${chalk.dim("aliases[]")} are comma-joined into one Domain value, so a single
    container serves every hostname (Traefik routes them all; the app
    tells them apart). Pair with ${chalk.cyan("hatchkit dns publish")} so each
    hostname also resolves to the box.

    For ${chalk.cyan("dockercompose")} apps the domain lands in
    ${chalk.dim("docker_compose_domains")} (per-service routing); Coolify regenerates
    its auto-traefik labels on the next deploy. For nixpacks / dockerfile
    / static apps the domain lands in the flat ${chalk.dim("domains")} field instead.

    Which services get which domains comes from the manifest's
    ${chalk.dim("topology")} field:
      ${chalk.cyan("single-origin")}  one app — ${chalk.dim("client")} at ${chalk.dim("https://<domain>")},
                     ${chalk.dim("server")} at ${chalk.dim("https://<domain>/api")}
      ${chalk.cyan("split")}          ${chalk.dim("<name>-client")} at ${chalk.dim("<domain>")},
                     ${chalk.dim("<name>-server")} at ${chalk.dim("api.<domain>")}
    Manifests without the field are treated as ${chalk.cyan("single-origin")} — what
    every pre-topology hatchkit run actually deployed.

    Sync REFUSES to push routing that names a compose service the
    project doesn't declare. Coolify answers such a PATCH with 200 OK
    and then emits no traefik labels at all, so the app 503s every
    request — a silent outage that looks like a successful sync.

    It also REFUSES before creating or deploying anything when the
    commit Coolify will CLONE doesn't contain the compose file an app
    builds from. Coolify deploys ${chalk.dim("origin/<branch>")}, never your working
    tree, so an unpushed compose file is a guaranteed deploy failure —
    reported by Coolify as ${chalk.dim("could not read Username for 'https://github.com'")}
    while every git step in the same log succeeded. ${chalk.dim("--no-preflight")}
    skips the check.

  ${chalk.bold("When to use:")}
    · An older hatchkit scaffolded the project with no Domain set in
      Coolify (the container had zero ${chalk.dim("traefik.*")} labels).
    · The API is unreachable at ${chalk.dim("https://<domain>/api")} — pre-0.2.19
      hatchkit sent several domains for one compose service, which
      Coolify silently collapsed to the last one.
    · You changed the domain (or added ${chalk.dim("aliases")}) in ${chalk.dim(".hatchkit.json")} and
      want Coolify to catch up without re-running adopt.
    · You want a one-shot reconcile after editing the manifest by hand.

  ${chalk.bold("Out of scope (use other commands):")}
    · ML services  → ${chalk.cyan("hatchkit config add modal")}
    · S3 buckets   → ${chalk.cyan("hatchkit provision s3")}

  ${chalk.bold("Options:")}
    --dir <path>   Project root (defaults to cwd).
    --dry-run      Inspect the plan without writing. Performs read-only checks.
    --no-create    Leave missing apps uncreated.
    --no-env       Skip environment synchronization.
    --no-dns       Skip DNS synchronization.
    --overwrite-dns
                   Replace existing A/AAAA records hatchkit has no record
                   of for this project (see ${chalk.cyan("hatchkit help dns")}). Without
                   it they are shown and confirmed, or left alone and
                   reported when there is no terminal.
    --no-secrets   Skip deployment-secret synchronization.
    --deploy       After PATCHing, trigger a Coolify redeploy of each
                   changed app: changed routing, or changed env. Coolify
                   only regenerates traefik labels and hands a container
                   its env on deploy, so neither is live until this runs
                   (or you hit Redeploy in the dashboard).
    --force        Push even when Coolify reports the domain as claimed
                   by another resource (409). Only correct when that
                   resource is a stale app for this same project.
                   Applies to routing UPDATES only: Coolify ignores the
                   override when CREATING a compose app, so a 409 on
                   creation has to be cleared by removing the domain
                   from the app that holds it.
    --no-preflight Skip the deployed-ref check. For a repo git here
                   can't answer for (a shallow clone, a remote only
                   Coolify can reach) — not for pushing past a finding.
    --yes, -y      Accept the TRUSTED_ORIGINS diff below without a prompt.
    --trust-apps   Accept the Coolify apps .hatchkit.json names as this
                   repository's, once. Sync stops before any write when
                   neither Coolify's git_repository for the app nor
                   hatchkit's own run ledger ties it to this repository.
    --no-native-origins
                   Skip the TRUSTED_ORIGINS pass (native-client and
                   alias-hostname origins).
    --no-traefik-drain
                   Turn Traefik's drain check off: Coolify's own labels
                   back, Docker's health check fast again (see below).

  ${chalk.bold("Traefik drain check (image apps):")}
    When the repo's image answers the ${chalk.dim("X-Hatchkit-Drain")} probe, sync
    rewrites the app's container labels so Traefik's own health check
    (every 2s) takes a stopping container out of rotation, and slows
    Docker's check to every 10s — a fifth of the ${chalk.dim("docker exec")} calls.
    Coolify regenerates the labels on a domain change or a UI save;
    ${chalk.cyan("hatchkit doctor")} reports that and sync puts them back.

  ${chalk.bold("Native clients (mobile / desktop):")}
    Capacitor and Electron load the client from their own origin
    (${chalk.dim("capacitor://localhost")}, ${chalk.dim("https://localhost")}, ${chalk.dim("app://-")}).
    better-auth rejects an untrusted one with
    ${chalk.dim("403 INVALID_ORIGIN")} before checking the password. Sync MERGES the ones
    your features need into ${chalk.dim("TRUSTED_ORIGINS")} on the server app: existing
    entries keep their order, nothing is removed, the diff is confirmed
    first and read back after. The server reads the list at boot, so pair
    it with ${chalk.cyan("--deploy")} (or redeploy by hand).

  ${chalk.bold("Alias hostnames (aliases[] in .hatchkit.json):")}
    Aliases go on the client's routing only; the API stays on the primary
    domain, so a page loaded from an alias calls it from another origin.
    Sync merges ${chalk.dim("https://<alias>")} for each alias into ${chalk.dim("TRUSTED_ORIGINS")} on the
    server app, by the same rules. Projects with a web client and a
    server only (not static, not backend-only). An alias taken out of
    the manifest is never removed from the list; do that by hand.
    --json         Emit ${chalk.dim("{ ok, topology, apps, deployed, deployedRef, dryRun, error? }")}
                   to stdout (suppresses the human-readable rendering).

  ${chalk.bold("Verifying on the box:")}
    On the VPS hosting Coolify, after a redeploy:
      ${chalk.dim("docker inspect <container> --format '{{json .Config.Labels}}' \\\\")}
      ${chalk.dim("  | jq 'with_entries(select(.key | startswith(\"traefik\")))'")}
    A correctly-synced container has 10+ traefik labels (HTTP router,
    HTTPS router with letsencrypt, gzip middleware, redirect-to-https).
`);
    return;
  }
  if (topic === "regen-infra") {
    console.log(`
  ${chalk.bold("hatchkit regen-infra")} — rewrite tfvars + Coolify .env from the manifest

  ${chalk.bold("Usage:")}
    cd <project-dir> && hatchkit regen-infra [--dry-run]
    hatchkit regen-infra --dir <project-dir> [--dry-run]

  ${chalk.bold("What it does:")}
    Reads ${chalk.cyan(".hatchkit.json")}, re-runs the same generators ${chalk.cyan("hatchkit create")}
    uses (${chalk.dim("generateTfvars")} + ${chalk.dim("generateCoolifyEnv")}), and writes the result
    back to the existing tfvars + Coolify stack .env paths under
    ${chalk.dim("infra/")}. Infra-only fields the manifest doesn't carry (server IPs,
    Hetzner type/location) are preserved from the existing tfvars on
    disk, so a regen never silently blows away discovered values.

  ${chalk.bold("When to use:")}
    · You upgraded the CLI and want existing projects to pick up the
      new tfvars logic (e.g. dropping the ${chalk.dim("api.<sub>")} subdomain for
      client-only surfaces).
    · You edited ${chalk.cyan(".hatchkit.json")} by hand (changed surfaces, added a
      feature) and want the infra files re-rendered to match.

  ${chalk.bold("Out of scope:")}
    · Does NOT run terraform — review the diff, then
      ${chalk.dim("terraform -chdir=<stack> apply -var-file=<name>.tfvars")} yourself.
    · Does NOT touch Coolify live state — use ${chalk.cyan("hatchkit sync")} for that.

  ${chalk.bold("Options:")}
    --dir <path>   Project root (defaults to cwd).
    --dry-run      Print the unified diff without writing.
`);
    return;
  }
  if (topic === "config") {
    console.log(`
  ${chalk.bold("hatchkit config")} — manage provider credentials

  ${chalk.bold("Subcommands:")}
    config              Show status of every configured provider (alias: \`status\`)
    config add <p>      Configure a provider
                        (coolify, coolify-github-app, ghcr, hetzner, cloudflare,
                         cloudflare-workers, dns, s3, modal, runpod, hf, replicate,
                         glitchtip, plausible, listmonk, ses, search-console, stripe)
    config pause <p> --reason "<why>" [--since YYYY-MM-DD]
                        Mark a provider stopped on purpose; doctor skips it
                        and shows the reason. Credentials stay stored.
    config resume <p>   Check a paused provider again
    config reset        Clear ALL CLI config (providers, tokens, ML registry, ports)

  ${chalk.bold("Provider options:")}
    config add ghcr --manual    Enter registry credentials instead of deriving them.
    config add listmonk --default-from <address>  Set the default sender.
    config add listmonk --deploy  Deploy Listmonk on the configured server.
    config add s3               Select Hetzner, AWS or Cloudflare R2 interactively.
`);
    return;
  }
  if (topic === "status") {
    console.log(`
  ${chalk.bold("hatchkit status")} — show provider status + next-step hint

  ${chalk.bold("Usage:")}
    hatchkit status [--json] [--offline]

  ${chalk.bold("Flags:")}
    --offline  Skip the live Listmonk credential check (GET /api/profile).

  ${chalk.bold("Output:")}
    Human: ✓/✗/· per provider, next-best-step, config path.
    JSON:  full StatusSnapshot — stable shape for agents / scripts.
`);
    return;
  }
  if (topic === "explain") {
    console.log(`
  ${chalk.bold("hatchkit explain")} — one-page mental model of the CLI

  ${chalk.bold("Usage:")}
    hatchkit explain [--json]

  Dumps a plain-text (or JSON) description of concepts, commands, and
  the canonical workflow. Useful for humans with zero context and for
  agents that need to "grok" hatchkit before driving it.
`);
    return;
  }
  if (topic === "assets") {
    console.log(`
  ${chalk.bold("hatchkit assets")} — move bytes between local S3 and prod buckets

  ${chalk.bold("Subcommands:")}
    assets seed     [--from <dir>]                Local dir → local S3 bucket.
                                                  Defaults to ./seed/assets.
    assets push     [--bucket assets|state]       Local S3 → prod bucket.
    assets pull     [--bucket assets|state]       Prod bucket → local S3.
                                                  Caution: prod data may include PII.
    assets migrate  --from-endpoint=URL           External S3 → prod bucket.
                    --from-bucket=NAME            The adoption escape hatch — copy
                    --from-key=AKIA…              an existing S3-compatible bucket
                    --from-secret=…               into the project's prod bucket.
                    [--from-region=us-east-1]
                    [--from-prefix=path/]
    assets list     [dev|prod] [--bucket KIND]    Show what's in a bucket.

  ${chalk.bold("Common flags:")}
    --dir <path>     Project dir (defaults to cwd).
    --bucket KIND    "assets" (default) or "state".
    --dry-run        Plan only — list what would be copied, transfer nothing.
    --json           Machine-readable output.

  ${chalk.bold("Notes:")}
    Mirror semantics: copy missing + changed objects. Never deletes
    from the target. Streams Get→Put so cross-provider migrations
    (e.g. AWS S3 → R2) work without server-side copy.

    Reads dev creds from ${chalk.cyan("packages/server/.env.development")} with
    ${chalk.cyan(".env.development.local")} layered over it (plaintext)
    and prod creds from ${chalk.cyan("packages/server/.env.production")} (decrypted via
    dotenvx + .env.keys). Bucket names come from .hatchkit.json when
    the env doesn't carry them (R2's URL-driven assets bucket).

  ${chalk.bold("Examples:")}
    hatchkit assets seed                                # ./seed/assets/ → local S3
    hatchkit assets push --dry-run                      # see what would ship to prod
    hatchkit assets push                                # actually ship it
    hatchkit assets migrate --from-endpoint https://nyc3.digitaloceanspaces.com \\
      --from-bucket old-app-uploads \\
      --from-key DOXXXXXXXXX --from-secret <secret>     # one-off adoption migration
    hatchkit assets list prod                           # sanity-check
`);
    return;
  }
  if (topic === "completion") {
    console.log(`
  ${chalk.bold("hatchkit completion")} — print a shell-completion script

  ${chalk.bold("Usage:")}
    hatchkit completion <zsh|bash|fish>

  Pipe into your shell config, e.g.:
    hatchkit completion zsh  > ~/.zsh/completions/_hatchkit
    hatchkit completion bash > /usr/local/etc/bash_completion.d/hatchkit
    hatchkit completion fish > ~/.config/fish/completions/hatchkit.fish
`);
    return;
  }
  console.log(`
  ${chalk.bold("Usage:")} hatchkit <command> [options]

  ${chalk.bold("Getting started:")}
    setup           One-time onboarding — wires up all credentials (alias: init)
    status          Show what's configured and what's next
    doctor          Health-check every provider with contextual fix hints
    inventory       Survey what already exists for this project (and flag drift)
    overview        Fleet-level survey — every resource across all configured providers
    map             One HTML page: every project, server, edge service and job, and how they connect
    explain         One-page mental model of the CLI

  ${chalk.bold("Projects:")}
    create          Scaffold a new project (interactive)
    adopt           Bring an existing project under hatchkit management (run in project dir)
    update          Add features to an already-scaffolded project (run in project dir)
    auth providers  Register the chosen sign-in providers' apps and store their keys (GitHub App manifest; Google/Apple/Discord guided)
    server add      Retrofit a server into a client-only project
    add             Create GlitchTip / Plausible / Listmonk + SES / email / search clients for an existing project
    add i18n        Give a scaffolded project a second language (writes local files only)
    signing         Configure installer signing and store uploads
    regen-infra     Regenerate owned infrastructure and release files
    provision s3    Provision project R2 buckets and scoped credentials
    ses             Inspect and manage SES identities, sending and feedback
    backup          Configure backups, inspect snapshots and test isolated recovery
    assets          Move bytes between local S3 and prod buckets (seed/push/pull/migrate)
    remove          Delete only service resources recorded as created by Hatchkit
    destroy         Roll back everything ${chalk.cyan("hatchkit create")} did for a project
    rename-domain   Move a scaffolded project to a new domain (rewrites tfvars/env/manifest)
    migrate-domain  Move a LIVE project to a new domain (files + SES/R2/DNS/Coolify/Stripe)
    migrate-runtime Move a LIVE Coolify compose app to Docker Image apps (deploys stop taking the site down)
    migrate-client  Serve a LIVE project's client from Cloudflare Workers; the API stays on Coolify
    rename-project  Change a scaffolded project's slug (rewrites manifest/pkg.json/tfvars/env/ledger)
    set-description Update a project's description across manifest, package.json, Coolify, GitHub
    sync            Reconcile apps, routing, env, DNS and deploy secrets from the manifest
    release         Coordinate one version across every surface (plan/cut/status/check)
    mac-runner      Run a private repo's macOS/iOS CI jobs on this Mac, on demand (on/off/serve/run)
    gh-pages        Wire GitHub Pages for the current repo (static / Vite / Jekyll — with DNS)
    cloudflare      Wire Cloudflare Workers Static Assets for the current repo
    dns             DNS reconciliation helpers (publish, link-to-cloudflare)
    plausible       Plausible site helpers (rename — domain change with history kept; merge — fold a CE site into another)
    listmonk        Manage project API users, additional lists and diagnostics
    host integrity  Scan host/container integrity (install = five-minute checks + daily CPU sample)
    host updates    Flag shared services (Coolify, Traefik, Plausible, …) that a high/critical advisory covers (read-only; install = four-hour checks + daily image scan)
    audit cloudflare  Report tokens, audit-log entries and resources hatchkit did not create (read-only)
    alerts open|resolve  List the pooled digest's open items; mark one done (see alerts setup)
    alerts deploy|add-host|remove-host  Upload the monitor Worker; make a host report to it
    alerts add-report|remove-report  Give a job on a host its own section of the alert mail
    infra plan|apply <stack>  Run one of hatchkit's own Terraform stacks (ota-updates) with a minted run token
    email           Set up Cloudflare Email Routing + MX/SPF/DMARC (setup/status)
    keys show <p>   Print the dotenvx private key for a project
    keys set <p>    Upsert the key into the OS keychain (after \`dotenvx rotate\`)
    keys rotate <p> Rotate the dotenvx keypair, mirror to keychain + (default) deploy targets
    keys push <p>   Push the key to Coolify (default) and/or GitHub Actions
    secrets rotate <p>  Rotate provider credentials (R2, local secrets, GlitchTip; --global ses|listmonk)

  ${chalk.bold("Config:")}
    config          Show provider status (same as \`status\`)
    config add <p>  Configure a provider (coolify, hetzner, cloudflare, dns, s3, modal, …)
    config pause <p> / resume <p>  Have doctor skip a provider stopped on purpose
    config reset    Clear ALL CLI config (providers, tokens, ML registry, ports)

  ${chalk.bold("For agents / scripts:")}
    status --json     StatusSnapshot as JSON
    doctor --json     Per-provider health with fix hints as JSON
    inventory --json  InventoryReport — resources found per provider + drift
    overview --json   OverviewReport — fleet-level resource counts + names
    map --json        FleetMap — places, connections, projects, jobs, hatchkit tiers
    completion <shell>  Print a zsh/bash/fish completion script

  ${chalk.bold("Options:")}
    --version, -v   Print the CLI version
    --help, -h      Show this help message (pass to a subcommand for detail)
    --json          Machine-readable output (status, doctor, explain)
    --dry-run       (with \`create\`) show what would change without writing
    --yes, -y       (with \`create\`) skip prompts, use defaults / --config values
    --config <path> (with \`create\`) load JSON overrides for ProjectConfig fields
    --name <name>   (with \`create\`) set project name without prompting
    --no-github     (with \`create\`) skip GitHub repo creation
    --github-visibility {private|public}
                    (with \`create\`) visibility for a newly-created GitHub repo.
                    Default: private. Shorthands: \`--private\`, \`--public\`.
    --no-deploy     (with \`create\`) skip Terraform/Coolify/ML deployment

  ${chalk.bold("Environment:")}
    HATCHKIT_CONF_DIR   Override the config/ports-registry location

  ${chalk.dim("Run `hatchkit help <command>` for per-command detail.")}
`);
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(chalk.red(`\n  Error: ${message}\n`));
  // Errors that know their own fix (e.g. a Cloudflare token missing the
  // Email Routing scopes) carry it as `hint: string[]`.
  const hint = (error as { hint?: unknown }).hint;
  if (Array.isArray(hint)) {
    for (const line of hint) console.error(chalk.dim(`  ${line}`));
    console.error("");
  }
  // The message alone often can't say where a failure came from — a bare
  // keychain "An unknown error occurred.", a null-deref in one provider's
  // planner — names neither the call site nor the wrapped `cause`. Set
  // HATCHKIT_DEBUG=1 (or DEBUG) to print the stack and the full cause
  // chain so failures like that are diagnosable instead of opaque.
  if (process.env.HATCHKIT_DEBUG || process.env.DEBUG) {
    const seen = new Set<unknown>();
    let current: unknown = error;
    while (current && !seen.has(current)) {
      seen.add(current);
      if (current instanceof Error && current.stack) {
        console.error(chalk.dim(current.stack));
      } else {
        console.error(chalk.dim(String(current)));
      }
      const cause = (current as { cause?: unknown }).cause;
      if (cause === undefined || cause === null) break;
      console.error(chalk.dim("  caused by ↓"));
      current = cause;
    }
    console.error("");
  }
  process.exit(1);
});
