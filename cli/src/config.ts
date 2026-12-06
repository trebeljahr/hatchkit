import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { confirm, input, password, Separator, select } from "@inquirer/prompts";
import chalk from "chalk";
import Conf, { type Options } from "conf";
import type { CloudflareAuditConfig } from "./audit/expected.js";
import { CloudflareApi } from "./utils/cloudflare-api.js";
import { verifyCoolify } from "./utils/coolify-api.js";
import { execOk } from "./utils/exec.js";
import {
  ghAuthToken,
  ghAvailable,
  ghTokenScopes,
  ghUserLogin,
  refreshGhScope,
} from "./utils/gh-token.js";
import { pickPort } from "./utils/ports.js";
import {
  clearAllSecrets,
  deleteSecret,
  getCloudflareToken,
  getCloudflareTokenValue,
  getSecret,
  LEGACY_CLOUDFLARE_TOKEN_SLOTS,
  SECRET_KEYS,
  setSecret,
} from "./utils/secrets.js";
import ora from "./utils/spinner.js";
import { runSteps, type Step } from "./utils/step-runner.js";
import { assertServiceUrl, validateRequired, validateServiceUrl } from "./utils/validate.js";

/** Sanity-check an S3 access/secret pair against shape rules. Returns
 *  a human-readable problem description, or null when the pair is fine.
 *
 *  Caught real failures:
 *    · access === secret  → user pasted the same value into both
 *      prompts (very common with R2 because both fields are hex).
 *    · R2 access key length != 32 → user pasted the secret into the
 *      access slot (R2 access keys are exactly 32 hex chars).
 *    · R2 secret length != 64 → user truncated paste / pasted token id.
 *
 *  Hetzner/AWS skip the per-provider length check because their access
 *  key shapes vary across IAM versions and we'd rather accept than
 *  false-positive — only the equality check applies there. */
export function validateS3KeyPair(
  provider: string,
  accessKey: string,
  secretKey: string,
): string | null {
  if (accessKey === secretKey) {
    return "Access Key ID and Secret Access Key are the same value. They should be different.";
  }
  if (provider === "r2") {
    if (!/^[0-9a-f]{32}$/i.test(accessKey)) {
      return `R2 Access Key ID should be 32 hex chars (got ${accessKey.length}). Did you paste the Secret Access Key into the wrong field?`;
    }
    if (!/^[0-9a-f]{64}$/i.test(secretKey)) {
      return `R2 Secret Access Key should be 64 hex chars (got ${secretKey.length}).`;
    }
  }
  return null;
}

/** Pretty-print "where to create this token" hint before a password prompt.
 *  Optional `notes` lines render below the permissions line at the same
 *  indent. */
function tokenHint(url: string, scope: string, ...notes: string[]): void {
  console.log(chalk.dim(`  → Create at: ${chalk.cyan(url)}`));
  console.log(chalk.dim(`    Permissions: ${scope}`));
  for (const note of notes) {
    console.log(chalk.dim(`    ${note}`));
  }
}

/** Sanitize pasted secret: strip bracketed-paste escapes + non-printable
 *  ASCII that some terminals inject on paste. Plain `.trim()` misses these.
 *
 *  Both regexes contain control-character literals on purpose: the first
 *  matches the ANSI bracketed-paste prefix (ESC `[2NN~`), the second strips
 *  anything outside printable-ASCII. Biome's rule is suppressed inline —
 *  there is no equivalent way to write either pattern. */
