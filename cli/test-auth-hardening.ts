/**
 * auth-hardening.ts: the sign-in rules that must hold whatever set of
 * features a project took.
 *
 * Every assertion reads a GENERATED file, from a project scaffolded the way
 * `hatchkit create` scaffolds one. Each rule here failed with every
 * per-feature test green, because each feature was tested against the bare
 * starter and the failure only exists when two of them meet:
 *
 *  1. Two `hooks:` keys in `betterAuth({ … })`: the later one wins and
 *     `organizationLockdown` stops refusing. Three `plugins:` keys: every
 *     plugin but the last feature's is dropped.
 *  2. better-auth reads the client address from a header chain that holds
 *     two addresses behind Cloudflare and Traefik, so everybody shares one
 *     rate-limit bucket.
 *  3. A two-factor account is signed in by a mailed code, a mailed link and
 *     Steam without its code.
 *  4. Deleting an account leaves its API tokens and webhook endpoints.
 *  5. The device-approval page approves in one click, from a link.
 *
 * The scaffolded project's own tests run the library (second-factor.test.ts,
 * auth-client-ip.test.ts); `stamp-build` in CI installs and runs those.
 *
 * Run: pnpm test
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { scaffoldApp } = await import("./src/scaffold/app.js");
const { applyOperationalLayer } = await import("./src/features/operational.js");
const { AUTH_SECURITY_OPTIONS } = await import("./src/features/auth-account-security/types.js");
const { findPluginOrderViolation } = await import(
  "./src/features/auth-account-security/plugin-order.js"
);
const { mergeAuthConfig } = await import("./src/features/auth-hardening/merge-config.js");
const {
  AUTH_HARDENING_STARTER_FILES,
  addPublicApiDeletionModels,
  addPublicApiDeletionSteps,
  rewriteSecondFactor,
  wireClientIpInApp,
  wireClientIpInAuth,
} = await import("./src/features/auth-hardening/index.js");
const { renderFeatureTemplate } = await import("./src/features/templates.js");
type Feature = import("./src/prompts.js").Feature;
type ProjectConfig = import("./src/prompts.js").ProjectConfig;

const STARTER = resolve(join(import.meta.dirname, "..", "starter"));
const AUTH = "packages/server/src/auth/auth.ts";
const APP = "packages/server/src/app.ts";
const SECURITY = "packages/server/src/auth/account-security.ts";
const PLAN = "packages/server/src/services/account-deletion/plan.ts";
const STORES = "packages/server/src/services/account-deletion/stores.ts";

let failed = 0;
const dirs: string[] = [];
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${label}`);
  } catch (error) {
    failed++;
    console.log(`  ✗ ${label}\n      ${(error as Error).message.split("\n").join("\n      ")}`);
  }
}

async function scaffold(label: string, features: Feature[]): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), `auth-hardening-${label}-`));
  dirs.push(dir);
  const config: ProjectConfig = {
    name: `ah-${label}`,
    domain: `ah-${label}.example.com`,
    baseDomain: "example.com",
    subdomain: `ah-${label}`,
    surfaces: "fullstack",
    deployTarget: "existing",
    serverId: 1,
    serverIp: "203.0.113.4",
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
    authSecurityOptions: [...AUTH_SECURITY_OPTIONS],
  };
  await scaffoldApp(config, dir);
  return dir;
}

const read = (dir: string, rel: string): string => readFileSync(join(dir, rel), "utf8");
const count = (source: string, pattern: RegExp): number => [...source.matchAll(pattern)].length;
/** Top-level keys of betterAuth({ … }) are indented four spaces. */
const topLevelKeys = (source: string, key: string): number =>
  count(source, new RegExp(`^ {4}${key}\\s*:`, "gm"));

function reapply(dir: string): { written: string[]; notes: string[] } {
  const result = applyOperationalLayer({
    projectDir: dir,
    project: {
      name: "ah",
      domain: "ah.example.com",
      topology: "single-origin",
      surfaces: "fullstack",
      features: [],
    },
    mode: "update",
    only: ["auth-hardening"],
  });
  return { written: result.ledger.summary().written, notes: result.manualSteps };
}

// ---------------------------------------------------------------------------
console.log("\nevery feature that edits auth.ts, together\n");
// ---------------------------------------------------------------------------

