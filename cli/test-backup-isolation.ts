// One backup host must not read or delete another's backups: a bucket and
// a token per host, the move off the shared key pair, and the locked copy.
// A fake Cloudflare account enforces token scopes and lock rules the way R2
// does; fake hosts answer the state read, the switch and the installer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBackupCommand } from "./src/backups/command.js";
import { installBackupHost } from "./src/backups/install.js";
import {
  _setIsolationDepsForTests,
  BACKUP_LEDGER,
  backupIsolationFindings,
  type CopyStore,
  EXPIRY_RULE,
  hostBucketName,
  isolateBackupHost,
  LOCK_RULE,
  protectBackups,
  revokeSharedCredential,
} from "./src/backups/isolation.js";
import {
  backupHost,
  backupHostCredentials,
  backupProvider,
  configureBackupProvider,
  hostCredentialKey,
  hostRepositoryBase,
} from "./src/backups/provider.js";
import {
  cloudflareR2Admin,
  type R2Admin,
  type R2Grant,
  type R2LifecycleRule,
  type R2LockRule,
  r2AccountFromRepository,
} from "./src/backups/r2-admin.js";
import { getStore } from "./src/config.js";
import { RunLedger } from "./src/utils/run-ledger.js";
import { getSecret } from "./src/utils/secrets.js";

const dir = mkdtempSync(join(tmpdir(), "hatchkit-backup-isolation-"));
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ENDPOINT = `https://${ACCOUNT}.eu.r2.cloudflarestorage.com`;
const SHARED_BUCKET = "project-backups";
const REPO = `s3:${ENDPOINT}/${SHARED_BUCKET}`;
const SHARED_KEYS = { accessKeyId: "5".repeat(32), secretAccessKey: "6".repeat(64) };
const PASSWORD = "shared-recovery-password-fixture";
const hex = (seed: string, length = 64) =>
  createHash("sha256").update(seed).digest("hex").repeat(2).slice(0, length);

// --- fake R2: buckets, tokens with bucket scopes, lock rules -------------
interface Stored {
  size: number;
  etag: string;
}
const buckets = new Map<string, Map<string, Stored>>();
const tokens = new Map<string, { name: string; grants: R2Grant[]; expiresOn?: Date }>();
const lockRules = new Map<string, R2LockRule[]>();
const lifecycleRules = new Map<string, R2LifecycleRule[]>();
const minted: string[] = [];
let locksEnforced = true;
let tokenSeq = 0;

const httpError = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { $metadata: { httpStatusCode: status } });
const etagOf = (value: string) => `"${hex(value, 32)}"`;
const locked = (bucket: string, key: string) =>
  locksEnforced &&
  (lockRules.get(bucket) ?? []).some((rule) => rule.enabled && key.startsWith(rule.prefix ?? ""));

const admin: R2Admin = {
  async bucket(name) {
    return buckets.has(name) ? { location: "WEUR" } : null;
  },
  async createBucket(name) {
    assert.ok(!buckets.has(name), `bucket ${name} created twice`);
    buckets.set(name, new Map());
  },
  async mintToken(name, grants, expiresOn) {
    const tokenId = hex(`token-${++tokenSeq}`, 32);
    tokens.set(tokenId, { name, grants, expiresOn });
    minted.push(name);
    return { tokenId, accessKeyId: tokenId, secretAccessKey: hex(`secret-${tokenSeq}`) };
  },
  async tokenBuckets(tokenId) {
    return (
      tokens
        .get(tokenId)
        ?.grants.map((g) => g.bucket)
        .sort() ?? null
    );
  },
  async deleteToken(tokenId) {
    return tokens.delete(tokenId) ? "deleted" : "not-found";
  },
  async lockRules(bucket) {
    return lockRules.get(bucket) ?? [];
  },
  async putLockRules(bucket, rules) {
    lockRules.set(bucket, rules);
  },
  async lifecycleRules(bucket) {
    return lifecycleRules.get(bucket) ?? [];
  },
  async putLifecycleRules(bucket, rules) {
    lifecycleRules.set(bucket, rules);
  },
};

