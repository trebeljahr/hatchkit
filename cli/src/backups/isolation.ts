/*
 * One backup host must not be able to read or destroy another's backups.
 *
 * Before this module every backup host held the same R2 key pair and the
 * same restic password, all projects lived in one bucket, and that key
 * also ran `forget --prune`. Root on any one host (a container escape)
 * could read every project's backups and delete all history.
 *
 * What R2 allows decides the design (r2-admin.ts lists the facts): a token
 * is scoped to whole buckets, never to a prefix, and "write" includes
 * delete. So:
 *
 *  (a) A bucket and a token per host. `<shared-bucket>-<host>` holds that
 *      host's restic repositories; the host's token reads and writes that
 *      bucket and nothing else. A new host gets both on `backup install`.
 *      `backup isolate --host <name>` moves an existing host: bucket and
 *      token, a server-side copy of its repositories with a token that
 *      lives for that run, the host switched only after the new key reads
 *      every repository in the new bucket, and the timer held meanwhile.
 *      The shared bucket is left as it is. `backup isolate --revoke-shared`
 *      deletes the shared key pair once no host uses it.
 *
 *  (b) History a host cannot delete lives in a second bucket. A host's own
 *      key must be able to delete in its bucket (restic prunes, retags and
 *      removes lock files), so a lock rule on the live repository would
 *      break the nightly run. `backup protect` instead copies each host's
 *      whole repository tree into `<shared-bucket>-protected` under
 *      `generations/<id>/` with the engine in templates/protected-recovery.
 *      A lock rule keeps every object there for 90 days against overwrite
 *      and delete by any credential, and a lifecycle rule expires it after
 *      120. The copy runs on the operator's machine with a token minted
 *      for that run (read on the host's bucket, write on the protected
 *      one) and deleted after it; no host ever holds a credential for the
 *      protected bucket.
 *
 * Not solved here: migrated hosts keep the recovery password they had (a
 * password without the other host's bucket reads nothing; new hosts get
 * their own), nothing schedules `backup protect`, and whoever controls the
 * Cloudflare account can remove the lock rule.
 *
 * Every bucket and lasting token is a ledger step under "hatchkit-backups",
 * so `audit cloudflare` knows them.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getCloudflareToken } from "../utils/secrets.js";
import {
  type BackupCredentials,
  type BackupHost,
  backupCredentials,
  backupHost,
  backupHostCredentials,
  backupHostExec,
  backupHosts,
  backupProvider,
  hostCredentialKey,
  hostIsolated,
  hostRepositoryBase,
  patchBackupHost,
  patchBackupProvider,
  storeBackupHostCredentials,
} from "./provider.js";
import {
  cloudflareR2Admin,
  type R2Account,
  type R2Admin,
  type R2LifecycleRule,
  type R2LockRule,
  r2AccountFromRepository,
} from "./r2-admin.js";
import { backupProjectName } from "./scripts.js";

export const BACKUP_LEDGER = "hatchkit-backups";
const DAY = 86_400;
export const LOCK_RULE = "hatchkit-generations-90d";
export const EXPIRY_RULE = "hatchkit-generations-120d";
const LOCK_DAYS = 90;
const EXPIRY_DAYS = 120;
/** A weekly copy is the intended rhythm; one missed week is reported. */
const PROTECT_MAX_AGE_DAYS = 8;
/** The ceilings the copy engine was reviewed with (its README). */
const ENGINE_LIMITS = {
  maxGenerationBytes: 2 * 1024 ** 3,
  maxStoredBytes: 20 * 1024 ** 3,
  maxObjects: 4000,
  maxPages: 20,
  maxDurationMs: 10 * 60_000,
};

interface Row {
  key: string;
  size: number;
  etag: string;
}

/** The object calls of templates/protected-recovery/s3-store.mjs, plus the
 *  two writes the lock probe needs. */
export interface CopyStore {
  list(
    bucket: string,
    cursor?: string,
  ): Promise<{ objects: Row[]; truncated: boolean; cursor?: string }>;
  copy(p: {
    sourceBucket: string;
    sourceKey: string;
    sourceEtag: string;
    destinationBucket: string;
    destinationKey: string;
  }): Promise<{ etag?: string }>;
  head(bucket: string, key: string): Promise<{ size: number; etag: string } | null>;
  putNew(bucket: string, key: string, value: string): Promise<unknown>;
  /** HTTP status of an overwrite or delete; 2xx means it went through. */
  overwrite(bucket: string, key: string, value: string): Promise<number>;
  remove(bucket: string, key: string): Promise<number>;
  close(): void;
}

