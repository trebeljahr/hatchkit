import { AUTH_IP_ADDRESS_OPTIONS } from "./client-ip.js";
import { logAuthLink, requireEmailVerification } from "./link-policy.js";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { MongoClient } from "mongodb";
import { env, getTrustedOrigins } from "../config/env.js";
import { isEmailConfigured, sendEmail } from "../services/email.js";

/**
 * better-auth instance. Must be initialized AFTER mongoose.connect() because
 * it uses the same MongoDB URI.
 *
 * We create a separate MongoClient (not from mongoose) to avoid the type
 * mismatch between mongoose's bundled mongodb driver and better-auth's.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _auth: any = null;
let _authClient: MongoClient | null = null;

export async function initAuth(): Promise<void> {
  _authClient = new MongoClient(env.MONGODB_URI);
  await _authClient.connect();
  const db = _authClient.db();

  _auth = betterAuth({
    database: mongodbAdapter(db),
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    trustedOrigins: getTrustedOrigins(),

    // The client address for the rate limit comes from one header that
    // app.ts stamps from the socket. Without this, everybody behind
    // Cloudflare and Traefik shares one bucket. See auth/client-ip.ts.
    advanced: { ipAddress: AUTH_IP_ADDRESS_OPTIONS },

    emailAndPassword: {
      enabled: true,
      requireEmailVerification: requireEmailVerification(isEmailConfigured()),
      async sendResetPassword({ user, url }: { user: { email: string }; url: string }) {
        if (!isEmailConfigured()) {
          logAuthLink("Password reset", user.email, url);
          return;
        }
        await sendEmail({
          to: user.email,
          subject: "Reset your password",
          text: `Click this link to reset your password: ${url}`,
          html: `<p>Click <a href="${url}">here</a> to reset your password.</p>`,
        });
      },
    },

    // `sendVerificationEmail` is an `emailVerification` option, NOT an
    // `emailAndPassword` one. Nested under the wrong key it is silently
    // ignored — better-auth reads the key it declares and nothing else — so
    // verification mail would never be sent, and nothing would say so.
    emailVerification: {
      sendOnSignUp: requireEmailVerification(isEmailConfigured()),
      sendOnSignIn: requireEmailVerification(isEmailConfigured()),
      autoSignInAfterVerification: false,
      async sendVerificationEmail({ user, url }: { user: { email: string }; url: string }) {
        if (!isEmailConfigured()) {
          logAuthLink("Verification", user.email, url);
          return;
        }
        await sendEmail({
          to: user.email,
          subject: "Verify your email",
          text: `Click this link to verify your email: ${url}`,
          html: `<p>Click <a href="${url}">here</a> to verify your email.</p>`,
        });
      },
    },

    socialProviders: {
      ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
            },
          }
        : {}),
    },

    // Account linking: one person, several ways to sign in.
    //
    // - Linking while signed in (`linkSocial`; Settings → Sign-in methods
    //   when the auth-account-security feature is on) always works, even when
    //   the provider's address differs from the account's
    //   (allowDifferentEmails): the person is signed in and asked for it.
    // - Implicit linking — "Continue with Google" for an address that already
    //   has an account — happens only when BOTH sides verified that address
    //   (requireLocalEmailVerified). Without it, anybody could register a
    //   victim's address with a password and inherit their Google sign-in.
    // - trustedProviders: Google and Apple verify every address they return.
    //   Never add a provider that can report an unverified address.
    // - The last way to sign in cannot be unlinked: better-auth refuses it
    //   while allowUnlinkingAll is false.
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: ["google", "apple"],
        allowDifferentEmails: true,
        requireLocalEmailVerified: true,
        allowUnlinkingAll: false,
      },
    },

    session: {
      cookieCache: {
        enabled: true,
        maxAge: 5 * 60, // 5 minutes
      },
    },
  });
}

export function getAuth() {
  if (!_auth) {
    throw new Error(
      "Auth not initialized. Call initAuth() after database connection.",
    );
  }
  return _auth;
}

export async function disconnectAuth(): Promise<void> {
  if (_authClient) {
    await _authClient.close();
    _authClient = null;
  }
}
