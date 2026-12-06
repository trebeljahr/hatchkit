/*
 * cli/src/features/auth-hardening/merge-config.ts — one `plugins:` key and
 * one `hooks:` key in `betterAuth({ … })`, however many features wrote one.
 *
 * Three features insert a `plugins:` key into `auth.ts` (workspaces, the
 * device grant, account security) and two insert a `hooks:` key (workspaces'
 * `organizationLockdown`, account security's `recordDeletionPassword`). Each
 * was written against the bare starter, where its key is the only one. With
 * two of them selected the object literal has the key twice: TypeScript
 * refuses the file (TS1117), and JavaScript keeps the LAST one without a
 * word. For `hooks:` that drops `organizationLockdown`, which is what makes
 * every `/api/auth/organization/*` request answer 404; for `plugins:` it
 * drops every plugin but the last feature's.
 *
 * This is a pure string transform and a fixed point: a file with one key of
 * each is returned unchanged. It reads the source with a small scanner that
 * skips strings, template literals and comments, because the values in
 * question contain all three.
 *
 * What it does when it finds a key more than once:
 *
 * - `plugins:` — one array, in the first key's place. Plugins the order
 *   contract knows (plugin-order.ts) are sorted by it, so `bearer()` ends
 *   last; the others keep their order and come first.
 * - `hooks:` — one object, in the first key's place. Two `before` (or two
 *   `after`) handlers become `composeAuthHooks(a, b)` from
 *   `auth/compose-hooks.ts`, which runs both.
 *
 * Anything it cannot read (a value that is not a literal, a `hooks` property
 * other than `before`/`after`) is left alone and reported, never guessed at.
 */

import { ORDERED_SERVER_PLUGINS } from "../auth-account-security/plugin-order.js";

export const COMPOSE_HOOKS_IMPORT = `import { composeAuthHooks } from "./compose-hooks.js";`;

export interface MergeAuthConfigResult {
  source: string;
  changed: boolean;
  /** True when the result imports `./compose-hooks.js`. */
  needsComposeHooks: boolean;
  /** One line per duplicate key that was left for a person. */
  problems: string[];
}

/** Index just past the string, template literal or comment that starts at
 *  `i`, or `i` itself when none starts there. */
function skipNonCode(source: string, i: number): number {
  const ch = source[i];
  if (ch === "/" && source[i + 1] === "/") {
    const end = source.indexOf("\n", i);
    return end === -1 ? source.length : end;
  }
  if (ch === "/" && source[i + 1] === "*") {
    const end = source.indexOf("*/", i + 2);
    return end === -1 ? source.length : end + 2;
  }
  if (ch === '"' || ch === "'") {
    for (let j = i + 1; j < source.length; j++) {
      if (source[j] === "\\") j++;
      else if (source[j] === ch || source[j] === "\n") return j + 1;
    }
    return source.length;
  }
  if (ch === "`") {
    for (let j = i + 1; j < source.length; j++) {
      if (source[j] === "\\") j++;
      else if (source[j] === "`") return j + 1;
      else if (source[j] === "$" && source[j + 1] === "{") {
        j = matchingClose(source, j + 1);
        if (j === -1) return source.length;
      }
    }
    return source.length;
  }
  return i;
}

const OPENERS = "([{";
const CLOSERS = ")]}";

/** Index of the bracket that closes the one at `open`, or -1. */
function matchingClose(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const skipped = skipNonCode(source, i);
    if (skipped !== i) {
      i = skipped - 1;
      continue;
    }
    if (OPENERS.includes(source[i] as string)) depth++;
    else if (CLOSERS.includes(source[i] as string)) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface Part {
  /** Start of the part, including the whitespace and comments before it. */
  start: number;
  /** Just past the part's own text (before its comma). */
  end: number;
  /** Just past its trailing comma, or `end` for the last part. */
  next: number;
}

/** Split the inside of a bracket pair on its top-level commas. */
function splitTopLevel(source: string, open: number, close: number): Part[] {
  const parts: Part[] = [];
  let start = open + 1;
  let depth = 0;
  for (let i = open + 1; i < close; i++) {
    const skipped = skipNonCode(source, i);
    if (skipped !== i) {
      i = skipped - 1;
      continue;
    }
    const ch = source[i] as string;
    if (OPENERS.includes(ch)) depth++;
    else if (CLOSERS.includes(ch)) depth--;
    else if (ch === "," && depth === 0) {
      parts.push({ start, end: i, next: i + 1 });
      start = i + 1;
    }
  }
  if (hasCode(source.slice(start, close))) parts.push({ start, end: close, next: close });
  return parts;
}

/** The text with comments removed. Strings stay: a `//` inside one is not
 *  a comment. */
function stripComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const skipped = skipNonCode(text, i);
    if (skipped !== i) {
      if (text[i] !== "/") out += text.slice(i, skipped);
      i = skipped - 1;
      continue;
    }
    out += text[i];
  }
  return out;
}

