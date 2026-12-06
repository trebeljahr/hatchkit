// Content-Security-Policy for the web client. One builder, three callers:
//
//   src/proxy.ts            the Next server (`next dev`, the standalone image)
//   scripts/csp-hashes.mjs  after `next build`: hashes every inline script
//   next.config.ts          the headers that need no per-page value
//
// Plain .mjs (types in csp.d.mts) because the post-build script runs in
// bare Node and the other two are compiled by Next.
//
// Inline scripts
// --------------
// Next writes inline <script> tags into every page (the flight data React
// hydrates from). The policy never uses 'unsafe-inline' in production:
//
//   - A page rendered at build time gets the sha256 of each of its inline
//     scripts. scripts/csp-hashes.mjs reads the built HTML, so a script any
//     layout adds is covered without touching this file.
//   - A page rendered per request gets a nonce. Next reads it from the
//     request's Content-Security-Policy header and puts it on its own
//     scripts. An inline <script> of yours on such a page needs it too:
//     `nonce={(await headers()).get("x-nonce") ?? undefined}`.
//
// No 'strict-dynamic': with it the browser ignores 'self' and host names,
// and the analytics script tag (no nonce on a prerendered page) would stop.
//
// Other origins
// -------------
// Everything the client talks to comes from the NEXT_PUBLIC_* values the
// app already reads. To allow one more origin, add it to EXTRA below.

/** Origins this project adds by hand, per directive. Example:
 *  `img: ["https://assets.example.com"]` for files in a public bucket. */
export const EXTRA = {
  script: [],
  connect: [],
  img: [],
  media: [],
  font: [],
  frame: [],
  form: [],
};

/** Headers every HTML response gets, whatever serves it. */
export const STATIC_SECURITY_HEADERS = [
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  // For browsers older than `frame-ancestors`.
  ["X-Frame-Options", "DENY"],
];

/** The one directive a <meta> policy cannot carry. A static host sends it
 *  as a header (see `headersFileBlock`). */
export const FRAME_ANCESTORS = "frame-ancestors 'none'";

/** `scheme://host[:port]` of a URL, or null for an empty or broken value. */
function origin(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.host ? `${url.protocol}//${url.host}` : null;
  } catch {
    return null;
  }
}

/** The WebSocket spelling of an http(s) origin, and the reverse. */
function socketOrigin(value) {
  const o = origin(value);
  if (!o) return null;
  if (o.startsWith("https:")) return `wss:${o.slice("https:".length)}`;
  if (o.startsWith("http:")) return `ws:${o.slice("http:".length)}`;
  return o;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

/** Origins read from the same environment values the app uses. */
export function cspOrigins(env = process.env) {
  const api = origin(env.NEXT_PUBLIC_API_URL);
  // room-socket.ts falls back to the API URL when no WS URL is set.
  const socket = socketOrigin(env.NEXT_PUBLIC_WS_URL || env.NEXT_PUBLIC_API_URL);
  const plausible = env.NEXT_PUBLIC_PLAUSIBLE_DOMAIN
    ? origin(env.NEXT_PUBLIC_PLAUSIBLE_SCRIPT_URL || "https://plausible.io/js/script.js")
    : null;
  // A Sentry/GlitchTip DSN is `https://<key>@<host>/<project>`; reports go
  // to that host.
  const reports = origin(env.NEXT_PUBLIC_SENTRY_DSN);
  return { api, socket, plausible, reports };
}

/**
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {boolean} [options.dev]          `next dev`: React needs eval, and
 *                                         HMR adds inline scripts.
 * @param {string} [options.nonce]         for a page rendered per request
 * @param {string[]} [options.scriptHashes] `sha256-…` of a prerendered page's
 *                                         inline scripts
 * @param {boolean} [options.meta]         for a <meta> tag: no frame-ancestors
 */
export function buildCsp({ env = process.env, dev = false, nonce, scriptHashes = [], meta = false } = {}) {
  const { api, socket, plausible, reports } = cspOrigins(env);
  const script = ["'self'"];
  if (dev) script.push("'unsafe-inline'", "'unsafe-eval'");
  else {
    if (nonce) script.push(`'nonce-${nonce}'`);
    for (const hash of scriptHashes) script.push(`'${hash}'`);
  }
  script.push(plausible, ...EXTRA.script);

  const directives = [
    ["default-src", ["'self'"]],
    ["script-src", script],
    // React writes `style` attributes; a nonce cannot cover those.
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["img-src", ["'self'", "data:", "blob:", ...EXTRA.img]],
    ["font-src", ["'self'", "data:", ...EXTRA.font]],
    ["media-src", ["'self'", "blob:", ...EXTRA.media]],
    // `next dev` keeps a WebSocket to its own origin for HMR; 'self' covers it.
    ["connect-src", ["'self'", api, socket, plausible, reports, ...EXTRA.connect]],
    ["worker-src", ["'self'", "blob:"]],
    ["manifest-src", ["'self'"]],
    ["frame-src", EXTRA.frame.length ? ["'self'", ...EXTRA.frame] : ["'none'"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    // A form that posts to the API may be answered with a redirect to
    // Stripe Checkout; browsers check the redirect target too.
    ["form-action", ["'self'", api, "https://checkout.stripe.com", ...EXTRA.form]],
  ];
  const parts = directives.map(([name, values]) => `${name} ${unique(values).join(" ")}`);
  if (!meta) parts.push(FRAME_ANCESTORS);
  return parts.join("; ");
}

/** `sha256-<base64>` source expressions for every inline script in `html`
 *  that a browser would run. Data blocks (JSON-LD) are not scripts to CSP. */
export async function inlineScriptHashes(html) {
  const { createHash } = await import("node:crypto");
  const hashes = [];
  const tag = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (const [, attributes, body] of html.matchAll(tag)) {
    if (/\bsrc\s*=/.test(attributes) || body.length === 0) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attributes)?.[1]?.toLowerCase();
    if (type && type !== "module" && !/javascript|ecmascript/.test(type)) continue;
    hashes.push(`sha256-${createHash("sha256").update(body, "utf8").digest("base64")}`);
  }
  return [...new Set(hashes)];
}

/** Marks the block scripts/csp-hashes.mjs keeps in an exported `_headers`. */
export const HEADERS_BLOCK_START = "# security headers (scripts/csp-hashes.mjs) - start";
export const HEADERS_BLOCK_END = "# security headers (scripts/csp-hashes.mjs) - end";

/** The `/*` rule a static host (Cloudflare Workers static assets) sends
 *  with every file. The per-page script hashes travel in each page's
 *  <meta> tag instead: a `_headers` line holds 2,000 characters and a file
 *  100 rules, too few for one rule per page. */
export function headersFileBlock() {
  const lines = [
    ...STATIC_SECURITY_HEADERS.map(([name, value]) => `  ${name}: ${value}`),
    `  Content-Security-Policy: ${FRAME_ANCESTORS}`,
  ];
  return `${HEADERS_BLOCK_START}\n/*\n${lines.join("\n")}\n${HEADERS_BLOCK_END}\n`;
}