function sanitizePastedSecret(raw: string): string {
  return (
    raw
      // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC is the literal byte we need to strip
      .replace(/\u001b\[2\d\d~/g, "")
      .replace(/[^\x20-\x7e]/g, "")
      .trim()
  );
}

/** Prompt for a secret, show a masked preview (`abcd…wxyz, 50 chars`),
 *  and let the user re-enter if the paste looks wrong. Loops until the
 *  user confirms. Values are never echoed in full. */
export async function confirmPastedSecret(label: string): Promise<string> {
  for (;;) {
    const raw = await password({ message: `${label}:` });
    const value = sanitizePastedSecret(raw);
    if (!value) {
      console.log(chalk.yellow("  (empty — please paste again)"));
      continue;
    }
    const preview =
      value.length <= 8
        ? `${"*".repeat(value.length)} (${value.length} chars — looks short?)`
        : `${value.slice(0, 4)}…${value.slice(-4)} (${value.length} chars)`;
    const ok = await confirm({
      message: `Looks like: ${chalk.cyan(preview)} — use this?`,
      default: true,
    });
    if (ok) return value;
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ProviderStatus {
  status: "configured" | "unconfigured";
  lastVerified?: string;
}

// === Metadata types — these are what the Conf JSON holds (no secrets). ===

export interface CoolifyMeta extends ProviderStatus {
  url: string;
  serversCache?: Array<{ id: number; name: string; ip: string }>;
}

export interface HetznerMeta extends ProviderStatus {}

export interface DnsMeta extends ProviderStatus {
  /** DNS hosting is Cloudflare-only as of v2. The field is retained
   *  (instead of being dropped) so the on-disk schema stays stable for
   *  readers that inspect `providers.dns.provider`. Legacy values
   *  ("inwx" | "manual") are coerced to "cloudflare" on read in
   *  `ensureDns` / `getDnsConfig` (with a warning). */
  provider: "cloudflare";
  /** Optional Cloudflare account id — scopes API calls to one account
   *  when the token spans multiple. Required for Email Routing (the
   *  destinations API is account-scoped); auto-discovered from the
   *  first zone when missing. Non-sensitive; lives in metadata. */
  accountId?: string;
  /** INWX username for the *registrar* case: the DNS zone lives on
   *  Cloudflare, but the domain itself is still registered at INWX, so
   *  we need creds to flip the delegated NS after deploys. Non-sensitive. */
  registrarUsername?: string;
}

/** hatchkit's ONE Cloudflare operator token (`cloudflare:operator`). */
export interface CloudflareMeta extends ProviderStatus {
  /** The account every Cloudflare call targets. Non-sensitive. */
  accountId: string;
  /** When `hatchkit config add cloudflare` last passed every probe. */
  lastVerified?: string;
}

export interface CloudflareWorkersMeta extends ProviderStatus {
  /** Cloudflare account the Worker is published into. Required — the
   *  Workers API is account-scoped end to end, and the deploy workflow
   *  needs it as `CLOUDFLARE_ACCOUNT_ID`. Non-sensitive (it appears in
   *  every dashboard URL), so it lives in metadata, not the keychain. */
  accountId: string;
  /** The account's `*.workers.dev` subdomain, cached from
   *  `GET /accounts/<id>/workers/subdomain` at config time so
   *  `hatchkit cloudflare` can print the preview URL without a round
   *  trip. Absent until the account has claimed one. */
  workersSubdomain?: string;
}

export interface S3ProviderMeta extends ProviderStatus {
  location?: string;
  endpoint?: string;
  region?: string;
}

export interface BackupHostMeta {
  transport: "tailscale";
  target: string;
  serverUuid: string;
  /** Daily start of `hatchkit-backups.timer`, "HH:MM" UTC. Default 16:00. */
  schedule?: string;
  /** The host's own bucket and the id of the R2 token scoped to it
   *  (backups/isolation.ts). Both set: the host is off the shared
   *  credential. Neither: it still uses `repositoryBase` and the shared
   *  keychain credential. */
  bucket?: string;
  tokenId?: string;
  /** Newest complete copy of this host's repositories in the locked
   *  bucket, written by `hatchkit backup protect`. */
  protectedGeneration?: { id: string; completedAt: string; protectedUntil: string };
}

/** `repositoryBase` and the shared keychain credential serve hosts set up
 *  before per-host buckets; every other host has its own bucket and token.
 *  Each project's restic repository lives on exactly one host's policy. */
export interface BackupProviderMeta extends ProviderStatus {
  repositoryBase: string;
  /** Bucket with a lock rule that holds copies no host credential reaches. */
  protectedBucket?: string;
  /** Set once the shared key pair was deleted at Cloudflare. */
  sharedCredential?: "revoked";
  /** Backup hosts by name. */
  hosts: Record<string, BackupHostMeta>;
  /** Before multi-host support: the one host. Read as `hosts`, named
   *  after its Tailscale hostname; the next write stores `hosts`. */
  host?: BackupHostMeta;
  autoRegister: boolean;
}

export interface GpuProviderMeta extends ProviderStatus {
  tokenId?: string;
  endpointId?: string;
}

export interface GlitchtipMeta extends ProviderStatus {
  url: string;
  /** Cached org slug so the CLI doesn't re-prompt on every provision. */
  organizationSlug?: string;
  /** Default team slug inside that org (GlitchTip requires a team to
   *  own each project). */
  teamSlug?: string;
}

export interface PlausibleMeta extends ProviderStatus {
  /** Dashboard/API base URL. Cloud default is https://plausible.io. */
  url: string;
  /** Optional team id used when creating sites on multi-team accounts. */
  teamId?: string;
  /** IANA timezone sent for newly-created sites. */
  timezone?: string;
}

export interface ListmonkMeta extends ProviderStatus {
  /** Listmonk instance base URL — e.g. `https://newsletter.example.com`.
   *  Stored without a trailing slash. */
  url: string;
  /** API user *name* — created via the admin UI under Admin → Users.
   *  Not a secret on its own; the matching token is what goes in the
   *  keychain (`listmonk:api-token`). */
  apiUser: string;
  /** Neutral instance-wide default sender (`app.from_email`), e.g.
   *  `Newsletter <noreply@mail.example.com>`. Listmonk sends its own
   *  opt-in confirmations under it for every project, so it must not be
   *  any one project's sender. Set with `hatchkit config add listmonk
   *  --default-from`; `hatchkit add <project> listmonk-ses` writes it
   *  only into an unset setting. */
  defaultFromEmail?: string;
}

export interface SesMeta extends ProviderStatus {
  /** AWS region the SES verified identities live in. Picked at config
   *  time and reused across every project — moving regions means
   *  re-verifying every sending identity, so this is intentionally
   *  global, not per-project. */
  region: string;
}

export interface GoogleSearchConsoleMeta extends ProviderStatus {
  /** Scopes granted to the stored refresh token. Non-sensitive; useful
   *  in status/doctor output when a user authorized only one API. */
  scopes?: string[];
  /** `hatchkit-pkce` uses a Hatchkit-provided OAuth desktop client, with an
   *  env var override for maintainer/dev builds. `byo-client` is the
   *  user-owned Google Cloud OAuth client path. Both desktop loopback paths
   *  need the matching generated client secret at the token endpoint. */
  oauthMode?: "hatchkit-pkce" | "byo-client";
}

export interface StripeMeta extends ProviderStatus {
  /** Whether an organization key is stored per mode. */
  hasTestOrgKey?: boolean;
  hasLiveOrgKey?: boolean;
  /** Legacy (until 2026-11-08): master key per mode and the account it
   *  belonged to. Setup no longer writes these; status still shows them. */
  accountId?: string;
  hasTestMaster?: boolean;
  hasLiveMaster?: boolean;
}

export interface GhcrMeta extends ProviderStatus {
  /** GitHub login the PAT belongs to. Surfaced in `hatchkit config`
   *  status and used as the username for the docker-login on each
   *  Coolify host — GHCR's anonymous-looking `_json_key`-style
   *  placeholder isn't accepted by docker login. Captured at
   *  validation time (`gh api /user --jq .login` while we already have
   *  the token in hand) so adopt's Path B doesn't need a second
   *  round-trip. */
  username?: string;
  /** True when the user explicitly opted into the legacy paste flow
   *  (`hatchkit config add ghcr --manual`). The flag tells adopt's
   *  GHCR-on-Coolify path to print a manual `docker login` recipe per
   *  host instead of SSHing automatically — power users running a
   *  dedicated machine PAT typically want full control over where it
   *  lands. */
  manual?: boolean;
}

// === Full-config types — metadata + the associated secret. These are
//     what `ensureX` returns and what deploy code typically wants. ===

export interface CoolifyConfig extends CoolifyMeta {
  token: string;
}
export interface HetznerConfig extends HetznerMeta {
  token: string;
}
export interface DnsConfig extends DnsMeta {
  apiToken?: string;
  /** Keychain slot `apiToken` came from: `cloudflare:operator`, or the
   *  legacy `dns:cloudflare:token` before migration. */
  apiTokenSource?: string;
  /** Paired with `registrarUsername` — from the keychain. Present only
   *  when the user told us INWX is their registrar during onboarding. */
  registrarPassword?: string;
  /** Base32 TOTP shared secret from the keychain. Present only when the
   *  INWX registrar account has 2FA enabled and the user configured it.
   *  The NS-flip paths turn it into a current code for `account.unlock`. */
  registrarTotpSecret?: string;
}
export interface S3ProviderConfig extends S3ProviderMeta {
  accessKey: string;
  secretKey: string;
}
export interface GpuProviderConfig extends GpuProviderMeta {
  apiKey?: string;
  tokenSecret?: string;
}

export interface GlitchtipConfig extends GlitchtipMeta {
  token: string;
}
export interface PlausibleConfig extends PlausibleMeta {
  apiKey: string;
}
export interface ListmonkConfig extends ListmonkMeta {
  /** Bearer token paired with `apiUser` for the Listmonk Authorization
   *  header: `Authorization: token <apiUser>:<apiToken>`. */
  apiToken: string;
}
export interface SesConfig extends SesMeta {
  accessKeyId: string;
  secretAccessKey: string;
}
export interface GoogleSearchConsoleConfig extends GoogleSearchConsoleMeta {
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
}
export interface StripeConfig extends StripeMeta {
  /** Organization key per mode: writes into each project's account via
   *  Stripe-Context. Never written into a project. */
  testOrgKey?: string;
  liveOrgKey?: string;
  /** Legacy master key per mode (asked for until 2026-11-08). Read only
   *  to find webhook endpoints it created in its own account. */
  testSecretKey?: string;
  liveSecretKey?: string;
}
export interface GhcrConfig extends GhcrMeta {
  /** PAT with `read:packages` (and optionally `write:packages` for the
   *  Path-A visibility flip path). Stored in the OS keychain. */
  pullToken: string;
}

export interface MlServiceEntry {
  platform: string;
  endpoint: string;
  deployedAt: string;
  gpu: string;
  model: string;
}

export interface CliConfig {
  version: number;
  providers: {
    github: ProviderStatus;
    coolify?: CoolifyMeta;
    hetzner?: HetznerMeta;
    dns?: DnsMeta;
    cloudflare?: CloudflareMeta;
    cloudflareWorkers?: CloudflareWorkersMeta;
    s3: Record<string, S3ProviderMeta>;
    backups?: BackupProviderMeta;
    gpu: Record<string, GpuProviderMeta>;
    glitchtip?: GlitchtipMeta;
    // Configs written before OpenPanel support was removed may still
    // carry a `providers.openpanel` block. Conf has no schema, so it
    // loads untouched and nothing reads it; `config reset` clears it.
    plausible?: PlausibleMeta;
    listmonk?: ListmonkMeta;
    ses?: SesMeta;
    googleSearchConsole?: GoogleSearchConsoleMeta;
    stripe?: StripeMeta;
    ghcr?: GhcrMeta;
  };
  mlServices: Record<string, MlServiceEntry>;
  /** Providers the user stopped on purpose, keyed by
   *  {@link PAUSABLE_PROVIDERS} id. `hatchkit doctor` reports them as
   *  skipped instead of failing on their unreachable API. */
  pausedProviders?: Record<string, ProviderPause>;
  /** Per-Worker deploy tokens hatchkit minted, keyed by Worker name. Ids
   *  only; see `CloudflareDeployTokenRecord`. */
  cloudflareDeployTokens?: Record<string, CloudflareDeployTokenRecord>;
  /** `hatchkit audit cloudflare`: the repo running the daily check and
   *  what Rico accepted on the account. See `audit/expected.ts`. */
  cloudflareAudit?: CloudflareAuditConfig;
  /** Ports that are already assigned to scaffolded projects so the
   *  picker avoids collisions across `hatchkit create` invocations. */
  usedPorts: number[];
  /** User-level defaults reused across projects. Captured once during
   *  `hatchkit setup` (or lazy-prompted on first use) so per-project
   *  flows don't keep asking for the same value. */
  defaults?: {
    /** Default destination for email forwarding rules (Cloudflare Email
     *  Routing). Used as the `--default-to` for `hatchkit email setup`
     *  unless the user overrides on the prompt. */
    forwardingEmail?: string;
    /** Default *root* domain for new projects (e.g. `example.com`).
     *  `hatchkit create` suggests `<project>.<defaultDomain>` as the
     *  full project domain. Also feeds the suggested URLs for
     *  self-hosted services (GlitchTip / Plausible). */
    rootDomain?: string;
    /** Personal email local-part used as an opt-in alias preset when
     *  configuring Cloudflare Email Routing (e.g. "alice" yields
     *  `alice@<domain>`). Captured once during setup so the picker
     *  has a sensible default for every new project. */
    personalEmailLocalPart?: string;
  };
}

// ---------------------------------------------------------------------------
// Config store
// ---------------------------------------------------------------------------

// Tests set HATCHKIT_CONF_DIR to a temp path so they don't pollute
// the real user config. In normal CLI runs this is unset and Conf
// falls back to its default OS-specific location.
//
// If the JSON store is corrupt on disk (malformed, truncated, bogus
// schema), Conf throws from the constructor. Catch that here and
// reset rather than bricking the CLI for every subsequent command —
// a fresh config is recoverable (re-run `init`), a crash at import
// time is not.
// conf 16 types `defaults` with a dot-path index of every key; a value typed
// as the whole config has none of those index signatures, so it is cast to
// the option's own type. The object itself is still checked as a CliConfig.
type StoreDefaults = NonNullable<Options<CliConfig>["defaults"]>;

const STORE_DEFAULTS_CONFIG: CliConfig = {
  version: 1,
  providers: {
    github: { status: "unconfigured" },
    s3: {},
    gpu: {},
  },
  mlServices: {},
  usedPorts: [],
};
const STORE_DEFAULTS = STORE_DEFAULTS_CONFIG as StoreDefaults;

function createStore(): Conf<CliConfig> {
  try {
    return new Conf<CliConfig>({
      projectName: "hatchkit",
      cwd: process.env.HATCHKIT_CONF_DIR,
      clearInvalidConfig: true,
      defaults: STORE_DEFAULTS,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      chalk.yellow(
        `  [config] existing CLI config was unreadable (${msg}). Falling back to defaults; re-run \`hatchkit init\` to restore providers.`,
      ),
    );
    // Last resort: an in-memory-only store so commands that don't
    // touch persistent state still work in this session.
    return new Conf<CliConfig>({
      projectName: "hatchkit",
      cwd: process.env.HATCHKIT_CONF_DIR,
      defaults: STORE_DEFAULTS,
      // `fileExtension: "json"` + a throwaway fallback file name so
      // Conf writes next to (not over) the broken original.
      fileExtension: "json",
      configName: `config.recovered-${Date.now()}`,
    });
  }
}

const store = createStore();

/** Exposed for internal modules that need raw access (e.g. the `doctor`
 *  command). External consumers should prefer the typed `getXConfig()`
 *  helpers. */
export function getStore() {
  return store;
}

export function getConfig(): CliConfig {
  return store.store;
}

export function getConfigPath(): string {
  return store.path;
}

// ---------------------------------------------------------------------------
// Paused providers — a self-hosted service stopped on purpose (GlitchTip
// switched off to save memory, say) answers 503 to every doctor run.
// Marking it paused turns that row into a skip with the reason and date,
// so doctor's failures stay real faults. The credentials stay stored.
// ---------------------------------------------------------------------------

export interface ProviderPause {
  reason: string;
  /** YYYY-MM-DD the provider was stopped. */
  since: string;
}

/** Providers doctor can skip, by the id `hatchkit config pause` takes,
 *  with the doctor row name each one covers. */
export const PAUSABLE_PROVIDERS = {
  coolify: "Coolify",
  hetzner: "Hetzner Cloud",
  dns: "DNS (Cloudflare)",
  "cloudflare-workers": "Cloudflare Workers provisioner",
  glitchtip: "GlitchTip",
  plausible: "Plausible",
  listmonk: "Listmonk",
  "search-console": "Google Search Console",
  stripe: "Stripe",
  ses: "SES bounce feedback",
} as const;

export type PausableProvider = keyof typeof PAUSABLE_PROVIDERS;

export function isPausableProvider(id: string): id is PausableProvider {
  return Object.hasOwn(PAUSABLE_PROVIDERS, id);
}

export function getProviderPauses(): Partial<Record<PausableProvider, ProviderPause>> {
  return { ...(store.get("pausedProviders") ?? {}) };
}

export function getProviderPause(id: PausableProvider): ProviderPause | undefined {
  return store.get("pausedProviders")?.[id];
}

export function setProviderPause(id: PausableProvider, pause: ProviderPause): void {
  store.set("pausedProviders", { ...(store.get("pausedProviders") ?? {}), [id]: pause });
}

/** Returns false when the provider was not paused. */
export function clearProviderPause(id: PausableProvider): boolean {
  const all = { ...(store.get("pausedProviders") ?? {}) };
  if (!all[id]) return false;
  delete all[id];
  store.set("pausedProviders", all);
  return true;
}

/** Reset all CLI config. Clears providers and ML registry, plus every
 *  secret this CLI has stored in the OS keychain. */
export async function resetConfig(): Promise<void> {
  await clearAllSecrets();
  store.clear();
}

// ---------------------------------------------------------------------------
// Migration — move legacy plaintext secrets from Conf JSON to the secret store the
// first time they're seen. Runs lazily inside the relevant ensure/get
// call so we don't open the secret store on every CLI invocation.
// ---------------------------------------------------------------------------

async function migrateSecret(keyInStore: string, secretKey: string): Promise<void> {
  // Conf's typed API restricts keys to `keyof CliConfig`. Migration
  // reaches into arbitrary nested paths ("providers.coolify.token",
  // etc.) that Conf supports at runtime but not in the type. Cast
  // once to a permissive shape for just these two operations so the
  // rest of the file keeps the typed API.
  const rawStore = store as unknown as {
    get(key: string): string | undefined;
    delete(key: string): void;
  };
  const raw = rawStore.get(keyInStore);
  if (!raw) return;
  await setSecret(secretKey, raw);
  rawStore.delete(keyInStore);
}

// ---------------------------------------------------------------------------
// Provider: GitHub
// ---------------------------------------------------------------------------

export async function ensureGitHub(): Promise<void> {
  const isAuthed = await execOk("gh", ["auth", "status"]);
  if (isAuthed) {
    store.set("providers.github", {
      status: "configured",
      lastVerified: new Date().toISOString(),
    } satisfies ProviderStatus);
    console.log(chalk.green("  ✓ GitHub: Authenticated via gh CLI"));
    return;
  }

  console.log(chalk.yellow("  GitHub: Not authenticated. Running gh auth login..."));
  const { execStream } = await import("./utils/exec.js");
  const exitCode = await execStream("gh", ["auth", "login"]);
  if (exitCode !== 0) {
    throw new Error("GitHub authentication failed. Install gh CLI and try again.");
  }
  store.set("providers.github", {
    status: "configured",
    lastVerified: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Provider: Coolify
// ---------------------------------------------------------------------------

/** A stored URL the `ensure*` setup may keep. An `http://` URL from an
 *  older version sends the token in clear text: say so and ask again. */
function storedUrlUsable(service: string, url: string): boolean {
  const result = validateServiceUrl(url);
  if (result === true) return true;
  console.log(chalk.yellow(`  The stored ${service} URL is not usable: ${result}`));
  return false;
}

export async function ensureCoolify(): Promise<CoolifyConfig> {
  await migrateSecret("providers.coolify.token", SECRET_KEYS.coolifyToken);
  const existing = store.get("providers.coolify") as CoolifyMeta | undefined;
  const existingToken = await getSecret(SECRET_KEYS.coolifyToken);

  if (
    existing?.status === "configured" &&
    existingToken &&
    storedUrlUsable("Coolify", existing.url)
  ) {
    // Skip verification if checked within last 24 hours
    const lastVerified = existing.lastVerified ? new Date(existing.lastVerified).getTime() : 0;
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
    if (lastVerified > oneDayAgo) {
      return { ...existing, token: existingToken };
    }
    // Verify connection is still valid
    try {
      await verifyCoolify(existing.url, existingToken);
      store.set("providers.coolify.lastVerified", new Date().toISOString());
      return { ...existing, token: existingToken };
    } catch {
      console.log(chalk.yellow("  Coolify token expired or invalid. Let's reconfigure."));
    }
  }

  const coolifySteps: Step<{ url: string; token: string }>[] = [
    {
      name: "Dashboard URL",
      run: async (s) => ({
        ...s,
        url: (
          await input({
            message: "Coolify dashboard URL:",
            default: s.url || existing?.url,
            validate: (v) => validateServiceUrl(v.trim()),
          })
        ).trim(),
      }),
    },
    {
      name: "API token",
      run: async (s) => {
        // The provisioner: it creates apps, envs and databases, so it has
        // to be root. It never leaves the keychain — each project's CI
        // gets per-app deploy webhook secrets instead
        // (deploy/coolify-deploy-hook.ts).
        tokenHint(
          `${s.url.replace(/\/$/, "")}/security/api-tokens`,
          "root (full access)",
          "Stays in your keychain. Projects never receive it: CI deploys through per-app webhook secrets.",
        );
        for (;;) {
          const candidate = await confirmPastedSecret("Coolify API token");
          const spinner = ora("Testing Coolify connection...").start();
          try {
            const version = await verifyCoolify(s.url, candidate);
            spinner.succeed(`Connected to Coolify v${version}`);
            return { ...s, token: candidate };
          } catch (error) {
            spinner.fail("Could not connect to Coolify");
            console.log(chalk.dim(`  ${error instanceof Error ? error.message : String(error)}`));
            const retry = await confirm({ message: "Try a different token?", default: true });
            if (!retry) throw error;
          }
        }
      },
    },
  ];

  const { url, token } = await runSteps(coolifySteps, { url: "", token: "" });

  const { CoolifyApi } = await import("./utils/coolify-api.js");
  const api = new CoolifyApi({ url, token });
  const servers = await api.listServers();

  const meta: CoolifyMeta = {
    status: "configured",
    url,
    serversCache: servers,
    lastVerified: new Date().toISOString(),
  };
  store.set("providers.coolify", meta);
  await setSecret(SECRET_KEYS.coolifyToken, token);
  console.log(chalk.green(`  ✓ Coolify: ${servers.length} server(s) found`));
  return { ...meta, token };
}

/** Read Coolify config (meta + token) from storage. Returns null if not
 *  configured or if the secret has been removed out-of-band. */
export async function getCoolifyConfig(): Promise<CoolifyConfig | null> {
  await migrateSecret("providers.coolify.token", SECRET_KEYS.coolifyToken);
  const meta = store.get("providers.coolify") as CoolifyMeta | undefined;
  if (!meta || meta.status !== "configured") return null;
  const token = await getSecret(SECRET_KEYS.coolifyToken);
  if (!token) return null;
  assertServiceUrl("Coolify", meta.url);
  return { ...meta, token };
}

// ---------------------------------------------------------------------------
// Provider: Hetzner
// ---------------------------------------------------------------------------

export async function ensureHetzner(): Promise<HetznerConfig> {
  await migrateSecret("providers.hetzner.token", SECRET_KEYS.hetznerToken);
  const existing = store.get("providers.hetzner") as HetznerMeta | undefined;
  const existingToken = await getSecret(SECRET_KEYS.hetznerToken);

  if (existing?.status === "configured" && existingToken) {
    return { ...existing, token: existingToken };
  }

  tokenHint(
    "https://console.hetzner.cloud/projects → Security → API Tokens",
    "Read & Write (needed to create servers)",
  );
  const token = await confirmPastedSecret("Hetzner Cloud API token");

  const spinner = ora("Testing Hetzner connection...").start();
  try {
    const res = await fetch("https://api.hetzner.cloud/v1/servers", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    spinner.succeed("Hetzner Cloud connected");
  } catch (error) {
    spinner.fail("Could not connect to Hetzner Cloud");
    throw error;
  }

  const meta: HetznerMeta = {
    status: "configured",
    lastVerified: new Date().toISOString(),
  };
  store.set("providers.hetzner", meta);
  await setSecret(SECRET_KEYS.hetznerToken, token);
  return { ...meta, token };
}

export async function getHetznerToken(): Promise<string | null> {
  await migrateSecret("providers.hetzner.token", SECRET_KEYS.hetznerToken);
  return getSecret(SECRET_KEYS.hetznerToken);
}

export async function getHetznerConfig(): Promise<HetznerConfig | null> {
  const meta = store.get("providers.hetzner") as HetznerMeta | undefined;
  if (!meta || meta.status !== "configured") return null;
  const token = await getHetznerToken();
  if (!token) return null;
  return { ...meta, token };
}

// ---------------------------------------------------------------------------
// Provider: DNS
// ---------------------------------------------------------------------------

/** Handle a pre-v2 stored DNS provider ("inwx" | "manual"). v2 dropped
 *  both modes — DNS must be on Cloudflare — but a parallel code path
 *  (e.g. legacy Cloudflare Email Routing setup) may have already stored
 *  a valid CF token alongside the legacy provider entry. Cloudflare never
 *  re-exposes token values, so a blind wipe is unrecoverable for those
 *  users.
 *
 *  Behavior:
 *    · Reads any stored CF token before touching the keychain.
 *    · Always clears the INWX-specific secret + the legacy `provider`
 *      meta. The CF token is preserved (or dropped only on failed verify).
 *    · If a CF token exists and verifies, writes a fresh
 *      `provider: "cloudflare"` meta and returns the config — no prompt.
 *    · If verify fails (or no token was stored), returns null so the
 *      caller falls through to the interactive prompt path.
 *
 *  Verify hook is parameterized so tests don't have to stub global fetch
 *  to exercise the success/failure branches. */
async function migrateLegacyDnsProvider(
  legacyProvider: string,
  verify: (token: string) => Promise<boolean> = async (token) => {
    try {
      await new CloudflareApi({ token }).verifyToken();
      return true;
    } catch {
      return false;
    }
  },
): Promise<DnsConfig | null> {
  console.log(
    chalk.yellow(
      `  ! Legacy DNS provider "${legacyProvider}" detected — hatchkit now manages DNS via Cloudflare only.`,
    ),
  );

  const preserved = await getCloudflareToken("dns");
  const preservedCfToken = preserved?.token;

  // Wipe only the legacy-provider-specific secret + the stale meta.
  // The CF token (if any) is left intact in the keychain.
  await wipeProvider("providers.dns", [SECRET_KEYS.dnsInwxPassword]);

  if (!preserved || !preservedCfToken) {
    console.log(chalk.dim("    Re-prompting for Cloudflare API token below."));
    return null;
  }

  const verified = await verify(preservedCfToken);
  if (!verified) {
    // Stored token is dead. Drop a dead legacy DNS token and fall through
    // to the prompt path; the operator token is only replaced by
    // `hatchkit config add cloudflare`.
    if (preserved.source === SECRET_KEYS.dnsCloudflareToken) {
      await deleteSecret(SECRET_KEYS.dnsCloudflareToken);
    }
    console.log(
      chalk.dim("    · Stored Cloudflare token failed verification — re-prompting below."),
    );
    return null;
  }

  const meta: DnsMeta = { status: "configured", provider: "cloudflare" };
  store.set("providers.dns", meta);
  const registrarPassword = await getSecret(SECRET_KEYS.dnsInwxRegistrarPassword);
  const registrarTotpSecret = await getSecret(SECRET_KEYS.dnsInwxRegistrarTotpSecret);
  console.log(chalk.dim("    · Existing Cloudflare token preserved (verified)."));
  return {
    ...meta,
    apiToken: preservedCfToken,
    apiTokenSource: preserved.source,
    registrarPassword: registrarPassword ?? undefined,
    registrarTotpSecret: registrarTotpSecret ?? undefined,
  };
}

export async function ensureDns(): Promise<DnsConfig> {
  await migrateSecret("providers.dns.apiToken", SECRET_KEYS.dnsCloudflareToken);
  const existingRaw = store.get("providers.dns") as (DnsMeta & { provider?: string }) | undefined;
  // Coerce legacy non-cloudflare configs. v2 of hatchkit dropped INWX-DNS
  // and manual-DNS modes — the user owns the cloudflare-only invariant
  // (DNS is always managed in Cloudflare). Legacy stored metadata is
  // forced through a re-prompt rather than silently re-mapped.
  const legacyProvider =
    existingRaw?.provider && existingRaw.provider !== "cloudflare"
      ? (existingRaw.provider as string)
      : null;
  if (legacyProvider) {
    const preserved = await migrateLegacyDnsProvider(legacyProvider);
    if (preserved) return preserved;
  }
  const existing = legacyProvider ? undefined : (existingRaw as DnsMeta | undefined);
  if (existing?.status === "configured") {
    const cfToken = await getCloudflareToken("dns");
    const registrarPassword = await getSecret(SECRET_KEYS.dnsInwxRegistrarPassword);
    const registrarTotpSecret = await getSecret(SECRET_KEYS.dnsInwxRegistrarTotpSecret);
    return {
      ...existing,
      provider: "cloudflare",
      apiToken: cfToken?.token,
      apiTokenSource: cfToken?.source,
      registrarPassword: registrarPassword ?? undefined,
      registrarTotpSecret: registrarTotpSecret ?? undefined,
    };
  }

  console.log(
    chalk.dim(
      "  DNS is managed in Cloudflare (the only supported provider). The domain itself can still be registered at INWX — hatchkit will flip its delegated NS automatically.",
    ),
  );

  // The Cloudflare side is the operator token; DNS only adds the INWX
  // registrar bits on top.
  const cf = await ensureCloudflare();

  interface DnsSetupState {
    wireInwx: boolean;
    registrarUsername: string;
    registrarPassword: string;
    registrarTotpSecret: string;
  }

  const dnsSteps: Step<DnsSetupState>[] = [
    {
      name: "INWX registrar",
      run: async (s) => ({
        ...s,
        wireInwx: await confirm({
          message:
            "Is INWX your domain registrar? (if yes, hatchkit will auto-point NS at Cloudflare on deploy)",
          default: false,
        }),
      }),
    },
    {
      name: "INWX username",
      skip: (s) => !s.wireInwx,
      run: async (s) => ({
        ...s,
        registrarUsername: await input({
          message: "INWX username (registrar):",
          validate: validateRequired,
        }),
      }),
    },
    {
      name: "INWX password",
      skip: (s) => !s.wireInwx,
      run: async (s) => ({
        ...s,
        registrarPassword: await confirmPastedSecret("INWX password (registrar)"),
      }),
    },
    {
      name: "INWX 2FA TOTP secret",
      skip: (s) => !s.wireInwx,
      run: async (s) => ({
        ...s,
        // Optional: only accounts with 2FA enabled need it. Blank = no 2FA.
        // Store the base32 shared secret (from INWX → Settings → 2FA setup,
        // the "manual entry" key), NOT a 6-digit code — codes expire.
        registrarTotpSecret: (
          await input({
            message: "INWX 2FA TOTP secret (optional — base32 key, blank if no 2FA):",
            default: "",
          })
        ).trim(),
      }),
    },
  ];

  const dns = await runSteps(dnsSteps, {
    wireInwx: false,
    registrarUsername: "",
    registrarPassword: "",
    registrarTotpSecret: "",
  });

  const meta: DnsMeta = {
    status: "configured",
    provider: "cloudflare",
    accountId: cf.accountId,
    registrarUsername: dns.wireInwx ? dns.registrarUsername : undefined,
  };
  store.set("providers.dns", meta);
  if (dns.wireInwx && dns.registrarPassword) {
    await setSecret(SECRET_KEYS.dnsInwxRegistrarPassword, dns.registrarPassword);
  }
  if (dns.wireInwx && dns.registrarTotpSecret) {
    await setSecret(SECRET_KEYS.dnsInwxRegistrarTotpSecret, dns.registrarTotpSecret);
  }
  console.log(chalk.green("  ✓ Cloudflare DNS configured"));
  if (dns.wireInwx) {
    console.log(chalk.green("  ✓ INWX registrar wired for auto-NS updates"));
    if (dns.registrarTotpSecret) {
      console.log(chalk.green("  ✓ INWX 2FA TOTP secret stored (account.unlock on NS flips)"));
    }
  }
  return {
    ...meta,
    apiToken: cf.token,
    apiTokenSource: cf.source,
    registrarPassword: dns.wireInwx ? dns.registrarPassword : undefined,
    registrarTotpSecret:
      dns.wireInwx && dns.registrarTotpSecret ? dns.registrarTotpSecret : undefined,
  };
}

// ---------------------------------------------------------------------------
// User defaults (forwarding email, etc.)
// ---------------------------------------------------------------------------

/** Read the default forwarding email saved during `hatchkit setup`. Null
 *  when the user hasn't set one yet — callers should lazy-prompt via
 *  {@link ensureDefaultForwardingEmail}. */
export function getDefaultForwardingEmail(): string | null {
  const defaults = store.get("defaults") as CliConfig["defaults"] | undefined;
  return defaults?.forwardingEmail ?? null;
}

/** Persist the default forwarding email. */
export function setDefaultForwardingEmail(email: string): void {
  const defaults = (store.get("defaults") ?? {}) as NonNullable<CliConfig["defaults"]>;
  store.set("defaults", { ...defaults, forwardingEmail: email });
}

/** Lazy-prompt for the default forwarding email when it's missing. Used
 *  by `hatchkit email setup` and the create/adopt email-setup hook so
 *  the user only types their address once across every project. */
export async function ensureDefaultForwardingEmail(): Promise<string> {
  const existing = getDefaultForwardingEmail();
  if (existing) return existing;
  console.log(chalk.dim("\n  Email forwarding needs a default destination (your real inbox)."));
  console.log(
    chalk.dim("  Saved globally — every project's forwarding rules will use it by default."),
  );
  const answer = await input({
    message: "Default forwarding email:",
    validate: (raw) => {
      const v = raw.trim();
      if (!v) return "Required.";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return "Looks malformed.";
      return true;
    },
  });
  setDefaultForwardingEmail(answer.trim());
  console.log(chalk.green(`  ✓ Saved default forwarding email: ${answer.trim()}`));
  return answer.trim();
}

/** Read the default root domain saved during `hatchkit setup`. Null when
 *  the user hasn't set one — callers should fall back to a placeholder
 *  (e.g. `example.com`) or lazy-prompt via {@link ensureDefaultRootDomain}. */
export function getDefaultRootDomain(): string | null {
  const defaults = store.get("defaults") as CliConfig["defaults"] | undefined;
  return defaults?.rootDomain ?? null;
}

/** Persist the default root domain. */
export function setDefaultRootDomain(domain: string): void {
  const defaults = (store.get("defaults") ?? {}) as NonNullable<CliConfig["defaults"]>;
  store.set("defaults", { ...defaults, rootDomain: domain });
}

/** Lazy-prompt for the default root domain when it's missing. Called from
 *  `hatchkit create` so first-time users get walked through it. The
 *  validator matches `validateDomain` minus the subdomain requirement —
 *  the root domain itself can be just `example.com`. */
export async function ensureDefaultRootDomain(): Promise<string> {
  const existing = getDefaultRootDomain();
  if (existing) return existing;
  console.log(
    chalk.dim(
      "\n  Hatchkit needs a default root domain to suggest project URLs (e.g. `example.com`).",
    ),
  );
  console.log(
    chalk.dim(
      "  Saved globally — every new project's domain will default to `<project>.<root-domain>`.",
    ),
  );
  const answer = await input({
    message: "Default root domain:",
    validate: (raw) => {
      const v = raw.trim().toLowerCase();
      if (!v) return "Required.";
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(v)) {
        return "Looks malformed (use lowercase letters, numbers, hyphens, dots).";
      }
      return true;
    },
  });
  const cleaned = answer.trim().toLowerCase();
  setDefaultRootDomain(cleaned);
  console.log(chalk.green(`  ✓ Saved default root domain: ${cleaned}`));
  return cleaned;
}

/** Read the user's personal email local-part. Null when not set. Used by
 *  `email` provisioning to seed the "personal alias" preset. */
export function getPersonalEmailLocalPart(): string | null {
  const defaults = store.get("defaults") as CliConfig["defaults"] | undefined;
  return defaults?.personalEmailLocalPart ?? null;
}

/** Persist the personal email local-part. */
export function setPersonalEmailLocalPart(localPart: string): void {
  const defaults = (store.get("defaults") ?? {}) as NonNullable<CliConfig["defaults"]>;
  store.set("defaults", { ...defaults, personalEmailLocalPart: localPart });
}

/** Best-effort guess at a reasonable default for the personal email
 *  alias. Reads `git config user.email`, strips the domain, and
 *  sanitizes — returns the local-part when it parses, else null. The
 *  setup prompt uses this as the default so first-time users typically
 *  just hit Enter. */
export async function detectPersonalEmailLocalPart(): Promise<string | null> {
  try {
    const { execSync } = await import("node:child_process");
    const raw = execSync("git config --get user.email", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const at = raw.indexOf("@");
    if (at <= 0) return null;
    const local = raw.slice(0, at).toLowerCase();
    return /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(local) ? local : null;
  } catch {
    return null;
  }
}

/**
 * Prompt for INWX *registrar* credentials and persist them. Used when the
 * primary DNS provider is Cloudflare but the domain is still registered
 * at INWX, and we discovered late (during `runTerraform` preflight) that
 * the registrar NS-flip can't proceed without creds.
 *
 * Mirrors the inline branch in `ensureDns` ([config.ts] cloudflare path).
 * Updates the existing dns metadata in place (preserves provider, token,
 * accountId) and writes the password to the keychain.
 */
export async function promptAndSaveInwxRegistrarCreds(): Promise<{
  username: string;
  password: string;
}> {
  console.log(chalk.dim("\n  → Find these at: https://www.inwx.com → My Account"));

  const inwxSteps: Step<{
    username: string;
    password: string;
    totpSecret: string;
  }>[] = [
    {
      name: "INWX username",
      run: async (s) => ({
        ...s,
        username: await input({
          message: "INWX username (registrar):",
          validate: validateRequired,
        }),
      }),
    },
    {
      name: "INWX password",
      run: async (s) => ({
        ...s,
        password: await confirmPastedSecret("INWX password (registrar)"),
      }),
    },
    {
      name: "INWX 2FA TOTP secret",
      run: async (s) => ({
        ...s,
        // Optional — only accounts with 2FA need it. Base32 key, not a code.
        totpSecret: (
          await input({
            message: "INWX 2FA TOTP secret (optional — base32 key, blank if no 2FA):",
            default: "",
          })
        ).trim(),
      }),
    },
  ];

  const {
    username,
    password: pwd,
    totpSecret,
  } = await runSteps(inwxSteps, { username: "", password: "", totpSecret: "" });

  const meta = store.get("providers.dns") as DnsMeta | undefined;
  if (meta) {
    store.set("providers.dns", { ...meta, registrarUsername: username });
  }
  await setSecret(SECRET_KEYS.dnsInwxRegistrarPassword, pwd);
  if (totpSecret) {
    await setSecret(SECRET_KEYS.dnsInwxRegistrarTotpSecret, totpSecret);
  }
  console.log(chalk.green("  ✓ INWX registrar credentials saved"));
  return { username, password: pwd };
}

export async function getDnsConfig(): Promise<DnsConfig | null> {
  await migrateSecret("providers.dns.apiToken", SECRET_KEYS.dnsCloudflareToken);
  const meta = store.get("providers.dns") as (DnsMeta & { provider?: string }) | undefined;
  if (!meta || meta.status !== "configured") return null;
  // Coerce legacy non-cloudflare provider strings — the runtime invariant
  // is that DNS is on Cloudflare. Callers should treat a non-cloudflare
  // value as "needs reconfigure" (ensureDns handles that explicitly).
  if (meta.provider !== "cloudflare") return null;
  const cfToken = await getCloudflareToken("dns");
  const registrarPassword = await getSecret(SECRET_KEYS.dnsInwxRegistrarPassword);
  const registrarTotpSecret = await getSecret(SECRET_KEYS.dnsInwxRegistrarTotpSecret);
  return {
    ...meta,
    provider: "cloudflare",
    apiToken: cfToken?.token,
    apiTokenSource: cfToken?.source,
    registrarPassword: registrarPassword ?? undefined,
    registrarTotpSecret: registrarTotpSecret ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// Provider: Cloudflare (one operator token)
// ---------------------------------------------------------------------------
//
// Hatchkit holds ONE Cloudflare operator token, only in the keychain
// (`cloudflare:operator`). It serves DNS, R2, Workers and Email Routing.
// It never reaches a repo or a child process: each Worker repo's CI gets
// a token minted for that Worker alone (deploy/cloudflare-deploy-token.ts),
// each project's R2 keys are minted for its buckets, and Terraform gets a
// one-zone DNS token per run (deploy/terraform-token.ts).
//
// Before the operator token, three tokens did this work. Their slots are
// still read as fallbacks (`getCloudflareToken`), so nothing breaks
// before the operator token is stored.

/** What the operator token needs, as the dashboard's token editor spells
 *  it. Same order and labels as `CloudflareApi.probeOperatorPermissions`.
 *  Zone grants apply to all zones hatchkit serves. */
export const CLOUDFLARE_OPERATOR_GRANTS = [
  "Account → Account API Tokens → Edit       (mint Worker CI, project R2 and Terraform tokens)",
  "Account → Workers → Admin                 (look up / create the Worker)",
  "Account → Workers R2 Storage → Edit       (buckets, custom domains, CORS)",
  "Account → Email Routing Addresses → Edit  (forwarding destinations)",
  "Zone → Zone → Read                        (find the zone for a hostname)",
  "Zone → Workers Routes → Edit              (attach a Worker custom domain)",
  "Zone → DNS → Edit                         (publish records)",
  "Zone → Single Redirect → Edit             (HTTP→HTTPS rule for a client on Workers)",
  "Zone → Zone Settings → Edit               (Email Routing settings, edge hardening)",
  "Zone → Email Routing Rules → Edit         (forward rules, catch-all)",
  "Zone → Cache Rules → Edit                 (edge cache for an R2 custom domain)",
] as const;

/** The Cloudflare provisioner, resolved from the keychain. */
export interface CloudflareProvisioner {
  token: string;
  accountId: string;
  /** Keychain slot the token came from: `cloudflare:operator`, or before
   *  migration `cloudflare:provisioner` / `s3:r2:admin-token` (the R2
   *  admin token carries Account API Tokens Write, so it can mint the
   *  per-Worker tokens as well). */
  source: string;
  workersSubdomain?: string;
}

/** What the legacy provisioner token needed. Doctor names these while
 *  `cloudflare:provisioner` still answers; the operator token needs
 *  `CLOUDFLARE_OPERATOR_GRANTS`. */
export const CLOUDFLARE_PROVISIONER_GRANTS = [
  "Account → Account API Tokens → Edit   (mint one token per Worker)",
  "Account → Workers → Admin             (look up / create the Worker)",
  "Zone → Workers Routes → Edit          (attach a custom domain; zones you serve)",
  "Zone → DNS → Edit                     (read the hostname's records first)",
  "Zone → Single Redirect → Edit         (HTTP→HTTPS rule for a client on Workers)",
] as const;

function r2AccountId(): string | undefined {
  const r2 = store.get("providers.s3.r2") as S3ProviderMeta | undefined;
  return r2?.endpoint?.match(/^https?:\/\/([0-9a-f]{32})\.r2\.cloudflarestorage\.com/i)?.[1];
}

/** The account the operator token works on, from the first metadata
 *  that names one. */
function cloudflareAccountId(): string | undefined {
  return getConfiguredCloudflareAccountId();
}

/** `cloudflareAccountId()` for callers outside this file. Reads config
 *  only, never the keychain. */
export function getConfiguredCloudflareAccountId(): string | undefined {
  const cf = store.get("providers.cloudflare") as CloudflareMeta | undefined;
  const workers = store.get("providers.cloudflareWorkers") as CloudflareWorkersMeta | undefined;
  const dns = store.get("providers.dns") as DnsMeta | undefined;
  return cf?.accountId || workers?.accountId || r2AccountId() || dns?.accountId || undefined;
}

/** The provisioner token and account, or null when no slot that can
 *  provision holds a token (see `CLOUDFLARE_TOKEN_SLOTS.provisioner`).
 *  Reads only. */
export async function getCloudflareProvisioner(): Promise<CloudflareProvisioner | null> {
  const meta = store.get("providers.cloudflareWorkers") as CloudflareWorkersMeta | undefined;
  const found = await getCloudflareToken("provisioner");
  if (!found) return null;
  let accountId: string | undefined;
  if (found.source === SECRET_KEYS.cloudflareOperatorToken) {
    accountId = cloudflareAccountId();
  } else if (found.source === SECRET_KEYS.cloudflareProvisionerToken) {
    accountId = meta?.accountId;
  } else {
    // Never pair an R2 token with a different provider's account metadata.
    accountId = r2AccountId();
    if (meta?.accountId && meta.accountId !== accountId) return null;
  }
  if (!accountId) return null;
  return {
    token: found.token,
    accountId,
    source: found.source,
    workersSubdomain: meta?.workersSubdomain,
  };
}

/** Verify an active provisioner and its read access. These probes do not
 *  prove token-minting or Worker-write permission. */
export async function verifyCloudflareProvisionerToken(
  token: string,
  accountId: string,
): Promise<{ ok: true; detail: string } | { ok: false; detail: string }> {
  try {
    const api = new CloudflareApi({ token, accountId });
    const status = await api.verifyToken().catch(() => null);
    if (status !== "active") {
      return {
        ok: false,
        detail: "Token rejected by Cloudflare. Likely invalid or revoked.",
      };
    }
    const probes = await api.probeProvisionerPermissions({ accountId });
    const missing = probes.filter((p) => !p.ok).map((p) => p.permission);
    if (missing.length > 0) return { ok: false, detail: `Token lacks ${missing.join(", ")}.` };
    return {
      ok: true,
      detail: "read preflight passed; write grants require a live operation to verify",
    };
  } catch {
    return {
      ok: false,
      detail: "Could not verify token; check connectivity and provisioner permissions",
    };
  }
}

/** The calls `verifyCloudflareOperatorToken` makes. Tests pass a fake. */
export type CloudflareOperatorProbeApi = Pick<
  CloudflareApi,
  "verifyToken" | "listZones" | "probeOperatorPermissions"
>;

/** Run every probe of `CLOUDFLARE_OPERATOR_GRANTS`: the account probes,
 *  then the zone probes on the first zone the token lists. A token that
 *  lists no zone fails: it lacks Zone → Zone → Read everywhere. All read
 *  probes must pass; write grants are only proven by a live write. */
export async function verifyCloudflareOperatorToken(
  token: string,
  accountId: string,
  api: CloudflareOperatorProbeApi = new CloudflareApi({ token, accountId }),
): Promise<{ ok: true; detail: string } | { ok: false; detail: string }> {
  try {
    const status = await api.verifyToken().catch(() => null);
    if (status !== "active") {
      return { ok: false, detail: "Token rejected by Cloudflare. Likely invalid or revoked." };
    }
    const zone = (await api.listZones().catch(() => []))[0];
    const probes = await api.probeOperatorPermissions({ accountId, zoneId: zone?.id });
    const missing = probes.filter((p) => !p.ok).map((p) => p.permission);
    if (!zone) missing.push("Zone → Zone → Read (the token lists no zone)");
    if (missing.length > 0) {
      return {
        ok: false,
        detail: `Token lacks ${missing.join(", ")}${zone ? ` (zone probes on ${zone.name})` : ""}.`,
      };
    }
    return {
      ok: true,
      detail: `${probes.length}/${probes.length} read probes passed (zone probes on ${zone?.name}); write grants are proven by the first live write`,
    };
  } catch (err) {
    return {
      ok: false,
      detail: `Could not verify token (${(err as Error).message}); check connectivity`,
    };
  }
}

/** The operator token as `ensureCloudflare` returns it. */
export interface CloudflareOperator {
  token: string;
  accountId: string;
  /** Keychain slot it came from (legacy slots before migration). */
  source: string;
}

/** Test seams for `ensureCloudflare`. */
export interface EnsureCloudflareDeps {
  verify?: typeof verifyCloudflareOperatorToken;
  promptAccountId?: (fallback: string | undefined) => Promise<string>;
  promptToken?: () => Promise<string>;
  confirmRetry?: () => Promise<boolean>;
  lookupWorkersSubdomain?: (token: string, accountId: string) => Promise<string | null>;
}

/** The operator token, prompting for it when none is stored (or when
 *  `force`, which is `hatchkit config add cloudflare`).
 *
 *  Without `force`, an existing token is returned as is — including a
 *  legacy one, so DNS/R2/Workers setup keeps working before migration.
 *  A new token is saved only after every grant probe passes; declining
 *  a re-paste throws and leaves the keychain untouched. After a save the
 *  three legacy slots are deleted from the keychain (the dashboard
 *  tokens themselves stay until the operator deletes them). */
export async function ensureCloudflare(
  opts: { force?: boolean } = {},
  deps: EnsureCloudflareDeps = {},
): Promise<CloudflareOperator> {
  if (!opts.force) {
    const found = await getCloudflareToken("provisioner");
    const accountId = cloudflareAccountId();
    if (found && accountId && found.source === SECRET_KEYS.cloudflareOperatorToken) {
      return { token: found.token, accountId, source: found.source };
    }
  }

  const verify = deps.verify ?? verifyCloudflareOperatorToken;
  const promptAccountId =
    deps.promptAccountId ??
    (async (fallback: string | undefined) => {
      console.log(
        chalk.dim(
          "  Your account ID is in the dashboard URL:\n" +
            "    dash.cloudflare.com/<account-id>/home/overview",
        ),
      );
      return input({
        message: "Cloudflare account ID:",
        default: fallback,
        validate: validateRequired,
      });
    });
  const promptToken =
    deps.promptToken ??
    (async () => {
      tokenHint(
        "https://dash.cloudflare.com/profile/api-tokens → Create Token → Custom token",
        "all of these (zone grants on all zones you serve):",
        ...CLOUDFLARE_OPERATOR_GRANTS.map((g) => `  • ${g}`),
        "An account token (Manage account → Account API tokens) works as well.",
        "This token stays in your keychain. CI, project R2 keys and Terraform get",
        "narrow tokens minted from it.",
      );
      return confirmPastedSecret("Cloudflare operator token");
    });
  const confirmRetry =
    deps.confirmRetry ?? (() => confirm({ message: "Paste a different token?", default: true }));

  console.log(chalk.bold("\n  Cloudflare (one operator token)"));
  const accountId = (await promptAccountId(cloudflareAccountId())).trim();
  let token: string;
  for (;;) {
    token = await promptToken();
    const verdict = await verify(token, accountId);
    if (verdict.ok) {
      console.log(chalk.dim(`    · Verified — ${verdict.detail}`));
      break;
    }
    console.log(chalk.yellow(`    ! ${verdict.detail}`));
    if (!(await confirmRetry())) {
      throw new Error(`Cloudflare token not saved: ${verdict.detail}`);
    }
  }

  // Cache the *.workers.dev subdomain so the deploy command can print
  // the preview URL offline. Best-effort: an account that has never
  // deployed a Worker has no subdomain yet, and that is not an error.
  const lookupWorkersSubdomain =
    deps.lookupWorkersSubdomain ??
    ((t: string, a: string) =>
      new CloudflareApi({ token: t, accountId: a }).getWorkersSubdomain(a));
  let workersSubdomain: string | undefined;
  try {
    workersSubdomain = (await lookupWorkersSubdomain(token, accountId)) ?? undefined;
  } catch {
    workersSubdomain = undefined;
  }

  await setSecret(SECRET_KEYS.cloudflareOperatorToken, token);
  store.set("providers.cloudflare", {
    status: "configured",
    accountId,
    lastVerified: new Date().toISOString(),
  } satisfies CloudflareMeta);
  const workers = store.get("providers.cloudflareWorkers") as CloudflareWorkersMeta | undefined;
  if (workers?.status === "configured" || workersSubdomain) {
    store.set("providers.cloudflareWorkers", {
      status: "configured",
      accountId,
      workersSubdomain: workersSubdomain ?? workers?.workersSubdomain,
    } satisfies CloudflareWorkersMeta);
  }
  const dns = store.get("providers.dns") as DnsMeta | undefined;
  if (!dns) {
    store.set("providers.dns", {
      status: "configured",
      provider: "cloudflare",
      accountId,
    } satisfies DnsMeta);
  }
  const r2Account = r2AccountId();
  if (r2Account && r2Account !== accountId) {
    console.log(
      chalk.yellow(
        `    ! R2 is configured for account ${r2Account}, not ${accountId}. Re-run \`hatchkit config add s3 r2\`.`,
      ),
    );
  }

  const removed: string[] = [];
  for (const slot of LEGACY_CLOUDFLARE_TOKEN_SLOTS) {
    if (await deleteSecret(slot)) removed.push(slot);
  }
  console.log(
    chalk.green(`  ✓ Cloudflare operator token saved (${SECRET_KEYS.cloudflareOperatorToken})`),
  );
  if (removed.length > 0) {
    console.log(
      chalk.dim(
        `    · Removed the old keychain slots it replaces: ${removed.join(", ")}.\n` +
          "      Delete their tokens in the dashboard (hatchkit-dns, hatchkit-workers-provisioner, hatchkit-r2).",
      ),
    );
  }
  return { token, accountId, source: SECRET_KEYS.cloudflareOperatorToken };
}

/** The provisioner, prompting for the operator token when none is stored
 *  (or when `force`, which is `hatchkit config add cloudflare-workers`). */
export async function ensureCloudflareProvisioner(
  opts: { force?: boolean } = {},
): Promise<CloudflareProvisioner> {
  const existing = opts.force ? null : await getCloudflareProvisioner();
  if (existing) {
    const meta = store.get("providers.cloudflareWorkers") as CloudflareWorkersMeta | undefined;
    if (meta?.status !== "configured") {
      store.set("providers.cloudflareWorkers", {
        status: "configured",
        accountId: existing.accountId,
      } satisfies CloudflareWorkersMeta);
    }
    return existing;
  }

  const cf = await ensureCloudflare({ force: opts.force });
  const meta = store.get("providers.cloudflareWorkers") as CloudflareWorkersMeta | undefined;
  if (meta?.status !== "configured" || meta.accountId !== cf.accountId) {
    store.set("providers.cloudflareWorkers", {
      status: "configured",
      accountId: cf.accountId,
      workersSubdomain: meta?.accountId === cf.accountId ? meta.workersSubdomain : undefined,
    } satisfies CloudflareWorkersMeta);
  }
  const workersSubdomain = (
    store.get("providers.cloudflareWorkers") as CloudflareWorkersMeta | undefined
  )?.workersSubdomain;
  return { token: cf.token, accountId: cf.accountId, source: cf.source, workersSubdomain };
}

/** Whether the `cloudflare` deployment mode was ever set up here. The
 *  provisioner can resolve from the R2 admin token alone, so its presence
 *  says nothing about whether this machine deploys Workers. */
export function getCloudflareWorkersMeta(): CloudflareWorkersMeta | undefined {
  return store.get("providers.cloudflareWorkers") as CloudflareWorkersMeta | undefined;
}

/** Cache the account's workers.dev subdomain once it is known. */
export function rememberWorkersSubdomain(accountId: string, subdomain: string): void {
  const meta = store.get("providers.cloudflareWorkers") as CloudflareWorkersMeta | undefined;
  store.set("providers.cloudflareWorkers", {
    ...(meta ?? { status: "configured" }),
    accountId: meta?.accountId ?? accountId,
    workersSubdomain: subdomain,
  } satisfies CloudflareWorkersMeta);
}

// ---------------------------------------------------------------------------
// Per-Worker deploy tokens hatchkit minted (ids only — never a value)
// ---------------------------------------------------------------------------

/** One per-Worker deploy token hatchkit minted and pushed to a repo. The
 *  value is not kept anywhere but the repo's Actions secret. */
export interface CloudflareDeployTokenRecord {
  worker: string;
  /** The Worker's immutable id (tag) the token's policy names. */
  workerId: string;
  /** A token for a repo that deploys several Workers: every Worker it names,
   *  `worker` first, and their ids in the same order. The record is kept
   *  under `worker`. Absent for a one-Worker token. */
  workers?: string[];
  workerIds?: string[];
  accountId: string;
  tokenId: string;
  tokenName: string;
  /** `worker`: Individual Workers Editor on this Worker only.
   *  `account`: legacy Workers Scripts Write on the whole account.
   *  Revocable on its own, but not isolated; doctor flags it. */
  scope: "worker" | "account";
  /** `owner/repo` that holds it as `CLOUDFLARE_API_TOKEN`. */
  repo: string;
  mintedAt: string;
  /** `updated_at` GitHub reported for `CLOUDFLARE_API_TOKEN` right after
   *  the push. Doctor compares it: a later change means the repo no
   *  longer holds the token recorded here. */
  secretUpdatedAt?: string;
  accountSecretUpdatedAt?: string;
}

export function getCloudflareDeployTokenRecords(): Record<string, CloudflareDeployTokenRecord> {
  return (
    (store.get("cloudflareDeployTokens") as
      | Record<string, CloudflareDeployTokenRecord>
      | undefined) ?? {}
  );
}

export function setCloudflareDeployTokenRecord(record: CloudflareDeployTokenRecord): void {
  store.set("cloudflareDeployTokens", {
    ...getCloudflareDeployTokenRecords(),
    [record.worker]: record,
  });
}

export function deleteCloudflareDeployTokenRecord(worker: string): void {
  const { [worker]: _gone, ...rest } = getCloudflareDeployTokenRecords();
  store.set("cloudflareDeployTokens", rest);
}

/** Coolify application uuid → the repository (or directory) the operator
 *  confirmed it belongs to with `sync --trust-apps`. See
 *  deploy/app-ownership.ts. */
export function getTrustedCoolifyApps(): Record<string, string> {
  return (store.get("trustedCoolifyApps") as Record<string, string> | undefined) ?? {};
}

export function trustCoolifyApp(uuid: string, binding: string): void {
  store.set("trustedCoolifyApps", { ...getTrustedCoolifyApps(), [uuid]: binding });
}

/** Operator-side records of which repository (or directory) a remote
 *  resource belongs to, for resources `.hatchkit.json` can name but must
 *  not be believed about. Written when hatchkit creates the resource in
 *  that repository, or when the operator confirms it. Keys:
 *    r2Bucket   `<accountId>/<bucket>`
 *    dnsHost    hostname (its A/AAAA records)
 *    forwardTo  `<binding> <address>`: a mail forwarding destination
 *  Value: the binding from deploy/app-ownership.ts `ownershipBinding`. */
export type TrustedResourceKind = "r2Bucket" | "dnsHost" | "forwardTo";

export function getTrustedResources(kind: TrustedResourceKind): Record<string, string> {
  const all = store.get("trustedResources") as
    | Partial<Record<TrustedResourceKind, Record<string, string>>>
    | undefined;
  return all?.[kind] ?? {};
}

export function trustResource(kind: TrustedResourceKind, key: string, binding: string): void {
  const all =
    (store.get("trustedResources") as
      | Partial<Record<TrustedResourceKind, Record<string, string>>>
      | undefined) ?? {};
  store.set("trustedResources", { ...all, [kind]: { ...(all[kind] ?? {}), [key]: binding } });
}

// ---------------------------------------------------------------------------
// Provider: S3
// ---------------------------------------------------------------------------

export async function ensureS3(provider: "hetzner" | "aws" | "r2"): Promise<S3ProviderConfig> {
  await migrateSecret(`providers.s3.${provider}.accessKey`, SECRET_KEYS.s3AccessKey(provider));
  await migrateSecret(`providers.s3.${provider}.secretKey`, SECRET_KEYS.s3SecretKey(provider));
  const existing = store.get(`providers.s3.${provider}`) as S3ProviderMeta | undefined;

  // R2 path: no access/secret prompts. The Cloudflare operator token
  // (or, before migration, the legacy `s3:r2:admin-token`) gates bucket
  // admin AND the minting of per-project scoped credentials at
  // provision-time. Once it's stored + verified, every project-level
  // flow (`hatchkit create`, `adopt`, `provision s3`) consumes it
  // without re-prompting. R2 itself only adds the endpoint metadata.
  if (provider === "r2") {
    const adminToken = await getCloudflareTokenValue("r2");
    if (existing?.status === "configured" && adminToken) {
      return {
        ...existing,
        accessKey: "",
        secretKey: "",
      };
    }

    const cf = await ensureCloudflare();
    const meta: S3ProviderMeta = {
      status: "configured",
      endpoint: `https://${cf.accountId}.r2.cloudflarestorage.com`,
      region: "auto",
      lastVerified: new Date().toISOString(),
    };
    store.set(`providers.s3.${provider}`, meta);
    console.log(
      chalk.green(
        "  ✓ R2 configured — `hatchkit create`/`adopt` will mint per-project bucket credentials automatically.",
      ),
    );
    return { ...meta, accessKey: "", secretKey: "" };
  }

  const accessKey = await getSecret(SECRET_KEYS.s3AccessKey(provider));
  const secretKey = await getSecret(SECRET_KEYS.s3SecretKey(provider));
  if (existing?.status === "configured" && accessKey && secretKey) {
    return { ...existing, accessKey, secretKey };
  }

  console.log(
    chalk.yellow(`\n  ${provider.toUpperCase()} S3 is not configured yet. Let's set it up.`),
  );

  const s3Hints = {
    hetzner: {
      url: "https://console.hetzner.cloud → your project → Security → S3 credentials",
      scope: "any (credentials are per-project)",
    },
    aws: {
      url: "https://console.aws.amazon.com/iam → Users → Security credentials → Create access key",
      scope: "s3:PutObject, s3:GetObject, s3:DeleteObject on the target bucket",
    },
  } as const;

  interface S3SetupState {
    accessKey: string;
    secretKey: string;
    location: string;
    region: string;
    endpoint: string;
  }

  const s3Steps: Step<S3SetupState>[] = [
    {
      name: "S3 credentials",
      run: async (s) => {
        tokenHint(s3Hints[provider].url, s3Hints[provider].scope);
        for (;;) {
          const ak = await confirmPastedSecret(`${provider} S3 Access Key ID`);
          const sk = await confirmPastedSecret(`${provider} S3 Secret Access Key`);
          const issue = validateS3KeyPair(provider, ak, sk);
          if (!issue) return { ...s, accessKey: ak, secretKey: sk };
          console.log(chalk.yellow(`  ${issue}`));
          console.log(chalk.dim("  Re-paste both values."));
        }
      },
    },
    {
      name: provider === "hetzner" ? "Storage location" : "AWS region",
      run: async (s) => {
        if (provider === "hetzner") {
          const location = await select({
            message: "Hetzner Object Storage location:",
            choices: [
              { name: "Nuremberg (nbg1)", value: "nbg1" },
              { name: "Falkenstein (fsn1)", value: "fsn1" },
              { name: "Helsinki (hel1)", value: "hel1" },
            ],
          });
          return {
            ...s,
            location,
            region: location,
            endpoint: `https://${location}.your-objectstorage.com`,
          };
        }
        const region = await input({ message: "AWS region:", default: "us-east-1" });
        return { ...s, region, endpoint: `https://s3.${region}.amazonaws.com` };
      },
    },
  ];

  const s3 = await runSteps(s3Steps, {
    accessKey: "",
    secretKey: "",
    location: "",
    region: "",
    endpoint: "",
  });

  const meta: S3ProviderMeta = {
    status: "configured",
    endpoint: s3.endpoint || undefined,
    region: s3.region || undefined,
    location: s3.location || undefined,
    lastVerified: new Date().toISOString(),
  };
  store.set(`providers.s3.${provider}`, meta);
  await setSecret(SECRET_KEYS.s3AccessKey(provider), s3.accessKey);
  await setSecret(SECRET_KEYS.s3SecretKey(provider), s3.secretKey);
  console.log(chalk.green(`  ✓ ${provider} S3 configured`));
  return { ...meta, accessKey: s3.accessKey, secretKey: s3.secretKey };
}

export async function getS3Config(provider: string): Promise<S3ProviderConfig | null> {
  await migrateSecret(`providers.s3.${provider}.accessKey`, SECRET_KEYS.s3AccessKey(provider));
  await migrateSecret(`providers.s3.${provider}.secretKey`, SECRET_KEYS.s3SecretKey(provider));
  const meta = store.get(`providers.s3.${provider}`) as S3ProviderMeta | undefined;
  if (!meta || meta.status !== "configured") return null;

  // R2 path: account-wide access/secret pair is no longer the source
  // of truth (per-project pairs live under s3ProjectAccessKey instead).
  // Treat presence of the admin token as "configured", with empty
  // access/secret strings on the returned shape so callers that don't
  // care about per-project context still get a meta-only object.
  if (provider === "r2") {
    const adminToken = await getCloudflareTokenValue("r2");
    if (!adminToken) return null;
    return { ...meta, accessKey: "", secretKey: "" };
  }

  const accessKey = await getSecret(SECRET_KEYS.s3AccessKey(provider));
  const secretKey = await getSecret(SECRET_KEYS.s3SecretKey(provider));
  if (!accessKey || !secretKey) return null;
  return { ...meta, accessKey, secretKey };
}

// ---------------------------------------------------------------------------
// Provider: GPU (Modal, RunPod, etc.)
// ---------------------------------------------------------------------------

export async function ensureGpuProvider(
  platform: "modal" | "runpod" | "hf" | "replicate",
): Promise<GpuProviderConfig> {
  await migrateSecret(`providers.gpu.${platform}.apiKey`, SECRET_KEYS.gpuApiKey(platform));
  const existing = store.get(`providers.gpu.${platform}`) as GpuProviderMeta | undefined;
  const existingKey = await getSecret(SECRET_KEYS.gpuApiKey(platform));
  if (existing?.status === "configured" && (platform === "modal" || existingKey)) {
    return { ...existing, apiKey: existingKey ?? undefined };
  }

  console.log(chalk.yellow(`\n  ${platform} is not configured yet. Let's set it up.`));

  let apiKey: string | undefined;

  switch (platform) {
    case "modal": {
      // Modal uses its own CLI auth — no API key to store here.
      const hasModal = await execOk("modal", ["token", "peek"]);
      if (!hasModal) {
        console.log("  Running modal setup...");
        const { execStream } = await import("./utils/exec.js");
        await execStream("modal", ["setup"]);
      }
      break;
    }
    case "runpod":
      tokenHint("https://runpod.io/user/settings → API Keys", "Read & Write");
      apiKey = await confirmPastedSecret("RunPod API key");
      break;
    case "hf":
      tokenHint("https://huggingface.co/settings/tokens", "Read (or Write if you'll push models)");
      apiKey = await confirmPastedSecret("HuggingFace token");
      break;
    case "replicate":
      tokenHint("https://replicate.com/account/api-tokens", "any (account-scoped)");
      apiKey = await confirmPastedSecret("Replicate API token");
      break;
  }

  const meta: GpuProviderMeta = {
    status: "configured",
    lastVerified: new Date().toISOString(),
  };
  store.set(`providers.gpu.${platform}`, meta);
  if (apiKey) await setSecret(SECRET_KEYS.gpuApiKey(platform), apiKey);
  console.log(chalk.green(`  ✓ ${platform} configured`));
  return { ...meta, apiKey };
}

export async function getGpuConfig(platform: string): Promise<GpuProviderConfig | null> {
  await migrateSecret(`providers.gpu.${platform}.apiKey`, SECRET_KEYS.gpuApiKey(platform));
  const meta = store.get(`providers.gpu.${platform}`) as GpuProviderMeta | undefined;
  if (!meta || meta.status !== "configured") return null;
  const apiKey = await getSecret(SECRET_KEYS.gpuApiKey(platform));
  return { ...meta, apiKey: apiKey ?? undefined };
}

// ---------------------------------------------------------------------------
// Port registry (shared across all scaffolded projects)
// ---------------------------------------------------------------------------

export function getUsedPorts(): number[] {
  return store.get("usedPorts") ?? [];
}

export function addUsedPorts(ports: number[]): void {
  const existing = new Set(getUsedPorts());
  for (const p of ports) existing.add(p);
  store.set(
    "usedPorts",
    [...existing].sort((a, b) => a - b),
  );
}

/** Remove ports from the used-ports registry. Used for rollback when a
 *  scaffold that already claimed ports subsequently fails. */
export function removeUsedPorts(ports: number[]): void {
  const remove = new Set(ports);
  const remaining = getUsedPorts().filter((p) => !remove.has(p));
  store.set("usedPorts", remaining);
}

// ---------------------------------------------------------------------------
// ML Service Registry
// ---------------------------------------------------------------------------

export function getMlServices(): Record<string, MlServiceEntry> {
  return store.get("mlServices") || {};
}

export function registerMlService(name: string, entry: MlServiceEntry): void {
  store.set(`mlServices.${name}`, entry);
}

// ---------------------------------------------------------------------------
// Provider: GlitchTip (self-hosted error tracking, Sentry-compatible API)
// ---------------------------------------------------------------------------

export async function ensureGlitchtip(): Promise<GlitchtipConfig> {
  const existing = store.get("providers.glitchtip") as GlitchtipMeta | undefined;
  const existingToken = await getSecret(SECRET_KEYS.glitchtipToken);

  if (
    existing?.status === "configured" &&
    existingToken &&
    storedUrlUsable("GlitchTip", existing.url)
  ) {
    return { ...existing, token: existingToken };
  }

  console.log(chalk.yellow("\n  GlitchTip is not configured yet. Let's set it up."));

  interface GlitchtipSetupState {
    url: string;
    token: string;
    organizationSlug: string;
    teamSlug: string;
  }

  const rootForGlitchtip = getDefaultRootDomain();
  const gtSteps: Step<GlitchtipSetupState>[] = [
    {
      name: "GlitchTip URL",
      run: async (s) => ({
        ...s,
        url: (
          await input({
            message: "GlitchTip base URL:",
            default:
              s.url ||
              existing?.url ||
              (rootForGlitchtip ? `https://glitchtip.${rootForGlitchtip}` : ""),
            validate: (v) => validateServiceUrl(v.trim()),
          })
        ).trim(),
      }),
    },
    {
      name: "Auth token",
      run: async (s) => {
        tokenHint(
          `${s.url.replace(/\/$/, "")}/profile/auth-tokens`,
          "project:admin (read + write projects & teams)",
        );
        return { ...s, token: await confirmPastedSecret("GlitchTip auth token") };
      },
    },
    {
      name: "Organization slug",
      run: async (s) => ({
        ...s,
        organizationSlug: (
          await input({
            message: "GlitchTip organization slug:",
            default: s.organizationSlug || existing?.organizationSlug,
            validate: validateRequired,
          })
        ).trim(),
      }),
    },
    {
      name: "Team slug",
      run: async (s) => ({
        ...s,
        teamSlug: (
          await input({
            message: "GlitchTip team slug (must exist under that org):",
            default: s.teamSlug || existing?.teamSlug,
            validate: validateRequired,
          })
        ).trim(),
      }),
    },
  ];

  const gt = await runSteps(gtSteps, { url: "", token: "", organizationSlug: "", teamSlug: "" });

  const meta: GlitchtipMeta = {
    status: "configured",
    url: gt.url.replace(/\/$/, ""),
    organizationSlug: gt.organizationSlug,
    teamSlug: gt.teamSlug,
    lastVerified: new Date().toISOString(),
  };
  store.set("providers.glitchtip", meta);
  await setSecret(SECRET_KEYS.glitchtipToken, gt.token);
  console.log(chalk.green("  ✓ GlitchTip configured"));
  return { ...meta, token: gt.token };
}

export async function getGlitchtipConfig(): Promise<GlitchtipConfig | null> {
  const meta = store.get("providers.glitchtip") as GlitchtipMeta | undefined;
  if (!meta || meta.status !== "configured") return null;
  const token = await getSecret(SECRET_KEYS.glitchtipToken);
  if (!token) return null;
  assertServiceUrl("GlitchTip", meta.url);
  return { ...meta, token };
}

// ---------------------------------------------------------------------------
// Provider: Plausible (privacy-friendly web analytics)
// ---------------------------------------------------------------------------

export async function ensurePlausible(): Promise<PlausibleConfig> {
  const existing = store.get("providers.plausible") as PlausibleMeta | undefined;
  const existingKey = await getSecret(SECRET_KEYS.plausibleApiKey);

  if (
    existing?.status === "configured" &&
    existingKey &&
    storedUrlUsable("Plausible", existing.url)
  ) {
    return { ...existing, apiKey: existingKey };
  }

  console.log(chalk.yellow("\n  Plausible is not configured yet. Let's set it up."));

  interface PlausibleSetupState {
    url: string;
    apiKey: string;
    teamId: string;
    timezone: string;
  }

  const plSteps: Step<PlausibleSetupState>[] = [
    {
      name: "Plausible URL",
      run: async (s) => ({
        ...s,
        url: (
          await input({
            message: "Plausible base URL:",
            default: s.url || existing?.url || "https://plausible.io",
            validate: (v) => validateServiceUrl(v.trim()),
          })
        )
          .trim()
          .replace(/\/$/, ""),
      }),
    },
    {
      name: "Sites API key",
      run: async (s) => {
        tokenHint(
          `${s.url}/settings`,
          "Sites API key (can list/create/delete sites; Plausible Cloud requires a Sites API-enabled plan)",
        );
        return { ...s, apiKey: await confirmPastedSecret("Plausible Sites API key") };
      },
    },
    {
      name: "Team ID",
      run: async (s) => ({
        ...s,
        teamId: (
          await input({
            message: "Plausible team id (optional):",
            default: s.teamId || existing?.teamId || "",
          })
        ).trim(),
      }),
    },
    {
      name: "Timezone",
      run: async (s) => ({
        ...s,
        timezone: (
          await input({
            message: "Default site timezone:",
            default: s.timezone || existing?.timezone || "Etc/UTC",
            validate: validateRequired,
          })
        ).trim(),
      }),
    },
  ];

  const pl = await runSteps(plSteps, { url: "", apiKey: "", teamId: "", timezone: "" });

  const meta: PlausibleMeta = {
    status: "configured",
    url: pl.url,
    teamId: pl.teamId || undefined,
    timezone: pl.timezone,
    lastVerified: new Date().toISOString(),
  };
  store.set("providers.plausible", meta);
  await setSecret(SECRET_KEYS.plausibleApiKey, pl.apiKey);
  console.log(chalk.green("  ✓ Plausible configured"));
  return { ...meta, apiKey: pl.apiKey };
}

export async function getPlausibleConfig(): Promise<PlausibleConfig | null> {
  const meta = store.get("providers.plausible") as PlausibleMeta | undefined;
  if (!meta || meta.status !== "configured") return null;
  const apiKey = await getSecret(SECRET_KEYS.plausibleApiKey);
  if (!apiKey) return null;
  assertServiceUrl("Plausible", meta.url);
  return { ...meta, apiKey };
}

// ---------------------------------------------------------------------------
// Provider: Listmonk (self-hosted mailing-list manager)
//
// Two-piece auth: an API *user name* (created manually via Admin → Users
// in the Listmonk UI) plus that user's token. Only the token is secret.
// The first admin account + the first API user are NOT API-creatable —
// they must be set up in the admin UI before this flow runs. We surface
// that limitation inline in the prompt copy.
// ---------------------------------------------------------------------------

export async function ensureListmonk(opts: { deploy?: boolean } = {}): Promise<ListmonkConfig> {
  const existing = store.get("providers.listmonk") as ListmonkMeta | undefined;
  const existingToken = await getSecret(SECRET_KEYS.listmonkApiToken);

  if (
    existing?.status === "configured" &&
    existingToken &&
    existing.apiUser &&
    existing.url &&
    storedUrlUsable("Listmonk", existing.url)
  ) {
    return { ...existing, apiToken: existingToken };
  }

  console.log(chalk.yellow("\n  Listmonk is not configured yet. Let's set it up."));

  // --deploy convenience: walk the user through deploying Listmonk on
  // their already-configured Coolify install before the URL/API-user
  // prompts. Coolify's services-from-template API varies across versions
  // and the Listmonk first-boot wizard is unavoidably manual either way
  // (admin user + API user are NOT API-creatable), so this is a guided-
  // manual flow rather than an API-driven deploy. Cuts onboarding
  // friction without pretending to bypass Listmonk's two human steps.
  if (opts.deploy) {
    await guideCoolifyListmonkDeploy();
  }

  console.log(
    chalk.dim(
      "  Listmonk requires a one-time human step: open the admin UI, complete the\n" +
        "  onboarding wizard, then go to Admin → Users → ‘New API user’.\n" +
        "\n" +
        "  Required permissions on the API user's role:\n" +
        "    · Lists: All        (hatchkit creates per-project lists)\n" +
        "    · Subscribers: All  (signup forms add subscribers)\n" +
        "    · Campaigns: All    (broadcasts via /api/tx)\n" +
        "    · Settings: All     (so hatchkit can push SES SMTP relay creds + from-email\n" +
        "                         into Settings → SMTP without you pasting by hand)\n" +
        "\n" +
        "  If you skip Settings: All, hatchkit will still provision everything else,\n" +
        "  but you'll have to paste SES creds into Listmonk → Settings → SMTP yourself.\n" +
        "\n" +
        "  Projects get their own API user (not this one) once you also create API user\n" +
        "  hatchkit-admin (role Super Admin) and store its token in the keychain:\n" +
        "    security add-generic-password -U -s hatchkit -a listmonk:admin-api-token -w\n" +
        "\n" +
        "  Paste the API user name + the generated token below.",
    ),
  );

  const url = normalizeListmonkUrlInput(
    await input({
      message: "Listmonk URL (e.g. https://newsletter.example.com):",
      default: existing?.url,
      validate: (v) => validateServiceUrl(v.trim()),
    }),
  );

  const apiUser = (
    await input({
      message: "Listmonk API user name (created in Admin → Users):",
      default: existing?.apiUser,
      validate: validateRequired,
    })
  ).trim();

  // Loop on the token until GET /api/lists answers 200 — wrong tokens
  // are easy to paste and re-running the whole `config add` to retry is
  // rude. Same pattern as `ensureCoolify`.
  const { probeListmonk } = await import("./provision/listmonk.js");
  let apiToken = "";
  for (;;) {
    apiToken = await confirmPastedSecret("Listmonk API user token");
    const spinner = ora("Verifying Listmonk credentials...").start();
    try {
      const { listCount } = await probeListmonk({ url, apiUser, apiToken });
      spinner.succeed(`Listmonk reachable (${listCount} list(s) visible)`);
      break;
    } catch (err) {
      spinner.fail("Could not authenticate against Listmonk");
      console.log(chalk.dim(`  ${err instanceof Error ? err.message : String(err)}`));
      const retry = await confirm({
        message: "Try a different API user / token?",
        default: true,
      });
      if (!retry) throw err;
    }
  }

  const defaultFromEmail = (
    await input({
      message:
        "Neutral default sender for Listmonk's own mail, shared by every project (blank to skip):",
      default: existing?.defaultFromEmail ?? "",
      validate: (v) => validateListmonkDefaultFrom(v.trim()),
    })
  ).trim();

  const meta: ListmonkMeta = {
    status: "configured",
    url,
    apiUser,
    lastVerified: new Date().toISOString(),
    ...(defaultFromEmail ? { defaultFromEmail } : {}),
  };
  store.set("providers.listmonk", meta);
  await setSecret(SECRET_KEYS.listmonkApiToken, apiToken);
  console.log(chalk.green("  ✓ Listmonk configured"));
  return { ...meta, apiToken };
}

export async function getListmonkConfig(): Promise<ListmonkConfig | null> {
  const meta = store.get("providers.listmonk") as ListmonkMeta | undefined;
  if (!meta || meta.status !== "configured") return null;
  const apiToken = await getSecret(SECRET_KEYS.listmonkApiToken);
  if (!apiToken) return null;
  assertServiceUrl("Listmonk", meta.url);
  return { ...meta, apiToken };
}

/** The operator's neutral Listmonk default sender, or undefined. Reads
 *  the config store only (no keychain), so provisioning can call it
 *  with an auth override. */
export function getListmonkDefaultFromEmail(): string | undefined {
  const meta = store.get("providers.listmonk") as ListmonkMeta | undefined;
  return meta?.defaultFromEmail?.trim() || undefined;
}

/** `true`, or why `value` is not a sender address. Blank is allowed (no
 *  default sender). Any SES-verified address works, a project's own
 *  `mail.<domain>` included: it is the operator's explicit choice, and
 *  doctor stops flagging the configured value. */
export function validateListmonkDefaultFrom(value: string): true | string {
  if (!value) return true;
  const address = (value.match(/<([^>]+)>\s*$/)?.[1] ?? value).trim();
  if (!/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(address)) {
    return 'Expected an address, optionally with a name: "Newsletter <noreply@example.com>".';
  }
  return true;
}

/** Store the default sender without re-prompting the rest of
 *  the Listmonk config. Empty clears it. Does not touch Listmonk. */
export function setListmonkDefaultFromEmail(value: string): void {
  const meta = store.get("providers.listmonk") as ListmonkMeta | undefined;
  if (!meta) {
    throw new Error("Listmonk is not configured. Run `hatchkit config add listmonk` first.");
  }
  const check = validateListmonkDefaultFrom(value.trim());
  if (check !== true) throw new Error(check);
  const { defaultFromEmail: _old, ...rest } = meta;
  store.set(
    "providers.listmonk",
    value.trim() ? { ...rest, defaultFromEmail: value.trim() } : rest,
  );
}

/** Listmonk username of the admin credential. The operator creates this
 *  API user by hand (role Super Admin): the `hatchkit` API user above
 *  has no `users:*` / `roles:*` permission, and should not get them
 *  while projects still hold its token. */
export const LISTMONK_ADMIN_API_USER = "hatchkit-admin";

/** The credential that creates each project's own Listmonk roles and
 *  API user, or null when its token is not in the keychain (service
 *  `hatchkit`, account `listmonk:admin-api-token`). It talks to the
 *  configured Listmonk URL. It is never written into a project env. */
export async function getListmonkAdminAuth(): Promise<{
  url: string;
  apiUser: string;
  apiToken: string;
} | null> {
  const meta = store.get("providers.listmonk") as ListmonkMeta | undefined;
  if (!meta?.url) return null;
  const apiToken = (await getSecret(SECRET_KEYS.listmonkAdminApiToken))?.trim();
  if (!apiToken) return null;
  return { url: meta.url, apiUser: LISTMONK_ADMIN_API_USER, apiToken };
}

function normalizeListmonkUrlInput(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

/** Guided-manual walkthrough for `hatchkit config add listmonk --deploy`.
 *
 *  Coolify v4 ships a one-click Listmonk template (templates/compose/
 *  listmonk.yaml) — opening + deploying it from the dashboard is two
 *  clicks. The Coolify Services API would let us POST that in one call,
 *  but the endpoint shape drifted across v4.x minor versions and the
 *  Listmonk onboarding wizard + Admin → Users → New API user step is
 *  manual anyway. Pure API automation would mean a fragile call AND
 *  three human steps remaining; the guided form means zero fragile
 *  calls and three human steps remaining. Same net friction, no future
 *  Coolify-version regression liability. */
async function guideCoolifyListmonkDeploy(): Promise<void> {
  const coolify = await getCoolifyConfig();
  if (!coolify) {
    console.log(
      chalk.yellow(
        "  --deploy needs a configured Coolify instance. Run `hatchkit config add coolify` first.",
      ),
    );
    return;
  }
  const base = coolify.url.replace(/\/$/, "");
  console.log(chalk.bold("\n  ── Deploy Listmonk on Coolify ────────────────────────────\n"));
  console.log(
    [
      `  1. Open ${chalk.cyan(`${base}/`)}`,
      `  2. Pick (or create) a Project, then ${chalk.cyan("+ New → Service")}`,
      `  3. Search for ${chalk.cyan("listmonk")} in the template list, deploy it`,
      `  4. Wait for the container health check to flip green (~30s)`,
      `  5. Click the auto-assigned ${chalk.cyan("Domains")} URL — Listmonk's onboarding wizard opens`,
      `  6. Complete the wizard: create the superadmin account`,
      `  7. ${chalk.bold("Admin → Users → New API user")}: name it ${chalk.cyan("hatchkit")}`,
      `     and grant ${chalk.cyan("Lists: All")} + ${chalk.cyan("Subscribers: All")} + ${chalk.cyan("Campaigns: All")} + ${chalk.cyan("Settings: All")}`,
      `     (the Settings perm lets hatchkit auto-write SES SMTP creds + from-email)`,
      `  8. Copy the generated token — paste it on the next prompt`,
      "",
    ].join("\n"),
  );
  await confirm({
    message: "Ready to paste the Listmonk URL + API user + token?",
    default: true,
  });
}

// ---------------------------------------------------------------------------
// Provider: AWS SES (Simple Email Service)
//
// IAM access key + secret pair, paired with a region. Used both directly
// (sesv2 SendEmail / CreateEmailIdentity from the CLI) and indirectly
// (SMTP-relay credentials derived from the IAM secret + region — pasted
// into Listmonk's SMTP settings so Listmonk delivers via SES).
//
// Sandbox mode is the default state of every new SES account: outbound
// to non-verified addresses gets rejected until the user submits the
// production-access form in the AWS console. Surfaced inline so the
// user knows the constraint up front — `config add ses` can't lift it
// for them (web UI only, ~24h review).
// ---------------------------------------------------------------------------

export async function ensureSes(): Promise<SesConfig> {
  const existing = store.get("providers.ses") as SesMeta | undefined;
  const existingKeyId = await getSecret(SECRET_KEYS.sesAccessKeyId);
  const existingSecret = await getSecret(SECRET_KEYS.sesSecretAccessKey);

  if (existing?.status === "configured" && existing.region && existingKeyId && existingSecret) {
    return { ...existing, accessKeyId: existingKeyId, secretAccessKey: existingSecret };
  }

  console.log(chalk.yellow("\n  AWS SES is not configured yet. Let's set it up."));
  console.log(
    chalk.dim(
      "  New SES accounts start in sandbox mode — outbound goes only to addresses\n" +
        "  verified in advance (one-time per recipient). Request production access\n" +
        "  via the AWS console (~24h review) to send to anyone. While sandboxed:\n" +
        "    · Verify a recipient:  `hatchkit ses verify <email>`\n" +
        "    · See current state:   `hatchkit ses status`\n" +
        "  Hatchkit can verify your project's *sending* domain + derive SMTP creds\n" +
        "  before sandbox lifts; only actual broadcasts are blocked.",
    ),
  );

  const { SES_SMTP_REGIONS } = await import("./provision/ses.js");
  const region = await select<string>({
    message: "AWS region for SES (must have an SMTP endpoint):",
    default: existing?.region ?? "eu-west-1",
    choices: SES_SMTP_REGIONS.map((r) => ({ name: r, value: r })),
  });

  tokenHint(
    "https://console.aws.amazon.com/iam/home#/users",
    "AmazonSesFullAccess (or a tighter custom policy covering the ses:* actions Hatchkit calls)",
    "Pick an IAM USER (not a role) — programmatic access keys only.",
    "Bounce feedback also needs sns:CreateTopic, sns:Subscribe, sns:ListSubscriptionsByTopic (not in AmazonSesFullAccess).",
  );

  let accessKeyId = "";
  let secretAccessKey = "";
  for (;;) {
    accessKeyId = (
      await input({
        message: "AWS access key ID:",
        validate: validateRequired,
      })
    ).trim();
    secretAccessKey = await confirmPastedSecret("AWS secret access key");

    const spinner = ora("Verifying SES credentials...").start();
    try {
      const { probeSes } = await import("./provision/ses.js");
      const { identityCount } = await probeSes({ region, accessKeyId, secretAccessKey });
      spinner.succeed(`SES reachable in ${region} (${identityCount} identity/ies visible)`);
      break;
    } catch (err) {
      spinner.fail("Could not authenticate against SES");
      console.log(chalk.dim(`  ${err instanceof Error ? err.message : String(err)}`));
      const retry = await confirm({
        message: "Try a different access key / secret?",
        default: true,
      });
      if (!retry) throw err;
    }
  }

  const meta: SesMeta = {
    status: "configured",
    region,
    lastVerified: new Date().toISOString(),
  };
  store.set("providers.ses", meta);
  await setSecret(SECRET_KEYS.sesAccessKeyId, accessKeyId);
  await setSecret(SECRET_KEYS.sesSecretAccessKey, secretAccessKey);
  console.log(chalk.green("  ✓ SES configured"));
  return { ...meta, accessKeyId, secretAccessKey };
}

export async function getSesConfig(): Promise<SesConfig | null> {
  const meta = store.get("providers.ses") as SesMeta | undefined;
  if (!meta || meta.status !== "configured") return null;
  const accessKeyId = await getSecret(SECRET_KEYS.sesAccessKeyId);
  const secretAccessKey = await getSecret(SECRET_KEYS.sesSecretAccessKey);
  if (!accessKeyId || !secretAccessKey) return null;
  return { ...meta, accessKeyId, secretAccessKey };
}

// ---------------------------------------------------------------------------
// Provider: Google Search Console
// ---------------------------------------------------------------------------

const GOOGLE_SEARCH_CONSOLE_SCOPES = [
  "https://www.googleapis.com/auth/webmasters",
  "https://www.googleapis.com/auth/siteverification.verify_only",
];
const GOOGLE_OAUTH_CALLBACK_PATH = "/oauth/google/callback";
const GOOGLE_OAUTH_CALLBACK_WAIT_MS = 120_000;
const GOOGLE_OAUTH_TOKEN_TIMEOUT_MS = 30_000;

const HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_ID_ENV = "HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_ID";
const HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET_ENV =
  "HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET";
const DEFAULT_HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_ID = "";

export class GoogleOAuthClientSecretMissingError extends Error {
  constructor(operation: "token exchange" | "refresh token") {
    super(
      `Google OAuth ${operation} failed: client_secret is missing. ` +
        "Hatchkit sent PKCE, but Google Desktop loopback OAuth clients require their generated client secret at the token endpoint. " +
        `Re-run setup and paste the client secret, or set ${HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET_ENV}.`,
    );
    this.name = "GoogleOAuthClientSecretMissingError";
  }
}

function hatchkitGoogleSearchConsoleClientId(): string | null {
  const configured = process.env[HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_ID_ENV]?.trim();
  return configured || DEFAULT_HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_ID;
}

function hatchkitGoogleSearchConsoleClientIdSource(): "env" | "default" | null {
  return process.env[HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_ID_ENV]?.trim()
    ? "env"
    : DEFAULT_HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_ID
      ? "default"
      : null;
}

function hatchkitGoogleSearchConsoleClientSecret(): string | undefined {
  return process.env[HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET_ENV]?.trim() || undefined;
}

const GOOGLE_SEARCH_CONSOLE_SCOPE_REQUIREMENTS = [
  {
    label: "Search Console read/write",
    scopes: ["https://www.googleapis.com/auth/webmasters"],
  },
  {
    label: "Site Verification verify-only",
    scopes: [
      "https://www.googleapis.com/auth/siteverification.verify_only",
      "https://www.googleapis.com/auth/siteverification",
    ],
  },
];

function assertGoogleSearchConsoleScopes(scopes: string[]): void {
  const granted = new Set(scopes);
  const missing = GOOGLE_SEARCH_CONSOLE_SCOPE_REQUIREMENTS.filter(
    (req) => !req.scopes.some((scope) => granted.has(scope)),
  );
  if (missing.length === 0) return;
  throw new Error(
    "Google OAuth did not grant every scope Hatchkit needs. " +
      `Missing: ${missing.map((m) => m.label).join(", ")}. ` +
      "Re-run setup and approve both Search Console and Site Verification access.",
  );
}

function base64Url(input: Buffer): string {
  return input.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(64));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractGoogleOAuthCodeFromCallbackUrl(
  rawUrl: string,
  expectedState: string,
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error("Redirect URL is empty.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Could not parse the pasted Google redirect URL.");
  }
  if (url.pathname !== GOOGLE_OAUTH_CALLBACK_PATH) {
    throw new Error(
      `Expected a Google redirect URL ending in ${GOOGLE_OAUTH_CALLBACK_PATH}, got ${url.pathname}.`,
    );
  }
  const gotState = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  if (gotState !== expectedState) throw new Error("Google OAuth state mismatch.");
  if (error || !code) throw new Error(`Google OAuth failed: ${error ?? "missing code"}.`);
  return code;
}

async function waitForGoogleOAuthCode(args: {
  codePromise: Promise<string>;
  redirectUri: string;
  state: string;
}): Promise<string> {
  const callbackResult = args.codePromise.then(
    (code) => ({ kind: "code" as const, code }),
    (error) => ({ kind: "error" as const, error: error as Error }),
  );

  while (true) {
    const result = await Promise.race([
      callbackResult,
      sleep(GOOGLE_OAUTH_CALLBACK_WAIT_MS).then(() => ({ kind: "timeout" as const })),
    ]);
    if (result.kind === "code") return result.code;
    if (result.kind === "error") throw result.error;

    console.log(
      chalk.yellow(
        "\n  Still waiting for Google to redirect your browser back to the local callback server.",
      ),
    );
    console.log(chalk.dim(`  Expected callback: ${chalk.cyan(args.redirectUri)}`));
    console.log(
      chalk.dim(
        '  If your browser ended on a localhost URL, a blank page, or a "site can\'t be reached" page, paste the full address below.',
      ),
    );

    if (!process.stdin.isTTY) {
      throw new Error(
        "Timed out waiting for the Google OAuth callback. Re-run in an interactive terminal, or copy the final localhost redirect URL from your browser when prompted.",
      );
    }

    const pasted = (
      await input({
        message: "Google redirect URL (leave blank to keep waiting):",
      })
    ).trim();
    if (!pasted) {
      console.log(chalk.dim("  Keeping the callback server open. Finish the browser flow."));
      continue;
    }

    try {
      return extractGoogleOAuthCodeFromCallbackUrl(pasted, args.state);
    } catch (err) {
      console.log(chalk.yellow(`  ${(err as Error).message}`));
      console.log(
        chalk.dim("  Try pasting the final localhost callback URL, including the code and state."),
      );
    }
  }
}

export async function exchangeGoogleCode(args: {
  clientId: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier?: string;
}): Promise<{ access_token: string; refresh_token?: string; scope?: string }> {
  const body = new URLSearchParams({
    client_id: args.clientId,
    code: args.code,
    grant_type: "authorization_code",
    redirect_uri: args.redirectUri,
  });
  if (args.clientSecret) body.set("client_secret", args.clientSecret);
  if (args.codeVerifier) body.set("code_verifier", args.codeVerifier);
  let res: Response;
  try {
    res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(GOOGLE_OAUTH_TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Google OAuth token exchange failed: ${(err as Error).message}`);
  }
  const json = (await res.json().catch(() => null)) as {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
    error?: string;
    error_description?: string;
  } | null;
  if (!res.ok || !json?.access_token) {
    const msg = json?.error_description ?? json?.error ?? `HTTP ${res.status}`;
    if (/client_secret is missing/i.test(msg) && !args.clientSecret) {
      throw new GoogleOAuthClientSecretMissingError("token exchange");
    }
    throw new Error(`Google OAuth token exchange failed: ${msg}`);
  }
  return {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    scope: json.scope,
  };
}

async function runGoogleOAuthLoopback(args: {
  clientId: string;
  clientSecret?: string;
  allowClientSecretFallback?: boolean;
}): Promise<{ refreshToken: string; scopes: string[]; clientSecret?: string }> {
  const port = await pickPort(49152, 65535, new Set());
  const state = randomBytes(18).toString("hex");
  const pkce = createPkcePair();
  const redirectUri = `http://127.0.0.1:${port}/oauth/google/callback`;
  let effectiveClientSecret = args.clientSecret;

  let settled = false;
  let resolveCode: (code: string) => void = () => {};
  let rejectCode: (err: Error) => void = () => {};
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", redirectUri);
    if (url.pathname !== GOOGLE_OAUTH_CALLBACK_PATH) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    const gotState = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");
    if (gotState !== state) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("State mismatch. Return to the terminal and retry setup.");
      if (!settled) {
        settled = true;
        rejectCode(new Error("Google OAuth state mismatch."));
      }
      return;
    }
    if (error || !code) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Google authorization failed. Return to the terminal and retry setup.");
      if (!settled) {
        settled = true;
        rejectCode(
          new Error(
            `Google OAuth failed: ${error ?? "missing code"}. ` +
              "If the Google OAuth app is in Testing mode, add this Google account as a test user under Google Auth Platform > Audience, then retry. " +
              "Verification Center review is not required for Testing apps; production/broad-use apps should publish and complete verification.",
          ),
        );
      }
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Google Search Console authorization complete. You can close this tab.");
    if (!settled) {
      settled = true;
      resolveCode(code);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", args.clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", GOOGLE_SEARCH_CONSOLE_SCOPES.join(" "));
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent");
  authUrl.searchParams.set("state", state);
  if (pkce) {
    authUrl.searchParams.set("code_challenge", pkce.challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
  }

  console.log(chalk.dim("\n  Open this URL in your browser, approve access, then return here:"));
  console.log(chalk.cyan(`  ${authUrl.toString()}\n`));
  console.log(
    chalk.dim(
      `  Waiting for Google to redirect your browser to ${chalk.cyan(redirectUri)}. ` +
        "If the browser cannot reach localhost, Hatchkit will ask you to paste the final redirect URL.",
    ),
  );

  try {
    const code = await waitForGoogleOAuthCode({ codePromise, redirectUri, state });
    console.log(chalk.green("  ✓ Google OAuth callback received"));
    console.log(chalk.dim("  Exchanging authorization code for a refresh token..."));
    let token: { access_token: string; refresh_token?: string; scope?: string };
    try {
      token = await exchangeGoogleCode({
        clientId: args.clientId,
        clientSecret: effectiveClientSecret,
        code,
        redirectUri,
        codeVerifier: pkce?.verifier,
      });
    } catch (err) {
      if (
        err instanceof GoogleOAuthClientSecretMissingError &&
        !effectiveClientSecret &&
        args.allowClientSecretFallback &&
        process.stdin.isTTY
      ) {
        console.log(chalk.yellow("\n  Google rejected secretless PKCE for this OAuth client."));
        console.log(
          chalk.dim(
            "  Hatchkit sent client_id, code, redirect_uri, grant_type=authorization_code, and code_verifier. " +
              "Google Desktop loopback OAuth clients require the generated client secret at the token endpoint. " +
              "Paste it to retry this same authorization code; Hatchkit stores it in the OS keychain.",
          ),
        );
        const fallbackSecret = await confirmPastedSecret("Google OAuth client secret");
        effectiveClientSecret = fallbackSecret;
        console.log(chalk.dim("  Retrying token exchange with the Desktop client secret..."));
        token = await exchangeGoogleCode({
          clientId: args.clientId,
          clientSecret: effectiveClientSecret,
          code,
          redirectUri,
          codeVerifier: pkce?.verifier,
        });
      } else {
        throw err;
      }
    }
    if (!token.refresh_token) {
      throw new Error(
        "Google did not return a refresh token. Re-run setup and keep `prompt=consent`, or revoke the app at https://myaccount.google.com/permissions and try again.",
      );
    }
    const scopes = token.scope?.split(/\s+/).filter(Boolean) ?? GOOGLE_SEARCH_CONSOLE_SCOPES;
    assertGoogleSearchConsoleScopes(scopes);
    console.log(chalk.green("  ✓ Google granted Search Console + Site Verification access"));
    return {
      refreshToken: token.refresh_token,
      scopes,
      clientSecret: effectiveClientSecret,
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export async function refreshGoogleSearchConsoleAccessToken(
  cfg: GoogleSearchConsoleConfig,
): Promise<string> {
  const body = new URLSearchParams({
    client_id: cfg.clientId,
    refresh_token: cfg.refreshToken,
    grant_type: "refresh_token",
  });
  if (cfg.clientSecret) body.set("client_secret", cfg.clientSecret);
  let res: Response;
  try {
    res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(GOOGLE_OAUTH_TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Google refresh token failed: ${(err as Error).message}`);
  }
  const json = (await res.json().catch(() => null)) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  } | null;
  if (!res.ok || !json?.access_token) {
    const msg = json?.error_description ?? json?.error ?? `HTTP ${res.status}`;
    if (/client_secret is missing/i.test(msg) && !cfg.clientSecret) {
      throw new GoogleOAuthClientSecretMissingError("refresh token");
    }
    throw new Error(`Google refresh token failed: ${msg}`);
  }
  return json.access_token;
}

async function promptByoGoogleSearchConsoleOAuthClient(
  existingClientId?: string,
): Promise<{ clientId: string; clientSecret?: string }> {
  tokenHint(
    "https://console.cloud.google.com/apis/credentials",
    "OAuth client (Desktop app) with Search Console API + Site Verification API enabled",
    `Scopes: ${GOOGLE_SEARCH_CONSOLE_SCOPES.join(", ")}; copy both the Desktop client ID and generated client secret`,
  );
  const clientId = (
    await input({
      message: "Google OAuth client ID:",
      default: existingClientId ?? undefined,
      validate: validateRequired,
    })
  ).trim();
  const clientSecret = await confirmPastedSecret("Google OAuth client secret");
  return { clientId, clientSecret };
}

export async function ensureGoogleSearchConsole(): Promise<GoogleSearchConsoleConfig> {
  const existing = store.get("providers.googleSearchConsole") as
    | GoogleSearchConsoleMeta
    | undefined;
  const existingClientId = await getSecret(SECRET_KEYS.googleSearchConsoleClientId);
  const existingClientSecret = await getSecret(SECRET_KEYS.googleSearchConsoleClientSecret);
  const existingRefreshToken = await getSecret(SECRET_KEYS.googleSearchConsoleRefreshToken);
  const hatchkitClientId = hatchkitGoogleSearchConsoleClientId();
  const hatchkitClientIdSource = hatchkitGoogleSearchConsoleClientIdSource();
  const existingMode = existing?.oauthMode ?? (existingClientId ? "byo-client" : "hatchkit-pkce");

  if (existing?.status === "configured" && existingRefreshToken) {
    const resolvedId =
      existingClientId ?? (existingMode === "hatchkit-pkce" ? hatchkitClientId : undefined);
    if (resolvedId)
      return {
        ...existing,
        oauthMode: existingMode,
        clientId: resolvedId,
        clientSecret:
          existingClientSecret ??
          (resolvedId === hatchkitClientId ? hatchkitGoogleSearchConsoleClientSecret() : undefined),
        refreshToken: existingRefreshToken,
      };
  }

  console.log(chalk.yellow("\n  Google Search Console is not configured yet. Let's set it up."));
  console.log(
    chalk.dim(
      "  Hatchkit uses Google OAuth for Search Console and Site Verification.\n" +
        "  You sign in with your own Google account; Hatchkit stores only that\n" +
        "  account's refresh token in your OS keychain on this machine.\n",
    ),
  );

  let clientId: string;
  let clientSecret: string | undefined;
  let oauthMode: GoogleSearchConsoleMeta["oauthMode"];
  if (existingClientId && existingClientSecret) {
    clientId = existingClientId;
    clientSecret = existingClientSecret;
    oauthMode = "byo-client";
    console.log(
      chalk.dim("  Reusing your saved Google OAuth client. Renew account authorization below."),
    );
  } else if (hatchkitClientId) {
    clientId = hatchkitClientId;
    clientSecret = hatchkitGoogleSearchConsoleClientSecret();
    oauthMode = "hatchkit-pkce";
    console.log(
      chalk.dim(
        hatchkitClientIdSource === "env"
          ? `  Using the Google OAuth desktop client from ${HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_ID_ENV}.`
          : "  Using Hatchkit's packaged Google OAuth desktop client.",
      ),
    );
    if (!clientSecret && hatchkitClientIdSource === "env") {
      throw new Error(
        `${HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_ID_ENV} is set, but ${HATCHKIT_GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET_ENV} is missing. ` +
          "Google Desktop loopback OAuth clients require the generated client secret.",
      );
    }
  } else {
    oauthMode = "byo-client";
    console.log(
      chalk.dim(
        "  No Hatchkit Google OAuth client id is configured in this environment.\n" +
          "  Falling back to the legacy BYO Google Cloud OAuth client setup.\n",
      ),
    );
    const byo = await promptByoGoogleSearchConsoleOAuthClient(existingClientId ?? undefined);
    clientId = byo.clientId;
    clientSecret = byo.clientSecret;
  }
  let oauth: { refreshToken: string; scopes: string[]; clientSecret?: string };
  try {
    oauth = await runGoogleOAuthLoopback({
      clientId,
      clientSecret,
      allowClientSecretFallback: oauthMode === "byo-client",
    });
  } catch (err) {
    if (
      err instanceof GoogleOAuthClientSecretMissingError &&
      oauthMode === "hatchkit-pkce" &&
      hatchkitClientIdSource === "default" &&
      !clientSecret &&
      process.stdin.isTTY
    ) {
      console.log(chalk.yellow("\n  Hatchkit's packaged Google OAuth client needs a secret."));
      console.log(
        chalk.dim(
          "  Falling back to your own Google Cloud Desktop OAuth client so Hatchkit can store the matching client ID/secret locally.",
        ),
      );
      oauthMode = "byo-client";
      const byo = await promptByoGoogleSearchConsoleOAuthClient(existingClientId ?? undefined);
      clientId = byo.clientId;
      clientSecret = byo.clientSecret;
      oauth = await runGoogleOAuthLoopback({
        clientId,
        clientSecret,
        allowClientSecretFallback: true,
      });
    } else {
      throw err;
    }
  }
  if (!clientSecret && oauth.clientSecret) clientSecret = oauth.clientSecret;

  const meta: GoogleSearchConsoleMeta = {
    status: "configured",
    scopes: oauth.scopes,
    oauthMode,
    lastVerified: new Date().toISOString(),
  };
  store.set("providers.googleSearchConsole", meta);
  // A refresh token belongs to this exact OAuth client. Preserve the pair
  // even when setup used environment variables or a packaged client.
  await setSecret(SECRET_KEYS.googleSearchConsoleClientId, clientId);
  if (clientSecret) await setSecret(SECRET_KEYS.googleSearchConsoleClientSecret, clientSecret);
  else await deleteSecret(SECRET_KEYS.googleSearchConsoleClientSecret);
  await setSecret(SECRET_KEYS.googleSearchConsoleRefreshToken, oauth.refreshToken);
  console.log(chalk.green("  ✓ Google Search Console configured"));
  return { ...meta, clientId, clientSecret, refreshToken: oauth.refreshToken };
}

export async function getGoogleSearchConsoleConfig(): Promise<GoogleSearchConsoleConfig | null> {
  const meta = store.get("providers.googleSearchConsole") as GoogleSearchConsoleMeta | undefined;
  if (!meta || meta.status !== "configured") return null;
  const oauthMode = meta.oauthMode ?? "byo-client";
  const clientId = await getSecret(SECRET_KEYS.googleSearchConsoleClientId);
  const clientSecret = await getSecret(SECRET_KEYS.googleSearchConsoleClientSecret);
  const refreshToken = await getSecret(SECRET_KEYS.googleSearchConsoleRefreshToken);
  if (!refreshToken) return null;
  if (oauthMode === "hatchkit-pkce") {
    const resolvedId = clientId ?? hatchkitGoogleSearchConsoleClientId();
    if (!resolvedId) return null;
    return {
      ...meta,
      oauthMode,
      clientId: resolvedId,
      clientSecret: clientSecret ?? hatchkitGoogleSearchConsoleClientSecret(),
      refreshToken,
    };
  }
  if (!clientId) return null;
  return {
    ...meta,
    oauthMode: "byo-client",
    clientId,
    clientSecret: clientSecret ?? undefined,
    refreshToken,
  };
}

// ---------------------------------------------------------------------------
// Provider: Stripe (payments)
// ---------------------------------------------------------------------------
//
// One Stripe account per project. Stripe's public API cannot mint API keys
// (dashboard only), so each project's own sk + pk are pasted at create /
// adopt / `hatchkit add <project> stripe` time, stored in the keychain
// under `stripe:project:<name>:<mode>:*` and written into that project's
// env files. Best practice, and what those prompts steer toward: one
// Sandbox per project in test mode, a project-scoped restricted key live.
//
// hatchkit's own writes (webhook endpoints, `hatchkit stripe sync`
// products and prices) go to the project's account: with an optional
// **organization key** per mode (`stripe:org:<mode>:secret-key`, from
// `hatchkit config add stripe` or `hatchkit stripe org-key`) plus
// `Stripe-Context: <acct_…>` when `.hatchkit.json` names the account,
// else with the project's own key. No global key is required.
//
// Until 2026-11-08 setup asked for a **master key** per mode
// (`stripe:master:<mode>:secret-key`), which created every project's
// webhook in the master's own account. Setup no longer asks for one; a
// stored master key is read only to find webhooks made that way
// (rename-domain, destroy, inventory), and `hatchkit doctor` lists it.
// See https://docs.stripe.com/get-started/account/multiple-accounts.

/** Mode + secret key prefix used as a sanity check before storing a
 *  Stripe key for that mode. Restricted keys (`rk_*`) follow the same
 *  prefix convention as raw secret keys (`sk_*`). */
export function classifyStripeSecret(value: string): "test" | "live" | null {
  if (/^(sk|rk)_test_/.test(value)) return "test";
  if (/^(sk|rk)_live_/.test(value)) return "live";
  return null;
}

/** One line for status/setup: which organization keys are stored, and
 *  any legacy master keys still kept for older webhooks. */
export function describeStripeMeta(meta: StripeMeta | undefined): string | undefined {
  if (!meta || meta.status !== "configured") return undefined;
  const list = (test?: boolean, live?: boolean) =>
    [test && "test", live && "live"].filter(Boolean).join(" + ");
  const org = list(meta.hasTestOrgKey, meta.hasLiveOrgKey);
  const legacy = list(meta.hasTestMaster, meta.hasLiveMaster);
  return [
    org ? `organization key: ${org}` : "per-project keys",
    legacy ? `legacy master key: ${legacy}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Store one Stripe organization key and note it in `providers.stripe`.
 *  Refuses a key whose prefix names the other mode. */
export async function storeStripeOrgKey(mode: "test" | "live", key: string): Promise<void> {
  const classified = classifyStripeSecret(key);
  if (classified !== mode) {
    throw new Error(
      `The pasted key is ${classified ? `a ${classified} key` : "not a Stripe secret key"}, not ${mode}.`,
    );
  }
  await setSecret(SECRET_KEYS.stripeOrgSecretKey(mode), key);
  const meta = (store.get("providers.stripe") as StripeMeta | undefined) ?? {};
  store.set("providers.stripe", {
    ...meta,
    status: "configured",
    ...(mode === "test" ? { hasTestOrgKey: true } : { hasLiveOrgKey: true }),
    lastVerified: new Date().toISOString(),
  } satisfies StripeMeta);
}

/** Where to make the organization key, printed before the paste. */
export function stripeOrgKeyHint(mode: "test" | "live"): string {
  return [
    "",
    "  Stripe dashboard → your organization → API keys → Create restricted key.",
    "  Permissions: Products write, Prices write, Webhook Endpoints write.",
    `  ${mode === "test" ? "Use the sandbox/test variant." : "Live key: it can write to every account in the organization."}`,
    "",
  ].join("\n");
}

/** `hatchkit config add stripe`: optional organization keys. Stripe needs
 *  no global key; without an organization key every project's own key
 *  writes to its own account. Marks the provider configured either way,
 *  so `status` and the setup stepper stop listing it as missing. */
export async function ensureStripe(): Promise<StripeConfig> {
  const existing = store.get("providers.stripe") as StripeMeta | undefined;
  if (existing?.status === "configured") return getStripeConfig();

  console.log(
    chalk.dim(
      "\n  Stripe: each project uses its own Stripe account. Its keys are asked for\n" +
        "  when a project gets Stripe (`hatchkit create`, `adopt`, `add <project> stripe`).\n" +
        "  An organization key (Stripe Organizations) is optional: with it, hatchkit\n" +
        "  writes webhooks, products and prices into each project's account with one\n" +
        "  key (Stripe-Context). It is NEVER copied into a project.\n",
    ),
  );

  // A pre-2026-09 single key: it was account-wide and is no longer used.
  const legacy = await getSecret(SECRET_KEYS.stripeSecretKey);
  if (legacy) {
    console.log(chalk.yellow("  Removing a legacy Stripe key from an old hatchkit version.\n"));
    await deleteSecret(SECRET_KEYS.stripeSecretKey);
    await deleteSecret(SECRET_KEYS.stripePublishableKey);
  }

  const steps: Step<Record<string, never>>[] = (["test", "live"] as const).map((mode) => ({
    name: `Stripe ${mode} organization key`,
    run: async (s) => {
      const want = await confirm({
        message: `Store a Stripe organization key for ${mode.toUpperCase()} now? (optional)`,
        default: false,
      });
      if (!want) return s;
      console.log(chalk.dim(stripeOrgKeyHint(mode)));
      const key = await confirmPastedSecret(`Stripe organization ${mode} key`);
      await storeStripeOrgKey(mode, key);
      return s;
    },
  }));
  await runSteps(steps, {});

  const meta = (store.get("providers.stripe") as StripeMeta | undefined) ?? {};
  store.set("providers.stripe", {
    ...meta,
    status: "configured",
    lastVerified: new Date().toISOString(),
  } satisfies StripeMeta);
  const stored = await getStripeConfig();
  console.log(chalk.green(`  ✓ Stripe: ${describeStripeMeta(stored) ?? "per-project keys"}`));
  return stored;
}

/** Stripe keys hatchkit holds outside any project: organization keys and
 *  legacy master keys. Never prompts; an empty result is normal. */
export async function getStripeConfig(): Promise<StripeConfig> {
  const meta = (store.get("providers.stripe") as StripeMeta | undefined) ?? {
    status: "unconfigured",
  };
  const value = async (account: string) => (await getSecret(account)) ?? undefined;
  return {
    ...meta,
    testOrgKey: await value(SECRET_KEYS.stripeOrgSecretKey("test")),
    liveOrgKey: await value(SECRET_KEYS.stripeOrgSecretKey("live")),
    testSecretKey: await value(SECRET_KEYS.stripeMasterTestSecretKey),
    liveSecretKey: await value(SECRET_KEYS.stripeMasterLiveSecretKey),
  };
}

// ---------------------------------------------------------------------------
// Provider: GHCR (GitHub Container Registry pull credentials)
// ---------------------------------------------------------------------------
//
// Used by `hatchkit adopt` Path B: when the user adopts a private repo,
// GHCR's auto-created package inherits the privacy and Coolify can't pull
// it without auth. Hatchkit registers this PAT with Coolify's private-
// registries store so every adopted private app on this Coolify install
// pulls authenticated. One PAT per machine — there's no per-project
// state in here.
//
// Token requirements:
//   · Minimum scope: `read:packages`. Hatchkit only ever uses it to pull.
//   · The matching `username` is the token owner's GitHub login (we look
//     it up via `gh api /user --jq .login` while we have the token in
//     hand). Coolify stores it alongside the password — it's what its
//     `docker login ghcr.io` ultimately sends.
//
// Token validation:
//   · `GET /user` succeeds → token works, login captured.
//   · 401/403 → wrong scope or revoked PAT; surface a precise error
//     instead of letting it fail downstream during a 5-minute deploy.

/** Verify a GHCR pull token against `GET /user`. Returns the token
 *  owner's GitHub login on success, throws on rejection. Shared by
 *  every persistence path (gh-derived + manual paste) so a bad token
 *  is caught before a 5-minute deploy fails on `unauthorized`. */
async function verifyGhcrToken(pullToken: string): Promise<string> {
  const res = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${pullToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "hatchkit",
    },
  });
  if (!res.ok) {
    throw new Error(
      `HTTP ${res.status} — token rejected by GitHub. Check it has \`read:packages\` and isn't expired.`,
    );
  }
  const body = (await res.json()) as { login?: string };
  if (!body.login) {
    throw new Error("GitHub returned no `login` for this token — is it a user PAT?");
  }
  return body.login;
}

/** Persist a verified pull token + login to the keychain + config
 *  store. `manual` records whether the user opted into the paste flow
 *  so adopt's GHCR-on-Coolify path can honor it. */
async function persistGhcrConfig(
  pullToken: string,
  username: string,
  opts: { manual?: boolean } = {},
): Promise<GhcrConfig> {
  const meta: GhcrMeta = {
    status: "configured",
    lastVerified: new Date().toISOString(),
    username,
    manual: opts.manual ? true : undefined,
  };
  store.set("providers.ghcr", meta);
  await setSecret(SECRET_KEYS.ghcrPullToken, pullToken);
  return { ...meta, pullToken };
}

/** GitHub OAuth packages scopes are a superset hierarchy:
 *  `admin:packages` ⊃ `write:packages` ⊃ `read:packages`. Any of the
 *  three grants pull access, so the gh-token path accepts whichever
 *  the user already has rather than forcing a refresh for `read:` when
 *  `write:` is already present. */
function hasPackagesReadScope(scopes: string[]): boolean {
  return (
    scopes.includes("read:packages") ||
    scopes.includes("write:packages") ||
    scopes.includes("admin:packages")
  );
}

/** Try to derive a GHCR pull token from the active gh CLI session.
 *  Returns the persisted config on success, or a structured "reason"
 *  on failure so the caller decides between falling through to the
 *  paste flow or surfacing a caveat.
 *
 *  Success path is silent — one spinner line, no prompts beyond the
 *  one-time browser handoff when `read:packages` is missing from the
 *  active token's scopes. The verification still happens via the
 *  existing `GET /user` smoke check, so a misconfigured gh token
 *  fails fast here instead of mid-deploy.
 *
 *  `opts.allowRefresh: false` skips the interactive `gh auth refresh`
 *  step — used by adopt's auto-call path so a missing scope falls
 *  through to a caveat rather than hijacking the run with a browser
 *  prompt. */
async function tryGhCliGhcr(
  opts: { allowRefresh: boolean } = { allowRefresh: true },
): Promise<
  { ok: true; config: GhcrConfig } | { ok: false; reason: string; recoverable: "paste" | "caveat" }
> {
  if (!(await ghAvailable())) {
    return {
      ok: false,
      reason: "gh CLI not available or not logged into github.com",
      recoverable: "paste",
    };
  }

  let scopes = await ghTokenScopes();
  if (scopes && !hasPackagesReadScope(scopes)) {
    if (!opts.allowRefresh) {
      return {
        ok: false,
        reason: "gh token is missing the `read:packages` scope",
        recoverable: "caveat",
      };
    }
    console.log(
      chalk.dim(
        "  → gh token is missing `read:packages`. Running a one-time scope upgrade\n" +
          "    so Coolify can pull private GHCR images. A browser tab will open.",
      ),
    );
    const refreshed = await refreshGhScope("read:packages");
    if (!refreshed) {
      return {
        ok: false,
        reason: "gh auth refresh declined or failed",
        recoverable: "paste",
      };
    }
    scopes = await ghTokenScopes();
  }

  const spinner = ora("Using gh CLI token for ghcr.io").start();
  const pullToken = await ghAuthToken();
  if (!pullToken) {
    spinner.fail("gh auth token returned no value");
    return { ok: false, reason: "gh auth token empty", recoverable: "paste" };
  }
  let username: string | null = await ghUserLogin();
  try {
    const verified = await verifyGhcrToken(pullToken);
    if (!username) username = verified;
    if (username !== verified) {
      spinner.fail("gh login disagrees with token owner");
      return {
        ok: false,
        reason: `gh reports user "${username}" but the token belongs to "${verified}"`,
        recoverable: "paste",
      };
    }
  } catch (err) {
    spinner.fail("gh CLI token rejected by GitHub");
    return {
      ok: false,
      reason: (err as Error).message,
      recoverable: "caveat",
    };
  }
  spinner.succeed(`Using gh CLI token for ghcr.io (${username})`);

  const config = await persistGhcrConfig(pullToken, username);
  console.log(chalk.green(`  ✓ GHCR configured (${username})`));
  console.log(
    chalk.dim(
      "    Rotating `gh auth` invalidates this token — re-run `hatchkit config add ghcr` after.",
    ),
  );
  return { ok: true, config };
}

/** Interactive paste flow — kept verbatim from the pre-gh implementation
 *  so `--manual` is exactly the legacy behavior. Used by `hatchkit
 *  config add ghcr --manual` and as the fallback when the gh path
 *  bails out. */
async function ensureGhcrViaPaste(): Promise<GhcrConfig> {
  console.log(chalk.yellow("\n  GHCR is not configured yet. Let's set it up."));
  console.log(
    chalk.dim(
      "  Used by `hatchkit adopt` for private repos — Coolify needs a PAT to pull\n" +
        "  the published GHCR image. One PAT per machine covers every adopted private\n" +
        "  app on this Coolify install.\n",
    ),
  );
  tokenHint(
    "https://github.com/settings/tokens?type=beta",
    "Fine-grained PAT, scope `read:packages` (no other access required)",
  );
  const pullToken = await confirmPastedSecret("GHCR pull token");

  const spinner = ora("Verifying GHCR token (gh API /user)...").start();
  let username: string;
  try {
    username = await verifyGhcrToken(pullToken);
    spinner.succeed(`GHCR token verified (user: ${username})`);
  } catch (error) {
    spinner.fail("Could not verify GHCR token");
    throw error;
  }

  const config = await persistGhcrConfig(pullToken, username, { manual: true });
  console.log(chalk.green(`  ✓ GHCR configured (${username})`));
  return config;
}

/** Interactive entry point used by `hatchkit config add ghcr`. Tries
 *  the gh CLI first (zero prompts when scopes are already in place;
 *  one browser handoff when `read:packages` needs adding), then falls
 *  back to the paste flow when gh can't satisfy. `opts.manual` skips
 *  the gh path entirely — power users who want a machine PAT separate
 *  from their personal gh session pass `--manual`. */
export async function ensureGhcr(opts: { manual?: boolean } = {}): Promise<GhcrConfig> {
  const existing = store.get("providers.ghcr") as GhcrMeta | undefined;
  const existingToken = await getSecret(SECRET_KEYS.ghcrPullToken);

  if (existing?.status === "configured" && existingToken && existing.username) {
    return { ...existing, pullToken: existingToken };
  }

  if (!opts.manual) {
    const r = await tryGhCliGhcr({ allowRefresh: true });
    if (r.ok) return r.config;
    console.log(chalk.dim(`  · gh CLI path unavailable: ${r.reason}. Falling back to paste.`));
  }

  return ensureGhcrViaPaste();
}

/** Non-prompting variant for `hatchkit adopt`: auto-runs the gh path
 *  (without the interactive `gh auth refresh` browser handoff) but
 *  never falls back to a paste prompt. Returns null when gh can't
 *  satisfy — adopt then surfaces the existing "GHCR pull credentials
 *  not configured" caveat so the user can run `hatchkit config add
 *  ghcr` and resume. Keeps adopt non-interactive when gh is enough. */
export async function ensureGhcrViaGh(): Promise<GhcrConfig | null> {
  const existing = await getGhcrConfig();
  if (existing) return existing;
  const r = await tryGhCliGhcr({ allowRefresh: false });
  return r.ok ? r.config : null;
}

export async function getGhcrConfig(): Promise<GhcrConfig | null> {
  const meta = store.get("providers.ghcr") as GhcrMeta | undefined;
  if (!meta || meta.status !== "configured" || !meta.username) return null;
  const pullToken = await getSecret(SECRET_KEYS.ghcrPullToken);
  if (!pullToken) return null;
  return { ...meta, pullToken };
}

// ---------------------------------------------------------------------------
// First-time setup / onboarding
// ---------------------------------------------------------------------------

export async function isFirstRun(): Promise<boolean> {
  const config = getConfig();
  return config.providers.github.status === "unconfigured" && !config.providers.coolify;
}

// ---------------------------------------------------------------------------
// Stepper — hatchkit setup as a pickable menu of provider steps
// ---------------------------------------------------------------------------

/** One provider step in the setup stepper. A step knows its current status
 *  (rendered next to its name in the menu) and how to (re)configure itself. */
interface SetupStep {
  /** Stable id — used to keep the same step selected across reruns. */
  key: string;
  /** Human label shown in the menu. */
  label: string;
  /** Returns `{ configured, summary? }`. Called before every render. */
  status: () => { configured: boolean; summary?: string };
  /** Runs the provider setup, wiping any stored meta/secrets first so the
   *  ensureFn always re-prompts (otherwise it early-returns). */
  run: () => Promise<void>;
}

/** Wipe a provider's stored meta + secret keys so its ensureFn re-prompts. */
async function wipeProvider(
  storeKey: Parameters<Conf<CliConfig>["delete"]>[0],
  secretKeys: string[],
): Promise<void> {
  store.delete(storeKey);
  for (const k of secretKeys) await deleteSecret(k);
}

type ReconfigurableProvider =
  | "coolify"
  | "coolify-github-app"
  | "hetzner"
  | "dns"
  | "cloudflare"
  | "cloudflare-workers"
  | "glitchtip"
  | "plausible"
  | "listmonk"
  | "ses"
  | "search-console"
  | "stripe"
  | "ghcr"
  | `s3.${"hetzner" | "aws" | "r2"}`
  | `gpu.${"modal" | "runpod" | "hf" | "replicate"}`;

/** Wipe + re-prompt for a single provider. Shared by the stepper and by
 *  `hatchkit config add <provider>` so both paths always re-prompt rather
 *  than silently no-op on already-configured providers.
 *
 *  `opts` is provider-specific: only the `listmonk` branch consults it
 *  today (`deploy` flips on the guided Coolify-deploy walkthrough). Other
 *  branches ignore it. */
export async function reconfigureProvider(
  name: ReconfigurableProvider,
  opts: { deploy?: boolean; manual?: boolean } = {},
): Promise<void> {
  if (name === "coolify") {
    await wipeProvider("providers.coolify", [SECRET_KEYS.coolifyToken]);
    await ensureCoolify();
  } else if (name === "coolify-github-app") {
    // No stored secret — the Coolify GitHub App lives on the Coolify
    // server + on github.com. The walkthrough is interactive and
    // idempotent, so "reconfigure" just re-runs it.
    const { ensureCoolifyGithubApp } = await import("./deploy/coolify-github-app.js");
    await ensureCoolifyGithubApp();
  } else if (name === "hetzner") {
    await wipeProvider("providers.hetzner", [SECRET_KEYS.hetznerToken]);
    await ensureHetzner();
  } else if (name === "dns") {
    await wipeProvider("providers.dns", [
      SECRET_KEYS.dnsInwxPassword,
      SECRET_KEYS.dnsCloudflareToken,
    ]);
    await ensureDns();
  } else if (name === "cloudflare" || name === "cloudflare-workers") {
    // Preserve the old credential if setup is cancelled or verification fails.
    await ensureCloudflare({ force: true });
    if (name === "cloudflare-workers") await ensureCloudflareProvisioner();
  } else if (name === "glitchtip") {
    await wipeProvider("providers.glitchtip", [SECRET_KEYS.glitchtipToken]);
    await ensureGlitchtip();
  } else if (name === "plausible") {
    await wipeProvider("providers.plausible", [SECRET_KEYS.plausibleApiKey]);
    await ensurePlausible();
  } else if (name === "listmonk") {
    await wipeProvider("providers.listmonk", [SECRET_KEYS.listmonkApiToken]);
    await ensureListmonk({ deploy: opts.deploy });
  } else if (name === "ses") {
    await wipeProvider("providers.ses", [
      SECRET_KEYS.sesAccessKeyId,
      SECRET_KEYS.sesSecretAccessKey,
    ]);
    await ensureSes();
  } else if (name === "search-console") {
    await wipeProvider("providers.googleSearchConsole", [
      SECRET_KEYS.googleSearchConsoleClientId,
      SECRET_KEYS.googleSearchConsoleClientSecret,
      SECRET_KEYS.googleSearchConsoleRefreshToken,
    ]);
    await ensureGoogleSearchConsole();
  } else if (name === "stripe") {
    // NB: per-project Stripe entries (`stripe:project:<name>:*`) are
    // intentionally NOT swept here — those belong to individual scaffolded
    // projects and are removed by `hatchkit destroy <project>`. Legacy
    // master keys stay too: they still find webhooks they created.
    const legacy = store.get("providers.stripe") as StripeMeta | undefined;
    await wipeProvider("providers.stripe", [
      SECRET_KEYS.stripeOrgSecretKey("test"),
      SECRET_KEYS.stripeOrgSecretKey("live"),
      SECRET_KEYS.stripeSecretKey,
      SECRET_KEYS.stripePublishableKey,
    ]);
    if (legacy?.hasTestMaster || legacy?.hasLiveMaster)
      store.set("providers.stripe", {
        status: "unconfigured",
        accountId: legacy.accountId,
        hasTestMaster: legacy.hasTestMaster,
        hasLiveMaster: legacy.hasLiveMaster,
      } satisfies StripeMeta);
    await ensureStripe();
  } else if (name === "ghcr") {
    await wipeProvider("providers.ghcr", [SECRET_KEYS.ghcrPullToken]);
    await ensureGhcr({ manual: opts.manual });
  } else if (name.startsWith("s3.")) {
    const p = name.slice(3) as "hetzner" | "aws" | "r2";
    if (p === "r2") {
      // R2 reconfigure: drop the legacy admin token + any legacy keys
      // and re-derive the endpoint from the operator token's account
      // (prompting for the operator when none is stored). Rotating the
      // token itself is `hatchkit config add cloudflare`. Per-project
      // minted access/secret pairs are NOT touched here — they're
      // scoped to bucket-level resources and stay valid.
      store.delete(`providers.s3.${p}`);
      await deleteSecret(SECRET_KEYS.r2AdminToken);
      await deleteSecret(SECRET_KEYS.s3AccessKey(p));
      await deleteSecret(SECRET_KEYS.s3SecretKey(p));
    } else {
      await wipeProvider(`providers.s3.${p}`, [
        SECRET_KEYS.s3AccessKey(p),
        SECRET_KEYS.s3SecretKey(p),
      ]);
    }
    await ensureS3(p);
  } else if (name.startsWith("gpu.")) {
    const p = name.slice(4) as "modal" | "runpod" | "hf" | "replicate";
    await wipeProvider(`providers.gpu.${p}`, [SECRET_KEYS.gpuApiKey(p)]);
    await ensureGpuProvider(p);
  }
}

interface SetupGroup {
  title: string;
  steps: SetupStep[];
}

function buildSetupGroups(): SetupGroup[] {
  return [
    {
      title: "Defaults",
      steps: [
        {
          key: "defaultRootDomain",
          label: "Default project domain",
          status: () => {
            const v = getDefaultRootDomain();
            return {
              configured: !!v,
              summary: v ? `<project>.${v}` : undefined,
            };
          },
          run: async () => {
            const defaults = (store.get("defaults") ?? {}) as NonNullable<CliConfig["defaults"]>;
            store.set("defaults", { ...defaults, rootDomain: undefined });
            await ensureDefaultRootDomain();
          },
        },
        {
          key: "defaultForwardingEmail",
          label: "Default forwarding email",
          status: () => {
            const v = getDefaultForwardingEmail();
            return { configured: !!v, summary: v ?? undefined };
          },
          run: async () => {
            const defaults = (store.get("defaults") ?? {}) as NonNullable<CliConfig["defaults"]>;
            store.set("defaults", { ...defaults, forwardingEmail: undefined });
            await ensureDefaultForwardingEmail();
          },
        },
        {
          key: "personalEmailLocalPart",
          label: "Personal email alias (e.g. `alice` for alice@…)",
          status: () => {
            const v = getPersonalEmailLocalPart();
            return { configured: !!v, summary: v ? `${v}@…` : undefined };
          },
          run: async () => {
            const detected = await detectPersonalEmailLocalPart();
            const answer = (
              await input({
                message:
                  "Personal email alias local-part (used as a default-checked preset in `hatchkit email setup`; leave blank to skip):",
                default: getPersonalEmailLocalPart() ?? detected ?? "",
                validate: (raw) => {
                  const v = raw.trim().toLowerCase();
                  if (!v) return true;
                  if (!/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(v)) {
                    return "Use lowercase letters, numbers, dot/underscore/hyphen.";
                  }
                  return true;
                },
              })
            )
              .trim()
              .toLowerCase();
            const defaults = (store.get("defaults") ?? {}) as NonNullable<CliConfig["defaults"]>;
            store.set("defaults", {
              ...defaults,
              personalEmailLocalPart: answer || undefined,
            });
            if (answer) {
              console.log(chalk.green(`  ✓ Saved personal email alias: ${answer}@…`));
            } else {
              console.log(chalk.dim("  · Cleared personal email alias."));
            }
          },
        },
      ],
    },
    {
      title: "Core",
      steps: [
        {
          key: "github",
          label: "GitHub (gh CLI)",
          status: () => {
            const s = store.get("providers.github.status") as string | undefined;
            return { configured: s === "configured" };
          },
          run: async () => {
            store.set("providers.github.status", "unconfigured");
            await ensureGitHub();
          },
        },
        {
          key: "coolify",
          label: "Coolify",
          status: () => {
            const m = store.get("providers.coolify") as CoolifyMeta | undefined;
            return { configured: m?.status === "configured", summary: m?.url };
          },
          run: () => reconfigureProvider("coolify"),
        },
        {
          key: "ghcr",
          label: "GHCR (private-package pulls)",
          status: () => {
            const m = store.get("providers.ghcr") as GhcrMeta | undefined;
            return { configured: m?.status === "configured", summary: m?.username };
          },
          run: () => reconfigureProvider("ghcr"),
        },
        {
          key: "coolify-github-app",
          label: "Coolify GitHub App (for private repos)",
          status: () => {
            // Configured-ness is a runtime check (Coolify's /github-apps
            // endpoint) — we don't mirror it into local state because
            // sources can be added/removed in the Coolify dashboard
            // out-of-band. Render as "·" with a hint until the user
            // opens the step, which then verifies live.
            return {
              configured: false,
              summary: "opt-in walkthrough for `--private` repos",
            };
          },
          run: () => reconfigureProvider("coolify-github-app"),
        },
      ],
    },
    {
      title: "Infrastructure",
      steps: [
        {
          key: "hetzner",
          label: "Hetzner Cloud",
          status: () => {
            const m = store.get("providers.hetzner") as HetznerMeta | undefined;
            return { configured: m?.status === "configured" };
          },
          run: () => reconfigureProvider("hetzner"),
        },
        {
          key: "dns",
          label: "DNS",
          status: () => {
            const m = store.get("providers.dns") as DnsMeta | undefined;
            return {
              configured: m?.status === "configured",
              summary: m?.provider,
            };
          },
          run: () => reconfigureProvider("dns"),
        },
      ],
    },
    {
      title: "S3 Storage",
      steps: (["hetzner", "aws", "r2"] as const).map((p) => ({
        key: `s3.${p}`,
        label:
          p === "hetzner" ? "Hetzner Object Storage" : p === "aws" ? "AWS S3" : "Cloudflare R2",
        status: () => {
          const m = store.get(`providers.s3.${p}`) as S3ProviderMeta | undefined;
          return { configured: m?.status === "configured", summary: m?.endpoint };
        },
        run: () => reconfigureProvider(`s3.${p}`),
      })),
    },
    {
      title: "Observability & Email",
      steps: [
        {
          key: "glitchtip",
          label: "GlitchTip (error tracking)",
          status: () => {
            const m = store.get("providers.glitchtip") as GlitchtipMeta | undefined;
            return { configured: m?.status === "configured", summary: m?.url };
          },
          run: () => reconfigureProvider("glitchtip"),
        },
        {
          key: "plausible",
          label: "Plausible (web analytics)",
          status: () => {
            const m = store.get("providers.plausible") as PlausibleMeta | undefined;
            return { configured: m?.status === "configured", summary: m?.url };
          },
          run: () => reconfigureProvider("plausible"),
        },
        {
          key: "search-console",
          label: "Google Search Console",
          status: () => {
            const m = store.get("providers.googleSearchConsole") as
              | GoogleSearchConsoleMeta
              | undefined;
            return {
              configured: m?.status === "configured",
              summary: [
                m?.oauthMode === "hatchkit-pkce" ? "Hatchkit OAuth" : m ? "BYO OAuth" : null,
                m?.scopes?.length ? `${m.scopes.length} scopes` : null,
              ]
                .filter(Boolean)
                .join(", "),
            };
          },
          run: () => reconfigureProvider("search-console"),
        },
        {
          key: "stripe",
          label: "Stripe (payments)",
          status: () => {
            const m = store.get("providers.stripe") as StripeMeta | undefined;
            if (m?.status !== "configured") return { configured: false };
            return { configured: true, summary: describeStripeMeta(m) ?? "configured" };
          },
          run: () => reconfigureProvider("stripe"),
        },
      ],
    },
    {
      title: "GPU / ML Providers",
      steps: (
        [
          { key: "modal", name: "Modal" },
          { key: "runpod", name: "RunPod" },
          { key: "hf", name: "HuggingFace Inference" },
          { key: "replicate", name: "Replicate" },
        ] as const
      ).map((p) => ({
        key: `gpu.${p.key}`,
        label: p.name,
        status: () => {
          const m = store.get(`providers.gpu.${p.key}`) as GpuProviderMeta | undefined;
          return { configured: m?.status === "configured" };
        },
        run: () => reconfigureProvider(`gpu.${p.key}`),
      })),
    },
  ];
}

function renderStepLabel(step: SetupStep): string {
  const { configured, summary } = step.status();
  const mark = configured ? chalk.green("✓") : chalk.dim("·");
  const tail = configured
    ? chalk.dim(` — ${summary ?? "configured"}`)
    : chalk.dim(" — not configured");
  return `${mark}  ${step.label}${tail}`;
}

function renderGroupHeader(group: SetupGroup): string {
  const total = group.steps.length;
  const done = group.steps.filter((s) => s.status().configured).length;
  const count = total > 1 ? chalk.dim(` ${done}/${total}`) : "";
  return chalk.bold(`── ${group.title} ──${count}`);
}

export async function runOnboarding(): Promise<void> {
  console.log(chalk.bold("\n  hatchkit setup"));
  console.log(chalk.dim(`  Metadata: ${getConfigPath()}`));
  console.log(chalk.dim("  Secrets: OS keychain"));
  console.log(chalk.dim("  Pick any step to (re)configure. Choose 'Done' to exit.\n"));

  const groups = buildSetupGroups();
  const allSteps = groups.flatMap((g) => g.steps);

  for (;;) {
    // Default the cursor to the first unconfigured step so Enter advances
    // naturally on a first-time setup.
    const firstUnconfigured = allSteps.find((s) => !s.status().configured);
    const defaultKey = firstUnconfigured?.key ?? "__done__";

    const choices: Array<Separator | { name: string; value: string; description?: string }> = [];
    for (const group of groups) {
      choices.push(new Separator(renderGroupHeader(group)));
      for (const step of group.steps) {
        choices.push({ name: renderStepLabel(step), value: step.key });
      }
    }
    choices.push(new Separator(" "));
    choices.push({ name: chalk.bold("Done — exit setup"), value: "__done__" });

    const picked = await select<string>({
      message: "Next step:",
      default: defaultKey,
      pageSize: Math.min(30, choices.length),
      choices,
    });

    if (picked === "__done__") break;
    const step = allSteps.find((s) => s.key === picked);
    if (!step) continue;

    console.log();
    try {
      await step.run();
    } catch (err) {
      console.log(
        chalk.red(
          `\n  ✗ ${step.label} failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
    console.log();
  }

  // Summary — show both what's configured and what's still missing so
  // the user notices optional-but-important steps (GlitchTip / Plausible
  // / Listmonk + SES) they may have skipped.
  const configured = allSteps.filter((s) => s.status().configured);
  const unconfigured = allSteps.filter((s) => !s.status().configured);
  console.log(chalk.bold("\n  ── Done ───────────────────────────────────────────────────\n"));
  if (configured.length === 0) {
    console.log(chalk.yellow("  Nothing configured yet. Run `hatchkit setup` again anytime.\n"));
  } else {
    console.log(chalk.green(`  ✓ Configured: ${configured.map((s) => s.label).join(", ")}`));
  }
  if (unconfigured.length > 0) {
    console.log(
      chalk.dim(`  · Still unconfigured: ${unconfigured.map((s) => s.label).join(", ")}`),
    );
    console.log(
      chalk.dim(
        "    (optional — add later via `hatchkit setup` or `hatchkit config add <provider>`)",
      ),
    );
  }
  console.log(chalk.dim("\n  ✓ Run `hatchkit doctor` to verify every configured provider.\n"));
}

/** Test-only handles. Stable across the codebase via the `_internals`
 *  convention used by other modules — not part of the public API. */
export const _internals = {
  migrateLegacyDnsProvider,
};