interface Deps {
  admin(account: R2Account): Promise<R2Admin>;
  store(
    account: R2Account,
    keys: { accessKeyId: string; secretAccessKey: string },
  ): Promise<CopyStore>;
  exec: typeof backupHostExec;
  sleep(ms: number): Promise<void>;
  now(): number;
  record(
    step:
      | { kind: "r2Bucket"; bucketName: string; accountId: string }
      | {
          kind: "r2Token";
          tokenId: string;
          accountId: string;
          audience: "account";
        },
  ): Promise<void>;
}

const templateUrl = (name: string) =>
  new URL(`../templates/protected-recovery/${name}`, import.meta.url).href;

const defaults: Deps = {
  async admin(account) {
    const found = await getCloudflareToken("r2");
    if (!found)
      throw new Error(
        "A backup host's own bucket and key pair are made with a Cloudflare token that can create R2 buckets and account tokens. Store one with `hatchkit config add s3 r2`, then retry.",
      );
    return cloudflareR2Admin(found.token, account);
  },
  async store(account, keys) {
    const { S3Client, PutObjectCommand, DeleteObjectCommand } = await import("@aws-sdk/client-s3");
    const { s3Store } = await import(templateUrl("s3-store.mjs"));
    // One attempt and a 30 s limit per request: what the copy engine's
    // lease and deadlines were reviewed with.
    const client = new S3Client({
      region: "auto",
      endpoint: account.endpoint,
      forcePathStyle: true,
      maxAttempts: 1,
      requestHandler: { requestTimeout: 30_000, connectionTimeout: 10_000 },
      credentials: keys,
    });
    const status = async (send: () => Promise<unknown>) => {
      try {
        await send();
        return 200;
      } catch (error) {
        const code = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
          ?.httpStatusCode;
        if (typeof code === "number") return code;
        throw error;
      }
    };
    return {
      ...s3Store(client),
      overwrite: (Bucket, Key, Body) =>
        status(() => client.send(new PutObjectCommand({ Bucket, Key, Body }))),
      remove: (Bucket, Key) => status(() => client.send(new DeleteObjectCommand({ Bucket, Key }))),
      close: () => client.destroy(),
    };
  },
  exec: backupHostExec,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  async record(step) {
    (await import("../utils/run-ledger.js")).appendLedgerStep(BACKUP_LEDGER, step);
  },
};
let deps = defaults;

/** Test-only: a fake Cloudflare account, object store and clock. */
export function _setIsolationDepsForTests(overrides: Partial<Deps> | undefined) {
  deps = overrides ? { ...defaults, ...overrides } : defaults;
}

/** `<shared-bucket>-<host>`, the host name's dots as dashes. */
export function hostBucketName(sharedBucket: string, hostName: string): string {
  const name = `${sharedBucket}-${hostName.replace(/\./g, "-")}`;
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name))
    throw new Error(
      `"${name}" is not a valid bucket name (3 to 63 lowercase letters, digits and dashes). Use a shorter backup host name.`,
    );
  return name;
}

interface HostState {
  installed: boolean;
  repositoryBase: string | null;
  projects: string[];
  timerActive: boolean;
  running: boolean;
}

const HOST_STATE = `import json,pathlib,subprocess
path=pathlib.Path('/etc/hatchkit-backups/config.json')
config=json.loads(path.read_text()) if path.exists() else None
active=lambda unit: subprocess.run(['systemctl','show','--property=ActiveState','--value',unit],stdout=subprocess.PIPE).stdout.decode().strip() in ('active','activating')
print(json.dumps({'installed':config is not None,'repositoryBase':config['repositoryBase'] if config else None,'projects':[p['name'] for p in config['projects']] if config else [],'timerActive':active('hatchkit-backups.timer'),'running':active('hatchkit-backups.service')}))
`;

/** Read-only: where the host backs up to and whether a run is under way. */
export async function hostState(host: BackupHost): Promise<HostState> {
  const script = Buffer.from(HOST_STATE).toString("base64");
  return JSON.parse(
    await deps.exec(host, `python3 -c 'import base64;exec(base64.b64decode("${script}"))'`),
  );
}

