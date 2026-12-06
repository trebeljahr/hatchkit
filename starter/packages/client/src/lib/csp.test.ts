import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { buildCsp, cspOrigins, headersFileBlock, inlineScriptHashes } from "../../csp.mjs";
import {
  processExport,
  processServerBuild,
  routeOf,
  withHeadersBlock,
  withMetaPolicy,
} from "../../scripts/csp-hashes.mjs";

const env = {
  NEXT_PUBLIC_API_URL: "https://api.example.com/",
  NEXT_PUBLIC_PLAUSIBLE_DOMAIN: "example.com",
  NEXT_PUBLIC_PLAUSIBLE_SCRIPT_URL: "https://stats.example.com/js/script.js",
  NEXT_PUBLIC_SENTRY_DSN: "https://key@errors.example.com/2",
};

function directive(policy: string, name: string): string[] {
  const found = policy.split("; ").find((part) => part.startsWith(`${name} `));
  return found ? found.split(" ").slice(1) : [];
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "csp-test-"));
  dirs.push(dir);
  return dir;
}

test("origins come from the values the app already reads", () => {
  expect(cspOrigins(env)).toEqual({
    api: "https://api.example.com",
    socket: "wss://api.example.com",
    plausible: "https://stats.example.com",
    reports: "https://errors.example.com",
  });
  // No Plausible domain: the script is not mounted, so its host is not allowed.
  expect(cspOrigins({ NEXT_PUBLIC_PLAUSIBLE_SCRIPT_URL: "https://stats.example.com/x.js" }).plausible).toBe(null);
  expect(cspOrigins({ NEXT_PUBLIC_API_URL: "not a url" }).api).toBe(null);
});

test("a production policy has no unsafe-inline or eval for scripts and refuses framing", () => {
  const policy = buildCsp({ env, scriptHashes: ["sha256-abc="] });
  const script = directive(policy, "script-src");
  expect(script).toEqual(["'self'", "'sha256-abc='", "https://stats.example.com"]);
  expect(directive(policy, "connect-src")).toEqual([
    "'self'",
    "https://api.example.com",
    "wss://api.example.com",
    "https://stats.example.com",
    "https://errors.example.com",
  ]);
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).toContain("object-src 'none'");
  expect(policy).toContain("base-uri 'self'");
  expect(directive(policy, "form-action")).toContain("https://checkout.stripe.com");
});

test("a nonce policy names the nonce; a dev policy allows what next dev needs", () => {
  expect(directive(buildCsp({ env: {}, nonce: "n1" }), "script-src")).toEqual(["'self'", "'nonce-n1'"]);
  expect(directive(buildCsp({ env: {}, dev: true, nonce: "n1" }), "script-src")).toEqual([
    "'self'",
    "'unsafe-inline'",
    "'unsafe-eval'",
  ]);
});

test("a meta policy leaves out frame-ancestors, which a meta tag cannot set", () => {
  expect(buildCsp({ env, meta: true })).not.toContain("frame-ancestors");
  expect(headersFileBlock()).toContain("Content-Security-Policy: frame-ancestors 'none'");
});

test("only scripts a browser runs are hashed", async () => {
  const html =
    '<script src="/a.js"></script><script>one()</script><script type="application/ld+json">{"a":1}</script>' +
    '<script type="module">two()</script><script>one()</script><script></script>';
  const hashes = await inlineScriptHashes(html);
  expect(hashes).toHaveLength(2);
  // sha256("one()"), base64.
  expect(hashes[0]).toBe("sha256-HR7iaask9daLMRRskMI++QeJtjWDOjyPA6lGzYGzKW4=");
});

test("the export gets its policy after the charset and before any script", async () => {
  const page = '<!DOCTYPE html><html><head><meta charSet="utf-8"/><script>boot()</script></head><body></body></html>';
  const once = await withMetaPolicy(page, env);
  expect(once).not.toBeNull();
  const meta = once!.indexOf("<meta http-equiv");
  expect(meta).toBeGreaterThan(once!.indexOf("charSet"));
  expect(meta).toBeLessThan(once!.indexOf("<script>"));
  const [boot] = await inlineScriptHashes(page);
  expect(once).toContain(`'${boot}'`);
  // Running the build twice leaves one tag.
  const twice = await withMetaPolicy(once!, env);
  expect(twice).toBe(once);
  expect(await withMetaPolicy("<p>no head</p>", env)).toBeNull();
});

test("_headers keeps exactly one security block", () => {
  const first = withHeadersBlock("/version.json\n  Cache-Control: no-store\n");
  expect(first).toContain("/version.json\n  Cache-Control: no-store\n");
  expect(first.match(/frame-ancestors/g)).toHaveLength(1);
  expect(withHeadersBlock(first)).toBe(first);
});

test("an export directory is rewritten in place", async () => {
  const out = tempDir();
  mkdirSync(join(out, "login"));
  writeFileSync(join(out, "index.html"), "<html><head></head><body><script>a()</script></body></html>");
  writeFileSync(join(out, "login", "index.html"), "<html><head></head><body><script>b()</script></body></html>");
  writeFileSync(join(out, "_headers"), "/x\n  Cache-Control: no-store\n");
  expect(await processExport(out, env)).toEqual({ pages: 2, wroteHeaders: true });
  const [a] = await inlineScriptHashes("<script>a()</script>");
  const [b] = await inlineScriptHashes("<script>b()</script>");
  const index = readFileSync(join(out, "index.html"), "utf8");
  expect(index).toContain(a);
  expect(index).not.toContain(b);
  expect(readFileSync(join(out, "login", "index.html"), "utf8")).toContain(b);
  expect(readFileSync(join(out, "_headers"), "utf8")).toContain("X-Content-Type-Options: nosniff");
});

test("a server build lists hashes per route, and the not-found page as the fallback", async () => {
  const next = tempDir();
  const app = join(next, "server", "app");
  const standalone = join(next, "standalone", "packages", "client", ".next");
  mkdirSync(join(app, "settings"), { recursive: true });
  mkdirSync(standalone, { recursive: true });
  writeFileSync(join(standalone, "BUILD_ID"), "x");
  writeFileSync(join(app, "index.html"), "<script>home()</script>");
  writeFileSync(join(app, "login.html"), "<script>login()</script>");
  writeFileSync(join(app, "settings", "billing.html"), "<script>billing()</script>");
  writeFileSync(join(app, "_not-found.html"), "<script>missing()</script>");
  const result = await processServerBuild(next);
  expect(result.pages).toBe(4);
  expect(result.targets).toHaveLength(2);
  const file = JSON.parse(readFileSync(join(standalone, "csp-hashes.json"), "utf8"));
  expect(Object.keys(file.pages).sort()).toEqual(["/", "/_not-found", "/login", "/settings/billing"]);
  expect(file.fallback).toEqual(await inlineScriptHashes("<script>missing()</script>"));
  expect(routeOf(app, join(app, "index.html"))).toBe("/");
});
