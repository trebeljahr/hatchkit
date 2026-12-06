/**
 * `.hatchkit.json` is a file in the repository, so it does not decide
 * which remote resources the repository owns. Three places took its
 * word and now ask for evidence from outside it:
 *
 *   provision/bucket-ownership.ts  an R2 bucket that already exists
 *   email/forwarding-trust.ts      migrate-domain's forwarding address
 *   provision/dns-ownership.ts     an A/AAAA record that already exists
 *
 * Run: `node scripts/test.mjs test-resource-ownership.ts`
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTrustedResources, setDefaultForwardingEmail, trustResource } from "./src/config.js";
import { ledgerTiedTo, ownershipBinding } from "./src/deploy/app-ownership.js";
import {
  forwardTrustKey,
  unconfirmedForwardingDestinations,
} from "./src/email/forwarding-trust.js";
import { unconfirmedManifestForwarding } from "./src/migrate/steps.js";
import {
  bucketOwnershipEvidence,
  bucketTrustKey,
  ensureBucketOwnership,
} from "./src/provision/bucket-ownership.js";
import { publishDnsRecordsToCloudflare } from "./src/provision/cloudflare-dns-publish.js";
import { createDnsOverwriteGate, dnsOverwriteEvidence } from "./src/provision/dns-ownership.js";
import type { ProjectManifest } from "./src/scaffold/manifest.js";
import type { CloudflareApi } from "./src/utils/cloudflare-api.js";
import type { LedgerStep } from "./src/utils/run-ledger.js";

const failures: string[] = [];
async function expect(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${label}`);
  } catch (err) {
    failures.push(`${label}: ${(err as Error).message}`);
    console.log(`  ✗ ${label}: ${(err as Error).message}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "hatchkit-resource-ownership-"));
const otherDir = mkdtempSync(join(tmpdir(), "hatchkit-resource-ownership-other-"));
const slug = "acme/shop";
const binding = ownershipBinding(slug, dir);
const ACCOUNT = "a".repeat(32);

// ── The ledger tie ──────────────────────────────────────────────────

console.log("ledgerTiedTo:");

await expect("create's repo, create's scaffold path and adopt's manifest tie a ledger", () => {
  assert.equal(ledgerTiedTo([{ kind: "github", repo: "Acme/Shop" }], slug, otherDir), true);
  assert.equal(ledgerTiedTo([{ kind: "scaffold", path: dir }], undefined, dir), true);
  assert.equal(
    ledgerTiedTo([{ kind: "manifest", path: join(dir, ".hatchkit.json") }], undefined, dir),
    true,
  );
});

await expect("a ledger about another repository or directory does not", () => {
  const steps: LedgerStep[] = [
    { kind: "github", repo: "acme/other" },
    { kind: "manifest", path: join(otherDir, ".hatchkit.json") },
    { kind: "r2Bucket", bucketName: "shop-assets", accountId: ACCOUNT },
  ];
  assert.equal(ledgerTiedTo(steps, slug, dir), false);
});

// ── provision s3: a bucket that already exists ──────────────────────

console.log("\nbucket ownership:");

const bucketFacts = {
  bucketName: "shop-assets",
  accountId: ACCOUNT,
  repoSlug: slug as string | undefined,
  projectDir: dir,
  ledgerSteps: [] as LedgerStep[],
  trusted: {} as Record<string, string>,
};

await expect("the bucket's name alone is no evidence", () => {
  assert.equal(bucketOwnershipEvidence(bucketFacts), null);
});

await expect("a ledger step for the bucket counts only in a ledger tied to this repo", () => {
  const bucket: LedgerStep = { kind: "r2Bucket", bucketName: "shop-assets", accountId: ACCOUNT };
  assert.equal(bucketOwnershipEvidence({ ...bucketFacts, ledgerSteps: [bucket] }), null);
  assert.equal(
    bucketOwnershipEvidence({
      ...bucketFacts,
      ledgerSteps: [bucket, { kind: "github", repo: "acme/other" }],
    }),
    null,
  );
  assert.equal(
    bucketOwnershipEvidence({
      ...bucketFacts,
      ledgerSteps: [bucket, { kind: "github", repo: slug }],
    }),
    "ledger",
  );
  // Same name in another account is another bucket.
  assert.equal(
    bucketOwnershipEvidence({
      ...bucketFacts,
      accountId: "b".repeat(32),
      ledgerSteps: [bucket, { kind: "github", repo: slug }],
    }),
    null,
  );
});

await expect("a trust record counts only for the repository it was made for", () => {
  const key = bucketTrustKey(ACCOUNT, "shop-assets");
  assert.equal(bucketOwnershipEvidence({ ...bucketFacts, trusted: { [key]: binding } }), "trusted");
  assert.equal(
    bucketOwnershipEvidence({ ...bucketFacts, trusted: { [key]: "repo:acme/other" } }),
    null,
  );
});

function bucketDeps(confirm: ((m: string) => Promise<boolean>) | null) {
  const trusted: Record<string, string> = {};
  const asked: string[] = [];
  return {
    trusted,
    asked,
    deps: {
      confirm: confirm
        ? async (m: string) => {
            asked.push(m);
            return confirm(m);
          }
        : null,
      trust: (key: string, b: string) => {
        trusted[key] = b;
      },
      log: () => {},
    },
  };
}
const ensureInput = {
  accountId: ACCOUNT,
  repoSlug: slug,
  projectDir: dir,
  ledgerSteps: [] as LedgerStep[],
  trusted: {} as Record<string, string>,
};

await expect("a bucket this run created is recorded, with no question", async () => {
  const d = bucketDeps(async () => false);
  await ensureBucketOwnership(
    { ...ensureInput, buckets: [{ name: "shop-assets", existed: false }] },
    d.deps,
  );
  assert.deepEqual(d.trusted, { [bucketTrustKey(ACCOUNT, "shop-assets")]: binding });
  assert.deepEqual(d.asked, []);
});

await expect(
  "an existing bucket without evidence stops the run when nobody can be asked",
  async () => {
    const d = bucketDeps(null);
    await assert.rejects(
      ensureBucketOwnership(
        { ...ensureInput, buckets: [{ name: "victim-assets", existed: true }] },
        d.deps,
      ),
      /victim-assets already exists[\s\S]*no keys were minted[\s\S]*--trust-buckets/,
    );
    assert.deepEqual(d.trusted, {});
  },
);

await expect("a no at the prompt stops it too; a yes is remembered", async () => {
  const no = bucketDeps(async () => false);
  await assert.rejects(
    ensureBucketOwnership(
      { ...ensureInput, buckets: [{ name: "shop-assets", existed: true }] },
      no.deps,
    ),
    /already exists/,
  );
  assert.equal(no.asked.length, 1);
  assert.deepEqual(no.trusted, {});

  const yes = bucketDeps(async () => true);
  await ensureBucketOwnership(
    { ...ensureInput, buckets: [{ name: "shop-assets", existed: true }] },
    yes.deps,
  );
  assert.deepEqual(yes.trusted, { [bucketTrustKey(ACCOUNT, "shop-assets")]: binding });
});

await expect("--trust-buckets, or naming the bucket on the command line, accepts it", async () => {
  for (const extra of [{ trustBuckets: true }, {}]) {
    const d = bucketDeps(null);
    await ensureBucketOwnership(
      {
        ...ensureInput,
        ...extra,
        buckets: [
          { name: "shop-assets", existed: true, namedByOperator: !("trustBuckets" in extra) },
        ],
      },
      d.deps,
    );
    assert.deepEqual(d.trusted, { [bucketTrustKey(ACCOUNT, "shop-assets")]: binding });
  }
});

await expect("with evidence nothing is asked; a second foreign bucket still stops", async () => {
  const key = bucketTrustKey(ACCOUNT, "shop-assets");
  const d = bucketDeps(null);
  await ensureBucketOwnership(
    {
      ...ensureInput,
      trusted: { [key]: binding },
      buckets: [{ name: "shop-assets", existed: true }],
    },
    d.deps,
  );
  await assert.rejects(
    ensureBucketOwnership(
      {
        ...ensureInput,
        trusted: { [key]: binding },
        buckets: [
          { name: "shop-assets", existed: true },
          { name: "shop-state", existed: true },
        ],
      },
      d.deps,
    ),
    /shop-state already exists/,
  );
});

// ── migrate-domain: the manifest's forwarding destination ───────────

console.log("\nforwarding destinations:");

const fwd = {
  operatorDefault: "me@example.com" as string | null,
  accepted: [] as string[],
  binding,
  trusted: {} as Record<string, string>,
};

await expect("the operator's default needs no confirmation, in any case", () => {
  assert.deepEqual(
    unconfirmedForwardingDestinations({
      ...fwd,
      manifestDestinations: ["Me@Example.com", undefined],
    }),
    [],
  );
});

await expect("any other address in the manifest does, main and per-address", () => {
  assert.deepEqual(
    unconfirmedForwardingDestinations({
      ...fwd,
      manifestDestinations: [
        "other@example.net",
        "me@example.com",
        "Other@example.net",
        "x@example.org",
      ],
    }),
    ["other@example.net", "x@example.org"],
  );
});

await expect("with no saved default every manifest address needs it", () => {
  assert.deepEqual(
    unconfirmedForwardingDestinations({
      ...fwd,
      operatorDefault: null,
      manifestDestinations: ["me@example.com"],
    }),
    ["me@example.com"],
  );
});

await expect("--forward-to names it; an earlier yes for this repository covers it", () => {
  assert.deepEqual(
    unconfirmedForwardingDestinations({
      ...fwd,
      accepted: ["OTHER@example.net"],
      manifestDestinations: ["other@example.net"],
    }),
    [],
  );
  const key = forwardTrustKey(binding, "other@example.net");
  assert.deepEqual(
    unconfirmedForwardingDestinations({
      ...fwd,
      trusted: { [key]: binding },
      manifestDestinations: ["other@example.net"],
    }),
    [],
  );
  // A yes given in another repository does not carry over.
  assert.deepEqual(
    unconfirmedForwardingDestinations({
      ...fwd,
      trusted: { [forwardTrustKey("repo:acme/other", "other@example.net")]: "repo:acme/other" },
      manifestDestinations: ["other@example.net"],
    }),
    ["other@example.net"],
  );
});

await expect("the migrate step reads the default and the trust records from config", async () => {
  const manifest = {
    name: "shop",
    domain: "example.com",
    integrations: {
      email: {
        domain: "example.com",
        destinationEmail: "other@example.net",
        addressDestinations: { billing: "books@example.org" },
      },
    },
  } as unknown as ProjectManifest;
  // `dir` is no git checkout: the binding is the directory.
  const dirBinding = ownershipBinding(undefined, dir);
  setDefaultForwardingEmail("me@example.com");
  assert.deepEqual(await unconfirmedManifestForwarding({ projectDir: dir }, manifest), [
    "other@example.net",
    "books@example.org",
  ]);
  assert.deepEqual(
    await unconfirmedManifestForwarding(
      { projectDir: dir, forwardTo: ["other@example.net"] },
      manifest,
    ),
    ["books@example.org"],
  );
  trustResource("forwardTo", forwardTrustKey(dirBinding, "books@example.org"), dirBinding);
  assert.deepEqual(
    await unconfirmedManifestForwarding(
      { projectDir: dir, forwardTo: ["other@example.net"] },
      manifest,
    ),
    [],
  );
  // The same manifest in another directory has no such record.
  assert.deepEqual(
    await unconfirmedManifestForwarding(
      { projectDir: otherDir, forwardTo: ["other@example.net"] },
      manifest,
    ),
    ["books@example.org"],
  );
  // The store keeps dotted keys whole.
  assert.equal(
    getTrustedResources("forwardTo")[forwardTrustKey(dirBinding, "books@example.org")],
    dirBinding,
  );
});

// ── dns publish / sync: an A/AAAA record that already exists ────────

console.log("\nDNS overwrite:");

const existing = { id: "rec1", name: "shop.example.com" };
const dnsFacts = {
  zoneId: "zone1",
  record: existing,
  repoSlug: slug as string | undefined,
  projectDir: dir,
  ledgerSteps: [] as LedgerStep[],
  trusted: {} as Record<string, string>,
};

await expect(
  "a record id in a ledger tied to this repo, or a trusted hostname, is evidence",
  () => {
    const step: LedgerStep = {
      kind: "cloudflareDnsRecord",
      zoneId: "zone1",
      recordId: "rec1",
      name: "shop.example.com",
      type: "A",
    };
    assert.equal(dnsOverwriteEvidence(dnsFacts), null);
    assert.equal(dnsOverwriteEvidence({ ...dnsFacts, ledgerSteps: [step] }), null);
    assert.equal(
      dnsOverwriteEvidence({ ...dnsFacts, ledgerSteps: [step, { kind: "github", repo: slug }] }),
      "ledger",
    );
    // Another record at the same name (recreated by hand) is not the one hatchkit made.
    assert.equal(
      dnsOverwriteEvidence({
        ...dnsFacts,
        record: { ...existing, id: "rec2" },
        ledgerSteps: [step, { kind: "github", repo: slug }],
      }),
      null,
    );
    assert.equal(
      dnsOverwriteEvidence({ ...dnsFacts, trusted: { "shop.example.com": binding } }),
      "trusted",
    );
    assert.equal(
      dnsOverwriteEvidence({ ...dnsFacts, trusted: { "shop.example.com": "repo:acme/other" } }),
      null,
    );
  },
);

interface FakeRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
}
function fakeCf(records: FakeRecord[]) {
  const writes: string[] = [];
  const cf = {
    async resolveZoneForName() {
      return { id: "zone1", name: "example.com" };
    },
    async findRecord(_zone: string, name: string, type: string) {
      return records.find((r) => r.name === name && r.type === type) ?? null;
    },
    async upsertRecord(
      _zone: string,
      p: { type: string; name: string; content: string; proxied?: boolean; dryRun?: boolean },
    ) {
      const found = records.find((r) => r.name === p.name && r.type === p.type);
      if (!found) {
        if (!p.dryRun) {
          records.push({ id: `new-${p.name}`, ...p });
          writes.push(`create ${p.type} ${p.name}`);
        }
        return { id: p.dryRun ? "" : `new-${p.name}`, created: true, updated: false };
      }
      if (found.content === p.content && (found.proxied ?? false) === (p.proxied ?? true)) {
        return { id: found.id, created: false, updated: false };
      }
      if (!p.dryRun) {
        found.content = p.content;
        found.proxied = p.proxied ?? true;
        writes.push(`update ${p.type} ${p.name}`);
      }
      return { id: found.id, created: false, updated: true };
    },
  } as unknown as CloudflareApi;
  return { cf, writes, records };
}

function gate(over: {
  overwrite?: boolean;
  dryRun?: boolean;
  confirm?: ((m: string) => Promise<boolean>) | null;
  trusted?: Record<string, string>;
}) {
  const trusted: Record<string, string> = { ...(over.trusted ?? {}) };
  const asked: string[] = [];
  const lines: string[] = [];
  const confirm = over.confirm;
  const g = createDnsOverwriteGate({
    repoSlug: slug,
    projectDir: dir,
    ledgerSteps: [],
    trusted: () => trusted,
    trust: (host, b) => {
      trusted[host] = b;
    },
    overwrite: over.overwrite,
    dryRun: over.dryRun,
    confirm: confirm
      ? async (m) => {
          asked.push(m);
          return confirm(m);
        }
      : null,
    log: (l) => lines.push(l),
  });
  return { g, trusted, asked, lines };
}

const A = (name: string, value: string) => ({ type: "A" as const, name, value, proxied: true });
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const log = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
  }
};

await expect("a missing record is created without a question, and remembered", async () => {
  const f = fakeCf([]);
  const t = gate({ confirm: null });
  const res = await quiet(() =>
    publishDnsRecordsToCloudflare([A("shop.example.com", "203.0.113.5")], {
      cf: f.cf,
      domain: "shop.example.com",
      overwriteGate: t.g,
    }),
  );
  assert.equal(res.created, 1);
  assert.equal(res.refused, 0);
  assert.deepEqual(f.writes, ["create A shop.example.com"]);
  assert.deepEqual(t.trusted, { "shop.example.com": binding });

  // Its own record now moves with the server, unasked.
  const again = await quiet(() =>
    publishDnsRecordsToCloudflare([A("shop.example.com", "203.0.113.6")], {
      cf: f.cf,
      domain: "shop.example.com",
      overwriteGate: t.g,
    }),
  );
  assert.equal(again.updated, 1);
  assert.deepEqual(t.asked, []);
});

await expect(
  "an existing record hatchkit has no record of is left alone when nobody can be asked",
  async () => {
    const f = fakeCf([
      { id: "r1", type: "A", name: "victim.example.com", content: "198.51.100.7", proxied: true },
    ]);
    const t = gate({ confirm: null });
    const res = await quiet(() =>
      publishDnsRecordsToCloudflare(
        [A("victim.example.com", "203.0.113.5"), A("new.example.com", "203.0.113.5")],
        { cf: f.cf, domain: "example.com", overwriteGate: t.g },
      ),
    );
    assert.equal(res.refused, 1);
    assert.equal(res.updated, 0);
    assert.equal(res.created, 1, "the missing record beside it is still created");
    assert.deepEqual(f.writes, ["create A new.example.com"]);
    assert.equal(f.records[0]?.content, "198.51.100.7");
    assert.deepEqual(t.g.refused, ["A victim.example.com (now 198.51.100.7)"]);
    assert.match(t.lines.join("\n"), /198\.51\.100\.7 → 203\.0\.113\.5[\s\S]*--overwrite-dns/);
    assert.equal(t.trusted["victim.example.com"], undefined);
  },
);

await expect(
  "the operator is shown the change; no leaves it, yes replaces and is remembered",
  async () => {
    const mk = () =>
      fakeCf([
        { id: "r1", type: "A", name: "shop.example.com", content: "198.51.100.7", proxied: true },
      ]);
    const fNo = mk();
    const no = gate({ confirm: async () => false });
    const resNo = await quiet(() =>
      publishDnsRecordsToCloudflare([A("shop.example.com", "203.0.113.5")], {
        cf: fNo.cf,
        domain: "example.com",
        overwriteGate: no.g,
      }),
    );
    assert.equal(resNo.refused, 1);
    assert.deepEqual(fNo.writes, []);
    assert.match(no.asked[0] ?? "", /A shop\.example\.com \(198\.51\.100\.7 → 203\.0\.113\.5\)/);

    const fYes = mk();
    const yes = gate({ confirm: async () => true });
    const resYes = await quiet(() =>
      publishDnsRecordsToCloudflare([A("shop.example.com", "203.0.113.5")], {
        cf: fYes.cf,
        domain: "example.com",
        overwriteGate: yes.g,
      }),
    );
    assert.equal(resYes.updated, 1);
    assert.deepEqual(fYes.writes, ["update A shop.example.com"]);
    assert.deepEqual(yes.trusted, { "shop.example.com": binding });
  },
);

await expect("--overwrite-dns replaces without a question", async () => {
  const f = fakeCf([
    { id: "r1", type: "A", name: "shop.example.com", content: "198.51.100.7", proxied: true },
  ]);
  const t = gate({ overwrite: true, confirm: null });
  const res = await quiet(() =>
    publishDnsRecordsToCloudflare([A("shop.example.com", "203.0.113.5")], {
      cf: f.cf,
      domain: "example.com",
      overwriteGate: t.g,
    }),
  );
  assert.equal(res.updated, 1);
  assert.deepEqual(t.trusted, { "shop.example.com": binding });
});

await expect("a record that already has the wanted value is never asked about", async () => {
  const f = fakeCf([
    { id: "r1", type: "A", name: "shop.example.com", content: "203.0.113.5", proxied: true },
  ]);
  const t = gate({ confirm: async () => false });
  const res = await quiet(() =>
    publishDnsRecordsToCloudflare([A("shop.example.com", "203.0.113.5")], {
      cf: f.cf,
      domain: "example.com",
      overwriteGate: t.g,
    }),
  );
  assert.equal(res.unchanged, 1);
  assert.deepEqual(t.asked, []);
});

await expect("a dry run asks nothing, records nothing, and reports what needs a yes", async () => {
  const f = fakeCf([
    { id: "r1", type: "A", name: "shop.example.com", content: "198.51.100.7", proxied: true },
  ]);
  const t = gate({ dryRun: true, confirm: async () => true });
  const res = await quiet(() =>
    publishDnsRecordsToCloudflare(
      [A("shop.example.com", "203.0.113.5"), A("new.example.com", "203.0.113.5")],
      { cf: f.cf, domain: "example.com", dryRun: true, overwriteGate: t.g },
    ),
  );
  assert.equal(res.refused, 1);
  assert.equal(res.created, 1);
  assert.deepEqual(t.asked, []);
  assert.deepEqual(t.trusted, {});
  assert.deepEqual(f.writes, []);
});

await expect("without a gate (DKIM, MAIL FROM callers) the helper upserts as before", async () => {
  const f = fakeCf([
    { id: "r1", type: "A", name: "shop.example.com", content: "198.51.100.7", proxied: true },
  ]);
  const res = await quiet(() =>
    publishDnsRecordsToCloudflare([A("shop.example.com", "203.0.113.5")], {
      cf: f.cf,
      domain: "example.com",
    }),
  );
  assert.equal(res.updated, 1);
  assert.equal(res.refused, 0);
});

rmSync(dir, { recursive: true, force: true });
rmSync(otherDir, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("\n  ✓ resource ownership");
