/*
 * Field checks for `.hatchkit.json`, run on every read.
 *
 * The manifest is a file in the project's repository. Whoever can change
 * that repository can change it, and hatchkit then acts on it with the
 * operator's credentials: its values become API paths, DNS names, file
 * paths, CORS origins and lines of generated workflows. The prompts that
 * first wrote these values validate them; a later edit never passed a
 * prompt. So the reader checks the shape of every value that names a
 * remote resource or a path, and throws.
 *
 * This is a shape check only. That an id of the right shape belongs to
 * THIS project is checked where it is used (the Coolify app's repository
 * in sync, the operator-side ledger for tokens).
 */

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;
/** Project names predate the kebab-case prompt rule in some adopted
 *  repos (pre-v5 manifests could hold a display name such as "My Cool
 *  App"), so spaces, dots and underscores stay allowed; path separators, `..`
 *  and anything a shell or YAML reads specially do not. */
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/;
/** Provider ids: Coolify uuids, Cloudflare account/token ids, Stripe
 *  `acct_…`. Never a path segment of their own making. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const WORKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** A Workers route pattern: `host/path*`, optional leading `*.`. */
const ROUTE_PATTERN = /^(\*\.?)?[A-Za-z0-9.-]+(\/[A-Za-z0-9._~/*-]*)?$/;
const ORIGIN_PATH = /^\/[A-Za-z0-9._~/-]*\*?$/;
/** NUL, CR, LF: what turns one YAML scalar, header or shell word into two. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the check is for these characters
const LINE_BREAK = /[\u0000\r\n]/;

class ManifestFieldError extends Error {}

function fail(path: string, field: string, why: string): never {
  throw new ManifestFieldError(
    `Manifest at ${path} has an invalid "${field}": ${why}. ` +
      "hatchkit acts on this file with your credentials, so it stops here. Fix the value by hand.",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Throws when a value that hatchkit turns into a remote call, a path or
 *  generated config has a shape no hatchkit command writes. Absent
 *  fields pass. */
export function assertManifestFields(obj: Record<string, unknown>, path: string): void {
  const check = (field: string, value: unknown, pattern: RegExp, expected: string): void => {
    if (value === undefined || value === null) return;
    if (typeof value !== "string" || !pattern.test(value)) {
      fail(path, field, `expected ${expected}`);
    }
  };

  check("name", obj.name, PROJECT_NAME, "letters, digits, spaces, dots, dashes and underscores");
  if (typeof obj.name === "string" && obj.name.includes("..")) fail(path, "name", 'no ".."');
  if (obj.domain !== undefined && obj.domain !== "") {
    check("domain", obj.domain, HOSTNAME, "a hostname such as app.example.com");
  }
  if (obj.aliases !== undefined) {
    if (!Array.isArray(obj.aliases)) fail(path, "aliases", "expected a list of hostnames");
    obj.aliases.forEach((alias, i) => {
      check(`aliases[${i}]`, alias ?? "", HOSTNAME, "a hostname");
    });
  }

  if (obj.projectSubdir !== undefined) {
    const subdir = obj.projectSubdir;
    if (
      typeof subdir !== "string" ||
      subdir.startsWith("/") ||
      /^[A-Za-z]:/.test(subdir) ||
      subdir.split(/[\\/]/).includes("..")
    ) {
      fail(path, "projectSubdir", "expected a relative path inside the repository");
    }
  }

  if (obj.coolifyApps !== undefined) {
    if (!isRecord(obj.coolifyApps)) fail(path, "coolifyApps", "expected an object");
    for (const [role, uuid] of Object.entries(obj.coolifyApps)) {
      check(`coolifyApps.${role}`, uuid, OPAQUE_ID, "a Coolify application uuid");
    }
  }

  if (obj.s3Buckets !== undefined) {
    if (!isRecord(obj.s3Buckets)) fail(path, "s3Buckets", "expected an object");
    const buckets = obj.s3Buckets;
    check("s3Buckets.accountId", buckets.accountId, OPAQUE_ID, "a Cloudflare account id");
    check("s3Buckets.tokenId", buckets.tokenId, OPAQUE_ID, "a Cloudflare token id");
    for (const kind of ["assets", "state"]) {
      const bucket = buckets[kind];
      if (!isRecord(bucket)) continue;
      check(`s3Buckets.${kind}.name`, bucket.name, BUCKET_NAME, "a bucket name");
      check(`s3Buckets.${kind}.tokenId`, bucket.tokenId, OPAQUE_ID, "a Cloudflare token id");
    }
  }

  check("clientWorker", obj.clientWorker, WORKER_NAME, "a Worker name");
  if (obj.clientWorkers !== undefined) {
    if (!isRecord(obj.clientWorkers)) fail(path, "clientWorkers", "expected an object");
    for (const [pattern, worker] of Object.entries(obj.clientWorkers)) {
      if (!ROUTE_PATTERN.test(pattern)) {
        fail(path, "clientWorkers", `"${pattern.slice(0, 60)}" is no hostname or route pattern`);
      }
      check(`clientWorkers["${pattern}"]`, worker, WORKER_NAME, "a Worker name or null");
    }
  }
  if (obj.originPaths !== undefined) {
    if (!Array.isArray(obj.originPaths)) fail(path, "originPaths", "expected a list of paths");
    obj.originPaths.forEach((p, i) => {
      check(`originPaths[${i}]`, p ?? "", ORIGIN_PATH, 'a path such as "/trpc" or "/files*"');
    });
  }

  if (isRecord(obj.stripe) && isRecord(obj.stripe.accounts)) {
    for (const [mode, account] of Object.entries(obj.stripe.accounts)) {
      check(`stripe.accounts.${mode}`, account, OPAQUE_ID, "a Stripe account id");
    }
  }

  // No string anywhere may hold a line break: a value copied into a
  // workflow, a label or a header must stay one value. `deferred` holds
  // text for people (reason, hint), the one place a break is harmless
  // and has been written by older versions.
  const walk = (value: unknown, field: string): void => {
    if (typeof value === "string") {
      if (LINE_BREAK.test(value)) fail(path, field, "it contains a line break");
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        walk(item, `${field}[${i}]`);
      });
      return;
    }
    if (isRecord(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (LINE_BREAK.test(key)) fail(path, field, "a key contains a line break");
        if (field === "" && key === "deferred") continue;
        walk(item, field ? `${field}.${key}` : key);
      }
    }
  };
  walk(obj, "");
}
