/**
 * The second factor on the sign-in methods better-auth's plugin does not
 * watch, against the real library.
 *
 * better-auth's two-factor plugin challenges the password paths only. A code
 * or a link sent by mail, and Steam's callback, create a session in their own
 * handlers; without the hook in `auth/account-security.ts` they sign a
 * two-factor account straight in. Each case below fails that way: quietly,
 * with every other test green.
 *
 * The challenge this hook starts is ANSWERED here with a backup code through
 * the plugin's own endpoint. That is the part that depends on better-auth's
 * internals (the cookie and the two verification rows), so it is the part an
 * upgrade can break.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BetterAuthPlugin } from "better-auth";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { bearer } from "better-auth/plugins/bearer";
import {
  SECOND_FACTOR_SIGN_IN_PATHS,
  emailOtpPlugin,
  magicLinkPlugin,
  redirectTarget,
  twoFactorPlugin,
} from "../auth/account-security.js";

const API = "http://localhost:5000";
const WEB = "http://localhost:3000";
const EMAIL = "ada@example.com";
const PASSWORD = "correct horse battery staple";

/** Stands in for any sign-in endpoint that ends in a redirect and is on the
 *  list, here under Steam's path: it signs the only user in and redirects. */
const redirectSignIn: BetterAuthPlugin = {
  id: "redirect-sign-in-stub",
  endpoints: {
    stubCallback: createAuthEndpoint("/steam/callback", { method: "GET" }, async (ctx) => {
      const found = await ctx.context.internalAdapter.findUserByEmail(EMAIL);
      if (!found) throw new Error("no user");
      const session = await ctx.context.internalAdapter.createSession(found.user.id, false);
      await setSessionCookie(ctx, { session, user: found.user });
      throw ctx.redirect(`${WEB}/dashboard?tab=1`);
    }),
  },
};

function build() {
  const db: Record<string, Record<string, unknown>[]> = {
    user: [],
    session: [],
    account: [],
    verification: [],
    twoFactor: [],
  };
  const mail: { otp?: string; link?: string } = {};
  const auth = betterAuth({
    database: memoryAdapter(db),
    secret: "test-secret-that-is-at-least-32-characters-long",
    baseURL: API,
    trustedOrigins: [API, WEB],
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    // The order auth.ts uses: bearer() after everything that can replace
    // the session.
    plugins: [
      twoFactorPlugin(),
      emailOtpPlugin(async (otp) => {
        mail.otp = otp;
      }),
      magicLinkPlugin(async (url) => {
        mail.link = url;
      }),
      redirectSignIn,
      bearer(),
    ],
  });
  return { auth, db, mail };
}

type Built = ReturnType<typeof build>;

/** Cookies a browser would keep from a response: expired ones are dropped. */
function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .filter((line) => !/max-age=0/i.test(line))
    .map((line) => line.split(";")[0] as string)
    .filter((pair) => !pair.endsWith("="))
    .join("; ");
}