async function switchHost(
  host: BackupHost,
  payload: {
    expectedRepositoryBase: string;
    repositoryBase: string;
    credentials: { accessKeyId: string; secretAccessKey: string };
  },
) {
  const script = Buffer.from(
    readFileSync(fileURLToPath(new URL("../templates/backups/isolate.py", import.meta.url))),
  ).toString("base64");
  return JSON.parse(
    await deps.exec(
      host,
      `cd /opt/hatchkit-backups && python3 -c 'import base64,sys;sys.argv=["isolate.py"];exec(base64.b64decode("${script}"))'`,
      JSON.stringify(payload),
      300_000,
    ),
  ) as { switched: boolean; projects: string[] };
}

async function listAll(store: CopyStore, bucket: string): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 500; page++) {
    const result = await store.list(bucket, cursor);
    rows.push(...result.objects);
    if (!result.truncated) return rows.sort((a, b) => a.key.localeCompare(b.key));
    if (!result.cursor || result.cursor === cursor) break;
    cursor = result.cursor;
  }
  throw new Error(
    `Listing ${bucket} did not finish; it holds more objects than a backup bucket should.`,
  );
}

/** A token minted a moment ago can be refused for a few seconds. */
async function usable(store: CopyStore, bucket: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await store.list(bucket);
      return;
    } catch (error) {
      if (attempt === 7) throw error;
      await deps.sleep(2500);
    }
  }
}

/** The objects of `projects`' restic repositories in `bucket`. */
async function repositoryRows(store: CopyStore, bucket: string, projects: string[]) {
  const all = await listAll(store, bucket);
  const rows = all.filter((row) => projects.some((p) => row.key.startsWith(`${p}/`)));
  for (const project of projects) {
    if (!rows.some((row) => row.key === `${project}/config`))
      throw new Error(
        `${bucket} holds no restic repository for ${project}. Run a backup for it or deregister it first.`,
      );
    if (rows.some((row) => row.key.startsWith(`${project}/locks/`)))
      throw new Error(
        `${project}'s repository is locked: a backup or restore is running, or one left a stale lock. Retry when it finished.`,
      );
  }
  return rows;
}

async function inParallel<T>(items: T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await work(items[next++]);
    }),
  );
}

/** Mint a token for one run, hand it to `work`, delete it whatever happens. */
async function withRunToken<T>(
  admin: R2Admin,
  account: R2Account,
  name: string,
  grants: Parameters<R2Admin["mintToken"]>[1],
  work: (store: CopyStore) => Promise<T>,
): Promise<T> {
  const token = await admin.mintToken(name, grants, new Date(deps.now() + 2 * 3600_000));
  let store: CopyStore | undefined;
  try {
    store = await deps.store(account, token);
    return await work(store);
  } finally {
    store?.close();
    try {
      await admin.deleteToken(token.tokenId);
    } catch (error) {
      // It expires within two hours; the ledger keeps the audit from
      // reporting it as unknown until then.
      await deps.record({
        kind: "r2Token",
        tokenId: token.tokenId,
        accountId: account.accountId,
        audience: "account",
      });
      console.error(
        `Could not delete the run token ${token.tokenId} (${(error as Error).message}). It expires within two hours; delete it in the Cloudflare dashboard to be sure.`,
      );
    }
  }
}

