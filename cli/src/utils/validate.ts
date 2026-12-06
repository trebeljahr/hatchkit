/** Validate a domain name (e.g. app.example.com) */
export function validateDomain(value: string): boolean | string {
  const pattern = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
  if (!pattern.test(value)) {
    return "Invalid domain. Use lowercase letters, numbers, and hyphens (e.g. app.example.com)";
  }
  return true;
}

/** Validate a project name (kebab-case) */
export function validateProjectName(value: string): boolean | string {
  const pattern = /^[a-z][a-z0-9-]*$/;
  if (!pattern.test(value)) {
    return "Project name must be kebab-case (lowercase letters, numbers, hyphens)";
  }
  if (value.length > 40) {
    return "Project name must be 40 characters or less";
  }
  return true;
}

/** Validate an S3 bucket name */
export function validateBucketName(value: string): boolean | string {
  if (value.length < 3 || value.length > 63) {
    return "Bucket name must be 3-63 characters";
  }
  if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(value)) {
    return "Bucket name must be lowercase, start/end with letter or number";
  }
  if (value.includes("_")) {
    return "Bucket name cannot contain underscores";
  }
  return true;
}

/** Hosts allowed over plain `http://` by the operator, for a service
 *  on a private network hatchkit cannot recognise by name:
 *  `HATCHKIT_INSECURE_HTTP_HOSTS=coolify.lan,10.0.0.5`. */
export const INSECURE_HTTP_HOSTS_ENV = "HATCHKIT_INSECURE_HTTP_HOSTS";

/** True when plain HTTP to `hostname` stays on this machine or inside
 *  the tailnet (WireGuard already encrypts it): loopback, `.localhost`,
 *  `.test`, the tailnet range 100.64.0.0/10 and MagicDNS `.ts.net`. */
export function isPrivateHttpHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (host === "localhost" || host === "::1") return true;
  if (host.endsWith(".localhost") || host.endsWith(".test") || host.endsWith(".ts.net")) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (v4.slice(1).some((part) => Number(part) > 255)) return false;
    return a === 127 || (a === 100 && b >= 64 && b <= 127);
  }
  return false;
}

/** Validate the base URL of a service hatchkit sends a token to
 *  (Coolify, Listmonk, GlitchTip, Plausible).
 *
 *  `https://` is required: over `http://` the token crosses the network
 *  in clear text on every call. Plain HTTP is accepted only where it
 *  cannot be read on the way (see {@link isPrivateHttpHost}) or for a
 *  host the operator listed in `HATCHKIT_INSECURE_HTTP_HOSTS`. A URL
 *  with a user or password in it is refused: it would be stored in the
 *  config file, which holds no secrets. */
export function validateServiceUrl(
  value: string,
  env: Record<string, string | undefined> = process.env,
): boolean | string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Invalid URL";
  }
  if (url.username || url.password) {
    return "Leave the user name and password out of the URL; hatchkit asks for the token separately.";
  }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return "Use an https:// URL.";
  if (isPrivateHttpHost(url.hostname)) return true;
  const allowed = (env[INSECURE_HTTP_HOSTS_ENV] ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.includes(url.hostname.toLowerCase())) return true;
  return (
    `Use https://. Over http:// the API token for ${url.hostname} crosses the network in clear text. ` +
    "Plain HTTP is accepted for localhost, .localhost, .test, tailnet addresses (100.64.0.0/10) and .ts.net names; " +
    `for another private host, set ${INSECURE_HTTP_HOSTS_ENV}=${url.hostname}.`
  );
}

/** Throw when a stored service URL may not carry a token. Called where
 *  the token is joined to the URL, so a config written by an older
 *  version, or edited by hand, is covered as well as the prompts. */
export function assertServiceUrl(service: string, value: string): void {
  const result = validateServiceUrl(value);
  if (result !== true) {
    throw new Error(
      `${service} URL in hatchkit's config is not usable: ${result} ` +
        `Fix it with \`hatchkit config add ${service.toLowerCase()}\`.`,
    );
  }
}

/** Validate non-empty string */
export function validateRequired(value: string): boolean | string {
  if (!value.trim()) {
    return "This field is required";
  }
  return true;
}

/** Validate a Coolify project/application description. Empty is fine
 *  (callers fall back to a sensible default). Coolify's API rejects
 *  descriptions containing `:` and a few other glyphs — disallow the
 *  ones we know break the API and cap length so the dashboard renders
 *  the row cleanly. */
export function validateCoolifyDescription(value: string): boolean | string {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.length > 200) {
    return "Description must be 200 characters or less";
  }
  if (/[:<>]/.test(trimmed)) {
    return "Description can't contain `:`, `<`, or `>` (Coolify rejects these)";
  }
  return true;
}

/** Extract base domain and subdomain from a full domain. */
export function parseDomain(domain: string): {
  baseDomain: string;
  subdomain: string;
} {
  const parts = domain.split(".");
  if (parts.length < 3) {
    return { baseDomain: domain, subdomain: "" };
  }
  const baseDomain = parts.slice(-2).join(".");
  const subdomain = parts.slice(0, -2).join(".");
  return { baseDomain, subdomain };
}
