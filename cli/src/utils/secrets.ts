/*
 * Secrets store. Everything sensitive (tokens, passwords, access keys)
 * goes here. The Conf-backed JSON store in config.ts keeps only metadata
 * (URLs, cached server lists, `lastVerified` timestamps, status flags).
 *
 * Backends, picked by `HATCHKIT_SECRET_STORE`:
 *   · `os` (default) → the OS credential store (os-keyring.ts): macOS
 *     Keychain, Windows Credential Manager, Linux Secret Service.
 *   · `file` → a 0600 JSON file (file-secret-store.ts), for machines with
 *     no credential store: headless Linux, containers, WSL. It needs no
 *     terminal, but `HATCHKIT_KEYCHAIN_ACCESS=deny` refuses it as well.
 *
 * On top of either backend, `getSecret` first reads an environment
 * variable named after the account (`secretEnvName`): `coolify:token` →
 * `HATCHKIT_SECRET_COOLIFY_TOKEN`. That lets CI and one-off runs pass a
 * token without any store. The override is read-only: writes and deletes
 * still go to the backend.
 *
 * Naming:
 *   service = "hatchkit"
 *   account = stable slug, e.g. "coolify:token", "s3:hetzner:secret-key"
 */

import { assertSecretFileAccess, createKeychainQueue } from "./keychain-access.js";
import type { SecretBackend } from "./os-keyring.js";

export type SecretStoreKind = "os" | "file";

export function secretStoreKind(env: NodeJS.ProcessEnv = process.env): SecretStoreKind {
  const value = env.HATCHKIT_SECRET_STORE?.trim();
  if (!value || value === "os") return "os";
  if (value === "file") return "file";
  throw new Error(`HATCHKIT_SECRET_STORE must be os or file, got "${value}".`);
}

/** The environment variable that overrides one secret: the account,
 *  upper-cased, every run of other characters turned into `_`. */
export function secretEnvName(account: string): string {
  return `HATCHKIT_SECRET_${account
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")}`;
}

// Load the native module only after the access guard passes. The test
// runner redirects the os-keyring import to a fixture store, including in
// children. The file backend opens no OS dialog, so a run without a
// terminal may use it, but an explicit `deny` holds for it too.
const keychainQueue = createKeychainQueue();
async function withKeychain<T>(operation: (store: SecretBackend, os: boolean) => Promise<T>) {
  if (secretStoreKind() === "file") {
    assertSecretFileAccess();
    return operation((await import("./file-secret-store.js")).default, false);
  }
  return keychainQueue(async () => operation((await import("./os-keyring.js")).default, true));
}

// Values this process already read from, or wrote to, the OS store. macOS
// asks once per read of an item unless the person chose "Always Allow",
// and one command reads the same token from several places (doctor reads
// the Cloudflare operator token for DNS, R2 and Workers), so every repeat
// was another dialog. A missing item is not remembered: reading it opens
// no dialog, and a prompt may wait while the person stores it from another
// terminal. The queue runs one operation at a time, so two concurrent
// reads of one item make one backend read.
const osValues = new Map<string, string>();

// A service name is a namespace, not test isolation. Tests replace the
// backend entirely; normal runs use the OS keychain under "hatchkit".
const SERVICE = process.env.HATCHKIT_KEYTAR_SERVICE ?? "hatchkit";

/** Well-known secret keys used across the CLI. New secrets should add
 *  their key here so `clearAllSecrets` can reach them on reset. */
