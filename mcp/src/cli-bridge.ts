import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** How the bridge starts the CLI: a program and the arguments before
 *  the CLI's own. */
export interface HatchkitBinary {
  command: string;
  prefix: string[];
  source: "HATCHKIT_BIN" | "package" | "PATH";
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return isFile(path);
  } catch {
    return false;
  }
}

/** Find the CLI without trusting whatever `hatchkit` is first on PATH.
 *
 *  A host starts this server with its own PATH, often one that includes
 *  the workspace's `node_modules/.bin` or other folders a repository
 *  can write. So the order is: `HATCHKIT_BIN` (the operator's explicit
 *  choice), then the CLI installed beside this package, and PATH only
 *  last. A PATH lookup skips relative entries (`.`, an empty entry,
 *  `node_modules/.bin`), because those depend on the directory the host
 *  happened to start in, and is resolved to an absolute path once. */
export function resolveHatchkitBinary(
  options: {
    env?: Record<string, string | undefined>;
    /** Directory of this module (`dist/` or `src/`). */
    moduleDir?: string;
    platform?: NodeJS.Platform;
  } = {},
): HatchkitBinary | null {
  const env = options.env ?? process.env;
  const explicit = env.HATCHKIT_BIN?.trim();
  if (explicit) {
    // `cli/dist/index.js` from a source checkout: run it with this Node.
    return /\.[cm]?js$/.test(explicit)
      ? { command: process.execPath, prefix: [explicit], source: "HATCHKIT_BIN" }
      : { command: explicit, prefix: [], source: "HATCHKIT_BIN" };
  }

  const moduleDir = options.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const packageRoot = dirname(moduleDir);
  const scopeDir = dirname(packageRoot);
  const installed =
    basename(scopeDir) === "@hatchkit" && basename(dirname(scopeDir)) === "node_modules";
  const beside = [
    // node_modules/@hatchkit/mcp → node_modules/hatchkit
    ...(installed ? [join(scopeDir, "..", "hatchkit", "dist", "index.js")] : []),
    // a dependency of this package, should it ever declare one
    join(packageRoot, "node_modules", "hatchkit", "dist", "index.js"),
    // the repository checkout: mcp/ next to cli/
    join(packageRoot, "..", "cli", "dist", "index.js"),
  ];
  for (const entry of beside) {
    if (isFile(entry)) return { command: process.execPath, prefix: [entry], source: "package" };
  }

  const names =
    (options.platform ?? process.platform) === "win32"
      ? ["hatchkit.cmd", "hatchkit.exe"]
      : ["hatchkit"];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return { command: candidate, prefix: [], source: "PATH" };
    }
  }
  return null;
}

/** The environment a CLI child gets. Stored credentials are off unless
 *  the operator set `HATCHKIT_KEYCHAIN_ACCESS=allow` for this server.
 *  Said explicitly because "no terminal" only guards the OS keychain;
 *  the opt-in secret file needs the explicit value. */
export function childEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return {
    ...env,
    HATCHKIT_KEYCHAIN_ACCESS: env.HATCHKIT_KEYCHAIN_ACCESS === "allow" ? "allow" : "deny",
  };
}