const post = (auth: Built["auth"], path: string, body: unknown, cookie = ""): Promise<Response> =>
  auth.handler(
    new Request(`${API}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: WEB, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    }),
  );

/** An account with two-factor on, and one of its backup codes. */
async function accountWithTwoFactor({ auth, db }: Built): Promise<string> {
  const signUp = await post(auth, "/sign-up/email", { email: EMAIL, password: PASSWORD, name: "Ada" });
  assert.equal(signUp.status, 200);
  const enable = await post(auth, "/two-factor/enable", { password: PASSWORD }, cookiesOf(signUp));
  assert.equal(enable.status, 200);
  const { backupCodes } = (await enable.json()) as { backupCodes: string[] };
  // What verifying the first authenticator code does. Written to the rows
  // directly so the test needs no TOTP generator.
  for (const row of db.user ?? []) row.twoFactorEnabled = true;
  for (const row of db.twoFactor ?? []) row.verified = true;
  db.session = [];
  return backupCodes[0] as string;
}

const sessionCookie = (response: Response): boolean => /session_token=/.test(cookiesOf(response));

async function answerChallenge(built: Built, challenge: Response, code: string): Promise<void> {
  assert.match(cookiesOf(challenge), /two_factor=/, "the challenge cookie is set");
  const verified = await post(
    built.auth,
    "/two-factor/verify-backup-code",
    { code },
    cookiesOf(challenge),
  );
  assert.equal(verified.status, 200, "the plugin's own endpoint accepts the challenge");
  assert.ok(sessionCookie(verified), "the second factor is what signs the account in");
  assert.equal(built.db.session?.length, 1);
}

test("the three paths are the ones the hook watches", () => {
  assert.deepEqual([...SECOND_FACTOR_SIGN_IN_PATHS].sort(), [
    "/magic-link/verify",
    "/sign-in/email-otp",
    "/steam/callback",
  ]);
});

test("a mailed code does not sign a two-factor account in", async () => {
  const built = build();
  const code = await accountWithTwoFactor(built);
  const sent = await post(built.auth, "/email-otp/send-verification-otp", { email: EMAIL, type: "sign-in" });
  assert.equal(sent.status, 200);
  assert.ok(built.mail.otp, "the code was handed to the sender");

  const response = await post(built.auth, "/sign-in/email-otp", { email: EMAIL, otp: built.mail.otp });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { twoFactorRedirect: true, twoFactorMethods: ["totp"] });
  assert.equal(sessionCookie(response), false, "no session cookie survives");
  assert.equal(response.headers.get("set-auth-token"), null, "bearer issued no token");
  assert.equal(built.db.session?.length, 0, "the session the endpoint made is deleted");

  await answerChallenge(built, response, code);
});

test("a mailed link does not sign a two-factor account in", async () => {
  const built = build();
  const code = await accountWithTwoFactor(built);
  const sent = await post(built.auth, "/sign-in/magic-link", {
    email: EMAIL,
    callbackURL: `${WEB}/dashboard?tab=1`,
  });
  assert.equal(sent.status, 200);
  assert.ok(built.mail.link, "the link was handed to the sender");

  const response = await built.auth.handler(new Request(built.mail.link as string));
  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    `${WEB}/login?challenge=two-factor&next=%2Fdashboard%3Ftab%3D1`,
  );
  assert.equal(sessionCookie(response), false);
  assert.equal(response.headers.get("set-auth-token"), null);
  assert.equal(built.db.session?.length, 0);

  await answerChallenge(built, response, code);
});

test("a redirect sign-in on Steam's path stops at the login page", async () => {
  const built = build();
  const code = await accountWithTwoFactor(built);
  const response = await built.auth.handler(new Request(`${API}/api/auth/steam/callback`));
  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    `${WEB}/login?challenge=two-factor&next=%2Fdashboard%3Ftab%3D1`,
  );
  assert.equal(sessionCookie(response), false);
  assert.equal(built.db.session?.length, 0);

  await answerChallenge(built, response, code);
});

test("an account without two-factor signs in as before", async () => {
  const built = build();
  const signUp = await post(built.auth, "/sign-up/email", { email: EMAIL, password: PASSWORD, name: "Ada" });
  assert.equal(signUp.status, 200);
  built.db.session = [];
  await post(built.auth, "/email-otp/send-verification-otp", { email: EMAIL, type: "sign-in" });
  const response = await post(built.auth, "/sign-in/email-otp", { email: EMAIL, otp: built.mail.otp });
  assert.equal(response.status, 200);
  assert.ok(sessionCookie(response));
  assert.ok(response.headers.get("set-auth-token"), "a token client gets its token");
  assert.equal(built.db.session?.length, 1);

  const steam = await built.auth.handler(new Request(`${API}/api/auth/steam/callback`));
  assert.equal(steam.headers.get("location"), `${WEB}/dashboard?tab=1`);
});

test("the challenge redirect stays on the origin the sign-in was going to", () => {
  assert.equal(redirectTarget(null), null);
  assert.equal(redirectTarget("not a url"), null);
  assert.equal(
    redirectTarget("https://app.example.com/a/b?c=d"),
    "https://app.example.com/login?challenge=two-factor&next=%2Fa%2Fb%3Fc%3Dd",
  );
});