export const SECRET_KEYS = {
  /** The Coolify PROVISIONER token (root). Used only by hatchkit on
   *  this machine; never copied into a project — CI deploys through
   *  per-app webhook secrets instead (deploy/coolify-deploy-hook.ts). */
  coolifyToken: "coolify:token",
  /** One Coolify application's manual-webhook HMAC key: the only
   *  Coolify credential a project's CI holds, and it deploys that one
   *  application. Kept here so sync can tell whether Coolify still holds
   *  the value the repo was given. */
  coolifyDeployHook: (appUuid: string) => `coolify:deploy-webhook:${appUuid}`,
  hetznerToken: "hetzner:token",
  dnsInwxPassword: "dns:inwx:password",
  /** @deprecated Legacy Cloudflare DNS token (`hatchkit-dns`). Read only
   *  as a fallback when `cloudflare:operator` is empty; see
   *  `getCloudflareToken`. Never written by new code. */
  dnsCloudflareToken: "dns:cloudflare:token",
  /** Registrar password when DNS is on Cloudflare but the domain is
   *  registered at INWX. Used by the post-apply NS flip in deploy/terraform
   *  and by `hatchkit dns link-to-cloudflare`. */
  dnsInwxRegistrarPassword: "dns:inwx-registrar:password",
  /** Base32 TOTP shared secret for an INWX account with 2FA enabled.
   *  Optional — only set when the registrar account uses 2FA. The NS-flip
   *  paths compute a current code from it and run `account.unlock`. */
  dnsInwxRegistrarTotpSecret: "dns:inwx-registrar:totp-secret",
  /** @deprecated Account-wide S3 access/secret pair. Used by the
   *  legacy single-project flow where every hatchkit-managed app
   *  shared one credential against all buckets — bad blast radius
   *  on leak. New code path is `s3ProjectAccessKey/secret` below:
   *  per-project credentials minted by hatchkit at provision-time
   *  and scoped to that project's buckets only.
   *
   *  Kept defined so the migration step in handleProvisionS3 can
   *  detect + delete legacy entries. Don't WRITE these from new
   *  code; reads are tolerated until the migration ships. */
  s3AccessKey: (provider: string) => `s3:${provider}:access-key`,
  s3SecretKey: (provider: string) => `s3:${provider}:secret-key`,
  /** Per-project S3 access/secret pair, scoped to that project's
   *  buckets only. Created by hatchkit at provision-time via
   *  CloudflareApi.createR2ApiToken (which calls POST /user/tokens
   *  with bucket-scoped resources, derives access = token id +
   *  secret = sha256(token value)). The user never pastes these. */
  s3ProjectAccessKey: (provider: string, project: string) => `s3:${provider}:${project}:access-key`,
  s3ProjectSecretKey: (provider: string, project: string) => `s3:${provider}:${project}:secret-key`,
  /** API token id of the per-project R2 token. Stored alongside
   *  the access/secret pair so `hatchkit destroy <project>` can
   *  delete the token (DELETE /user/tokens/<id>) instead of
   *  leaving orphaned tokens in the user's CF account. */
  s3ProjectTokenId: (provider: string, project: string) => `s3:${provider}:${project}:token-id`,
  /** @deprecated Legacy R2 admin token (`hatchkit-r2`). Read only as a
   *  fallback when `cloudflare:operator` is empty; see
   *  `getCloudflareToken`. Never written by new code. */
  r2AdminToken: "s3:r2:admin-token",
  /** Backup-bucket S3 keys and the restic recovery password. Never handed to apps. */
  backupCredentials: "backups:r2:credentials",
  /** @deprecated Legacy Workers provisioner token
   *  (`hatchkit-workers-provisioner`). Read only as a fallback when
   *  `cloudflare:operator` is empty; see `getCloudflareToken`. */
  cloudflareProvisionerToken: "cloudflare:provisioner",
  /** hatchkit's ONE Cloudflare operator token (`hatchkit-cloudflare`):
   *  DNS, R2, Workers, Email Routing and token minting, on this machine
   *  only. Never copied into a project: Worker CI, project R2 keys and
   *  Terraform each get a token minted from it. Grants:
   *  `CLOUDFLARE_OPERATOR_GRANTS` in config.ts. */
  cloudflareOperatorToken: "cloudflare:operator",
  /** The read-only `hatchkit-audit` user token `hatchkit audit cloudflare`
   *  reads with. Never the operator token; see audit/cloudflare.ts. */
  cloudflareAuditToken: "cloudflare:audit",
  /** Signs what hatchkit writes to the audit Worker's bucket; the Worker
   *  holds the same key as a secret. See audit/signed-state.ts. */
  cloudflareAuditHmacKey: "cloudflare:audit-hmac",
  /** Lets this machine mark pooled-digest items done on the security monitor
   *  Worker (`hatchkit alerts resolve`); the Worker holds it as RESOLVER_KEY. */
  securityMonitorResolverKey: "security-monitor:resolver-key",
  /** One host's ping secret for the security monitor Worker, which holds
   *  the same value as a secret binding (`hatchkit alerts add-host`). */
  securityMonitorPingKey: (host: string) => `security-monitor:ping:${host}`,
  /** One report section's write key for the security monitor Worker
   *  (`hatchkit alerts add-report`); the job on the host holds the same value. */
  securityMonitorReportKey: (name: string) => `security-monitor:report:${name}`,
  /** The audit Worker's own SES key: ses:SendEmail from one address to
   *  Rico only. Not hatchkit's SES admin key (`ses:*` above). */
  cloudflareAuditSesAccessKeyId: "cloudflare:audit-ses:access-key-id",
  cloudflareAuditSesSecretAccessKey: "cloudflare:audit-ses:secret-access-key",
  /** @deprecated The ONE Cloudflare token older hatchkit pushed to every
   *  Worker repo as `CLOUDFLARE_API_TOKEN`. Never read for a push any
   *  more; kept so doctor can flag a copy of it and reset can clear it. */
  cloudflareWorkersToken: "cloudflare:workers:token",
  gpuApiKey: (platform: string) => `gpu:${platform}:api-key`,
  glitchtipToken: "glitchtip:auth-token",
  plausibleApiKey: "plausible:api-key",
  plausibleSiteDomain: (name: string) => `plausible:${name}:site-domain`,
  /** Listmonk API user token. The API user *name* lives in meta JSON
   *  alongside the URL; only the bearer token belongs in the keychain.
   *  Auth header format is `Authorization: token <api_user>:<token>`. */
  listmonkApiToken: "listmonk:api-token",
  /** Token of the Listmonk API user `hatchkit-admin` (role Super
   *  Admin), which creates each project's own role pair and API user.
   *  The operator creates that user by hand and stores the token here;
   *  hatchkit never writes it and never copies it into a project. */
  listmonkAdminApiToken: "listmonk:admin-api-token",
  /** Token of a project's own Listmonk API user. Listmonk shows it only
   *  in the create response, so it is kept here to rebuild the env on a
   *  re-run without replacing the user. */
  listmonkProjectApiToken: (project: string) => `listmonk:project:${project}:api-token`,
  /** AWS access key id + secret for the IAM user hatchkit uses to
   *  drive SES (CreateEmailIdentity + Send*) and derive SMTP relay
   *  credentials. Region lives in meta JSON. */
  sesAccessKeyId: "ses:access-key-id",
  sesSecretAccessKey: "ses:secret-access-key",
  /** Basic-auth user and password in the SNS subscription URL of
   *  Listmonk's SES webhook. Generated once; the reverse proxy in front
   *  of Listmonk holds a bcrypt hash of the password
   *  (`hatchkit ses webhook-auth`). */
  sesFeedbackWebhookUser: "ses:feedback-webhook:user",
  sesFeedbackWebhookPassword: "ses:feedback-webhook:password",
  googleSearchConsoleClientId: "google-search-console:client-id",
  googleSearchConsoleClientSecret: "google-search-console:client-secret",
  googleSearchConsoleRefreshToken: "google-search-console:refresh-token",
  /** @deprecated Single account-wide Stripe pair. Replaced by the
   *  master+per-project model below. Kept only so `clearAllSecrets`
   *  / migration code can detect & remove legacy entries.
   *
   *  Old behavior: every project written by hatchkit reused the same
   *  STRIPE_SECRET_KEY in `.env.production`. A leak in any one project
   *  exposed every project's Stripe account. Don't WRITE these. */
  stripeSecretKey: "stripe:secret-key",
  stripePublishableKey: "stripe:publishable-key",
  /** LEGACY master Stripe key per mode. Until 2026-11-08 setup asked for
   *  one and it created every project's webhook endpoint in its own
   *  account. Nothing writes these any more; a stored one is read only to
   *  find those older endpoints (rename-domain, destroy, inventory). */
  stripeMasterTestSecretKey: "stripe:master:test:secret-key",
  stripeMasterLiveSecretKey: "stripe:master:live:secret-key",
  /** Per-project Stripe credentials. Test/sandbox values land in
   *  `.env.development`; live values land in `.env.production` (encrypted
   *  by dotenvx). Stored here so re-runs (rename-domain, regenerate-pipeline,
   *  …) can rebuild the env files without re-prompting, and so
   *  `hatchkit destroy` can sweep webhook endpoints. */
  stripeProjectSecretKey: (project: string, mode: "test" | "live") =>
    `stripe:project:${project}:${mode}:secret-key`,
  stripeProjectPublishableKey: (project: string, mode: "test" | "live") =>
    `stripe:project:${project}:${mode}:publishable-key`,
  stripeProjectWebhookSecret: (project: string, mode: "test" | "live") =>
    `stripe:project:${project}:${mode}:webhook-secret`,
  /** Webhook endpoint id (`we_…`) — kept so destroy/rename-domain can
   *  delete or update the endpoint instead of leaving orphans on the
   *  Stripe account. */
  stripeProjectWebhookId: (project: string, mode: "test" | "live") =>
    `stripe:project:${project}:${mode}:webhook-id`,
  /** Stripe organization API key per mode — `hatchkit stripe sync` writes
   *  products, prices and the paid-unlock webhook into each project's own
   *  account with it (`Stripe-Context: acct_…`). Recommended: a restricted
   *  org key with Products, Prices and Webhook Endpoints write only. Never
   *  written into a project. */
  stripeOrgSecretKey: (mode: "test" | "live") => `stripe:org:${mode}:secret-key`,
  /** The paid-unlock webhook (`/api/unlock/webhook`) — separate from the
   *  starter's `/api/stripe/webhook` endpoint above. */
  stripeProjectUnlockWebhookSecret: (project: string, mode: "test" | "live") =>
    `stripe:project:${project}:${mode}:unlock-webhook-secret`,
  stripeProjectUnlockWebhookId: (project: string, mode: "test" | "live") =>
    `stripe:project:${project}:${mode}:unlock-webhook-id`,
  /** Per-scaffolded-project dotenvx private key for .env.production.
   *  Stored in the OS keychain so the CLI's on-disk state never holds
   *  decryption material for the starter's encrypted env. */
  dotenvxPrivateKey: (projectName: string) => `dotenvx:${projectName}:production-private-key`,
  /** GitHub PAT (fine-grained, scope `read:packages`) that hatchkit hands
   *  to Coolify so it can pull private GHCR images. Single shared key —
   *  one PAT per machine covers every adopted private repo on the same
   *  Coolify install. Leave unset for public-everything deploys (Path A
   *  flips visibility=public instead of using a token). */
  ghcrPullToken: "ghcr:pull-token",
} as const;

