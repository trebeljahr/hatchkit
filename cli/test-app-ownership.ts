/**
 * What ties a remote resource to the repository hatchkit runs in:
 * deploy/app-ownership.ts (sync's Coolify apps) and
 * scaffold/manifest-validate.ts (the shape of every manifest value that
 * becomes a path, an API call or generated config).
 *
 * Run: `pnpm test` (via the script in cli/package.json).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appOwnershipEvidence, ownershipBinding } from "./src/deploy/app-ownership.js";
import { readManifestWithMigrationInfo } from "./src/scaffold/manifest.js";
import { assertManifestFields } from "./src/scaffold/manifest-validate.js";
import type { LedgerStep } from "./src/utils/run-ledger.js";

const failures: string[] = [];
function expect(label: string, fn: () => void): void {
  try {
    fn();
    console.log(`  ✓ ${label}`);
  } catch (err) {
    failures.push(`${label}: ${(err as Error).message}`);
    console.log(`  ✗ ${label}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "hatchkit-ownership-"));
const base = {
  uuid: "app1",
  appRepository: undefined as string | undefined,
  repoSlug: "acme/shop" as string | undefined,
  projectDir: dir,
  ledgerSteps: [] as LedgerStep[],
  trusted: {} as Record<string, string>,
};

console.log("appOwnershipEvidence:");

expect("Coolify's git_repository equal to the origin is evidence, in any spelling", () => {
  for (const repo of [
    "acme/shop",
    "Acme/Shop.git",
    "git@github.com:acme/shop.git",
    "https://github.com/acme/shop",
  ]) {
    assert.equal(appOwnershipEvidence({ ...base, appRepository: repo }), "repository", repo);
  }
});

expect("another repository, the placeholder, or none is no evidence", () => {
  for (const repo of ["acme/other", "coollabsio/coolify", undefined]) {
    assert.equal(appOwnershipEvidence({ ...base, appRepository: repo }), null, String(repo));
  }
  // The placeholder must not count even for a repository of that name.
  assert.equal(
    appOwnershipEvidence({
      ...base,
      repoSlug: "coollabsio/coolify",
      appRepository: "coollabsio/coolify",
    }),
    null,
  );
});

expect("a ledger that created the uuid counts only when tied to this repo or directory", () => {
  const app: LedgerStep = { kind: "coolifyApp", uuid: "app1" };
  assert.equal(appOwnershipEvidence({ ...base, ledgerSteps: [app] }), null);
  assert.equal(
    appOwnershipEvidence({ ...base, ledgerSteps: [app, { kind: "github", repo: "acme/other" }] }),
    null,
  );
  assert.equal(
    appOwnershipEvidence({ ...base, ledgerSteps: [app, { kind: "github", repo: "Acme/Shop" }] }),
    "ledger",
  );
  assert.equal(
    appOwnershipEvidence({
      ...base,
      repoSlug: undefined,
      ledgerSteps: [app, { kind: "scaffold", path: dir }],
    }),
    "ledger",
  );
  // The ledger of the project the manifest merely NAMES: its uuid, another repo.
  assert.equal(
    appOwnershipEvidence({
      ...base,
      uuid: "victim",
      ledgerSteps: [
        { kind: "coolifyApp", uuid: "victim" },
        { kind: "github", repo: "acme/victim" },
      ],
    }),
    null,
  );
});

expect("a trust record holds for the repository it was given for, no other", () => {
  const trusted = { app1: ownershipBinding("acme/shop", dir) };
  assert.equal(appOwnershipEvidence({ ...base, trusted }), "trusted");
  assert.equal(appOwnershipEvidence({ ...base, repoSlug: "acme/other", trusted }), null);
  assert.equal(appOwnershipEvidence({ ...base, uuid: "app2", trusted }), null);
});

console.log("assertManifestFields:");

const good = {
  version: 5,
  name: "shop",
  domain: "shop.example.com",
  aliases: ["www.shop.example.com"],
  projectSubdir: "apps/web",
  coolifyApps: { client: "abc123", server: "def456" },
  s3Buckets: { accountId: "0123abcd", tokenId: "tok_1", assets: { name: "shop-assets" } },
  clientWorker: "shop-client",
  clientWorkers: {
    "shop.example.com": "shop-client",
    "old.example.com": null,
    "shop.example.com/docs*": "shop-docs",
  },
  originPaths: ["/trpc*", "/files"],
  stripe: { accounts: { test: "acct_1Abc" } },
  deferred: [
    { key: "x", label: "x", reason: "first line\nsecond line", command: "hatchkit add shop s3" },
  ],
};

expect("accepts what hatchkit writes", () => {
  assertManifestFields(structuredClone(good), "m");
});

expect("refuses values that would leave their field", () => {
  const bad: Array<[string, Record<string, unknown>]> = [
    ["name", { name: "../other" }],
    ["name", { name: "a/b" }],
    ["name", { name: "-flag" }],
    ["domain", { domain: "shop.example.com\nX: y" }],
    ["domain", { domain: "shop.example.com`id`" }],
    ["aliases[0]", { aliases: ["other.example.com/path"] }],
    ["projectSubdir", { projectSubdir: "../other" }],
    ["projectSubdir", { projectSubdir: "/etc" }],
    ["coolifyApps.client", { coolifyApps: { client: "../servers/1" } }],
    ["s3Buckets.tokenId", { s3Buckets: { tokenId: "a/../b" } }],
    ["clientWorker", { clientWorker: 'x"; echo injected; "' }],
    ["clientWorkers", { clientWorkers: { "shop.example.com": "w; echo injected" } }],
    ["originPaths[0]", { originPaths: ["trpc"] }],
    ["stripe.accounts.live", { stripe: { accounts: { live: "acct_1/../x" } } }],
    [
      "integrations.email.destinationEmail",
      { integrations: { email: { destinationEmail: "a@b.c\nBcc: x@y.z" } } },
    ],
  ];
  for (const [field, patch] of bad) {
    assert.throws(
      () => assertManifestFields({ ...structuredClone(good), ...patch }, "m"),
      (err: Error) => err.message.includes(`"${field}`),
      field,
    );
  }
});

expect("the reader runs the check", () => {
  writeFileSync(
    join(dir, ".hatchkit.json"),
    JSON.stringify({ ...good, coolifyApps: { app: "../x" } }),
  );
  assert.throws(() => readManifestWithMigrationInfo(dir), /invalid "coolifyApps\.app"/);
  writeFileSync(join(dir, ".hatchkit.json"), JSON.stringify(good));
  assert.equal(readManifestWithMigrationInfo(dir)?.manifest.name, "shop");
});

rmSync(dir, { recursive: true, force: true });
if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s):\n${failures.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nAll ownership tests passed.");