async function copyRepositories(store: CopyStore, from: string, to: string, projects: string[]) {
  await usable(store, to);
  const before = await repositoryRows(store, from, projects);
  const wanted = new Map(before.map((row) => [row.key, row]));
  const present = new Map((await listAll(store, to)).map((row) => [row.key, row]));
  const strangers = [...present.keys()].filter((key) => !wanted.has(key));
  if (strangers.length)
    throw new Error(
      `${to} holds ${strangers.length} object(s) the shared bucket does not (first: ${strangers[0]}). An earlier attempt was followed by a backup run. Empty ${to} in the Cloudflare dashboard, then retry.`,
    );
  // Same size and ETag: copied by an earlier attempt.
  const todo = before.filter((row) => {
    const there = present.get(row.key);
    return !there || there.size !== row.size || there.etag !== row.etag;
  });
  await inParallel(todo, 6, async (row) => {
    const result = await store.copy({
      sourceBucket: from,
      sourceKey: row.key,
      sourceEtag: row.etag,
      destinationBucket: to,
      destinationKey: row.key,
    });
    const head = await store.head(to, row.key);
    if (!result?.etag || !head || head.size !== row.size || head.etag !== result.etag)
      throw new Error(`Copying ${row.key} could not be confirmed. Nothing was switched; retry.`);
  });
  const after = await repositoryRows(store, from, projects);
  if (JSON.stringify(after) !== JSON.stringify(before))
    throw new Error("The shared bucket changed during the copy. Nothing was switched; retry.");
  const final = new Map((await listAll(store, to)).map((row) => [row.key, row]));
  if (final.size !== before.length || before.some((row) => final.get(row.key)?.size !== row.size))
    throw new Error(
      `${to} does not match the shared bucket after the copy. Nothing was switched; retry.`,
    );
  return {
    objects: before.length,
    bytes: before.reduce((sum, row) => sum + row.size, 0),
    copied: todo.length,
  };
}

/** A key pair an interrupted attempt left in the keychain, if its token
 *  still exists and reaches exactly the host's bucket. */
async function leftoverCredentials(
  host: BackupHost,
  admin: R2Admin,
  bucket: string,
): Promise<BackupCredentials | null> {
  const { getSecret } = await import("../utils/secrets.js");
  const stored = await getSecret(hostCredentialKey(host.name));
  if (!stored) return null;
  const parsed = JSON.parse(stored) as BackupCredentials;
  const scope = await admin.tokenBuckets(parsed.accessKeyId);
  return scope?.length === 1 && scope[0] === bucket ? parsed : null;
}

/**
 * `backup isolate --host <name>`: the host's own bucket and key pair. Also
 * what `backup install` runs for a host that has no runner yet (nothing to
 * copy then). Re-running after a failure resumes: bucket, token and copied
 * objects are reused.
 */
