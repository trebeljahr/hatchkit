/*
 * cli/src/features/auth-hardening/index.ts — the sign-in fixes that have to
 * hold whatever set of features a project took, and in which order.
 *
 * An operational module (see operational-context.ts): `create` runs it after
 * every feature has written its part of `auth.ts`, and `update` runs it on
 * every project again. That position is the point. Each rule below is about
 * what several features produce TOGETHER, or about a project scaffolded
 * before the rule existed, and neither can be fixed inside one feature.
 *
 *   1. One `plugins:` and one `hooks:` key in `betterAuth({ … })`
 *      (merge-config.ts). Two features that each write the key produce a
 *      duplicate, and the one that silently loses is `organizationLockdown`.
 *   2. The rate limit counts each visitor separately behind Cloudflare and
 *      Traefik (starter `auth/client-ip.ts`). A project older than that file
 *      gets it, with the two lines that wire it.
 *   3. A two-factor account is asked for its code on the mailed-code,
 *      mailed-link and Steam sign-ins too. A project whose
 *      `auth/account-security.ts` still has the generated `twoFactorPlugin()`
 *      gets the current one.
 *   4. Deleting an account deletes its API tokens, webhook endpoints and
 *      queued deliveries, when the project has both account deletion and the
 *      public API. Either feature may have come first.
 *
 *   5. The device-approval page asks before it approves. A project whose
 *      page is still the generated one gets the current page.
 *
 * Every step is a fixed-point edit that looks for its own result first, and a
 * step whose anchor a person has edited away leaves the file alone and says
 * what to do by hand.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveAssetRoot } from "../../utils/asset-root.js";
import { renderAuthSecurityTemplate } from "../auth-account-security/render.js";
import {
  applied,
  hasServerHalf,
  type OperationalContext,
  type OperationalOutcome,
  skipped,
} from "../operational-context.js";
import { renderFeatureTemplate } from "../templates.js";
import { mergeAuthConfig } from "./merge-config.js";

const STARTER_ROOT = join(resolveAssetRoot(), "starter");

const AUTH = "packages/server/src/auth/auth.ts";
const APP = "packages/server/src/app.ts";
const CLIENT_IP = "packages/server/src/auth/client-ip.ts";
const COMPOSE_HOOKS = "packages/server/src/auth/compose-hooks.ts";
const ACCOUNT_SECURITY = "packages/server/src/auth/account-security.ts";
const DELETION_PLAN = "packages/server/src/services/account-deletion/plan.ts";
const DELETION_STORES = "packages/server/src/services/account-deletion/stores.ts";
const API_TOKEN_MODEL = "packages/server/src/models/ApiToken.ts";

const starterFile = (rel: string): string => join(STARTER_ROOT, rel);

function addImport(source: string, line: string): string {
  if (source.includes(line)) return source;
  let lastEnd = -1;
  for (const match of source.matchAll(/^import[\s\S]*?from\s+"[^"]+";$/gm)) {
    lastEnd = (match.index ?? 0) + match[0].length;
  }
  if (lastEnd === -1) return `${line}\n${source}`;
  return `${source.slice(0, lastEnd)}\n${line}${source.slice(lastEnd)}`;
}

// ── 2. client address for the rate limit ────────────────────────────────

const APP_HANDLER_ANCHOR = /^(\s*)return toNodeHandler\(auth\)\(req, res\);$/m;
const AUTH_BASE_URL_ANCHOR = /^( {4})baseURL: env\.BETTER_AUTH_URL,\n/m;

/** `app.ts` with the address stamped ahead of better-auth's handler, or null
 *  when the mount is not the starter's. */
export function wireClientIpInApp(source: string): string | null {
  if (source.includes("stampClientIp(req)")) return source;
  if (!APP_HANDLER_ANCHOR.test(source)) return null;
  const out = source.replace(
    APP_HANDLER_ANCHOR,
    (line, indent: string) =>
      `${indent}// better-auth rate-limits by client address and reads it from one\n` +
      `${indent}// header. Stamp it from the socket first: see auth/client-ip.ts.\n` +
      `${indent}stampClientIp(req);\n${line}`,
  );
  return addImport(out, `import { stampClientIp } from "./auth/client-ip.js";`);
}