/** An S3 client that can do exactly what its token's grants allow. */
function storeFor(keys: { accessKeyId: string }): CopyStore & Record<string, unknown> {
  const allow = (bucket: string, write: boolean) => {
    const grant = tokens.get(keys.accessKeyId)?.grants.find((g) => g.bucket === bucket);
    if (!grant || (write && grant.access !== "read-write")) throw httpError(403);
    const objects = buckets.get(bucket);
    if (!objects) throw httpError(404);
    return objects;
  };
  const put = (bucket: string, key: string, value: string) => {
    const objects = allow(bucket, true);
    if (objects.has(key) && locked(bucket, key)) throw httpError(409);
    objects.set(key, { size: value.length, etag: etagOf(value) });
  };
  const status = (work: () => void) => {
    try {
      work();
      return 200;
    } catch (error) {
      return (error as { $metadata: { httpStatusCode: number } }).$metadata.httpStatusCode;
    }
  };
  let lease: unknown;
  return {
    async list(bucket) {
      return {
        objects: [...allow(bucket, false)].map(([key, o]) => ({ key, ...o })),
        truncated: false,
      };
    },
    async copy(p) {
      const source = allow(p.sourceBucket, false).get(p.sourceKey);
      if (!source || source.etag !== p.sourceEtag) throw httpError(412);
      const target = allow(p.destinationBucket, true);
      if (target.has(p.destinationKey) && locked(p.destinationBucket, p.destinationKey))
        throw httpError(409);
      target.set(p.destinationKey, { ...source });
      return { etag: source.etag };
    },
    async head(bucket, key) {
      return allow(bucket, false).get(key) ?? null;
    },
    async putNew(bucket, key, value) {
      if (allow(bucket, true).has(key)) throw httpError(412);
      put(bucket, key, value);
    },
    async overwrite(bucket, key, value) {
      return status(() => put(bucket, key, value));
    },
    async remove(bucket, key) {
      return status(() => {
        const objects = allow(bucket, true);
        if (locked(bucket, key)) throw httpError(409);
        objects.delete(key);
      });
    },
    async acquireLease(bucket: string, value: object) {
      allow(bucket, true);
      if (lease) return null;
      lease = value;
      return { ...value, etag: "lease" };
    },
    async releaseLease() {
      lease = undefined;
    },
    close() {},
  };
}

/** A complete restic repository shape for `project` in `bucket`. */
function seedRepository(bucket: string, project: string, packs = 3) {
  const objects = buckets.get(bucket)!;
  const add = (key: string) =>
    objects.set(`${project}/${key}`, { size: key.length * 100, etag: etagOf(project + key) });
  add("config");
  add(`keys/${hex(`${project}-key`)}`);
  add(`index/${hex(`${project}-index`)}`);
  add(`snapshots/${hex(`${project}-snapshot`)}`);
  for (let i = 0; i < packs; i++) {
    const id = hex(`${project}-pack-${i}`);
    add(`data/${id.slice(0, 2)}/${id}`);
  }
}

// --- fake hosts ---------------------------------------------------------
interface FakeHost {
  installed: boolean;
  repositoryBase?: string;
  keys?: { accessKeyId: string; secretAccessKey: string };
  password?: string;
  projects: string[];
  timerActive: boolean;
  running: boolean;
  /** The switch script answers that the new key cannot read. */
  refuseSwitch?: boolean;
  log: string[];
}
const hosts: Record<string, FakeHost> = {
  "root@app-vps": {
    installed: true,
    repositoryBase: REPO,
    keys: SHARED_KEYS,
    password: PASSWORD,
    projects: ["chess", "wiki"],
    timerActive: true,
    running: false,
    log: [],
  },
  "root@db-vps": {
    installed: true,
    repositoryBase: REPO,
    keys: SHARED_KEYS,
    password: PASSWORD,
    projects: ["shop"],
    timerActive: false,
    running: false,
    log: [],
  },
  "root@ops-vps": { installed: false, projects: [], timerActive: false, running: false, log: [] },
};

