/*
 * `hatchkit regen-infra` — regenerate Terraform tfvars + Coolify stack
 * .env for a scaffolded project, in place.
 *
 * Why this exists: `scaffoldInfra` runs once during `create` / `adopt`
 * and bakes the project's choices into static files under
 * `infra/terraform/stacks/.../<name>.tfvars` and `infra/stacks/<name>.env`.
 * When the CLI's tfvars-generation logic changes (e.g. dropping the
 * `api.<sub>` subdomain for static surfaces, or flipping
 * `MONGO_ENABLED` based on the surface), existing projects keep their
 * old files until someone re-runs scaffoldInfra. This command does
 * exactly that — re-render from the manifest, preserve the infra-only
 * fields the manifest doesn't carry (target_ipv4/v6 for dns-only,
 * serverType / serverLocation for new-server), diff against what's on
 * disk, and write the new files.
 *
 * Also upgrades the project-side deploy files to current conventions:
 *   · packages/client/Dockerfile — NEXT_PUBLIC_* ARG/ENV block in the
 *     build stage (Next.js inlines those at build time; without the
 *     block the CI build-args never reach `next build` and the bundle
 *     ships with the localhost fallback baked in).
 *   · .github/workflows/build-and-deploy.yml — `build-args:` on the
 *     client image build, with the literal production URLs.
 *   · docker-compose.yml — drops dead NEXT_PUBLIC_* runtime env from
 *     the client service (it never reached the prebuilt bundle and
 *     misleads readers into thinking runtime env works).
 *   · build-and-deploy.yml / deploy.yml — swaps the E2E job's MinIO
 *     step (its Docker Hub image is gone) for SeaweedFS, or drops the
 *     step when the project has no S3 code.
 *
 * Intentionally does NOT run `terraform apply` or touch Coolify. The
 * user runs `terraform apply -var-file=<name>.tfvars` themselves once
 * they've reviewed the plan.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import chalk from "chalk";
import type { ProjectConfig, Surface } from "../prompts.js";
import {
  CLIENT_DOCKERFILE_REL_PATH,
  CLIENT_WORKFLOW_REL_PATH,
  stripComposeClientRuntimeNextPublic,
  upgradeClientDockerfile,
  upgradeWorkflowClientBuildArgs,
} from "../scaffold/client-build-args.js";
import { deployVerificationRetrofits } from "../scaffold/deploy-verification.js";
import { e2eS3Retrofits } from "../scaffold/e2e-s3.js";
import { generateCoolifyEnv, generateTfvars, resolveStackDir } from "../scaffold/infra.js";
import { findManifestDirUpward, type ProjectManifest, readManifest } from "../scaffold/manifest.js";
import { parseDomain } from "../utils/validate.js";

interface RegenArgs {
  /** Project directory — defaults to cwd. The manifest must live here. */
  projectDir: string;
  /** Repo root for the hatchkit checkout (where the infra/ tree is). */
  monorepoRoot: string;
  /** Show the diff but don't write. */
  dryRun: boolean;
}

export async function runRegenInfraCli(args: string[], monorepoRoot: string): Promise<void> {
  const dryRun = args.includes("--dry-run");
  const dirFlag = args.findIndex((a) => a === "--dir");
  const projectDir = resolve(dirFlag >= 0 ? (args[dirFlag + 1] ?? ".") : ".");
  await runRegenInfra({ projectDir, monorepoRoot, dryRun });
}