/** `auth.ts` reading the stamped header, or null when it cannot be placed. */
export function wireClientIpInAuth(source: string): string | null {
  if (source.includes("AUTH_IP_ADDRESS_OPTIONS")) return source;
  // An `advanced:` block is somebody's own configuration; a second key would
  // be the duplicate this module exists to remove.
  if (/^\s{4}advanced\s*:/m.test(source) || !AUTH_BASE_URL_ANCHOR.test(source)) return null;
  const out = source.replace(
    AUTH_BASE_URL_ANCHOR,
    (line, indent: string) =>
      `${line}\n${indent}// The client address for the rate limit comes from one header that\n` +
      `${indent}// app.ts stamps from the socket. Without this, everybody behind\n` +
      `${indent}// Cloudflare and Traefik shares one bucket. See auth/client-ip.ts.\n` +
      `${indent}advanced: { ipAddress: AUTH_IP_ADDRESS_OPTIONS },\n`,
  );
  return addImport(out, `import { AUTH_IP_ADDRESS_OPTIONS } from "./client-ip.js";`);
}

function applyClientIp(ctx: OperationalContext, notes: string[]): void {
  const auth = ctx.ledger.read(AUTH);
  const app = ctx.ledger.read(APP);
  if (auth === undefined || app === undefined) return;
  const nextApp = wireClientIpInApp(app);
  const nextAuth = wireClientIpInAuth(auth);
  // Both or neither. The option without the stamp leaves better-auth with no
  // address at all; the stamp without the option changes nothing.
  if (nextApp === null || nextAuth === null) {
    notes.push(
      `Sign-in rate limit: every visitor may share one bucket behind Cloudflare and Traefik. Copy auth/client-ip.ts from a new project, call stampClientIp(req) in ${APP} just before better-auth's handler, and set advanced: { ipAddress: AUTH_IP_ADDRESS_OPTIONS } in ${AUTH}.`,
    );
    return;
  }
  ctx.ledger.copyIfAbsent(CLIENT_IP, starterFile(CLIENT_IP));
  ctx.ledger.edit(APP, () => nextApp);
  ctx.ledger.edit(AUTH, () => nextAuth);
}

// ── 1. one plugins key, one hooks key ───────────────────────────────────

function applyMerge(ctx: OperationalContext, notes: string[]): void {
  const auth = ctx.ledger.read(AUTH);
  if (auth === undefined) return;
  const merged = mergeAuthConfig(auth);
  notes.push(...merged.problems);
  if (merged.needsComposeHooks) ctx.ledger.copyIfAbsent(COMPOSE_HOOKS, starterFile(COMPOSE_HOOKS));
  ctx.ledger.edit(AUTH, () => merged.source);
}

// ── 3. second factor on every single-proof sign-in ──────────────────────

/** `twoFactorPlugin()` as every project had it before the hook existed. */
const OLD_TWO_FACTOR_PLUGIN = `export function twoFactorPlugin(): ReturnType<typeof twoFactor> {
  return twoFactor({ issuer: TWO_FACTOR_ISSUER });
}
`;

const NEW_BLOCK_START = "export function twoFactorPlugin(): ReturnType<typeof twoFactor> {";
const NEW_BLOCK_END = "/** A message this module hands to the transport.";

/** The current template's `twoFactorPlugin()` and the hook under it. Cut out
 *  of the template so there is one copy of that code. */
function currentTwoFactorBlock(): string {
  const template = renderAuthSecurityTemplate("server/account-security.ts", {
    PROJECT_NAME: "",
    SHARED_SCOPE: "@starter",
  } as never);
  const start = template.indexOf(NEW_BLOCK_START);
  const end = template.indexOf(NEW_BLOCK_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error("auth-hardening: the account-security template lost its twoFactorPlugin block");
  }
  return `${template.slice(start, end).trimEnd()}\n`;
}

export type SecondFactorRewrite =
  | { status: "current" | "no-two-factor"; source: string }
  | { status: "rewritten"; source: string }
  | { status: "edited"; source: string };

/** Give an existing `auth/account-security.ts` the hook. */
export function rewriteSecondFactor(source: string): SecondFactorRewrite {
  if (source.includes("SECOND_FACTOR_SIGN_IN_PATHS")) return { status: "current", source };
  if (!source.includes("twoFactor(")) return { status: "no-two-factor", source };
  if (!source.includes(OLD_TWO_FACTOR_PLUGIN)) return { status: "edited", source };
  let out = source.replace(OLD_TWO_FACTOR_PLUGIN, currentTwoFactorBlock());
  const anchor = `import { createAuthMiddleware } from "better-auth/api";\n`;
  if (!out.includes(anchor)) return { status: "edited", source };
  // Each goes directly under the anchor, so the last one listed ends first.
  for (const line of [
    `import { generateRandomString } from "better-auth/crypto";`,
    `import { deleteSessionCookie } from "better-auth/cookies";`,
  ]) {
    if (!out.includes(line)) out = out.replace(anchor, `${anchor}${line}\n`);
  }
  return { status: "rewritten", source: out };
}