async function exec(host: { target: string }, command: string, input?: string): Promise<string> {
  const fake = hosts[host.target];
  const program = Buffer.from(
    command.match(/b64decode\("([^"]+)"\)/)?.[1] ?? "",
    "base64",
  ).toString();
  if (command.startsWith("systemctl stop hatchkit-backups.timer")) {
    fake.log.push("timer-stop");
    fake.timerActive = false;
    return "";
  }
  if (command.startsWith("systemctl start hatchkit-backups.timer")) {
    fake.log.push("timer-start");
    fake.timerActive = true;
    return "";
  }
  if (program.includes("'timerActive'")) {
    fake.log.push("state");
    return JSON.stringify({
      installed: fake.installed,
      repositoryBase: fake.repositoryBase ?? null,
      projects: fake.projects,
      timerActive: fake.timerActive,
      running: fake.running,
    });
  }
  if (command.includes('sys.argv=["isolate.py"]')) {
    fake.log.push("switch");
    const payload = JSON.parse(input ?? "{}");
    // The copy must be complete and the timer held before the host is asked.
    assert.equal(fake.timerActive, false);
    const bucket = payload.repositoryBase.split("/").pop();
    const reader = storeFor(payload.credentials);
    for (const project of fake.projects)
      assert.ok(await reader.head(bucket, `${project}/config`), `${project} was not copied`);
    if (fake.refuseSwitch)
      throw new Error(
        `Backup host: The new key pair cannot read ${fake.projects[0]} in the new bucket; nothing was changed`,
      );
    fake.repositoryBase = payload.repositoryBase;
    fake.keys = payload.credentials;
    return JSON.stringify({ switched: true, projects: fake.projects });
  }
  throw new Error(`unexpected host command: ${command.slice(0, 80)}`);
}

let clock = Date.parse("2026-12-06T10:00:00Z");
const tokenNames = () => [...tokens.values()].map((t) => t.name).sort();
const keysOf = (bucket: string) => [...buckets.get(bucket)!.keys()].sort();
const ledgerSteps = () => RunLedger.load(BACKUP_LEDGER)?.steps ?? [];
const originalLog = console.log;
const originalFetch = globalThis.fetch;
const originalPath = process.env.PATH;

