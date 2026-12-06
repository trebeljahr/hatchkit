/**
 * Three security fixes in the scaffolded app, checked on a SCAFFOLDED
 * project rather than on `starter/`: `create` subtracts files, so only the
 * output shows what a new project really has.
 *
 *   1. Content-Security-Policy. The client ships csp.mjs, src/proxy.ts and
 *      scripts/csp-hashes.mjs, `build` runs the script, and the script the
 *      project got writes a policy into an exported page and keeps one
 *      security block in `_headers` (the Cloudflare Workers path).
 *   2. Room WebSocket. With `websocket`: every join goes through the access
 *      rule, frames are parsed by the protocol schema, and the server sets
 *      `maxPayload`. Without it: none of it is left, and the shared
 *      protocol still stands on its own.
 *   3. Newsletter. The subscribe route and the form no longer say whether
 *      an address is subscribed, and the route has a per-address budget.
 *
 * Run: pnpm test
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

process.env.HATCHKIT_CONF_DIR ??= mkdtempSync(join(tmpdir(), "hardening-conf-"));
process.env.HATCHKIT_KEYTAR_SERVICE ??= `hatchkit-hardening-${process.pid}`;

const { scaffoldApp } = await import("./src/scaffold/app.js");
type Feature = import("./src/prompts.js").Feature;
type ProjectConfig = import("./src/prompts.js").ProjectConfig;

const STARTER = resolve(join(import.meta.dirname, "..", "starter"));
if (!existsSync(join(STARTER, "package.json"))) {
  console.log(`\nSkipping: starter not populated at ${STARTER}\n`);
  process.exit(0);
}

function cfg(name: string, features: Feature[], overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  return {
    name,
    domain: `${name}.example.com`,
    baseDomain: "example.com",
    subdomain: name,
    surfaces: "fullstack",
    deployTarget: "existing",
    serverId: 1,
    serverIp: "203.0.113.10",
    features,
    provisionServices: [],
    s3Provider: "none",
    mlServices: [],
    forceRedeployMl: [],
    scaffoldRepo: true,
    createGithubRepo: false,
    installDeps: false,
    runDeployment: false,
    dryRun: false,
    ...overrides,
  } as ProjectConfig;
}

const dirs: string[] = [];
async function scaffold(name: string, features: Feature[], overrides: Partial<ProjectConfig> = {}): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), `hardening-${name}-`));
  dirs.push(dir);
  const log = console.log;
  console.log = () => {};
  try {
    await scaffoldApp(cfg(name, features, overrides), dir);
  } finally {
    console.log = log;
  }
  return dir;
}

const results: Record<string, boolean> = {};
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    results[name] = true;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results[name] = false;
    console.log(`  x ${name}\n    ${(error as Error).stack ?? error}`);
  }
}

const read = (dir: string, rel: string) => readFileSync(join(dir, rel), "utf-8");

try {
  const full = await scaffold("hardening-full", ["websocket"], {
    email: { mailingList: "listmonk-ses" },
  } as Partial<ProjectConfig>);
  const bare = await scaffold("hardening-bare", []);

  // ── 1. Content-Security-Policy ─────────────────────────────────────
  await test("the client ships the policy, the proxy and the build step", () => {
    for (const dir of [full, bare]) {
      for (const rel of ["csp.mjs", "csp.d.mts", "src/proxy.ts", "scripts/csp-hashes.mjs"]) {
        assert.ok(existsSync(join(dir, "packages/client", rel)), rel);
      }
      const pkg = JSON.parse(read(dir, "packages/client/package.json"));
      assert.equal(pkg.scripts.build, "next build && node scripts/csp-hashes.mjs");
      const config = read(dir, "packages/client/next.config.ts");
      assert.match(config, /STATIC_SECURITY_HEADERS/);
      assert.match(config, /async headers\(\)/);
    }
  });

  await test("the scaffolded policy refuses framing and inline script, and names the app's origins", async () => {
    const csp = await import(pathToFileURL(join(full, "packages/client/csp.mjs")).href);
    const policy: string = csp.buildCsp({
      env: {
        NEXT_PUBLIC_API_URL: "https://api.example.com",
        NEXT_PUBLIC_PLAUSIBLE_DOMAIN: "example.com",
        NEXT_PUBLIC_PLAUSIBLE_SCRIPT_URL: "https://stats.example.com/js/script.js",
        NEXT_PUBLIC_SENTRY_DSN: "https://key@errors.example.com/2",
      },
      scriptHashes: ["sha256-abc="],
    });
    assert.match(policy, /frame-ancestors 'none'/);
    const script = policy.split("; ").find((part) => part.startsWith("script-src "));
    assert.equal(script, "script-src 'self' 'sha256-abc=' https://stats.example.com");
    assert.match(policy, /connect-src 'self' https:\/\/api\.example\.com wss:\/\/api\.example\.com https:\/\/stats\.example\.com https:\/\/errors\.example\.com/);
    assert.deepEqual(
      Object.fromEntries(csp.STATIC_SECURITY_HEADERS),
      {
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "X-Frame-Options": "DENY",
      },
    );
  });

  await test("the scaffolded build step covers an export served by Cloudflare Workers", async () => {
    const script = await import(pathToFileURL(join(full, "packages/client/scripts/csp-hashes.mjs")).href);
    const csp = await import(pathToFileURL(join(full, "packages/client/csp.mjs")).href);
    const out = mkdtempSync(join(tmpdir(), "hardening-out-"));
    dirs.push(out);
    mkdirSync(join(out, "login"));
    const page = (body: string) =>
      `<!DOCTYPE html><html><head><meta charSet="utf-8"/></head><body><script>${body}</script></body></html>`;
    writeFileSync(join(out, "index.html"), page("home()"));
    writeFileSync(join(out, "login", "index.html"), page("login()"));
    // What `migrate-client` and cloudflare mode write for a Workers client.
    const { renderWorkerHeaders } = await import("./src/scaffold/worker-assets.js");
    writeFileSync(join(out, "_headers"), renderWorkerHeaders());

    const env = { NEXT_PUBLIC_API_URL: "https://api.example.com" };
    assert.deepEqual(await script.processExport(out, env), { pages: 2, wroteHeaders: true });
    await script.processExport(out, env);

    const [home] = await csp.inlineScriptHashes("<script>home()</script>");
    const [login] = await csp.inlineScriptHashes("<script>login()</script>");
    const index = readFileSync(join(out, "index.html"), "utf-8");
    assert.equal(index.match(/http-equiv="Content-Security-Policy"/g)?.length, 1);
    assert.ok(index.includes(`'${home}'`) && !index.includes(login));
    assert.ok(readFileSync(join(out, "login", "index.html"), "utf-8").includes(`'${login}'`));
    assert.ok(!index.includes("unsafe-inline' 'unsafe-eval"));

    const headers = readFileSync(join(out, "_headers"), "utf-8");
    assert.ok(headers.startsWith(renderWorkerHeaders().trimEnd()), "hatchkit's own rules stay");
    assert.equal(headers.match(/Content-Security-Policy: frame-ancestors 'none'/g)?.length, 1);
    assert.match(headers, /\n\/\*\n {2}X-Content-Type-Options: nosniff\n {2}Referrer-Policy: /);
    // Cloudflare: at most 2,000 characters per line.
    assert.ok(headers.split("\n").every((line) => line.length < 2000));
  });

  // ── 2. Room WebSocket ──────────────────────────────────────────────
  await test("with websocket: joins are checked, frames validated, payload capped", () => {
    const handler = read(full, "packages/server/src/ws/handler.ts");
    assert.ok(existsSync(join(full, "packages/server/src/ws/room-access.ts")));
    assert.match(handler, /new WebSocketServer\(\{ noServer: true, maxPayload: MAX_ROOM_FRAME_BYTES \}\)/);
    assert.match(handler, /clientToServerMessageSchema\.safeParse/);
    // No path into a room that skips the access rule.
    const joins = handler.match(/roomManager\.join\(/g) ?? [];
    assert.equal(joins.length, 1);
    assert.ok(handler.indexOf("canJoinRoom(") < handler.indexOf("roomManager.join("));
    assert.ok(!/as ClientToServerMessage/.test(handler), "no cast of unparsed input");
    const access = read(full, "packages/server/src/ws/room-access.ts");
    assert.match(access, /let check: RoomAccessCheck = defaultRoomAccess;/);
    assert.ok(existsSync(join(full, "packages/server/src/tests/room-access.test.ts")));
  });

  await test("without websocket: nothing of the room server is left", () => {
    assert.ok(!existsSync(join(bare, "packages/server/src/ws/room-access.ts")));
    assert.ok(!existsSync(join(bare, "packages/server/src/ws/handler.ts")));
    assert.ok(!existsSync(join(bare, "packages/server/src/tests/room-access.test.ts")));
  });

  // ── 3. Newsletter ──────────────────────────────────────────────────
  await test("the subscribe route and form do not reveal membership, and mail is budgeted per address", () => {
    const routes = read(full, "packages/server/src/services/newsletter/routes.ts");
    const form = read(full, "packages/client/src/components/subscribe-form.tsx");
    for (const source of [routes, form]) {
      assert.ok(!source.includes("alreadySubscribed"));
      assert.ok(!/delivered\s*[:=]/.test(source));
    }
    assert.ok(!form.includes("already on the list"));
    assert.match(routes, /checkMailBudget\(email\)/);
    // The answer goes out before the first state-dependent branch.
    assert.ok(routes.indexOf("res.json({ ok: true });\n\n    // A disabled") > 0);
    const subscribe = read(full, "packages/server/src/services/newsletter/subscribe.ts");
    assert.match(subscribe, /export const MAIL_BUDGET_PER_WINDOW = 3;/);
  });
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

const failed = Object.entries(results).filter(([, ok]) => !ok);
console.log(
  `\nstarter-hardening: ${Object.keys(results).length - failed.length}/${Object.keys(results).length} passed`,
);
if (failed.length) process.exit(1);