export async function isolateBackupHost(hostName: string | undefined, dryRun: boolean) {
  const provider = backupProvider();
  const host = backupHost(hostName);
  const account = r2AccountFromRepository(provider.repositoryBase);
  const bucket = host.bucket ?? hostBucketName(account.bucket, host.name);
  const target = `s3:${account.endpoint}/${bucket}`;
  if (hostIsolated(host)) return { host: host.name, bucket, alreadyIsolated: true, applied: false };

  const state = await hostState(host);
  if (
    state.installed &&
    state.repositoryBase !== provider.repositoryBase &&
    state.repositoryBase !== target
  )
    throw new Error(
      `${host.name} backs up to a location that is neither the shared bucket nor ${bucket}. Review /etc/hatchkit-backups/config.json on the host.`,
    );
  // An earlier attempt switched the host but did not record it here.
  const switched = state.installed && state.repositoryBase === target;
  const copy = state.installed && !switched;
  const plan = {
    host: host.name,
    sharedBucket: account.bucket,
    bucket,
    projects: state.projects,
    steps: [
      `create the bucket ${bucket} (kept if it exists)`,
      `mint an R2 token that reads and writes ${bucket} only; store its key pair in the OS keychain`,
      ...(copy
        ? [
            `hold hatchkit-backups.timer on ${host.name}${state.timerActive ? "" : " (it is not active)"}`,
            `copy the repositories of ${state.projects.join(", ") || "no project"} from ${account.bucket} to ${bucket} with a token that lives for this run`,
            `switch ${host.name} to ${bucket} and the new key pair once that key reads every repository there`,
            ...(state.timerActive ? ["start the timer again"] : []),
          ]
        : switched
          ? [`send the new key pair to ${host.name}, which already backs up to ${bucket}`]
          : [
              `nothing to copy: ${host.name} has no runner yet (hatchkit backup install --host ${host.name})`,
            ]),
    ],
    kept: `${account.bucket} and everything in it stay as they are.`,
    undo: copy
      ? `While the shared key pair exists: set repositoryBase in /etc/hatchkit-backups/config.json on ${host.name} back to the shared bucket, remove "bucket" and "tokenId" of ${host.name} from providers.backups in hatchkit's config, then hatchkit backup install --host ${host.name} sends the shared key pair again.`
      : "Delete the bucket and the token in the Cloudflare dashboard.",
  };
  if (dryRun) {
    if (!copy) return { ...plan, applied: false };
    const store = await deps.store(account, await backupCredentials());
    try {
      const rows = await repositoryRows(store, account.bucket, state.projects);
      return {
        ...plan,
        objects: rows.length,
        bytes: rows.reduce((sum, row) => sum + row.size, 0),
        applied: false,
      };
    } finally {
      store.close();
    }
  }
  if (copy && state.running)
    throw new Error(
      `A backup is running on ${host.name}. Retry when hatchkit backup status shows it finished.`,
    );

  const admin = await deps.admin(account);
  if (!(await admin.bucket(bucket))) {
    const location = (await admin.bucket(account.bucket))?.location;
    await admin.createBucket(bucket, location?.toLowerCase());
    await deps.record({ kind: "r2Bucket", bucketName: bucket, accountId: account.accountId });
  }
  let credentials = await leftoverCredentials(host, admin, bucket);
  if (!credentials) {
    // A migrated host keeps the password its repositories are encrypted
    // with; a host without a runner has no repository and gets its own.
    const password = state.installed
      ? (await backupCredentials()).password
      : randomBytes(32).toString("base64url");
    const token = await admin.mintToken(`hatchkit-backups-${host.name}`, [
      { bucket, access: "read-write" },
    ]);
    await deps.record({
      kind: "r2Token",
      tokenId: token.tokenId,
      accountId: account.accountId,
      audience: "account",
    });
    credentials = {
      accessKeyId: token.accessKeyId,
      secretAccessKey: token.secretAccessKey,
      password,
    };
    // In the keychain before the host gets it: a key pair must never
    // exist only on a host.
    await storeBackupHostCredentials(host.name, credentials);
  }

  let copied: Awaited<ReturnType<typeof copyRepositories>> | undefined;
  if (state.installed) {
    const payload = {
      expectedRepositoryBase: provider.repositoryBase,
      repositoryBase: target,
      credentials: {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
      },
    };
    const hold = copy && state.timerActive;
    if (hold) await deps.exec(host, "systemctl stop hatchkit-backups.timer");
    try {
      if (copy)
        copied = await withRunToken(
          admin,
          account,
          `hatchkit-backups-copy-${host.name}`,
          [
            { bucket: account.bucket, access: "read" },
            { bucket, access: "read-write" },
          ],
          (store) => copyRepositories(store, account.bucket, bucket, state.projects),
        );
      try {
        await switchHost(host, payload);
      } catch (error) {
        // A lost answer is not a failed switch: ask the host where it is.
        const now = await hostState(host).catch(() => null);
        if (now?.repositoryBase !== target)
          throw new Error(
            `${(error as Error).message} ${host.name} still uses the shared key pair. The new bucket and key pair are kept; re-running resumes.`,
          );
      }
    } finally {
      if (hold) await deps.exec(host, "systemctl start hatchkit-backups.timer");
    }
  }
  patchBackupHost(host.name, { bucket, tokenId: credentials.accessKeyId });
  const others = backupHosts()
    .filter((h) => !hostIsolated(h))
    .map((h) => h.name);
  return {
    ...plan,
    ...(copied ?? {}),
    applied: true,
    nextStep: state.installed
      ? `hatchkit backup run --host ${host.name}, then hatchkit backup status --host ${host.name}. ${
          others.length
            ? `Still on the shared key pair: ${others.join(", ")}.`
            : "No host uses the shared key pair now: hatchkit backup isolate --revoke-shared --dry-run"
        }`
      : `hatchkit backup install --host ${host.name}`,
  };
}

/** `backup isolate --revoke-shared`: delete the key pair every host once
 *  held. Refuses while any host could still be using it. */
