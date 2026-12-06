/*
 * Plan, check and apply one project's Terraform stack.
 *
 * Three things `create` used to do here, and why each changed:
 *
 *   · The plan went to `<stack>/<project>.tfplan` and stayed there. A
 *     saved plan holds every variable value (the Cloudflare token, the
 *     Hetzner token, S3 keys) in readable form, in a directory that is
 *     part of the hatchkit checkout or package. The plan now goes into
 *     a private temporary directory (0700), is set to 0600, and the
 *     directory is deleted when the run ends, whether it applied,
 *     failed or was declined.
 *
 *   · `allow_overwrite = true` on every DNS record let an apply replace
 *     any record of the same name and type in the zone. Terraform
 *     cannot tell whose record that is, and Cloudflare keeps no owner
 *     for one, so hatchkit asks instead: the first plan runs with
 *     `dns_allow_overwrite = false`; records the plan would CREATE are
 *     looked up in the zone; an existing one is named with its current
 *     content and the operator decides. Only then a second plan runs
 *     with the take-over allowed. Records already in this project's
 *     state are not affected (the module ignores later changes of the
 *     flag).
 *
 *   · Apply followed plan with no stop. In a terminal the operator now
 *     confirms the plan they just read.
 *
 * Everything external is passed in, so the flow is tested without
 * Terraform or Cloudflare (cli/test-terraform-apply.ts).
 */

import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";

/** Set to `1` to let a run without a terminal replace existing DNS
 *  records of the project's names. With a terminal, hatchkit asks. */
export const DNS_TAKE_OVER_ENV = "HATCHKIT_DNS_TAKE_OVER";

export interface PlannedRecord {
  /** Name as the stack wrote it: `app`, `@` or a full name. */
  name: string;
  type: string;
  /** The planned content; undefined when known only after apply. */
  content?: string;
}

export interface ExistingRecord {
  name: string;
  type: string;
  content: string;
}

/** DNS records a saved plan would create, from `terraform show -json`.
 *  A replacement (`delete` + `create`) is a record already in state and
 *  is left out. */
export function plannedRecordCreates(showJson: string): PlannedRecord[] {
  let plan: { resource_changes?: unknown };
  try {
    plan = JSON.parse(showJson);
  } catch {
    throw new Error("terraform show -json did not print JSON; the plan was not checked.");
  }
  const out: PlannedRecord[] = [];
  for (const change of Array.isArray(plan.resource_changes) ? plan.resource_changes : []) {
    const c = change as {
      type?: string;
      change?: { actions?: string[]; after?: Record<string, unknown> | null };
    };
    if (c.type !== "cloudflare_record" && c.type !== "cloudflare_dns_record") continue;
    const actions = c.change?.actions ?? [];
    if (!actions.includes("create") || actions.includes("delete")) continue;
    const after = c.change?.after ?? {};
    if (typeof after.name !== "string" || typeof after.type !== "string") continue;
    const content = after.content ?? after.value;
    out.push({
      name: after.name,
      type: after.type,
      ...(typeof content === "string" ? { content } : {}),
    });
  }
  return out;
}

/** The full name Cloudflare lists a planned record under. */
export function recordFqdn(name: string, zone: string): string {
  const n = name.toLowerCase().replace(/\.$/, "");
  const z = zone.toLowerCase();
  if (n === "@" || n === z) return z;
  return n.endsWith(`.${z}`) ? n : `${n}.${z}`;
}

export interface PlanApplyDeps {
  stackDir: string;
  tfvarsFile: string;
  /** Plan file name stem (the workspace). */
  workspace: string;
  /** Zone the stack writes records into. */
  zoneName: string;
  /** Run terraform with its output on the terminal; resolves the exit code. */
  run: (args: string[], env: Record<string, string>) => Promise<number>;
  /** Run terraform and return stdout. The output of `show -json` holds
   *  variable values: it is parsed here and never printed or stored. */
  capture: (
    args: string[],
    env: Record<string, string>,
  ) => Promise<{ exitCode: number; stdout: string }>;
  env: Record<string, string>;
  /** Existing records at a full name and type. */
  existingRecords: (fqdn: string, type: string) => Promise<ExistingRecord[]>;
  /** Ask the operator; null when there is no terminal. */
  confirm: ((message: string, defaultYes: boolean) => Promise<boolean>) | null;
  /** Value of {@link DNS_TAKE_OVER_ENV}. */
  takeOverEnv?: string;
  log?: (line: string) => void;
  /** Parent of the private plan directory (tests). */
  tmpRoot?: string;
}