/**
 * Turn a raw credential-store failure into one that names the secret and
 * the likely cause for this platform.
 *
 * The native layer often reports a bare "An unknown error occurred." or
 * a platform error code, with no key name attached. Seen on
 * its own, halfway through a multi-provider command, that says nothing
 * about which credential failed or why. The usual why on macOS is not a
 * missing item but a refused read: the keychain item's access list
 * trusts the binary that created it, and a different `node` asking
 * non-interactively gets denied without a prompt.
 */
export function describeKeychainError(
  op: "read" | "write" | "delete",
  key: string,
  err: unknown,
  platform: NodeJS.Platform = process.platform,
): Error {
  const reason = err instanceof Error ? err.message : String(err);
  const lines = [`Keychain ${op} failed for secret "${key}" (service "${SERVICE}"): ${reason}`];
  const guardError =
    /OS keychain access is disabled|Keychain access stopped|HATCHKIT_KEYCHAIN_ACCESS|HATCHKIT_SECRET_STORE/.test(
      reason,
    );
  let fileStore = false;
  try {
    fileStore = secretStoreKind() === "file";
  } catch {
    // An invalid HATCHKIT_SECRET_STORE is already the reason.
  }
  const noStoreHint = [
    `  → Without a credential store, set ${secretEnvName(key)} for this run,`,
    "    or set HATCHKIT_SECRET_STORE=file to keep secrets in a 0600 file",
    "    next to the hatchkit config (plaintext on disk; see the docs).",
  ];
  if (!guardError && !fileStore && platform === "linux") {
    lines.push(
      "  → hatchkit stores secrets through the Secret Service D-Bus API (gnome-keyring,",
      "    KWallet, KeePassXC). A server, container or SSH session usually has none",
      "    running, or the keyring is locked.",
      "  → Check: is DBUS_SESSION_BUS_ADDRESS set, and is a keyring daemon running and unlocked?",
      ...noStoreHint,
    );
  }
  if (!guardError && !fileStore && platform === "win32") {
    lines.push(
      "  → hatchkit stores secrets in Windows Credential Manager (generic credentials).",
      "    Check them under Control Panel → Credential Manager → Windows Credentials.",
      ...noStoreHint,
    );
  }
  if (!guardError && !fileStore && platform === "darwin") {
    lines.push(
      "  → macOS denies non-interactive keychain reads when the `node` on PATH is ad-hoc",
      "    signed (e.g. Homebrew node) rather than the Node.js-team-signed build the",
      "    keychain items trust, or when the process is sandboxed.",
      '  → Check: codesign -dv "$(command -v node)" — "Signature=adhoc" is the Homebrew case.',
      "    Use a stable Node.js-team-signed build for intentional interactive credential access.",
      "  → Do not retry with the security CLI or change item access controls to make tests pass.",
    );
  }
  return new Error(lines.join("\n"), { cause: err });
}