export async function revokeSharedCredential(dryRun: boolean) {
  const provider = backupProvider();
  const account = r2AccountFromRepository(provider.repositoryBase);
  if (provider.sharedCredential === "revoked") return { alreadyRevoked: true, applied: false };
  const hosts = backupHosts();
  const pending = hosts.filter((h) => !hostIsolated(h)).map((h) => h.name);
  if (pending.length)
    throw new Error(
      `${pending.join(", ")} still use the shared key pair. Run hatchkit backup isolate --host <name> --dry-run for each first.`,
    );
  for (const host of hosts) {
    const state = await hostState(host);
    if (state.installed && state.repositoryBase !== hostRepositoryBase(provider, host))
      throw new Error(
        `${host.name} still backs up to ${state.repositoryBase}. Nothing was revoked.`,
      );
  }
  const shared = await backupCredentials();
  const admin = await deps.admin(account);
  const scope = await admin.tokenBuckets(shared.accessKeyId);
  const plan = {
    tokenId: shared.accessKeyId,
    reaches: scope,
    kept: `${account.bucket} and the recovery password in the OS keychain stay: the old snapshots remain readable with an operator credential.`,
    undo: "None. A deleted token cannot be restored; hosts already use their own.",
  };
  if (scope === null) {
    // Not an account token of this account: a user token, or gone already.
    const store = await deps.store(account, shared);
    let works = true;
    try {
      await store.list(account.bucket);
    } catch {
      works = false;
    } finally {
      store.close();
    }
    if (works)
      throw new Error(
        `The shared key pair ${shared.accessKeyId} still works but is not an account token hatchkit can delete. Delete it in the Cloudflare dashboard (R2 → Manage API tokens, or My Profile → API Tokens), then run this again.`,
      );
    if (!dryRun) patchBackupProvider({ sharedCredential: "revoked" });
    return { ...plan, alreadyDeleted: true, applied: !dryRun };
  }
  if (dryRun) return { ...plan, applied: false };
  await admin.deleteToken(shared.accessKeyId);
  patchBackupProvider({ sharedCredential: "revoked" });
  return { ...plan, applied: true };
}

const lockHolds = (rules: R2LockRule[]) =>
  rules.some(
    (rule) =>
      rule.enabled &&
      (!rule.prefix || rule.prefix === "generations/") &&
      (rule.condition.type === "Indefinite" ||
        (rule.condition.type === "Age" && Number(rule.condition.maxAgeSeconds) >= LOCK_DAYS * DAY)),
  );

/** `backup protect --setup`: the locked bucket, proven with a real write. */
async function setupProtectedBucket(
  account: R2Account & { bucket: string },
  bucket: string,
  dryRun: boolean,
) {
  const admin = await deps.admin(account);
  const exists = !!(await admin.bucket(bucket));
  const plan = {
    bucket,
    exists,
    lock: `objects under generations/ cannot be overwritten or deleted for ${LOCK_DAYS} days, by any credential`,
    expiry: `objects under generations/ are removed after ${EXPIRY_DAYS} days`,
    probe: `one small object under generations/lock-probe/ is written, then an overwrite and a delete must both be refused; it stays until the expiry`,
    undo: `Remove the lock rule in the Cloudflare dashboard (R2 → ${bucket} → Settings). Locked objects cannot be deleted before that.`,
  };
  if (dryRun) return { ...plan, applied: false };
  if (!exists) {
    const location = (await admin.bucket(account.bucket))?.location;
    await admin.createBucket(bucket, location?.toLowerCase());
    await deps.record({ kind: "r2Bucket", bucketName: bucket, accountId: account.accountId });
  }
  const lock: R2LockRule = {
    id: LOCK_RULE,
    enabled: true,
    prefix: "generations/",
    condition: { type: "Age", maxAgeSeconds: LOCK_DAYS * DAY },
  };
  await admin.putLockRules(bucket, [
    ...(await admin.lockRules(bucket)).filter((rule) => rule.id !== LOCK_RULE),
    lock,
  ]);
  if (!lockHolds(await admin.lockRules(bucket)))
    throw new Error(
      `Cloudflare did not store the lock rule on ${bucket}. Nothing else was changed.`,
    );
  const expiry: R2LifecycleRule = {
    id: EXPIRY_RULE,
    enabled: true,
    conditions: { prefix: "generations/" },
    deleteObjectsTransition: { condition: { type: "Age", maxAge: EXPIRY_DAYS * DAY } },
  };
  await admin.putLifecycleRules(bucket, [
    ...(await admin.lifecycleRules(bucket)).filter((rule) => rule.id !== EXPIRY_RULE),
    expiry,
  ]);
  if (!(await admin.lifecycleRules(bucket)).some((rule) => rule.id === EXPIRY_RULE && rule.enabled))
    throw new Error(`Cloudflare did not store the expiry rule on ${bucket}.`);
  // The rule is only worth what a writer with the copy's own rights meets.
  const probe = await withRunToken(
    admin,
    account,
    "hatchkit-backups-lock-probe",
    [{ bucket, access: "read-write" }],
    async (store) => {
      await usable(store, bucket);
      const key = `generations/lock-probe/${new Date(deps.now()).toISOString().replace(/[-:.]/g, "")}.json`;
      await store.putNew(bucket, key, JSON.stringify({ probe: true }));
      return {
        key,
        overwrite: await store.overwrite(bucket, key, "{}"),
        delete: await store.remove(bucket, key),
      };
    },
  );
  if (probe.overwrite !== 409 || probe.delete !== 409)
    throw new Error(
      `The lock rule on ${bucket} does not hold: overwriting ${probe.key} answered ${probe.overwrite} and deleting it ${probe.delete} (409 expected). ${bucket} is not recorded as the protected bucket.`,
    );
  patchBackupProvider({ protectedBucket: bucket });
  return {
    ...plan,
    exists: true,
    probe: `${probe.key}: overwrite and delete refused (409)`,
    applied: true,
  };
}