const full = await scaffold("full", [
  "workspaces",
  "auth-account-security",
  "token-client-auth",
  "extension",
  "public-api",
]);
const fullAuth = read(full, AUTH);

await check("one plugins key and one hooks key", () => {
  assert.equal(topLevelKeys(fullAuth, "plugins"), 1, "a second `plugins:` discards the first");
  assert.equal(topLevelKeys(fullAuth, "hooks"), 1, "a second `hooks:` discards the first");
});

await check("organizationLockdown and recordDeletionPassword both run", () => {
  assert.match(
    fullAuth,
    /hooks: \{\n {6}before: composeAuthHooks\(organizationLockdown, recordDeletionPassword\),\n {4}\},/,
  );
  assert.ok(fullAuth.includes(`import { composeAuthHooks } from "./compose-hooks.js";`));
  assert.ok(existsSync(join(full, "packages/server/src/auth/compose-hooks.ts")));
});

await check("no plugin was lost in the merge, and bearer() is last", () => {
  for (const call of [
    "organization(",
    "deviceAuthorization(",
    "twoFactorPlugin(",
    "emailOtpPlugin(",
    "magicLinkPlugin(",
    "passkeyPlugin(",
    "usernamePlugin(",
    "steamSignInPlugin(",
    "guestAccountsPlugin(",
    "bearer(",
  ]) {
    assert.equal(count(fullAuth, new RegExp(`^\\s+${call.replace("(", "\\(")}`, "gm")), 1, call);
  }
  assert.equal(findPluginOrderViolation(fullAuth), null);
  const plugins = fullAuth.slice(fullAuth.indexOf("    plugins: ["));
  const body = plugins.slice(0, plugins.indexOf("\n    ],"));
  assert.match(body.trimEnd(), /\n {6}bearer\(\),$/, "bearer() closes the array");
});

await check("the rate limit reads the stamped client address", () => {
  assert.match(fullAuth, /^ {4}advanced: \{ ipAddress: AUTH_IP_ADDRESS_OPTIONS \},$/m);
  const app = read(full, APP);
  const stamp = app.indexOf("stampClientIp(req);");
  assert.ok(stamp !== -1 && stamp < app.indexOf("toNodeHandler(auth)(req, res)"));
  assert.ok(existsSync(join(full, "packages/server/src/auth/client-ip.ts")));
  assert.ok(existsSync(join(full, "packages/server/src/tests/auth-client-ip.test.ts")));
});

await check("two-factor covers the mailed code, the mailed link and Steam", () => {
  const security = read(full, SECURITY);
  for (const path of ["/sign-in/email-otp", "/magic-link/verify", "/steam/callback"]) {
    assert.ok(security.includes(`"${path}"`), path);
  }
  assert.match(security, /handler: challengeOtherSignIns/);
  assert.ok(existsSync(join(full, "packages/server/src/tests/second-factor.test.ts")));
  assert.equal(security.includes("__HATCHKIT_"), false);
});

await check("account deletion removes API tokens, webhooks and memberships", () => {
  const plan = read(full, PLAN);
  const stores = read(full, STORES);
  for (const [collection, model] of [
    ["apiTokens", "ApiToken"],
    ["webhookSubscriptions", "WebhookSubscription"],
    ["webhookDeliveries", "WebhookDelivery"],
    ["apiMembers", "ApiMember"],
  ]) {
    assert.match(plan, new RegExp(`APP_COLLECTIONS = \\[[^\\]]*"${collection}"`), collection);
    assert.match(plan, new RegExp(`\\{ collection: "${collection}", filter: \\{ \\w+: user\\.id \\} \\}`));
    assert.ok(stores.includes(`  ${collection}: ${model},`), `${collection} has a model`);
    assert.ok(stores.includes(`import { ${model} } from "../../models/${model}.js";`));
    assert.ok(existsSync(join(full, `packages/server/src/models/${model}.ts`)));
  }
  assert.ok(plan.includes(`{ collection: "apiTokens", filter: { userId: user.id } }`));
  assert.ok(plan.includes(`{ collection: "webhookSubscriptions", filter: { createdBy: user.id } }`));
});

