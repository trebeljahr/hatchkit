/*
 * May hatchkit replace an A/AAAA record that is already there?
 *
 * `hatchkit dns publish` and `hatchkit sync` point every hostname in
 * `.hatchkit.json` (`domain`, `aliases[]`) at the project's Coolify
 * server, in any zone the Cloudflare token covers. The manifest is a
 * file in the repository, so on its own it could name another site's
 * hostname and have its record repointed. Creating a record that does
 * not exist takes nothing from anyone and stays automatic. Replacing an
 * existing record with a different value needs evidence from outside
 * the manifest that the hostname is this project's:
 *
 *   ledger   the operator-side run ledger recorded creating this
 *            record id, in a run tied to this repository or directory.
 *   trusted  hatchkit's own config says so: written when hatchkit
 *            created the hostname's record in this repository, or when
 *            the operator confirmed an overwrite (`--overwrite-dns` or
 *            the prompt).
 *
 * Without either the record is shown and the operator asked; with no
 * terminal it is left as it is and reported.
 */

import chalk from "chalk";
import { getTrustedResources, trustResource } from "../config.js";
import { ledgerTiedTo, ownershipBinding } from "../deploy/app-ownership.js";
import { detectRepoSlug } from "../secrets/push.js";
import { type LedgerStep, RunLedger } from "../utils/run-ledger.js";

export type DnsEvidence = "ledger" | "trusted";

export interface ExistingAddressRecord {
  id: string;
  type: "A" | "AAAA";
  name: string;
  content: string;
  proxied?: boolean;
}

/** Pure. Null when nothing outside the manifest ties the record to the repo. */
export function dnsOverwriteEvidence(input: {
  zoneId: string;
  record: Pick<ExistingAddressRecord, "id" | "name">;
  repoSlug: string | undefined;
  projectDir: string;
  ledgerSteps: readonly LedgerStep[];
  /** hostname → binding, from hatchkit's own config. */
  trusted: Readonly<Record<string, string>>;
}): DnsEvidence | null {
  if (
    input.ledgerSteps.some(
      (s) =>
        s.kind === "cloudflareDnsRecord" &&
        s.zoneId === input.zoneId &&
        s.recordId === input.record.id,
    ) &&
    ledgerTiedTo(input.ledgerSteps, input.repoSlug, input.projectDir)
  ) {
    return "ledger";
  }
  if (
    input.trusted[input.record.name.toLowerCase()] ===
    ownershipBinding(input.repoSlug, input.projectDir)
  ) {
    return "trusted";
  }
  return null;
}

export interface DnsOverwriteGate {
  /** An existing record is about to get a different value. False: leave it. */
  allowOverwrite(
    zoneId: string,
    existing: ExistingAddressRecord,
    desired: { content: string; proxied: boolean },
  ): Promise<boolean>;
  /** Hatchkit created the hostname's record in this repository. */
  noteCreated(name: string): void;
  /** Records left alone, as `A host (now 203.0.113.9)`. */
  readonly refused: string[];
}

export interface DnsOverwriteGateInput {
  repoSlug: string | undefined;
  projectDir: string;
  ledgerSteps: readonly LedgerStep[];
  /** Read the trust records (hostname → binding). */
  trusted: () => Readonly<Record<string, string>>;
  trust: (hostname: string, binding: string) => void;
  /** `--overwrite-dns`. */
  overwrite?: boolean;
  /** Classify only: answer as a real run would, record nothing, ask nothing. */
  dryRun?: boolean;
  /** Ask the operator. Null when there is no terminal to ask on. */
  confirm: ((message: string) => Promise<boolean>) | null;
  log: (line: string) => void;
}

export function createDnsOverwriteGate(input: DnsOverwriteGateInput): DnsOverwriteGate {
  const binding = ownershipBinding(input.repoSlug, input.projectDir);
  const where = input.repoSlug ?? input.projectDir;
  const refused: string[] = [];
  return {
    refused,
    noteCreated(name) {
      if (!input.dryRun) input.trust(name.toLowerCase(), binding);
    },
    async allowOverwrite(zoneId, existing, desired) {
      const host = existing.name.toLowerCase();
      if (dnsOverwriteEvidence({ ...input, zoneId, record: existing, trusted: input.trusted() })) {
        return true;
      }
      const change =
        existing.content === desired.content
          ? `proxied ${existing.proxied ? "on" : "off"} → ${desired.proxied ? "on" : "off"}`
          : `${existing.content} → ${desired.content}`;
      if (input.overwrite) {
        if (!input.dryRun) input.trust(host, binding);
        input.log(`  · --overwrite-dns: ${existing.type} ${host} ${change}`);
        return true;
      }
      input.log(
        `  ! ${existing.type} ${host} already exists (${change}), and hatchkit has no record of it for ${where}.`,
      );
      if (!input.dryRun && input.confirm) {
        if (await input.confirm(`Overwrite ${existing.type} ${host} (${change})?`)) {
          input.trust(host, binding);
          return true;
        }
      } else {
        input.log(
          `    Left as it is. If ${host} is this project's, re-run with --overwrite-dns; hatchkit remembers it for this repository.`,
        );
      }
      refused.push(`${existing.type} ${host} (now ${existing.content})`);
      return false;
    },
  };
}

/** The gate `dns publish` and `sync` use: this repository's ledger and
 *  hatchkit's config, a prompt when there is a terminal. */
export async function projectDnsOverwriteGate(opts: {
  projectName: string;
  projectDir: string;
  overwrite?: boolean;
  dryRun?: boolean;
  /** Never prompt (a `--json` run): refuse instead. */
  noPrompt?: boolean;
  log?: (line: string) => void;
}): Promise<DnsOverwriteGate> {
  return createDnsOverwriteGate({
    repoSlug: await detectRepoSlug(opts.projectDir),
    projectDir: opts.projectDir,
    ledgerSteps: RunLedger.load(opts.projectName)?.steps ?? [],
    trusted: () => getTrustedResources("dnsHost"),
    trust: (hostname, binding) => trustResource("dnsHost", hostname, binding),
    overwrite: opts.overwrite,
    dryRun: opts.dryRun,
    confirm:
      process.stdin.isTTY && !opts.noPrompt
        ? async (message) => {
            const { confirm } = await import("@inquirer/prompts");
            return confirm({ message, default: false });
          }
        : null,
    log: opts.log ?? ((line) => console.log(chalk.yellow(line))),
  });
}