const STOP_HINTS: Record<string, string> = {
  "source-repository-busy": "A backup or restore holds a restic lock. Retry when it finished.",
  "unregistered-source-project":
    "The host's bucket holds a repository of a project that is not registered there. Name every repository to copy with --projects a,b,c.",
  "incomplete-source-project":
    "A registered project has no complete repository yet. Run a backup first.",
  "generation-byte-budget-exceeded":
    "The host's repositories are larger than the 2 GiB one copy may hold.",
  "stored-byte-budget-exceeded": "The protected bucket would exceed the 20 GiB it may hold.",
  "object-budget-exceeded":
    "The host's repositories hold more than the 4,000 objects one copy may hold.",
  "page-budget-exceeded": "The protected bucket holds more than 20,000 objects.",
  "copy-deadline-exceeded": "The copy did not finish within ten minutes.",
  "another-generation-is-running": "Another copy holds the lease. Retry in a few minutes.",
  "source-changed-during-copy": "A backup ran during the copy. Retry outside the backup schedule.",
};

/** `backup protect`: one more locked copy of each isolated host's repositories. */
export async function protectBackups(input: {
  host?: string;
  setup: boolean;
  dryRun: boolean;
  projects?: string[];
}) {
  const provider = backupProvider();
  const account = r2AccountFromRepository(provider.repositoryBase);
  const destination = provider.protectedBucket ?? `${account.bucket}-protected`;
  if (input.setup) return setupProtectedBucket(account, destination, input.dryRun);
  if (!provider.protectedBucket)
    throw new Error(
      "No protected bucket yet. Start with hatchkit backup protect --setup --dry-run.",
    );
  for (const project of input.projects ?? []) backupProjectName(project);
  const hosts = input.host ? [backupHost(input.host)] : backupHosts().filter(hostIsolated);
  const shared = hosts.filter((h) => !hostIsolated(h)).map((h) => h.name);
  if (shared.length || hosts.length === 0)
    throw new Error(
      `${shared.join(", ") || "Every host"} still uses the shared key pair, which could reach more than one bucket. Run hatchkit backup isolate --host <name> --dry-run first.`,
    );
  if (input.projects && hosts.length !== 1)
    throw new Error("--projects names the repositories of one host; pass --host <name> too.");
  const admin = await deps.admin(account);
  if (!lockHolds(await admin.lockRules(destination)))
    throw new Error(
      `${destination} has no lock rule that keeps generations/ for ${LOCK_DAYS} days. Nothing was copied. Run hatchkit backup protect --setup --dry-run.`,
    );
  const engine = (await import(templateUrl("generation.mjs"))) as {
    copyGeneration(
      store: CopyStore,
      policy: unknown,
      options: { id: string; now: () => number },
    ): Promise<{
      id: string;
      objects: number;
      bytes: number;
      completedAt: string;
      protectedUntil: string;
    }>;
  };
  const results: Record<string, unknown>[] = [];
  for (const host of hosts) {
    if (!hostIsolated(host)) continue;
    const projects = input.projects ?? (await hostState(host)).projects;
    const row = { host: host.name, source: host.bucket, destination, projects };
    if (projects.length === 0) {
      results.push({ ...row, skipped: "no registered project", applied: false });
      continue;
    }
    // The point of the second bucket: the host's key must not reach it.
    const scope = await admin.tokenBuckets(host.tokenId);
    if (scope?.length !== 1 || scope[0] !== host.bucket)
      throw new Error(
        `${host.name}'s token should reach ${host.bucket} only, but Cloudflare reports ${scope ? scope.join(", ") : "no such token"}. Nothing was copied.`,
      );
    if (input.dryRun) {
      const store = await deps.store(account, await backupHostCredentials(host));
      try {
        const rows = await listAll(store, host.bucket);
        const bytes = rows.reduce((sum, r) => sum + r.size, 0);
        results.push({
          ...row,
          objects: rows.length,
          bytes,
          withinLimits:
            rows.length <= ENGINE_LIMITS.maxObjects && bytes <= ENGINE_LIMITS.maxGenerationBytes,
          applied: false,
        });
      } finally {
        store.close();
      }
      continue;
    }
    const started = new Date(deps.now()).toISOString();
    const id = `${started.slice(0, 19).replace(/[-:]/g, "")}Z-${randomBytes(8).toString("hex")}`;
    const policy = {
      sourceBucket: host.bucket,
      destinationBucket: destination,
      projects,
      ...ENGINE_LIMITS,
    };
    const proof = await withRunToken(
      admin,
      account,
      `hatchkit-backups-protect-${host.name}`,
      [
        { bucket: host.bucket, access: "read" },
        { bucket: destination, access: "read-write" },
      ],
      async (store) => {
        await usable(store, destination);
        try {
          return await engine.copyGeneration(store, policy, { id, now: deps.now });
        } catch (error) {
          const code = (error as { code?: string }).code;
          if ((error as Error).name !== "RecoveryError" || !code) throw error;
          throw new Error(
            `The protected copy of ${host.name} stopped: ${code}. ${STOP_HINTS[code] ?? ""} Earlier copies are untouched.`.replace(
              / {2}/g,
              " ",
            ),
          );
        }
      },
    );
    patchBackupHost(host.name, {
      protectedGeneration: {
        id: proof.id,
        completedAt: proof.completedAt,
        protectedUntil: proof.protectedUntil,
      },
    });
    results.push({
      ...row,
      generation: proof.id,
      objects: proof.objects,
      bytes: proof.bytes,
      protectedUntil: proof.protectedUntil,
      applied: true,
    });
  }
  return {
    hosts: results,
    restore: `restic -r s3:${account.endpoint}/${destination}/generations/<id>/repository/<project> snapshots, with a read-only token for ${destination} and the host's recovery password.`,
  };
}