function applySecondFactor(ctx: OperationalContext, notes: string[]): void {
  const source = ctx.ledger.read(ACCOUNT_SECURITY);
  if (source === undefined) return;
  const result = rewriteSecondFactor(source);
  if (result.status === "edited") {
    notes.push(
      `Two-factor: ${ACCOUNT_SECURITY} has its own twoFactorPlugin(), so the hook that asks for the second factor on mailed-code, mailed-link and Steam sign-ins was not added. Copy twoFactorPlugin(), SECOND_FACTOR_SIGN_IN_PATHS and challengeOtherSignIns from a new project's file.`,
    );
    return;
  }
  if (result.status !== "rewritten") return;
  ctx.ledger.edit(ACCOUNT_SECURITY, () => result.source);
  notes.push(
    "Two-factor: mailed-code, mailed-link and Steam sign-ins now stop at the second factor. The login page of this project predates that: until it shows the code prompt for `?challenge=two-factor` (and the email-code form handles `twoFactorRedirect`), those accounts sign in with their password. docs/account-security.md says how.",
  );
}

// ── 4. account deletion reaches the public API's rows ───────────────────

const PUBLIC_API_COLLECTIONS = [
  { name: "apiTokens", model: "ApiToken" },
  { name: "webhookSubscriptions", model: "WebhookSubscription" },
  { name: "webhookDeliveries", model: "WebhookDelivery" },
  { name: "apiMembers", model: "ApiMember" },
] as const;

const PUBLIC_API_STEPS = `    // The public API's rows. A token and a webhook endpoint are standing
    // grants: left behind, the token still authenticates and the endpoint
    // still receives events after the person is gone. Both filters, because
    // the row names the member AND the tenant, and a personal tenant's id is
    // its owner's id.
    { collection: "apiTokens", filter: { userId: user.id } },
    { collection: "apiTokens", filter: { tenantId: user.id } },
    { collection: "webhookSubscriptions", filter: { createdBy: user.id } },
    { collection: "webhookSubscriptions", filter: { tenantId: user.id } },
    // Queued payloads of the personal tenant, with rows of the account in them.
    { collection: "webhookDeliveries", filter: { tenantId: user.id } },
    // The membership rows last. A token whose member row is gone already
    // answers 401, so a cascade that stops half way leaves nothing usable.
    { collection: "apiMembers", filter: { userId: user.id } },
    { collection: "apiMembers", filter: { tenantId: user.id } },
`;

const APP_COLLECTIONS_LINE = /^(export const APP_COLLECTIONS = \[)([^\]]*)(\] as const;)$/m;
const STEPS_END = /(\n {2}const steps: DeletionStep\[\] = \[\n[\s\S]*?)(\n {2}\];\n)/;
const MODEL_MAP_END = /(\nconst APP_MODELS: Record<AppCollection, any> = \{\n[\s\S]*?)(\n\};\n)/;

/** `plan.ts` with the public API's steps, or null when its shape changed. */
export function addPublicApiDeletionSteps(source: string): string | null {
  if (source.includes(`"apiTokens"`)) return source;
  if (!APP_COLLECTIONS_LINE.test(source) || !STEPS_END.test(source)) return null;
  const names = PUBLIC_API_COLLECTIONS.map((entry) => `"${entry.name}"`).join(", ");
  return source
    .replace(APP_COLLECTIONS_LINE, (_line, open: string, list: string, close: string) => {
      const existing = list.trim().replace(/,$/, "");
      return `${open}${existing ? `${existing}, ` : ""}${names}${close}`;
    })
    .replace(STEPS_END, (_all, head: string, tail: string) => {
      return `${head}\n${PUBLIC_API_STEPS.trimEnd()}${tail}`;
    });
}