export async function runRegenInfra(opts: RegenArgs): Promise<void> {
  const { monorepoRoot, dryRun } = opts;

  // Walk up so users invoking from inside a subdir-deployed project
  // (manifest at the repo root, deployable at <repo>/<subdir>) still
  // find the manifest.
  const projectDir = findManifestDirUpward(opts.projectDir) ?? opts.projectDir;
  const manifest = readManifest(projectDir);
  if (!manifest) {
    throw new Error(
      `No .hatchkit.json in ${opts.projectDir} (or any parent). Run from inside a scaffolded project, or pass --dir <project-dir>.`,
    );
  }
  // Every file below is a Coolify deployment's (tfvars, the Coolify env,
  // the image workflow). A site Coolify does not run would gain stray
  // infra files for a server it does not have.
  if (manifest.deploymentMode && manifest.deploymentMode !== "coolify") {
    console.log(
      chalk.dim(
        `  deploymentMode is "${manifest.deploymentMode}": no Coolify infra to regenerate.`,
      ),
    );
    return;
  }

  // Locate the existing tfvars file. We try the same three stack dirs
  // `resolveStackDir` knows about and pick the first hit — matches what
  // `rename-domain.ts` does.
  const candidatePaths = [
    join(monorepoRoot, "infra", "terraform", "stacks", "node-realtime", `${manifest.name}.tfvars`),
    join(
      monorepoRoot,
      "infra",
      "terraform",
      "stacks",
      "dns-only-cloudflare",
      `${manifest.name}.tfvars`,
    ),
  ];
  const existingTfvarsPath = candidatePaths.find((p) => existsSync(p));

  // Reconstruct the bits of ProjectConfig the tfvars/coolify-env
  // generators care about. Manifest carries the safe public-facing
  // fields; everything infra-only (server coords, IPs, S3 creds) we
  // either pull from the existing tfvars (when present) or accept as
  // empty (terraform plan will fail loudly enough if a required value
  // is missing).
  const config = configFromManifestAndTfvars(manifest, existingTfvarsPath);

  // Existing-content reads — empty when the file doesn't yet exist so
  // the diff shows the file as new.
  const oldTfvars = existingTfvarsPath ? readFileSync(existingTfvarsPath, "utf-8") : "";
  // The old file goes in so the firewall values an operator set by hand
  // (who reaches SSH, 80/443 and Coolify's port 8000) are written back.
  const newTfvars = generateTfvars(config, oldTfvars || undefined);
  const newCoolifyEnv = generateCoolifyEnv(config, {});
  const coolifyEnvPath = join(monorepoRoot, "infra", "stacks", `${manifest.name}.env`);
  const oldCoolifyEnv = existsSync(coolifyEnvPath) ? readFileSync(coolifyEnvPath, "utf-8") : "";

  // Decide where the new tfvars should land — same dir as the existing
  // file when we found one, else fall back to `resolveStackDir` so a
  // fresh regen still produces a valid file. resolveStackDir resolves
  // paths relative to the `infra/` root, not the monorepo root, so we
  // join the prefix ourselves.
  let tfvarsTargetPath = existingTfvarsPath;
  if (!tfvarsTargetPath && newTfvars) {
    const stackDir = resolveStackDir(
      join(monorepoRoot, "infra"),
      config.deployTarget,
      "cloudflare",
    );
    if (stackDir) tfvarsTargetPath = join(stackDir, `${manifest.name}.tfvars`);
  }

  console.log(chalk.bold(`\n  ── regen-infra: ${manifest.name} ─────────────────────────`));
  console.log(
    chalk.dim(
      `  domain=${manifest.domain}  surfaces=${manifest.surfaces ?? "fullstack"}  deploy=${manifest.deployTarget}`,
    ),
  );

  let touched = 0;
  touched += renderFileChange("tfvars", tfvarsTargetPath, oldTfvars, newTfvars, dryRun);
  touched += renderFileChange("coolify .env", coolifyEnvPath, oldCoolifyEnv, newCoolifyEnv, dryRun);

  // Project-side deploy files — upgrade the client image's NEXT_PUBLIC_*
  // wiring to current conventions (see header). Each transform is
  // idempotent and no-ops on files that don't match the generated shape.
  const projectFileUpgrades: Array<[label: string, relPath: string, fn: (c: string) => string]> = [
    ["client Dockerfile", CLIENT_DOCKERFILE_REL_PATH, upgradeClientDockerfile],
    [
      "CI workflow",
      CLIENT_WORKFLOW_REL_PATH,
      (c) => upgradeWorkflowClientBuildArgs(c, manifest.domain, manifest.topology),
    ],
    ["docker-compose.yml", "docker-compose.yml", stripComposeClientRuntimeNextPublic],
    // Post-deploy verification: pull_policy, COMMIT_SHA build args, the
    // version stamps and the gate itself. Shares one table with
    // `hatchkit update` so the two can't retrofit different subsets —
    // a project that got the gate but not the stamps would fail every
    // deploy on a check its own images cannot satisfy.
    ...deployVerificationRetrofits(
      manifest.domain,
      manifest.topology,
      manifest.surfaces,
      manifest.features,
    ),
    ...e2eS3Retrofits(projectDir, manifest),
  ];
  let projectFilesTouched = 0;
  for (const [label, relPath, fn] of projectFileUpgrades) {
    const path = join(projectDir, relPath);
    if (!existsSync(path)) {
      console.log(chalk.dim(`  ${label}: not present — skipped`));
      continue;
    }
    // A client on Cloudflare Workers has no client image: these retrofits
    // would put the Docker client build back into a workflow that
    // migrate-client rewrote.
    if (manifest.clientHost === "cloudflare" && relPath === CLIENT_WORKFLOW_REL_PATH) {
      console.log(chalk.dim(`  ${label}: client on Cloudflare Workers — skipped`));
      continue;
    }
    const before = readFileSync(path, "utf-8");
    projectFilesTouched += renderFileChange(label, path, before, fn(before), dryRun);
  }
  touched += projectFilesTouched;

  if (touched === 0) {
    console.log(chalk.green("\n  ✓ Already up to date — no changes."));
    return;
  }

  if (dryRun) {
    console.log(chalk.yellow(`\n  [dry-run] ${touched} file(s) would be rewritten.`));
    console.log(chalk.dim("  Re-run without --dry-run to apply."));
    return;
  }

  console.log(chalk.green(`\n  ✓ Regenerated ${touched} file(s).`));
  if (tfvarsTargetPath && newTfvars && oldTfvars !== newTfvars) {
    const stackDir = dirname(tfvarsTargetPath);
    console.log(
      chalk.yellow(
        `\n  Next: terraform -chdir=${stackDir} plan -var-file=${basename(tfvarsTargetPath)}`,
      ),
    );
    console.log(
      chalk.dim(
        `        terraform -chdir=${stackDir} apply -var-file=${basename(tfvarsTargetPath)}`,
      ),
    );
  }
  if (projectFilesTouched > 0) {
    console.log(
      chalk.yellow("\n  Commit + push the project file changes — the client image must be REBUILT"),
    );
    console.log(
      chalk.yellow(
        "  for the new NEXT_PUBLIC_* values to reach the browser bundle (they're baked at build time).",
      ),
    );
  }
}