export async function getSecret(key: string): Promise<string | null> {
  const fromEnv = process.env[secretEnvName(key)]?.trim();
  if (fromEnv) return fromEnv;
  try {
    return await withKeychain(async (store, os) => {
      if (!os) return store.getPassword(SERVICE, key);
      const known = osValues.get(key);
      if (known !== undefined) return known;
      const value = await store.getPassword(SERVICE, key);
      if (value) osValues.set(key, value);
      return value;
    });
  } catch (err) {
    throw describeKeychainError("read", key, err);
  }
}

export async function setSecret(key: string, value: string): Promise<void> {
  try {
    await withKeychain(async (store, os) => {
      // Forget first: a failed write leaves the item in an unknown state.
      osValues.delete(key);
      await store.setPassword(SERVICE, key, value);
      if (os && value) osValues.set(key, value);
    });
  } catch (err) {
    throw describeKeychainError("write", key, err);
  }
}

export async function deleteSecret(key: string): Promise<boolean> {
  try {
    return await withKeychain((store) => {
      osValues.delete(key);
      return store.deletePassword(SERVICE, key);
    });
  } catch (err) {
    throw describeKeychainError("delete", key, err);
  }
}

/** Wipe every secret belonging to this CLI from the keychain. */
/** What a Cloudflare token is read for. Each use falls back to the
 *  legacy slot that served it before `cloudflare:operator` existed. */