await check("a second run changes nothing", () => {
  const { written, notes } = reapply(full);
  assert.deepEqual(written, []);
  assert.deepEqual(notes, []);
  assert.equal(read(full, AUTH), fullAuth);
});

// ---------------------------------------------------------------------------
console.log("\none feature at a time\n");
// ---------------------------------------------------------------------------

await check("account security alone: nothing to merge, no public-API steps", async () => {
  const dir = await scaffold("security", ["auth-account-security"]);
  const auth = read(dir, AUTH);
  assert.equal(topLevelKeys(auth, "plugins"), 1);
  assert.equal(topLevelKeys(auth, "hooks"), 1);
  assert.match(auth, /hooks: \{\n\s+before: recordDeletionPassword,\n\s+\},/);
  assert.equal(auth.includes("composeAuthHooks"), false);
  assert.equal(read(dir, PLAN).includes("apiTokens"), false, "no model to delete from");
});

await check("workspaces alone keeps its one hook as written", async () => {
  const dir = await scaffold("workspaces", ["workspaces"]);
  assert.ok(read(dir, AUTH).includes("hooks: { before: organizationLockdown },"));
});

// ---------------------------------------------------------------------------
console.log("\nmerging, as text\n");
// ---------------------------------------------------------------------------

const wrap = (body: string): string =>
  `import { betterAuth } from "better-auth";\n\nexport const auth = betterAuth({\n${body}\n});\n`;

await check("a file with one key of each is left alone", () => {
  const source = wrap("    plugins: [bearer()],\n    hooks: { before: a },");
  const result = mergeAuthConfig(source);
  assert.equal(result.changed, false);
  assert.equal(result.source, source);
});

await check("plugins are merged with bearer() last, comments and strings intact", () => {
  const source = wrap(
    [
      "    plugins: [organization({ note: 'a, [b]' }), bearer()],",
      "    session: { plugins: [1] },",
      "    plugins: [",
      "      // keep, this comment has a ] and a , in it",
      "      twoFactorPlugin(),",
      "      custom({",
      "        list: [1, 2],",
      "      }),",
      "    ],",
    ].join("\n"),
  );
  const result = mergeAuthConfig(source);
  assert.equal(topLevelKeys(result.source, "plugins"), 1);
  assert.ok(result.source.includes("    session: { plugins: [1] },"), "a nested key is not a duplicate");
  const order = ["organization({ note: 'a, [b]' }),", "custom({", "twoFactorPlugin(),", "bearer(),"].map(
    (text) => result.source.indexOf(`      ${text}`),
  );
  assert.ok(order.every((at) => at !== -1), "every element is on its own line");
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(result.source.includes("      // keep, this comment has a ] and a , in it\n      twoFactorPlugin(),"));
  assert.ok(result.source.includes("      custom({\n        list: [1, 2],\n      }),"));
  assert.equal(mergeAuthConfig(result.source).source, result.source, "a fixed point");
});

await check("a third hook joins an existing composition", () => {
  const source = wrap(
    "    hooks: { before: composeAuthHooks(a, b) },\n    hooks: {\n      before: c,\n      after: d,\n    },",
  );
  const result = mergeAuthConfig(source);
  assert.match(result.source, /before: composeAuthHooks\(a, b, c\),\n {6}after: d,/);
  assert.equal(result.needsComposeHooks, true);
});

await check("what cannot be read is reported, not guessed", () => {
  const source = wrap("    hooks: sharedHooks,\n    hooks: { before: a },");
  const result = mergeAuthConfig(source);
  assert.equal(result.changed, false);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0] as string, /only the last one takes effect/);
});

// ---------------------------------------------------------------------------
console.log("\na project scaffolded before these rules\n");
// ---------------------------------------------------------------------------

/** The starter's files as they were: no stamp, no option. */
const olderApp = readFileSync(join(STARTER, APP), "utf8")
  .replace(/^.*stampClientIp.*\n/gm, "")
  .replace(/^\s*\/\/ better-auth rate-limits by client address[^\n]*\n\s*\/\/[^\n]*\n/m, "");