try {
  // --- the real Cloudflare client: request shapes ------------------------
  const account = r2AccountFromRepository(REPO);
  assert.deepEqual(account, {
    accountId: ACCOUNT,
    jurisdiction: "eu",
    endpoint: ENDPOINT,
    bucket: SHARED_BUCKET,
  });
  assert.throws(
    () => r2AccountFromRepository("s3:https://account.r2.cloudflarestorage.com/backups"),
    /does not name a Cloudflare account/,
  );
  const requests: { method: string; path: string; headers: Record<string, string>; body?: any }[] =
    [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = url.replace(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}`, "");
    requests.push({
      method: init.method ?? "GET",
      path,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const result = path.endsWith("/permission_groups")
      ? [
          { id: "read-group", name: "Workers R2 Storage Bucket Item Read" },
          { id: "write-group", name: "Workers R2 Storage Bucket Item Write" },
        ]
      : path === "/tokens"
        ? { id: "a".repeat(32), value: "token-value" }
        : path.startsWith("/tokens/")
          ? {
              policies: [
                {
                  effect: "allow",
                  resources: {
                    [`com.cloudflare.edge.r2.bucket.${ACCOUNT}_eu_one`]: "*",
                    [`com.cloudflare.api.account.${ACCOUNT}`]: "*",
                  },
                },
              ],
            }
          : { rules: [] };
    if (path === "/tokens/gone")
      return new Response(JSON.stringify({ success: false, errors: [] }), { status: 404 });
    return new Response(JSON.stringify({ success: true, result }), { status: 200 });
  }) as unknown as typeof fetch;
  const real = cloudflareR2Admin("operator-token", account, fetcher);
  const pair = await real.mintToken(
    "run",
    [
      { bucket: "one", access: "read" },
      { bucket: "two", access: "read-write" },
    ],
    new Date("2026-12-06T12:00:00.123Z"),
  );
  assert.equal(pair.accessKeyId, "a".repeat(32));
  assert.equal(pair.secretAccessKey, createHash("sha256").update("token-value").digest("hex"));
  const mint = requests.find((r) => r.method === "POST" && r.path === "/tokens")!;
  assert.equal(mint.headers["cf-r2-jurisdiction"], "eu");
  assert.equal(mint.body.expires_on, "2026-12-06T12:00:00Z");
  // One policy per bucket: read on the source never becomes write.
  assert.deepEqual(mint.body.policies, [
    {
      effect: "allow",
      permission_groups: [{ id: "read-group" }],
      resources: { [`com.cloudflare.edge.r2.bucket.${ACCOUNT}_eu_one`]: "*" },
    },
    {
      effect: "allow",
      permission_groups: [{ id: "read-group" }, { id: "write-group" }],
      resources: { [`com.cloudflare.edge.r2.bucket.${ACCOUNT}_eu_two`]: "*" },
    },
  ]);
  // A scope wider than one bucket stays visible to the caller.
  assert.deepEqual(await real.tokenBuckets("b".repeat(32)), [
    `com.cloudflare.api.account.${ACCOUNT}`,
    "one",
  ]);
  assert.equal(await real.tokenBuckets("gone"), null);
  await real.putLockRules("locked", [
    {
      id: LOCK_RULE,
      enabled: true,
      prefix: "generations/",
      condition: { type: "Age", maxAgeSeconds: 1 },
    },
  ]);
  assert.equal(requests.at(-1)?.path, "/r2/buckets/locked/lock");
  assert.equal(requests.at(-1)?.method, "PUT");

  // --- three hosts on one shared key pair --------------------------------
  globalThis.fetch = (() => {
    throw new Error("no network in this test");
  }) as typeof fetch;
  const credentialsFile = join(dir, "credentials.json");
  const passwordFile = join(dir, "password");
  writeFileSync(credentialsFile, JSON.stringify(SHARED_KEYS), { mode: 0o600 });
  writeFileSync(passwordFile, PASSWORD, { mode: 0o600 });
  await configureBackupProvider({
    status: "configured",
    repositoryBase: REPO,
    autoRegister: false,
    hosts: {
      "app-vps": { transport: "tailscale", target: "root@app-vps", serverUuid: "app-uuid" },
      "db-vps": { transport: "tailscale", target: "root@db-vps", serverUuid: "db-uuid" },
      "ops-vps": { transport: "tailscale", target: "root@ops-vps", serverUuid: "ops-uuid" },
    },
    credentialsFile,
    passwordFile,
  });
  buckets.set(SHARED_BUCKET, new Map());
  for (const project of ["chess", "wiki", "shop"]) seedRepository(SHARED_BUCKET, project);
  tokens.set(SHARED_KEYS.accessKeyId, {
    name: "shared",
    grants: [{ bucket: SHARED_BUCKET, access: "read-write" }],
  });
  const sharedBefore = keysOf(SHARED_BUCKET);
  _setIsolationDepsForTests({
    admin: async () => admin,
    store: async (_account, keys) => storeFor(keys),
    exec: exec as never,
    sleep: async () => {},
    now: () => clock,
  });

  assert.deepEqual(
    backupIsolationFindings(clock).map((f) => f.fix),
    ["app-vps", "db-vps", "ops-vps"].map((h) => `hatchkit backup isolate --host ${h} --dry-run`),
  );
  await assert.rejects(revokeSharedCredential(true), /app-vps, db-vps, ops-vps still use/);
  await assert.rejects(
    protectBackups({ setup: false, dryRun: true }),
    /No protected bucket yet.*--setup --dry-run/,
  );
  assert.equal(hostBucketName("backups", "vps.example"), "backups-vps-example");
  assert.throws(() => hostBucketName("b".repeat(60), "app-vps"), /not a valid bucket name/);

  // --- isolate --dry-run reads, and changes nothing ------------------------
  const preview = (await isolateBackupHost("app-vps", true)) as Record<string, any>;
  assert.equal(preview.applied, false);
  assert.equal(preview.bucket, "project-backups-app-vps");
  assert.equal(preview.objects, 14);
  assert.deepEqual(hosts["root@app-vps"].log, ["state"]);
  assert.deepEqual([...buckets.keys()], [SHARED_BUCKET]);
  assert.deepEqual(tokenNames(), ["shared"]);
  assert.equal(await getSecret(hostCredentialKey("app-vps")), null);
  assert.equal(ledgerSteps().length, 0);

  // --- a running backup, a locked repository: refused before any change ----
  hosts["root@app-vps"].running = true;
  await assert.rejects(isolateBackupHost("app-vps", false), /A backup is running on app-vps/);
  hosts["root@app-vps"].running = false;
  assert.deepEqual([...buckets.keys()], [SHARED_BUCKET]);
  buckets.get(SHARED_BUCKET)!.set(`wiki/locks/${hex("lock")}`, { size: 1, etag: '"l"' });
  await assert.rejects(isolateBackupHost("app-vps", false), /wiki's repository is locked/);
  buckets.get(SHARED_BUCKET)!.delete(`wiki/locks/${hex("lock")}`);
  // The run token is gone and the timer runs again after the refusal.
  assert.equal(hosts["root@app-vps"].timerActive, true);
  assert.equal(hosts["root@app-vps"].keys, SHARED_KEYS);
  assert.ok(!tokenNames().some((name) => name.includes("copy")));

  // --- isolate: own bucket, own token, copied repositories, switched host --
  hosts["root@app-vps"].log = [];
  const moved = (await isolateBackupHost("app-vps", false)) as Record<string, any>;
  assert.equal(moved.applied, true);
  assert.equal(moved.objects, 14);
  // Bucket and token survived the refused attempt and were reused.
  assert.equal(minted.filter((name) => name === "hatchkit-backups-app-vps").length, 1);
  assert.equal(moved.copied, 14);
  assert.deepEqual(hosts["root@app-vps"].log, ["state", "timer-stop", "switch", "timer-start"]);
  const appBucket = "project-backups-app-vps";
  // Only this host's projects moved; the other host's repository did not.
  assert.deepEqual(
    keysOf(appBucket),
    sharedBefore.filter((key) => /^(chess|wiki)\//.test(key)),
  );
  // The shared bucket is left exactly as it was.
  assert.deepEqual(keysOf(SHARED_BUCKET), sharedBefore);
  const app = backupHost("app-vps");
  assert.equal(app.bucket, appBucket);
  assert.deepEqual(tokens.get(app.tokenId!)?.grants, [{ bucket: appBucket, access: "read-write" }]);
  assert.equal(hostRepositoryBase(backupProvider(), app), `s3:${ENDPOINT}/${appBucket}`);
  assert.equal(hosts["root@app-vps"].repositoryBase, `s3:${ENDPOINT}/${appBucket}`);
  assert.equal(hosts["root@app-vps"].keys?.accessKeyId, app.tokenId);
  const appCredentials = await backupHostCredentials(app);
  assert.equal(appCredentials.accessKeyId, app.tokenId);
  // A migrated host keeps the password its repositories are encrypted with.
  assert.equal(appCredentials.password, PASSWORD);
  // The token that copied is gone; only lasting tokens remain.
  assert.deepEqual(tokenNames(), ["hatchkit-backups-app-vps", "shared"]);
  assert.deepEqual(ledgerSteps(), [
    { kind: "r2Bucket", bucketName: appBucket, accountId: ACCOUNT },
    { kind: "r2Token", tokenId: app.tokenId, accountId: ACCOUNT, audience: "account" },
  ]);
  // (a): the host's key reads its own bucket and no other.
  const appStore = storeFor(hosts["root@app-vps"].keys!);
  assert.equal((await appStore.list(appBucket)).objects.length, 14);
  await assert.rejects(appStore.list(SHARED_BUCKET), /403/);
  assert.equal(((await isolateBackupHost("app-vps", false)) as any).alreadyIsolated, true);

  // --- a switch the host refuses leaves it on the shared key; a rerun resumes
  hosts["root@db-vps"].refuseSwitch = true;
  await assert.rejects(
    isolateBackupHost("db-vps", false),
    /cannot read shop.*db-vps still uses the shared key pair.*re-running resumes/,
  );
  assert.equal(hosts["root@db-vps"].keys, SHARED_KEYS);
  assert.equal(hosts["root@db-vps"].repositoryBase, REPO);
  assert.equal(backupHost("db-vps").bucket, undefined);
  hosts["root@db-vps"].refuseSwitch = false;
  // A backup that ran in between left objects only the new bucket would hold.
  const dbBucket = "project-backups-db-vps";
  buckets.get(dbBucket)!.set("shop/snapshots/stray", { size: 1, etag: '"s"' });
  await assert.rejects(
    isolateBackupHost("db-vps", false),
    /holds 1 object\(s\) the shared bucket does not/,
  );
  buckets.get(dbBucket)!.delete("shop/snapshots/stray");
  const resumed = (await isolateBackupHost("db-vps", false)) as Record<string, any>;
  assert.equal(resumed.copied, 0);
  assert.equal(minted.filter((name) => name === "hatchkit-backups-db-vps").length, 1);
  // db-vps had no active timer: none was started.
  assert.ok(!hosts["root@db-vps"].log.includes("timer-start"));
  assert.equal(hosts["root@db-vps"].timerActive, false);
  assert.match(resumed.nextStep, /Still on the shared key pair: ops-vps/);

  // --- a host whose switch answer was lost is asked where it is -------------
  // (covered by the state read: a host already on its bucket only gets the key)

  // --- backup install: a new host never receives the shared key pair --------
  const installPreview = (await installBackupHost(true, "ops-vps")) as Record<string, any>;
  assert.equal(installPreview.applied, false);
  assert.deepEqual(hosts["root@ops-vps"].log, []);
  // The installer goes over `tailscale ssh`; a fake on PATH keeps its payload.
  const payloadFile = join(dir, "install-payload.json");
  writeFileSync(
    join(dir, "tailscale"),
    `#!${process.execPath}\nconst fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(payloadFile)}, JSON.stringify({ target: process.argv[3], payload: JSON.parse(fs.readFileSync(0, "utf8")) }));\nconsole.log('{"installed":true,"scheduleChanged":false}');\n`,
  );
  chmodSync(join(dir, "tailscale"), 0o700);
  process.env.PATH = `${dir}:${originalPath}`;
  const installed = (await installBackupHost(false, "ops-vps")) as Record<string, any>;
  process.env.PATH = originalPath;
  assert.equal(installed.installed, true);
  assert.equal(installed.warning, undefined);
  assert.deepEqual(hosts["root@ops-vps"].log, ["state", "state"]);
  const sent = JSON.parse(readFileSync(payloadFile, "utf8"));
  assert.equal(sent.target, "root@ops-vps");
  hosts["root@ops-vps"].installed = true;
  hosts["root@ops-vps"].repositoryBase = sent.payload.repositoryBase;
  hosts["root@ops-vps"].password = sent.payload.credentials.password;
  hosts["root@ops-vps"].keys = {
    accessKeyId: sent.payload.credentials.accessKeyId,
    secretAccessKey: sent.payload.credentials.secretAccessKey,
  };
  const ops = backupHost("ops-vps");
  assert.equal(ops.bucket, "project-backups-ops-vps");
  assert.equal(hosts["root@ops-vps"].repositoryBase, `s3:${ENDPOINT}/project-backups-ops-vps`);
  assert.equal(hosts["root@ops-vps"].keys?.accessKeyId, ops.tokenId);
  assert.notEqual(hosts["root@ops-vps"].keys?.accessKeyId, SHARED_KEYS.accessKeyId);
  // Nothing to decrypt yet, so it gets a recovery password of its own.
  assert.notEqual(hosts["root@ops-vps"].password, PASSWORD);
  assert.ok((hosts["root@ops-vps"].password ?? "").length >= 40);
  assert.equal((await backupHostCredentials(ops)).password, hosts["root@ops-vps"].password);
  // configure with the old input file keeps what isolate recorded.
  await configureBackupProvider({
    status: "configured",
    repositoryBase: REPO,
    autoRegister: false,
    hosts: {
      "app-vps": { transport: "tailscale", target: "root@app-vps", serverUuid: "app-uuid" },
    },
    credentialsFile,
    passwordFile,
  });
  assert.equal(backupHost("app-vps").bucket, appBucket);
  assert.equal(backupHost("ops-vps").tokenId, ops.tokenId);

  // --- revoke the shared key pair, last -------------------------------------
  const revokeFix = "hatchkit backup isolate --revoke-shared --dry-run";
  assert.ok(backupIsolationFindings(clock).some((f) => f.fix === revokeFix));
  // A host that went back to the shared bucket blocks the revoke.
  hosts["root@db-vps"].repositoryBase = REPO;
  await assert.rejects(revokeSharedCredential(false), /db-vps still backs up to/);
  hosts["root@db-vps"].repositoryBase = `s3:${ENDPOINT}/${dbBucket}`;
  const revokePreview = (await revokeSharedCredential(true)) as Record<string, any>;
  assert.deepEqual(revokePreview.reaches, [SHARED_BUCKET]);
  assert.ok(tokens.has(SHARED_KEYS.accessKeyId));
  assert.equal(((await revokeSharedCredential(false)) as any).applied, true);
  assert.ok(!tokens.has(SHARED_KEYS.accessKeyId));
  assert.equal(backupProvider().sharedCredential, "revoked");
  assert.deepEqual(keysOf(SHARED_BUCKET), sharedBefore);
  assert.equal(((await revokeSharedCredential(false)) as any).alreadyRevoked, true);
  assert.ok(!backupIsolationFindings(clock).some((f) => f.fix === revokeFix));

  // --- protect --setup: a lock that is proven, not assumed --------------------
  const protectedBucket = "project-backups-protected";
  const setupPreview = (await protectBackups({ setup: true, dryRun: true })) as Record<string, any>;
  assert.equal(setupPreview.applied, false);
  assert.ok(!buckets.has(protectedBucket));
  // A rule Cloudflare stores but does not enforce is caught by the probe.
  locksEnforced = false;
  await assert.rejects(
    protectBackups({ setup: true, dryRun: false }),
    /lock rule on project-backups-protected does not hold.*answered 200.*200/,
  );
  assert.equal(backupProvider().protectedBucket, undefined);
  locksEnforced = true;
  lockRules.set(protectedBucket, [
    { id: "operators-own", enabled: true, prefix: "manual/", condition: { type: "Indefinite" } },
  ]);
  const setup = (await protectBackups({ setup: true, dryRun: false })) as Record<string, any>;
  assert.equal(setup.applied, true);
  assert.match(setup.probe, /overwrite and delete refused \(409\)/);
  assert.equal(backupProvider().protectedBucket, protectedBucket);
  // Its own rule is replaced, never duplicated; another rule is kept.
  assert.deepEqual(
    lockRules.get(protectedBucket)?.map((r) => r.id),
    ["operators-own", LOCK_RULE],
  );
  assert.deepEqual(lockRules.get(protectedBucket)?.[1], {
    id: LOCK_RULE,
    enabled: true,
    prefix: "generations/",
    condition: { type: "Age", maxAgeSeconds: 90 * 86400 },
  });
  assert.deepEqual(lifecycleRules.get(protectedBucket), [
    {
      id: EXPIRY_RULE,
      enabled: true,
      conditions: { prefix: "generations/" },
      deleteObjectsTransition: { condition: { type: "Age", maxAge: 120 * 86400 } },
    },
  ]);
  assert.ok(!tokenNames().some((name) => name.includes("probe")));
  assert.ok(ledgerSteps().some((s) => s.kind === "r2Bucket" && s.bucketName === protectedBucket));

  // --- protect: a copy no host key can reach or delete -------------------------
  const noCopy = backupIsolationFindings(clock).find((f) => f.host === "app-vps");
  assert.match(noCopy?.detail ?? "", /no locked copy/);
  assert.equal(noCopy?.fix, "hatchkit backup protect --host app-vps --dry-run");
  const protectPreview = (await protectBackups({
    host: "app-vps",
    setup: false,
    dryRun: true,
  })) as any;
  assert.deepEqual(
    { objects: protectPreview.hosts[0].objects, fits: protectPreview.hosts[0].withinLimits },
    { objects: 14, fits: true },
  );
  assert.equal(keysOf(protectedBucket).filter((k) => !k.includes("lock-probe")).length, 0);
  const tokensBefore = tokenNames();
  const protectedRun = (await protectBackups({ setup: false, dryRun: false })) as any;
  // Every isolated host with a project; ops-vps has none yet.
  assert.deepEqual(
    protectedRun.hosts.map((h: any) => [h.host, h.applied]),
    [
      ["app-vps", true],
      ["db-vps", true],
      ["ops-vps", false],
    ],
  );
  const generation = protectedRun.hosts[0].generation as string;
  assert.match(generation, /^20261206T100000Z-[0-9a-f]{16}$/);
  const copy = keysOf(protectedBucket).filter((k) => k.startsWith(`generations/${generation}/`));
  assert.deepEqual(
    copy.filter((k) => k.includes("/repository/")).map((k) => k.split("/repository/")[1]),
    keysOf(appBucket),
  );
  assert.ok(copy.includes(`generations/${generation}/COMPLETE.json`));
  assert.equal(backupHost("app-vps").protectedGeneration?.id, generation);
  assert.equal(
    backupHost("app-vps").protectedGeneration?.protectedUntil,
    "2027-03-06T10:00:00.000Z",
  );
  // The token that copied is gone again.
  assert.deepEqual(tokenNames(), tokensBefore);
  // (b): the host's key cannot see the copy, and no key can remove it.
  await assert.rejects(appStore.list(protectedBucket), /403/);
  const anyWriter = await admin.mintToken("attacker", [
    { bucket: protectedBucket, access: "read-write" },
  ]);
  const writer = storeFor(anyWriter);
  assert.equal(await writer.remove(protectedBucket, copy[0]), 409);
  assert.equal(await writer.overwrite(protectedBucket, copy[0], "x"), 409);
  // Its own bucket it can still empty: that is what the copy is for.
  assert.equal(await appStore.remove(appBucket, "chess/config"), 200);
  seedRepository(appBucket, "chess");
  await admin.deleteToken(anyWriter.tokenId);
  assert.deepEqual(
    backupIsolationFindings(clock).map((f) => f.host),
    ["ops-vps"],
  );
  // A week missed: status and doctor say so.
  clock += 9 * 86_400_000;
  assert.match(
    backupIsolationFindings(clock).find((f) => f.host === "app-vps")?.detail ?? "",
    /newest locked copy is 9 days old/,
  );
  // A repository of an unregistered project stops the copy with the fix.
  seedRepository(appBucket, "retired");
  await assert.rejects(
    protectBackups({ host: "app-vps", setup: false, dryRun: false }),
    /stopped: unregistered-source-project.*--projects a,b,c.*Earlier copies are untouched/,
  );
  assert.deepEqual(tokenNames(), tokensBefore);
  const withRetired = (await protectBackups({
    host: "app-vps",
    setup: false,
    dryRun: false,
    projects: ["chess", "wiki", "retired"],
  })) as any;
  assert.equal(withRetired.hosts[0].objects, 21);
  // A host token that reaches more than its bucket: nothing is copied.
  tokens
    .get(backupHost("db-vps").tokenId!)!
    .grants.push({ bucket: protectedBucket, access: "read" });
  await assert.rejects(
    protectBackups({ host: "db-vps", setup: false, dryRun: false }),
    /db-vps's token should reach project-backups-db-vps only/,
  );
  // Without the lock rule: nothing is copied.
  lockRules.set(protectedBucket, []);
  await assert.rejects(
    protectBackups({ host: "app-vps", setup: false, dryRun: false }),
    /has no lock rule that keeps generations\/ for 90 days/,
  );

  // --- command line ------------------------------------------------------------
  console.log = () => {};
  await assert.rejects(runBackupCommand(["isolate"], dir), /Usage:/);
  await assert.rejects(
    runBackupCommand(["isolate", "--host", "app-vps", "--revoke-shared"], dir),
    /Usage:/,
  );
  await assert.rejects(
    runBackupCommand(["status", "--revoke-shared"], dir),
    /applies to backup isolate/,
  );
  await assert.rejects(
    runBackupCommand(["protect", "--setup", "--host", "app-vps"], dir),
    /takes no --host/,
  );
  let printed = "";
  console.log = (text: string) => {
    printed += text;
  };
  await runBackupCommand(["isolate", "--host", "app-vps", "--dry-run", "--json"], dir);
  assert.equal(JSON.parse(printed).alreadyIsolated, true);
  console.log = originalLog;

  // The script that switches a host, against real files and locks.
  const python = spawnSync("python3", ["test-backup-isolate.py"], {
    stdio: "inherit",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(python.status, 0);
  console.log(
    "Backup host isolation: own bucket and token per host, shared key revoked last, locked copies.",
  );
} finally {
  console.log = originalLog;
  globalThis.fetch = originalFetch;
  process.env.PATH = originalPath;
  _setIsolationDepsForTests(undefined);
  getStore().delete("providers.backups" as never);
  rmSync(dir, { recursive: true, force: true });
}