export type CloudflareTokenUse = "dns" | "r2" | "provisioner";

/** Slots read for each use, operator first. The provisioner keeps its
 *  old R2 fallback: the R2 admin token carries the same minting grant. */
export const CLOUDFLARE_TOKEN_SLOTS: Record<CloudflareTokenUse, readonly string[]> = {
  dns: [SECRET_KEYS.cloudflareOperatorToken, SECRET_KEYS.dnsCloudflareToken],
  r2: [SECRET_KEYS.cloudflareOperatorToken, SECRET_KEYS.r2AdminToken],
  provisioner: [
    SECRET_KEYS.cloudflareOperatorToken,
    SECRET_KEYS.cloudflareProvisionerToken,
    SECRET_KEYS.r2AdminToken,
  ],
};

/** The three slots `cloudflare:operator` replaces. */
export const LEGACY_CLOUDFLARE_TOKEN_SLOTS = [
  SECRET_KEYS.dnsCloudflareToken,
  SECRET_KEYS.cloudflareProvisionerToken,
  SECRET_KEYS.r2AdminToken,
] as const;

/** The Cloudflare token for `use` and the keychain slot that answered,
 *  or null when none of its slots is set. Reads only. */
export async function getCloudflareToken(
  use: CloudflareTokenUse,
): Promise<{ token: string; source: string } | null> {
  for (const slot of CLOUDFLARE_TOKEN_SLOTS[use]) {
    const token = await getSecret(slot);
    if (!token) continue;
    if (slot === SECRET_KEYS.cloudflareOperatorToken) {
      // The daily audit trusts the operator's audit-log entries only
      // inside a recorded run window.
      (await import("../audit/operator-uses.js")).recordOperatorUse(token);
    }
    return { token, source: slot };
  }
  return null;
}