const olderAuth = readFileSync(join(STARTER, AUTH), "utf8")
  .replace(/^import \{ AUTH_IP_ADDRESS_OPTIONS \}.*\n/m, "")
  .replace(/\n\s*\/\/ The client address for the rate limit[\s\S]*?advanced: \{[^\n]*\n/, "\n");

await check("the fixture really is the older shape", () => {
  assert.equal(olderApp.includes("stampClientIp"), false);
  assert.equal(olderAuth.includes("ipAddress"), false);
  assert.ok(olderApp.includes("return toNodeHandler(auth)(req, res);"));
});

await check("update wires the client address into an older project", async () => {
  const dir = await scaffold("older", ["auth-account-security"]);
  writeFileSync(join(dir, APP), olderApp);
  writeFileSync(join(dir, AUTH), olderAuth);
  rmSync(join(dir, "packages/server/src/auth/client-ip.ts"));
  const { written } = reapply(dir);
  assert.deepEqual(written.sort(), [APP, AUTH, "packages/server/src/auth/client-ip.ts"].sort());
  assert.match(read(dir, AUTH), /^ {4}advanced: \{ ipAddress: AUTH_IP_ADDRESS_OPTIONS \},$/m);
  assert.ok(read(dir, APP).includes(`import { stampClientIp } from "./auth/client-ip.js";`));
  assert.deepEqual(reapply(dir).written, []);
});

await check("the stamp and the option are added together or not at all", () => {
  assert.equal(wireClientIpInApp("app.use(authHandler);\n"), null);
  assert.equal(wireClientIpInAuth(olderAuth.replace("baseURL: env.BETTER_AUTH_URL,", "baseURL: url,")), null);
  const own = olderAuth.replace("    baseURL:", "    advanced: { useSecureCookies: true },\n    baseURL:");
  assert.equal(wireClientIpInAuth(own), null, "an existing advanced: block is not doubled");
});

const currentSecurity = read(full, SECURITY);
const olderSecurity = (() => {
  const start = currentSecurity.indexOf("export function twoFactorPlugin()");
  const end = currentSecurity.indexOf("/** A message this module hands to the transport.");
  return (
    currentSecurity.slice(0, start) +
    "export function twoFactorPlugin(): ReturnType<typeof twoFactor> {\n  return twoFactor({ issuer: TWO_FACTOR_ISSUER });\n}\n\n" +
    currentSecurity.slice(end)
  )
    .replace(`import { deleteSessionCookie } from "better-auth/cookies";\n`, "")
    .replace(`import { generateRandomString } from "better-auth/crypto";\n`, "")
    // The file header names the list too; an older file does not.
    .replace("(`SECOND_FACTOR_SIGN_IN_PATHS`)", "(the path list)");
})();

await check("update gives an older account-security.ts the second-factor hook", () => {
  assert.equal(olderSecurity.includes("SECOND_FACTOR_SIGN_IN_PATHS"), false);
  const result = rewriteSecondFactor(olderSecurity);
  assert.equal(result.status, "rewritten");
  // The same code a new project gets, apart from the header comment.
  const tail = (text: string): string => text.slice(text.indexOf("import { createAuthMiddleware }"));
  assert.equal(tail(result.source), tail(currentSecurity));
  assert.equal(rewriteSecondFactor(result.source).status, "current");
});

await check("an edited twoFactorPlugin() is left alone and named", async () => {
  const edited = olderSecurity.replace(
    "return twoFactor({ issuer: TWO_FACTOR_ISSUER });",
    "return twoFactor({ issuer: TWO_FACTOR_ISSUER, skipVerificationOnEnable: true });",
  );
  assert.equal(rewriteSecondFactor(edited).status, "edited");
  const dir = await scaffold("edited", ["auth-account-security"]);
  writeFileSync(join(dir, SECURITY), edited);
  const { written, notes } = reapply(dir);
  assert.deepEqual(written, []);
  assert.ok(notes.some((note) => note.startsWith("Two-factor:") && note.includes("twoFactorPlugin()")));
});

await check("the public API added after account deletion still joins the cascade", async () => {
  const dir = await scaffold("deletion", ["auth-account-security"]);
  const plan = read(dir, PLAN);
  const stores = read(dir, STORES);
  const nextPlan = addPublicApiDeletionSteps(plan);
  const nextStores = addPublicApiDeletionModels(stores);
  assert.ok(nextPlan && nextStores);
  assert.equal(addPublicApiDeletionSteps(nextPlan as string), nextPlan);
  assert.equal(addPublicApiDeletionModels(nextStores as string), nextStores);
  // The steps the project already had are all still there, in order.
  const steps = (text: string): string[] => [...text.matchAll(/^ {4}\{ collection: "(\w+)"/gm)].map((m) => m[1] as string);
  assert.deepEqual(steps(nextPlan as string).slice(0, steps(plan).length), steps(plan));
  assert.equal(addPublicApiDeletionSteps("export const APP_COLLECTIONS = build();\n"), null);
});

// ---------------------------------------------------------------------------
console.log("\nthe device-approval page\n");
// ---------------------------------------------------------------------------

const page = renderFeatureTemplate("device-grant", "client/device-page.tsx", {});
const helper = renderFeatureTemplate("device-grant", "client/device-approve.ts", {});

await check("a code from the link is looked up, never approved, by the first button", () => {
  const form = page.slice(page.lastIndexOf("<form"));
  assert.match(form, /void review\(\);/);
  assert.equal(form.includes("approveDeviceCode"), false);
  assert.equal(form.includes("decide("), false);
  assert.equal(count(page, /approveDeviceCode\(/g), 1, "one call site");
  const review = page.slice(page.indexOf("const review = async"), page.indexOf("const decide = async"));
  assert.equal(review.includes("approveDeviceCode"), false);
});

await check("approve needs the ticked box, in the handler and on the button", () => {
  assert.match(page, /if \(decision === "approve" && !confirmed\) return;/);
  assert.match(page, /data-testid="device-approve"\n\s+disabled=\{working \|\| !confirmed\}/);
  assert.match(page, /setConfirmed\(false\);\n\s+setStep\("review"\);/, "each review starts unticked");
});

await check("the review shows the client, the code, the account and a warning", () => {
  for (const id of ["device-client", "device-code", "device-account", "device-warning", "device-deny"]) {
    assert.ok(page.includes(`data-testid="${id}"`), id);
  }
  assert.match(page, /request\.clientId \?\? "unknown app"/);
  assert.match(page, /this code came in the link/);
});

await check("deny reaches the server, and review only claims", () => {
  assert.match(helper, /client\(\)\.device\.deny\(\{ userCode \}\)/);
  const review = helper.slice(helper.indexOf("export const reviewDeviceCode"), helper.indexOf("export const denyDeviceCode"));
  assert.equal(review.includes(".approve("), false);
  assert.match(review, /field\(claimed\.data, "client_id"\)/);
});

await check("update replaces a device page that is still the generated one", async () => {
  const dir = await scaffold("device", ["auth-account-security", "extension"]);
  const pageRel = "packages/client/src/app/device/page.tsx";
  const helperRel = "packages/client/src/lib/device-approve.ts";
  const { execFileSync } = await import("node:child_process");
  const previous = (name: string): string =>
    execFileSync("git", ["show", `cf305fe:cli/src/templates/device-grant/client/${name}`], {
      cwd: import.meta.dirname,
      encoding: "utf8",
    });
  let oldPage: string;
  let oldHelper: string;
  try {
    oldPage = previous("device-page.tsx");
    oldHelper = previous("device-approve.ts");
  } catch {
    console.log("      (skipped: this checkout has no history to read the old page from)");
    return;
  }
  writeFileSync(join(dir, pageRel), oldPage);
  writeFileSync(join(dir, helperRel), oldHelper);
  assert.deepEqual(reapply(dir).written.sort(), [pageRel, helperRel].sort());
  assert.equal(read(dir, pageRel), page);
  assert.equal(read(dir, helperRel), helper);

  // An edited page is the project's: named, never overwritten.
  writeFileSync(join(dir, pageRel), `${oldPage}\n// ours\n`);
  writeFileSync(join(dir, helperRel), oldHelper);
  const edited = reapply(dir);
  assert.deepEqual(edited.written, []);
  assert.ok(edited.notes.some((note) => note.startsWith("Device approval:")));
});

await check("the starter files the module copies exist", () => {
  for (const rel of AUTH_HARDENING_STARTER_FILES) assert.ok(existsSync(join(STARTER, rel)), rel);
});

for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall auth-hardening checks passed");