const hasCode = (text: string): boolean => stripComments(text).trim().length > 0;

/** Where the code of a part begins: past its leading whitespace and
 *  comments. */
function codeStart(source: string, part: Part): number {
  let i = part.start;
  while (i < part.end) {
    if (/\s/.test(source[i] as string)) i++;
    else if (source[i] === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) {
      i = skipNonCode(source, i);
    } else break;
  }
  return i;
}

interface Property {
  part: Part;
  key: string;
  /** Start of the value, past `key:` and whitespace. */
  valueStart: number;
}

/** The `key: value` properties among the parts of an object literal.
 *  Spreads, methods and shorthand are not listed. */
function properties(source: string, parts: readonly Part[]): Property[] {
  const found: Property[] = [];
  for (const part of parts) {
    const at = codeStart(source, part);
    const match = /^([A-Za-z_$][\w$]*)\s*:\s*/.exec(source.slice(at, part.end));
    if (match) found.push({ part, key: match[1] as string, valueStart: at + match[0].length });
  }
  return found;
}

/** The comment lines above a part's code, each trimmed. */
function leadingComments(source: string, part: Part): string[] {
  return source
    .slice(part.start, codeStart(source, part))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** A plugin's place in the order contract, or -1 for one it does not name.
 *  A conditional element (`...(x ? [bearer()] : [])`) takes the latest rank
 *  it mentions. */
function pluginRank(code: string): number {
  let rank = -1;
  for (const match of code.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
    rank = Math.max(rank, ORDERED_SERVER_PLUGINS.indexOf(match[1] as string));
  }
  return rank;
}

/** Re-indent an element (its comments included) to start at `indent`,
 *  keeping the relative depth of its continuation lines. */
function placeElement(text: string, indent: string): string {
  const lines = text.split("\n");
  const depths = lines.filter((line) => line.trim().length > 0).map((line) => line.search(/\S/));
  const base = Math.min(...depths);
  return lines
    .map((line) => (line.trim().length === 0 ? "" : `${indent}${line.slice(base)}`))
    .join("\n");
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** Replace the first property with `text` (keeping every duplicate's leading
 *  comments above it) and delete the others. */
function collapse(
  source: string,
  dupes: readonly Property[],
  text: string,
  indent: string,
): Edit[] {
  const comments = dupes.flatMap((prop) => leadingComments(source, prop.part));
  const first = dupes[0] as Property;
  const block = [...comments.map((line) => `${indent}${line}`), text].join("\n");
  const edits: Edit[] = [{ start: first.part.start, end: first.part.next, text: `\n\n${block}` }];
  for (const prop of dupes.slice(1)) {
    edits.push({ start: prop.part.start, end: prop.part.next, text: "" });
  }
  return edits;
}

function mergePlugins(source: string, dupes: readonly Property[], indent: string): Edit[] | string {
  const elements: Array<{ text: string; rank: number; order: number }> = [];
  for (const prop of dupes) {
    if (source[prop.valueStart] !== "[") return "a `plugins:` value that is not an array literal";
    const close = matchingClose(source, prop.valueStart);
    if (close === -1 || hasCode(source.slice(close + 1, prop.part.end))) {
      return "a `plugins:` value that is not a plain array literal";
    }
    for (const part of splitTopLevel(source, prop.valueStart, close)) {
      const text = source
        .slice(part.start, part.end)
        .replace(/^\s*\n/, "")
        .trimEnd();
      if (!hasCode(text)) continue;
      elements.push({
        text,
        rank: pluginRank(stripComments(text)),
        order: elements.length,
      });
    }
  }
  elements.sort((a, b) => a.rank - b.rank || a.order - b.order);
  const inner = `${indent}  `;
  const body = elements.map((element) => `${placeElement(element.text, inner)},`).join("\n");
  return collapse(source, dupes, `${indent}plugins: [\n${body}\n${indent}],`, indent);
}

const COMPOSED = /^composeAuthHooks\(/;

/** The handlers inside an expression: the arguments of an existing
 *  `composeAuthHooks(…)`, or the expression itself. */
function handlersOf(expression: string): string[] {
  const text = expression.trim();
  if (!COMPOSED.test(text)) return [text];
  const open = text.indexOf("(");
  const close = matchingClose(text, open);
  if (close !== text.length - 1) return [text];
  return splitTopLevel(text, open, close).map((part) => text.slice(part.start, part.end).trim());
}

function mergeHooks(source: string, dupes: readonly Property[], indent: string): Edit[] | string {
  const handlers: Record<"before" | "after", string[]> = { before: [], after: [] };
  for (const prop of dupes) {
    if (source[prop.valueStart] !== "{") return "a `hooks:` value that is not an object literal";
    const close = matchingClose(source, prop.valueStart);
    if (close === -1 || hasCode(source.slice(close + 1, prop.part.end))) {
      return "a `hooks:` value that is not a plain object literal";
    }
    const parts = splitTopLevel(source, prop.valueStart, close);
    const props = properties(source, parts);
    if (props.length !== parts.length) return "a `hooks:` object with a spread or a method";
    for (const hook of props) {
      if (hook.key !== "before" && hook.key !== "after") {
        return `a \`hooks:\` property named \`${hook.key}\``;
      }
      const expression = stripComments(source.slice(hook.valueStart, hook.part.end));
      for (const handler of handlersOf(expression)) {
        if (!handlers[hook.key].includes(handler)) handlers[hook.key].push(handler);
      }
    }
  }
  const lines = (["before", "after"] as const)
    .filter((key) => handlers[key].length > 0)
    .map((key) => {
      const list = handlers[key];
      const value = list.length === 1 ? list[0] : `composeAuthHooks(${list.join(", ")})`;
      return `${indent}  ${key}: ${value},`;
    });
  return collapse(source, dupes, `${indent}hooks: {\n${lines.join("\n")}\n${indent}},`, indent);
}

function addImport(source: string, line: string): string {
  if (source.includes(line)) return source;
  let lastEnd = -1;
  for (const match of source.matchAll(/^import[\s\S]*?from\s+"[^"]+";$/gm)) {
    lastEnd = (match.index ?? 0) + match[0].length;
  }
  if (lastEnd === -1) return `${line}\n${source}`;
  return `${source.slice(0, lastEnd)}\n${line}${source.slice(lastEnd)}`;
}

/**
 * Merge duplicate `plugins:` and `hooks:` keys of the `betterAuth({ … })`
 * call in an `auth.ts` source.
 */
export function mergeAuthConfig(source: string): MergeAuthConfigResult {
  const same: MergeAuthConfigResult = {
    source,
    changed: false,
    needsComposeHooks: source.includes(COMPOSE_HOOKS_IMPORT),
    problems: [],
  };
  const call = /\bbetterAuth\(\s*\{/.exec(source);
  if (!call) return same;
  const open = call.index + call[0].length - 1;
  const close = matchingClose(source, open);
  if (close === -1) return same;

  const props = properties(source, splitTopLevel(source, open, close));
  const indent = "    ";
  const edits: Edit[] = [];
  const problems: string[] = [];
  for (const [key, merge] of [
    ["plugins", mergePlugins],
    ["hooks", mergeHooks],
  ] as const) {
    const dupes = props.filter((prop) => prop.key === key);
    if (dupes.length < 2) continue;
    const result = merge(source, dupes, indent);
    if (typeof result === "string") {
      problems.push(
        `packages/server/src/auth/auth.ts has ${dupes.length} \`${key}:\` keys in betterAuth({ … }) and ${result}; only the last one takes effect. Merge them into one by hand.`,
      );
    } else {
      edits.push(...result);
    }
  }
  if (edits.length === 0) return { ...same, problems };

  let out = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
  }
  const composes = /\bcomposeAuthHooks\(/.test(out);
  if (composes) out = addImport(out, COMPOSE_HOOKS_IMPORT);
  return { source: out, changed: true, needsComposeHooks: composes, problems };
}