export function runHatchkit(
  args: string[],
  options: {
    bin?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    cwd?: string;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<RunResult> {
  const resolved: HatchkitBinary | null = options.bin
    ? { command: options.bin, prefix: [], source: "HATCHKIT_BIN" }
    : resolveHatchkitBinary({ env: options.env });
  if (!resolved) {
    return Promise.reject(
      new Error(
        "Could not find the hatchkit CLI beside this package or in an absolute PATH folder. " +
          "Install hatchkit or set HATCHKIT_BIN to its absolute path.",
      ),
    );
  }
  const bin = resolved.command;
  args = [...resolved.prefix, ...args];
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      env: childEnv(options.env),
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const deadline = setTimeout(
      () => fail(new Error(`hatchkit timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    deadline.unref();

    function fail(error: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1_000);
      killTimer.unref();
      reject(error);
    }

    function append(chunk: Buffer, stream: "stdout" | "stderr"): void {
      bytes += chunk.byteLength;
      if (bytes > maxOutputBytes) {
        fail(new Error(`hatchkit output exceeded ${maxOutputBytes} bytes`));
        return;
      }
      if (stream === "stdout") stdout += chunk.toString();
      else stderr += chunk.toString();
    }

    child.stdout.on("data", (chunk: Buffer) => append(chunk, "stdout"));
    child.stderr.on("data", (chunk: Buffer) => append(chunk, "stderr"));
    child.on("error", (error) => {
      const message =
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `Could not start \`${bin}\`. Install hatchkit or set HATCHKIT_BIN to its absolute path.`
          : error.message;
      fail(new Error(message));
    });
    child.on("close", (code) => {
      clearTimeout(deadline);
      if (killTimer) clearTimeout(killTimer);
      if (settled) return;
      settled = true;
      resolve({ stdout, stderr, code: code ?? 1 });
    });
  });
}

/** Read the final JSON payload even when older CLI versions print notices. */
export function parseJsonOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  for (const match of trimmed.matchAll(/(?:^|\n)(?=[ \t]*[\[{])/g)) {
    const candidate = trimmed
      .slice(match.index + (trimmed[match.index] === "\n" ? 1 : 0))
      .trimStart();
    try {
      return JSON.parse(candidate);
    } catch {
      // A preceding notice may contain braces; try the next line.
    }
  }
  throw new Error("hatchkit produced no JSON");
}

/** CLI diagnostics may contain provider responses or echoed configuration. */
export function scrubCliDiagnostic(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  let safe = stripVTControlCharacters(text);
  // Replace known secret values before clipping, including values without a
  // recognizable prefix. Never read the keychain to populate this list.
  for (const [name, value] of Object.entries(env)) {
    if (
      value &&
      value.length >= 4 &&
      /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|ACCESS_KEY)/i.test(name)
    ) {
      safe = safe.split(value).join("[redacted]");
    }
  }
  safe = safe
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[redacted private key]",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/_=.:-]+/gi, "$1 [redacted]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(
      /([?&](?:token|key|secret|password|signature|access_token|api_key)=)[^&#\s]*/gi,
      "$1[redacted]",
    )
    .replace(
      /(["']?\b(?:[\w-]*(?:token|secret|password|private[_-]?key|access[_-]?key)[\w-]*|key)["']?[ \t]*(?:[:=][ \t]*|[ \t]+))(?:(?:"[^"\r\n]*")|(?:'[^'\r\n]*')|[^\s,;}]+)/gi,
      "$1[redacted]",
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk_[A-Za-z0-9_-]+|AKIA[A-Z0-9]{16})\b/g,
      "[redacted]",
    )
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted]")
    .replace(/\b[a-f0-9]{64}\b/gi, "[redacted]");
  const limit = 4_000;
  return safe.length > limit ? `${safe.slice(0, limit)}\n[diagnostic truncated]` : safe.trim();
}

/** Nonzero status can carry valid doctor/key-lookup JSON; preserve that payload. */
export function parseHatchkitResult(result: RunResult): unknown {
  try {
    return parseJsonOutput(result.stdout);
  } catch {
    const diagnostic = scrubCliDiagnostic(result.stderr.trim() || result.stdout);
    throw new Error(
      `hatchkit exited with status ${result.code} without a JSON response.` +
        (diagnostic ? `\n${diagnostic}` : " Check the CLI installation and HATCHKIT_BIN."),
    );
  }
}

/** Remove anything that could be key material from a `keys check`
 *  payload. The current CLI sends none; an older or replaced binary
 *  answering this command must not be able to pass one through. */
export function withoutKeyMaterial(value: unknown): unknown {
  if (typeof value === "string") {
    return /\b[a-f0-9]{48,}\b/i.test(value) ? "[redacted]" : value;
  }
  if (Array.isArray(value)) return value.map(withoutKeyMaterial);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value)) {
      if (/^(key|privateKey|private_key|value|secret)$/i.test(name)) continue;
      out[name] = withoutKeyMaterial(item);
    }
    return out;
  }
  return value;
}