function renderFileChange(
  label: string,
  path: string | undefined,
  oldContent: string,
  newContent: string,
  dryRun: boolean,
): number {
  if (!path) {
    console.log(chalk.dim(`  ${label}: no target path resolved (manual DNS?) — skipped`));
    return 0;
  }
  if (oldContent === newContent) {
    console.log(chalk.dim(`  ${label}: unchanged (${path})`));
    return 0;
  }
  console.log(chalk.bold(`\n  ${label}: ${chalk.cyan(path)}`));
  printUnifiedDiff(oldContent, newContent);
  if (!dryRun) writeFileSync(path, newContent, "utf-8");
  return 1;
}

/** Print a line-level diff between two strings using an LCS table — so
 *  removing one line in the middle doesn't make every subsequent line
 *  look changed. Files here are small (tens of lines), so the O(n·m)
 *  table is fine and we avoid pulling in a dep. */
function printUnifiedDiff(oldStr: string, newStr: string): void {
  const a = oldStr.split("\n");
  const b = newStr.split("\n");
  // LCS lengths table.
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  // Walk the table emitting -/+/context lines.
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      console.log(chalk.red(`    - ${a[i]}`));
      i++;
    } else {
      console.log(chalk.green(`    + ${b[j]}`));
      j++;
    }
  }
  while (i < a.length) console.log(chalk.red(`    - ${a[i++]}`));
  while (j < b.length) console.log(chalk.green(`    + ${b[j++]}`));
}

function configFromManifestAndTfvars(
  manifest: ProjectManifest,
  tfvarsPath: string | undefined,
): ProjectConfig {
  const tfvars = tfvarsPath && existsSync(tfvarsPath) ? readFileSync(tfvarsPath, "utf-8") : "";
  const { baseDomain, subdomain } = parseDomain(manifest.domain);
  return {
    name: manifest.name,
    domain: manifest.domain,
    baseDomain,
    subdomain,
    surfaces: (manifest.surfaces ?? "fullstack") as Surface,
    deployTarget: manifest.deployTarget,
    // Infra-only fields — preserved from the existing tfvars so we
    // don't blow away discovered IPs / sizes.
    serverIpv4: extractHcl(tfvars, "target_ipv4") || undefined,
    serverIpv6: extractHcl(tfvars, "target_ipv6") || undefined,
    serverSize: extractHcl(tfvars, "server_type") || undefined,
    serverLocation: extractHcl(tfvars, "server_location") || undefined,
    features: [...manifest.features],
    provisionServices: [],
    s3Provider: manifest.s3Provider,
    mlServices: [...manifest.mlServices],
    forceRedeployMl: [],
    gpuPlatforms: manifest.gpuPlatforms,
    customHfModelId: manifest.customHfModelId,
    customHfGpuType: manifest.customHfGpuType,
    scaffoldRepo: false,
    createGithubRepo: false,
    installDeps: false,
    // Default to coolify when the manifest is from before deploymentMode
    // existed — regen-infra only runs against Coolify projects anyway
    // (gh-pages has no infra to regenerate).
    deploymentMode: manifest.deploymentMode ?? "coolify",
    runDeployment: false,
    dryRun: false,
    envValues: {},
  };
}

/** Pull a top-level `key = "value"` line out of an HCL tfvars body.
 *  Tolerates leading whitespace; ignores values inside blocks. Returns
 *  the unquoted value, or "" when not found. */
function extractHcl(content: string, key: string): string {
  if (!content) return "";
  const m = content.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m"));
  return m ? m[1] : "";
}