export interface PlanApplyResult {
  /** Records of the zone this run replaced with the operator's consent. */
  tookOver: Array<ExistingRecord & { plannedContent?: string }>;
}

export async function planCheckApply(deps: PlanApplyDeps): Promise<PlanApplyResult> {
  const log = deps.log ?? ((line: string) => console.log(line));
  // mkdtemp makes the directory 0700: nobody else can list or open it.
  const planDir = mkdtempSync(join(deps.tmpRoot ?? tmpdir(), "hatchkit-tfplan-"));
  const planFile = join(planDir, `${deps.workspace}.tfplan`);
  const plan = async (allowOverwrite: boolean): Promise<void> => {
    const code = await deps.run(["plan", `-var-file=${deps.tfvarsFile}`, `-out=${planFile}`], {
      ...deps.env,
      TF_VAR_dns_allow_overwrite: allowOverwrite ? "true" : "false",
    });
    if (code !== 0) throw new Error("Terraform plan failed");
    // Terraform writes the plan with the process umask (0644 by default).
    if (existsSync(planFile)) chmodSync(planFile, 0o600);
  };

  try {
    await plan(false);

    const shown = await deps.capture(["show", "-json", planFile], deps.env);
    if (shown.exitCode !== 0) {
      throw new Error("terraform show failed; the plan was not checked and nothing was applied.");
    }
    const tookOver: PlanApplyResult["tookOver"] = [];
    for (const record of plannedRecordCreates(shown.stdout)) {
      const fqdn = recordFqdn(record.name, deps.zoneName);
      for (const existing of await deps.existingRecords(fqdn, record.type)) {
        tookOver.push({ ...existing, plannedContent: record.content });
      }
    }

    if (tookOver.length > 0) {
      log("");
      log(
        chalk.yellow(
          `  ${tookOver.length} DNS record${tookOver.length === 1 ? "" : "s"} of these names already exist${tookOver.length === 1 ? "s" : ""} in ${deps.zoneName}, outside this project's Terraform state:`,
        ),
      );
      for (const r of tookOver) {
        log(
          `    ${r.type.padEnd(5)} ${r.name}  ${chalk.dim("now")} ${r.content}  ${chalk.dim("→")} ${r.plannedContent ?? chalk.dim("(known after apply)")}`,
        );
      }
      log(
        chalk.dim(
          "  hatchkit cannot tell who made them. Applying replaces them; whatever they serve now stops.",
        ),
      );
      const allowed = deps.confirm
        ? await deps.confirm("Replace these records with this project's?", false)
        : deps.takeOverEnv === "1";
      if (!allowed) {
        throw new Error(
          deps.confirm
            ? "Stopped before apply: existing DNS records were not replaced. Nothing was changed."
            : `Stopped before apply: ${tookOver.map((r) => `${r.type} ${r.name}`).join(", ")} already exist${tookOver.length === 1 ? "s" : ""} in ${deps.zoneName}. ` +
                `Delete or rename them, or run again with ${DNS_TAKE_OVER_ENV}=1 to replace them. Nothing was changed.`,
        );
      }
      log(chalk.dim("\n  Planning again with the take-over allowed...\n"));
      await plan(true);
    } else if (deps.confirm) {
      // The take-over question above already was the stop for that case.
      const go = await deps.confirm("Apply this plan?", true);
      if (!go) throw new Error("Stopped before apply at your request. Nothing was changed.");
    }

    log("");
    const applied = await deps.run(["apply", planFile], deps.env);
    if (applied !== 0) throw new Error("Terraform apply failed");
    return { tookOver };
  } finally {
    // Applied, failed or declined: the plan holds secrets and is of no
    // further use (a saved plan cannot be applied twice).
    rmSync(planDir, { recursive: true, force: true });
  }
}