/** `stores.ts` with the public API's models, or null when its shape changed. */
export function addPublicApiDeletionModels(source: string): string | null {
  if (source.includes("apiTokens: ApiToken")) return source;
  if (!MODEL_MAP_END.test(source)) return null;
  let out = source.replace(MODEL_MAP_END, (_all, head: string, tail: string) => {
    const lines = PUBLIC_API_COLLECTIONS.map((entry) => `  ${entry.name}: ${entry.model},`);
    return `${head}\n${lines.join("\n")}${tail}`;
  });
  for (const entry of PUBLIC_API_COLLECTIONS) {
    out = addImport(out, `import { ${entry.model} } from "../../models/${entry.model}.js";`);
  }
  return out;
}

function applyDeletionCascade(ctx: OperationalContext, notes: string[]): void {
  const plan = ctx.ledger.read(DELETION_PLAN);
  const stores = ctx.ledger.read(DELETION_STORES);
  if (plan === undefined || stores === undefined || !ctx.ledger.exists(API_TOKEN_MODEL)) return;
  const nextPlan = addPublicApiDeletionSteps(plan);
  const nextStores = addPublicApiDeletionModels(stores);
  // Both or neither: a collection named in the plan with no model behind it
  // fails every deletion.
  if (nextPlan === null || nextStores === null) {
    notes.push(
      `Account deletion leaves API tokens and webhook endpoints behind. Add apiTokens, webhookSubscriptions, webhookDeliveries and apiMembers to ${DELETION_PLAN} (APP_COLLECTIONS and userScopedSteps) and their models to ${DELETION_STORES}.`,
    );
    return;
  }
  ctx.ledger.edit(DELETION_PLAN, () => nextPlan);
  ctx.ledger.edit(DELETION_STORES, () => nextStores);
}

// ── 5. the device-approval page ─────────────────────────────────────────

const DEVICE_PAGE = "packages/client/src/app/device/page.tsx";
const DEVICE_HELPER = "packages/client/src/lib/device-approve.ts";

/** sha256 of the two files as hatchkit wrote them before the page asked for
 *  a confirmation. They are the project's own once written, so only a file
 *  that is still byte-for-byte the generated one is replaced. */
const GENERATED_DEVICE_PAGE = "dd5bdbf7beef06c90b13d7c496a3664769e8148993f47202c8814f59b7144b6d";
const GENERATED_DEVICE_HELPER = "433342c593d0992bdf037c056f662321b66593970c52b99f18094d22a8f49f9a";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function applyDevicePage(ctx: OperationalContext, notes: string[]): void {
  const page = ctx.ledger.read(DEVICE_PAGE);
  const helper = ctx.ledger.read(DEVICE_HELPER);
  if (page === undefined || helper === undefined) return;
  if (page.includes("denyDeviceCode")) return;
  // The new page calls two functions only the new helper has, so the pair
  // moves together.
  if (sha256(page) !== GENERATED_DEVICE_PAGE || sha256(helper) !== GENERATED_DEVICE_HELPER) {
    notes.push(
      `Device approval: ${DEVICE_PAGE} approves a code from the link in one click and has no Deny. It was edited, so it was left alone. Take the page and lib/device-approve.ts from a new project: look the code up first, show the client and the account, require a confirmation, offer Deny.`,
    );
    return;
  }
  ctx.ledger.edit(DEVICE_HELPER, () =>
    renderFeatureTemplate("device-grant", "client/device-approve.ts", {}),
  );
  ctx.ledger.edit(DEVICE_PAGE, () =>
    renderFeatureTemplate("device-grant", "client/device-page.tsx", {}),
  );
}

export function applyAuthHardening(ctx: OperationalContext): OperationalOutcome {
  if (!hasServerHalf(ctx.project.surfaces)) return skipped("no server half");
  if (!ctx.ledger.exists(AUTH)) return skipped("no better-auth server");
  const notes: string[] = [];
  applyClientIp(ctx, notes);
  applySecondFactor(ctx, notes);
  applyDeletionCascade(ctx, notes);
  applyDevicePage(ctx, notes);
  // Last, so it also merges anything the steps above added.
  applyMerge(ctx, notes);
  return applied(notes);
}

/** Read by the test: the starter files this module copies into an older
 *  project must exist in the starter. */
export const AUTH_HARDENING_STARTER_FILES: readonly string[] = [CLIENT_IP, COMPOSE_HOOKS];

/** Exposed for the test only. */
export function readStarterFile(rel: string): string {
  return readFileSync(starterFile(rel), "utf8");
}