export interface IsolationFinding {
  host?: string;
  detail: string;
  fix: string;
}

/** Local config only: which hosts still share a credential, and whose
 *  protected copy is missing or old. For `backup status` and `doctor`. */
export function backupIsolationFindings(now = Date.now()): IsolationFinding[] {
  const provider = backupProvider();
  const hosts = backupHosts();
  const findings: IsolationFinding[] = [];
  for (const host of hosts) {
    if (!hostIsolated(host)) {
      findings.push({
        host: host.name,
        detail: `${host.name} holds the shared backup key pair: root on it reads and deletes every host's backups`,
        fix: `hatchkit backup isolate --host ${host.name} --dry-run`,
      });
      continue;
    }
    const last = host.protectedGeneration;
    const age = last
      ? (now - Date.parse(last.completedAt)) / (DAY * 1000)
      : Number.POSITIVE_INFINITY;
    if (age > PROTECT_MAX_AGE_DAYS)
      findings.push({
        host: host.name,
        detail: last
          ? `${host.name}'s newest locked copy is ${Math.floor(age)} days old; its own key can delete everything newer`
          : `${host.name} has no locked copy: its own key can delete all of its backup history`,
        fix: provider.protectedBucket
          ? `hatchkit backup protect --host ${host.name} --dry-run`
          : "hatchkit backup protect --setup --dry-run",
      });
  }
  if (hosts.every(hostIsolated) && provider.sharedCredential !== "revoked")
    findings.push({
      detail: "No host uses the shared backup key pair any more, but it still works",
      fix: "hatchkit backup isolate --revoke-shared --dry-run",
    });
  return findings;
}
