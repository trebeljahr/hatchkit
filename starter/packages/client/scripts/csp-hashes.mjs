#!/usr/bin/env node
/**
 * Runs after `next build` (see the `build` script in package.json) and
 * makes the Content-Security-Policy in ../csp.mjs cover the inline scripts
 * Next wrote into the prerendered pages.
 *
 * Server build (`.next/`, the standalone image):
 *   writes `.next/csp-hashes.json`, and a copy inside `.next/standalone`,
 *   for src/proxy.ts to read:
 *     { pages: { "/login": ["sha256-…"] }, fallback: ["sha256-…"] }
 *
 * Web export (`NEXT_FILE_EXPORT=1`, directory `out`):
 *   puts the page's policy in a <meta http-equiv> tag at the top of each
 *   page's <head> (after `<meta charset>`, before any script), and, when the export has a `_headers` file
 *   (Cloudflare Workers static assets), keeps a `/*` rule there with the
 *   headers a <meta> tag cannot carry: frame-ancestors, nosniff,
 *   Referrer-Policy.
 *
 * The desktop and mobile exports (`out-desktop`, `out-mobile`) are left
 * alone: Electron sends its own policy as a response header, and neither
 * shell is served from an http(s) origin this policy was written for.
 *
 * Exits non-zero when it finds no pages: a silent no-op here would ship a
 * site whose own scripts are refused.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildCsp,
  HEADERS_BLOCK_END,
  HEADERS_BLOCK_START,
  headersFileBlock,
  inlineScriptHashes,
} from "../csp.mjs";

const META_MARK = 'data-csp="build"';

function htmlFiles(root) {
  const found = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.name.endsWith(".html")) found.push(path);
    }
  };
  if (existsSync(root)) visit(root);
  return found.sort();
}

/** `login.html`, `login/index.html` → `/login`; `index.html` → `/`. */
export function routeOf(root, file) {
  const parts = relative(root, file).split(sep);
  const last = parts.pop().replace(/\.html$/, "");
  if (last !== "index") parts.push(last);
  return `/${parts.join("/")}`;
}

function escapeAttribute(value) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

/**
 * `html` with this build's policy at the top of <head>. Idempotent: an
 * earlier tag from this script is replaced. `null` when there is no <head>.
 * @param {string} html
 * @param {Record<string, string | undefined>} [env]
 * @returns {Promise<string | null>}
 */
export async function withMetaPolicy(html, env = process.env) {
  const clean = html.replace(new RegExp(`<meta http-equiv="Content-Security-Policy"[^>]*${META_MARK}[^>]*>`), "");
  const policy = buildCsp({ env, scriptHashes: await inlineScriptHashes(clean), meta: true });
  const tag = `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(policy)}" ${META_MARK}>`;
  const head = /<head\b[^>]*>/i.exec(clean);
  if (!head) return null;
  let at = head.index + head[0].length;
  // Stay behind `<meta charset>` when it leads the head: a browser looks
  // for it in the first 1024 bytes only, and the policy is longer than that.
  const charset = /^\s*<meta\s+charset=[^>]*>/i.exec(clean.slice(at));
  if (charset) at += charset[0].length;
  return clean.slice(0, at) + tag + clean.slice(at);
}

/** `_headers` text with the security block present exactly once. */
export function withHeadersBlock(text) {
  const start = text.indexOf(HEADERS_BLOCK_START);
  const end = text.indexOf(HEADERS_BLOCK_END);
  const block = headersFileBlock();
  if (start >= 0 && end > start) {
    return text.slice(0, start) + block + text.slice(end + HEADERS_BLOCK_END.length).replace(/^\n/, "");
  }
  return `${text.replace(/\n*$/, "\n")}\n${block}`;
}

/**
 * @param {string} outDir
 * @param {Record<string, string | undefined>} [env]
 */
export async function processExport(outDir, env = process.env) {
  const files = htmlFiles(outDir);
  for (const file of files) {
    const next = await withMetaPolicy(readFileSync(file, "utf8"), env);
    if (next === null) throw new Error(`${file} has no <head>; cannot add its policy.`);
    writeFileSync(file, next);
  }
  const headers = join(outDir, "_headers");
  const wroteHeaders = existsSync(headers);
  if (wroteHeaders) writeFileSync(headers, withHeadersBlock(readFileSync(headers, "utf8")));
  return { pages: files.length, wroteHeaders };
}

export async function processServerBuild(nextDir) {
  const root = join(nextDir, "server", "app");
  const pages = {};
  for (const file of htmlFiles(root)) {
    pages[routeOf(root, file)] = await inlineScriptHashes(readFileSync(file, "utf8"));
  }
  // An unknown path is answered with the not-found page.
  const fallback = pages["/_not-found"] ?? [];
  const body = `${JSON.stringify({ pages, fallback })}\n`;
  const targets = [join(nextDir, "csp-hashes.json")];
  // The standalone tree mirrors the monorepo, so the client's `.next` sits
  // somewhere below it. Each copy has a BUILD_ID.
  const standalone = join(nextDir, "standalone");
  const visit = (dir, depth) => {
    if (depth > 6 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      if (entry.name === ".next" && existsSync(join(path, "BUILD_ID"))) targets.push(join(path, "csp-hashes.json"));
      else visit(path, depth + 1);
    }
  };
  visit(standalone, 0);
  for (const target of targets) writeFileSync(target, body);
  return { pages: Object.keys(pages).length, targets };
}

async function main() {
  const cwd = process.cwd();
  if (process.env.NEXT_FILE_EXPORT === "1") {
    const dir = process.env.NEXT_EXPORT_DIR || "out";
    if (dir !== "out") {
      console.log(`[csp] ${dir}: native shell export, no policy written.`);
      return;
    }
    const result = await processExport(join(cwd, dir));
    if (result.pages === 0) throw new Error(`No HTML pages in ${dir}.`);
    console.log(
      `[csp] ${dir}: policy written into ${result.pages} pages` +
        (result.wroteHeaders
          ? "; _headers updated."
          : ". No _headers file: the host must send frame-ancestors itself."),
    );
    return;
  }
  const result = await processServerBuild(join(cwd, ".next"));
  if (result.pages === 0) throw new Error("No prerendered pages in .next/server/app.");
  console.log(`[csp] script hashes for ${result.pages} pages → ${result.targets.length} file(s).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[csp] ${error.message}`);
    process.exit(1);
  });
}
