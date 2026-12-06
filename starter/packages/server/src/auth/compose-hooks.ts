/**
 * Several handlers for better-auth's one `hooks.before` (or `hooks.after`).
 *
 * `betterAuth({ hooks: { before } })` takes ONE middleware. Two features that
 * each need one cannot both write the key: a second `hooks:` in the object
 * literal replaces the first, and the handler that vanishes is usually the
 * one that refuses something.
 *
 * The handlers run in the order given. One that throws ends the request, as
 * it would alone. One that returns a value (a response, or a changed
 * context) ends the chain and that value is the hook's answer; the handlers
 * after it do not run. Put handlers that only refuse first.
 *
 * Limit: a response header or cookie that a handler sets on a request it
 * lets through is not carried over. Set those in a plugin hook instead.
 */

import { createAuthMiddleware } from "better-auth/api";

type AuthHook = ReturnType<typeof createAuthMiddleware>;

export function composeAuthHooks(...handlers: AuthHook[]): AuthHook {
  return createAuthMiddleware(async (ctx) => {
    for (const handler of handlers) {
      // A middleware is called with the context better-auth gave this one.
      // `returnHeaders: false` makes it answer with its bare return value,
      // which is undefined for a handler that lets the request through.
      const run = handler as unknown as (context: unknown) => Promise<unknown>;
      const result = await run({ ...ctx, returnHeaders: false });
      if (result !== undefined && result !== null) return result;
    }
    return undefined;
  });
}
