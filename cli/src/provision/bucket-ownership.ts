/*
 * Does an R2 bucket that already exists belong to the repository
 * `hatchkit provision s3` runs in?
 *
 * The bucket name is `<name>-assets`, and `name` comes from
 * `.hatchkit.json`, a file in the repository. Creating a bucket is
 * idempotent, so a manifest that names another project would make
 * provision "find" that project's bucket, change its CORS rule and
 * public domain, and mint read-write keys for it into this repository's
 * env file. Before any of that, a bucket that was already there needs
 * evidence from outside the manifest:
 *
 *   ledger   the operator-side run ledger recorded creating this
 *            bucket, in a run tied to this repository or directory.
 *   trusted  hatchkit's own config says so: written when provision
 *            created the bucket in this repository, or when the
 *            operator confirmed it (`--trust-buckets`, naming the
 *            bucket with `--assets-bucket` / `--state-bucket`, or the
 *            prompt).
 *
 * A bucket this run just created needs none; it is recorded as trusted.
 */

import { ledgerTiedTo, ownershipBinding } from "../deploy/app-ownership.js";
import type { LedgerStep } from "../utils/run-ledger.js";

export type BucketEvidence = "ledger" | "trusted";

export const bucketTrustKey = (accountId: string, bucketName: string): string =>
  `${accountId}/${bucketName}`;

/** Pure. Null when nothing outside the manifest ties the bucket to the repo. */
export function bucketOwnershipEvidence(input: {
  bucketName: string;
  accountId: string;
  repoSlug: string | undefined;
  projectDir: string;
  ledgerSteps: readonly LedgerStep[];
  /** `<accountId>/<bucket>` → binding, from hatchkit's own config. */
  trusted: Readonly<Record<string, string>>;
}): BucketEvidence | null {
  if (
    input.ledgerSteps.some(
      (s) =>
        s.kind === "r2Bucket" &&
        s.bucketName === input.bucketName &&
        s.accountId === input.accountId,
    ) &&
    ledgerTiedTo(input.ledgerSteps, input.repoSlug, input.projectDir)
  ) {
    return "ledger";
  }
  if (
    input.trusted[bucketTrustKey(input.accountId, input.bucketName)] ===
    ownershipBinding(input.repoSlug, input.projectDir)
  ) {
    return "trusted";
  }
  return null;
}

export function foreignBucketMessage(bucketName: string, repoSlug: string | undefined): string {
  return [
    `R2 bucket ${bucketName} already exists, and nothing outside .hatchkit.json ties it to ${repoSlug ?? "this directory"}.`,
    "  Nothing was changed on it and no keys were minted.",
    "  If it is this project's bucket, run `hatchkit provision s3 --trust-buckets` once; hatchkit remembers it for this repository.",
    "  If it is not, fix `name` in .hatchkit.json or pass `--assets-bucket <name>`.",
  ].join("\n");
}

export interface BucketOwnershipDeps {
  /** Ask the operator. Null when there is no terminal to ask on. */
  confirm: ((message: string) => Promise<boolean>) | null;
  trust: (key: string, binding: string) => void;
  log: (line: string) => void;
}

/**
 * Throws unless every bucket is this repository's. `existed: false`
 * (created by this run) and operator-confirmed buckets are recorded.
 */
export async function ensureBucketOwnership(
  input: {
    buckets: ReadonlyArray<{
      name: string;
      existed: boolean;
      /** The operator named this bucket on the command line. */
      namedByOperator?: boolean;
    }>;
    accountId: string;
    repoSlug: string | undefined;
    projectDir: string;
    ledgerSteps: readonly LedgerStep[];
    trusted: Readonly<Record<string, string>>;
    /** `--trust-buckets`. */
    trustBuckets?: boolean;
  },
  deps: BucketOwnershipDeps,
): Promise<void> {
  const binding = ownershipBinding(input.repoSlug, input.projectDir);
  const where = input.repoSlug ?? input.projectDir;
  for (const bucket of input.buckets) {
    const key = bucketTrustKey(input.accountId, bucket.name);
    if (!bucket.existed) {
      deps.trust(key, binding);
      continue;
    }
    if (bucketOwnershipEvidence({ ...input, bucketName: bucket.name })) continue;
    if (input.trustBuckets || bucket.namedByOperator) {
      deps.trust(key, binding);
      deps.log(`  · Trusting existing bucket ${bucket.name} for ${where}`);
      continue;
    }
    if (deps.confirm) {
      deps.log(
        `  ! R2 bucket ${bucket.name} already exists, and hatchkit has no record of creating it for ${where}.`,
      );
      const ok = await deps.confirm(
        `Use ${bucket.name} for this project (change its CORS/public domain, mint read-write keys)?`,
      );
      if (ok) {
        deps.trust(key, binding);
        continue;
      }
    }
    throw new Error(foreignBucketMessage(bucket.name, input.repoSlug));
  }
}
