/*
 * The Cloudflare calls backup isolation needs, behind one small interface
 * so tests run against a fake account.
 *
 * What R2 offers (checked against Cloudflare's docs, 2026-12-06):
 *  - An R2 token is scoped to whole buckets, read or read+write. There is
 *    no per-prefix scope and no "write but not delete" permission, so a
 *    credential that can back up into a bucket can also delete from it.
 *  - A bucket lock rule (per prefix, by age) blocks overwrite and delete
 *    for every credential, and wins over lifecycle rules. Only a token
 *    that can edit bucket configuration can change the rule.
 *  - The S3 key pair of a token is its id and sha256(value).
 *
 * A bucket in a jurisdiction (the endpoint's `.eu.` label) needs the
 * `cf-r2-jurisdiction` header on every REST call and its own resource key.
 */
import { createHash } from "node:crypto";

export type R2Jurisdiction = "default" | "eu" | "fedramp";

export interface R2Account {
  accountId: string;
  jurisdiction: R2Jurisdiction;
  /** S3 endpoint, e.g. https://<account>.eu.r2.cloudflarestorage.com */
  endpoint: string;
}

export interface R2Grant {
  bucket: string;
  access: "read" | "read-write";
}

export interface R2KeyPair {
  tokenId: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface R2LockRule {
  id: string;
  enabled: boolean;
  prefix?: string;
  condition: { type: "Age"; maxAgeSeconds: number } | { type: string; [key: string]: unknown };
}

export interface R2LifecycleRule {
  id: string;
  enabled: boolean;
  conditions?: { prefix?: string };
  deleteObjectsTransition?: { condition: { type: string; maxAge?: number } };
  [key: string]: unknown;
}

export interface R2Admin {
  bucket(name: string): Promise<{ location?: string } | null>;
  createBucket(name: string, locationHint?: string): Promise<void>;
  /** One policy per grant; `expiresOn` bounds a token that only one run uses. */
  mintToken(name: string, grants: R2Grant[], expiresOn?: Date): Promise<R2KeyPair>;
  /** Buckets the token can reach; null when the account has no such token. */
  tokenBuckets(tokenId: string): Promise<string[] | null>;
  deleteToken(tokenId: string): Promise<"deleted" | "not-found">;
  lockRules(bucket: string): Promise<R2LockRule[]>;
  putLockRules(bucket: string, rules: R2LockRule[]): Promise<void>;
  lifecycleRules(bucket: string): Promise<R2LifecycleRule[]>;
  putLifecycleRules(bucket: string, rules: R2LifecycleRule[]): Promise<void>;
}

/** Account, jurisdiction and bucket of a `s3:https://…/<bucket>` repository URL. */
export function r2AccountFromRepository(repositoryBase: string): R2Account & { bucket: string } {
  const url = new URL(repositoryBase.slice(3));
  const match = /^([0-9a-f]{32})(?:\.(eu|fedramp))?\.r2\.cloudflarestorage\.com$/.exec(
    url.hostname,
  );
  if (!match)
    throw new Error(
      "The backup repository URL does not name a Cloudflare account (expected <32-hex-account-id>[.eu].r2.cloudflarestorage.com).",
    );
  return {
    accountId: match[1],
    jurisdiction: (match[2] as R2Jurisdiction | undefined) ?? "default",
    endpoint: url.origin,
    bucket: url.pathname.slice(1),
  };
}

const API = "https://api.cloudflare.com/client/v4";
const READ = "Workers R2 Storage Bucket Item Read";
const WRITE = "Workers R2 Storage Bucket Item Write";

export function cloudflareR2Admin(
  token: string,
  account: R2Account,
  fetcher: typeof fetch = fetch,
): R2Admin {
  const resource = `com.cloudflare.edge.r2.bucket.${account.accountId}_${account.jurisdiction}_`;
  let groups: Promise<Array<{ id: string; name: string }>> | undefined;

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetcher(`${API}/accounts/${account.accountId}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(account.jurisdiction === "default"
          ? {}
          : { "cf-r2-jurisdiction": account.jurisdiction }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await response.json().catch(() => null)) as {
      success?: boolean;
      errors?: Array<{ code: number; message: string }>;
      result?: T;
    } | null;
    if (!response.ok || !json?.success) {
      const detail =
        json?.errors?.map((e) => `${e.code}: ${e.message}`).join("; ") || response.statusText;
      throw Object.assign(new Error(`Cloudflare ${method} ${path} failed: ${detail}`), {
        status: response.status,
      });
    }
    return json.result as T;
  }
  const missing = (error: unknown) => (error as { status?: number }).status === 404;

  return {
    async bucket(name) {
      try {
        return await call<{ location?: string }>("GET", `/r2/buckets/${name}`);
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async createBucket(name, locationHint) {
      await call("POST", "/r2/buckets", { name, ...(locationHint ? { locationHint } : {}) });
    },
    async mintToken(name, grants, expiresOn) {
      groups ??= call<Array<{ id: string; name: string }>>("GET", "/tokens/permission_groups");
      const available = await groups;
      const group = (wanted: string) => {
        const found = available.find((g) => g.name === wanted);
        if (!found) throw new Error(`Cloudflare has no permission group named "${wanted}".`);
        return { id: found.id };
      };
      const created = await call<{ id: string; value: string }>("POST", "/tokens", {
        name,
        policies: grants.map((grant) => ({
          effect: "allow",
          permission_groups: grant.access === "read" ? [group(READ)] : [group(READ), group(WRITE)],
          resources: { [`${resource}${grant.bucket}`]: "*" },
        })),
        ...(expiresOn ? { expires_on: `${expiresOn.toISOString().slice(0, 19)}Z` } : {}),
      });
      return {
        tokenId: created.id,
        accessKeyId: created.id,
        secretAccessKey: createHash("sha256").update(created.value).digest("hex"),
      };
    },
    async tokenBuckets(tokenId) {
      try {
        const found = await call<{
          policies?: Array<{ effect: string; resources?: Record<string, unknown> }>;
        }>("GET", `/tokens/${tokenId}`);
        const buckets = new Set<string>();
        for (const policy of found.policies ?? []) {
          for (const key of Object.keys(policy.resources ?? {})) {
            // Anything that is not one bucket of this account and
            // jurisdiction (the account itself, every bucket) is reported
            // as-is: the caller must see a scope wider than one bucket.
            buckets.add(key.startsWith(resource) ? key.slice(resource.length) : key);
          }
        }
        return [...buckets].sort();
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async deleteToken(tokenId) {
      try {
        await call("DELETE", `/tokens/${tokenId}`);
        return "deleted";
      } catch (error) {
        if (missing(error)) return "not-found";
        throw error;
      }
    },
    async lockRules(bucket) {
      return (
        (await call<{ rules?: R2LockRule[] }>("GET", `/r2/buckets/${bucket}/lock`)).rules ?? []
      );
    },
    async putLockRules(bucket, rules) {
      await call("PUT", `/r2/buckets/${bucket}/lock`, { rules });
    },
    async lifecycleRules(bucket) {
      return (
        (await call<{ rules?: R2LifecycleRule[] }>("GET", `/r2/buckets/${bucket}/lifecycle`))
          .rules ?? []
      );
    },
    async putLifecycleRules(bucket, rules) {
      await call("PUT", `/r2/buckets/${bucket}/lifecycle`, { rules });
    },
  };
}
