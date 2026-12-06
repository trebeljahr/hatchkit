/**
 * Sends the Content-Security-Policy for every page the Next server renders
 * (`next dev`, `next start`, the standalone image). The policy itself is
 * built in ../csp.mjs; read its header before changing anything here.
 *
 * A static export has no server and never runs this file. There the same
 * policy is written into each page by scripts/csp-hashes.mjs.
 *
 * Two kinds of page, two ways to allow Next's inline scripts:
 *
 *   prerendered   the HTML was written at build time, so its inline scripts
 *                 are known: scripts/csp-hashes.mjs lists their hashes in
 *                 `.next/csp-hashes.json`, read once below.
 *   per request   the scripts differ every time, so the policy carries a
 *                 nonce. Next reads it from the REQUEST header set here and
 *                 puts it on the scripts it writes.
 *
 * A path that is in neither group (a 404) is answered with the prerendered
 * not-found page, so the fallback policy carries its hashes as well.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type NextRequest, NextResponse } from "next/server";
import { buildCsp } from "../csp.mjs";

type HashFile = { pages: Record<string, string[]>; fallback: string[] };

const isDev = process.env.NODE_ENV === "development";

// Written out one by one on purpose. Next replaces a literal
// `process.env.NEXT_PUBLIC_X` with its build-time value, the same value
// the browser bundle got. A running container has none of these set, so a
// lookup through a variable would find nothing and the policy would
// refuse the app's own API.
const env = {
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
  NEXT_PUBLIC_WS_URL: process.env.NEXT_PUBLIC_WS_URL,
  NEXT_PUBLIC_PLAUSIBLE_DOMAIN: process.env.NEXT_PUBLIC_PLAUSIBLE_DOMAIN,
  NEXT_PUBLIC_PLAUSIBLE_SCRIPT_URL: process.env.NEXT_PUBLIC_PLAUSIBLE_SCRIPT_URL,
  NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN,
};

let hashFile: HashFile | null | undefined;

/** `.next/csp-hashes.json`, next to the server that is running. `null`
 *  when the build did not write one. */
function loadHashes(): HashFile | null {
  if (hashFile !== undefined) return hashFile;
  hashFile = null;
  const path = join(process.cwd(), ".next", "csp-hashes.json");
  if (existsSync(path)) {
    try {
      hashFile = JSON.parse(readFileSync(path, "utf8")) as HashFile;
    } catch {
      hashFile = null;
    }
  }
  if (!hashFile && !isDev) {
    // Without the file a prerendered page's own scripts are refused and
    // the page never hydrates. Say why, once, where the operator looks.
    console.error(
      "[csp] .next/csp-hashes.json is missing. Build with `pnpm run build` " +
        "(next build, then scripts/csp-hashes.mjs), not a bare `next build`.",
    );
  }
  return hashFile;
}

/** Route key as scripts/csp-hashes.mjs writes it: no trailing slash. */
function routeKey(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

export function proxy(request: NextRequest): NextResponse {
  if (isDev) {
    const response = NextResponse.next();
    response.headers.set("Content-Security-Policy", buildCsp({ env, dev: true }));
    return response;
  }

  const hashes = loadHashes();
  const known = hashes?.pages[routeKey(request.nextUrl.pathname)];
  if (known) {
    const response = NextResponse.next();
    response.headers.set("Content-Security-Policy", buildCsp({ env, scriptHashes: known }));
    return response;
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const policy = buildCsp({ env, nonce, scriptHashes: hashes?.fallback ?? [] });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

export const config = {
  matcher: [
    {
      // Pages only: no API proxy, no build output, no file with an extension.
      source: "/((?!api|_next/static|_next/image|.*\\.[\\w]+$).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
