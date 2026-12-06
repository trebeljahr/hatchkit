/**
 * The client address better-auth rate-limits by, and the composed hooks.
 *
 * Both fail quietly. A wrong address puts every visitor behind the proxy in
 * one bucket (one person locks sign-in for all) or lets a client pick its own
 * bucket with a header (the limit stops nobody). A hook that is dropped when
 * a second one is added simply stops refusing.
 */

import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { APIError, createAuthMiddleware } from "better-auth/api";
import {
  AUTH_IP_ADDRESS_OPTIONS,
  CLIENT_IP_HEADER,
  normalizeIp,
  resolveClientIp,
  stampClientIp,
} from "../auth/client-ip.js";
import { composeAuthHooks } from "../auth/compose-hooks.js";

const TRAEFIK = "172.18.0.4";
const CLOUDFLARE_EDGE = "172.71.10.20";
const VISITOR = "203.0.113.7";
const OTHER = "198.51.100.9";

test("Cloudflare → Traefik → app: the visitor is Cloudflare's header", () => {
  assert.equal(
    resolveClientIp(TRAEFIK, {
      "x-forwarded-for": `${VISITOR}, ${CLOUDFLARE_EDGE}`,
      "cf-connecting-ip": VISITOR,
    }),
    VISITOR,
  );
  // Traefik that does not trust Cloudflare's chain writes only its own peer.
  assert.equal(
    resolveClientIp(TRAEFIK, { "x-forwarded-for": CLOUDFLARE_EDGE, "cf-connecting-ip": VISITOR }),
    VISITOR,
  );
});

test("Traefik → app: the visitor is the entry Traefik appended", () => {
  assert.equal(resolveClientIp(TRAEFIK, { "x-forwarded-for": VISITOR }), VISITOR);
});

test("a client that reaches Traefik directly cannot choose its address", () => {
  // It sends both headers. Traefik appends the real peer last.
  assert.equal(
    resolveClientIp(TRAEFIK, {
      "x-forwarded-for": `${OTHER}, ${VISITOR}`,
      "cf-connecting-ip": OTHER,
      [CLIENT_IP_HEADER]: OTHER,
    }),
    VISITOR,
  );
});

test("nothing in front of the app: no header is believed", () => {
  assert.equal(
    resolveClientIp(VISITOR, {
      "x-forwarded-for": OTHER,
      "cf-connecting-ip": OTHER,
    }),
    VISITOR,
  );
});

test("a broken chain falls back to an address the client did not choose", () => {
  assert.equal(resolveClientIp(TRAEFIK, {}), TRAEFIK);
  assert.equal(resolveClientIp(TRAEFIK, { "x-forwarded-for": "not-an-ip" }), TRAEFIK);
  assert.equal(
    resolveClientIp(TRAEFIK, {
      "x-forwarded-for": CLOUDFLARE_EDGE,
      "cf-connecting-ip": `${OTHER}, ${VISITOR}`,
    }),
    CLOUDFLARE_EDGE,
  );
  assert.equal(resolveClientIp(undefined, { "x-forwarded-for": VISITOR }), null);
});

test("addresses are read in one spelling", () => {
  assert.equal(normalizeIp("::ffff:172.18.0.4"), "172.18.0.4");
  assert.equal(normalizeIp("2001:DB8::1"), "2001:db8::1");
  assert.equal(normalizeIp("fe80::1%eth0"), null);
  assert.equal(
    resolveClientIp("::ffff:172.18.0.4", { "x-forwarded-for": "2400:cb00::1", "cf-connecting-ip": "2001:db8::7" }),
    "2001:db8::7",
  );
});

const request = (peer: string, headers: Record<string, string>): IncomingMessage =>
  ({ socket: { remoteAddress: peer }, headers }) as unknown as IncomingMessage;

test("the stamp replaces whatever the client sent under the header's name", () => {
  const spoofed = request(TRAEFIK, { "x-forwarded-for": VISITOR, [CLIENT_IP_HEADER]: OTHER });
  stampClientIp(spoofed);
  assert.equal(spoofed.headers[CLIENT_IP_HEADER], VISITOR);

  const unresolvable = { socket: {}, headers: { [CLIENT_IP_HEADER]: OTHER } } as unknown as IncomingMessage;
  stampClientIp(unresolvable);
  assert.equal(unresolvable.headers[CLIENT_IP_HEADER], undefined);
});

function build(extra: Record<string, unknown> = {}) {
  return betterAuth({
    database: memoryAdapter({ user: [], session: [], account: [], verification: [], rateLimit: [] }),
    secret: "test-secret-that-is-at-least-32-characters-long",
    baseURL: "http://localhost:5000",
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    advanced: { ipAddress: AUTH_IP_ADDRESS_OPTIONS },
    ...extra,
  });
}

test("better-auth counts each stamped address separately", async () => {
  const auth = build({ rateLimit: { enabled: true, window: 60, max: 2 } });
  const hit = (ip: string): Promise<Response> =>
    auth.handler(
      new Request("http://localhost:5000/api/auth/ok", {
        // What Cloudflare + Traefik deliver, plus the stamp app.ts adds.
        headers: { "x-forwarded-for": `${ip}, ${CLOUDFLARE_EDGE}`, [CLIENT_IP_HEADER]: ip },
      }),
    );
  assert.equal((await hit(VISITOR)).status, 200);
  assert.equal((await hit(VISITOR)).status, 200);
  assert.equal((await hit(VISITOR)).status, 429, "the third request of one visitor is limited");
  assert.equal((await hit(OTHER)).status, 200, "another visitor is not");
});

test("composed hooks all run, and one that refuses ends the request", async () => {
  const seen: string[] = [];
  const refuseSecret = createAuthMiddleware(async (ctx) => {
    seen.push(`refuse:${ctx.path}`);
    if (ctx.path === "/ok") throw new APIError("NOT_FOUND", { message: "Not Found" });
  });
  const record = createAuthMiddleware(async (ctx) => {
    seen.push(`record:${ctx.path}`);
  });
  const auth = build({ hooks: { before: composeAuthHooks(refuseSecret, record) } });

  const refused = await auth.handler(new Request("http://localhost:5000/api/auth/ok"));
  assert.equal(refused.status, 404);
  assert.deepEqual(seen, ["refuse:/ok"]);

  seen.length = 0;
  const passed = await auth.handler(new Request("http://localhost:5000/api/auth/get-session"));
  assert.equal(passed.status, 200);
  assert.deepEqual(seen, ["refuse:/get-session", "record:/get-session"]);
});