/** `getCloudflareToken(use)`'s value alone. */
export async function getCloudflareTokenValue(use: CloudflareTokenUse): Promise<string | null> {
  return (await getCloudflareToken(use))?.token ?? null;
}

export async function clearAllSecrets(): Promise<void> {
  const entries = await withKeychain((store) => store.findCredentials(SERVICE));
  for (const entry of entries) await deleteSecret(entry.account);
}

/** Which hatchkit Stripe webhook: the starter's `/api/stripe/webhook` or
 *  the paid-unlock `/api/unlock/webhook` from `hatchkit stripe sync`. */
export type StripeWebhookEndpoint = "starter" | "unlock";

/** The keychain account that holds a Stripe webhook endpoint id, parsed.
 *  Lets rollback recognise the `keychain` ledger entries create/adopt
 *  wrote for the starter webhook before the `stripeWebhook` kind. */
export function parseStripeWebhookIdAccount(
  account: string,
): { project: string; mode: "test" | "live"; endpoint: StripeWebhookEndpoint } | null {
  const m = account.match(/^stripe:project:(.+):(test|live):(webhook-id|unlock-webhook-id)$/);
  if (!m) return null;
  return {
    project: m[1],
    mode: m[2] as "test" | "live",
    endpoint: m[3] === "unlock-webhook-id" ? "unlock" : "starter",
  };
}

/** Move every per-project secret from `oldName` to `newName` in the
 *  secret store. Used by `hatchkit rename-project --keys`.
 *
 *  Matches the project-name segment in every well-known per-project key
 *  shape — dotenvx, per-project S3 (across all providers),
 *  Plausible, Stripe-per-project (both `test`/`live` modes, all subkeys).
 *
 *  Strategy: enumerate live entries with the backend's `findCredentials`,
 *  match each account name against the known patterns, re-store under the
 *  new account name, then delete the old. Setting before deleting means a
 *  crash mid-migration leaves both copies — recoverable. Returns the list
 *  of migrated account names + tolerated failures. */
export interface SecretMigrationResult {
  moved: Array<{ from: string; to: string }>;
  unmoved: Array<{ account: string; reason: string }>;
}

export async function migrateProjectSecrets(
  oldName: string,
  newName: string,
): Promise<SecretMigrationResult> {
  if (oldName === newName) return { moved: [], unmoved: [] };

  const escaped = oldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Each pattern captures (prefix)(oldName)(suffix-or-end) so we can
  // rebuild the new account name by swapping the middle group.
  const patterns: RegExp[] = [
    new RegExp(`^(dotenvx:)(${escaped})(:.+)$`),
    new RegExp(`^(s3:[^:]+:)(${escaped})(:(?:access-key|secret-key|token-id))$`),
    new RegExp(`^(plausible:)(${escaped})(:site-domain)$`),
    new RegExp(
      `^(stripe:project:)(${escaped})(:(?:test|live):(?:secret-key|publishable-key|webhook-secret|webhook-id|unlock-webhook-secret|unlock-webhook-id))$`,
    ),
  ];

  const entries = await withKeychain((store) => store.findCredentials(SERVICE));
  const moved: SecretMigrationResult["moved"] = [];
  const unmoved: SecretMigrationResult["unmoved"] = [];

  for (const { account } of entries) {
    const pattern = patterns.find((p) => p.test(account));
    if (!pattern) continue;
    const newAccount = account.replace(pattern, (_full, prefix, _name, suffix) => {
      return `${prefix}${newName}${suffix}`;
    });
    if (newAccount === account) continue;
    try {
      const value = await getSecret(account);
      if (value === null) {
        unmoved.push({
          account,
          reason: "value disappeared between list and read",
        });
        continue;
      }
      // Refuse to clobber a pre-existing entry under the new name; safer
      // to leave both alone so the user can resolve manually.
      const collision = await getSecret(newAccount);
      if (collision !== null && collision !== value) {
        unmoved.push({
          account,
          reason: `target ${newAccount} already exists with a different value`,
        });
        continue;
      }
      await setSecret(newAccount, value);
      await deleteSecret(account);
      moved.push({ from: account, to: newAccount });
    } catch (err) {
      unmoved.push({ account, reason: (err as Error).message });
    }
  }

  return { moved, unmoved };
}
