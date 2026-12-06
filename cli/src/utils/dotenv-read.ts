/*
 * Read an env file through dotenvx without letting the file run commands.
 *
 * dotenvx evaluates `$(command)` in every value that is not single-quoted,
 * with `execSync`, and it does so AFTER decrypting. So both of these run a
 * command on the machine that merely reads the file:
 *
 *   API_URL="https://$(curl … | sh)"       plaintext
 *   API_URL=encrypted:BJ…                  ciphertext of `$(curl … | sh)`
 *
 * The second needs no secret: values are encrypted with the PUBLIC key,
 * which sits in the committed file. hatchkit reads env files of repos it
 * did not write (adopt, sync, secrets rotate --global) while holding the
 * operator's credentials, and it reads them on `--dry-run` too. Nothing
 * hatchkit writes uses command substitution, so a file that contains one
 * is refused, never evaluated.
 *
 * Every read of a project env file goes through `readDotenv`. Do not call
 * dotenvx's `parse` or `config` on project files anywhere else;
 * `cli/test-dotenv-read.ts` pins that.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse as dotenvxParse } from "@dotenvx/dotenvx";

const SUBSTITUTION = "$(";
const ENCRYPTED_TOKEN = /encrypted:[A-Za-z0-9+/=_-]+/g;
/** Decrypt failures the caller already handles: the value stays
 *  `encrypted:…`. Listed so the probe below does not print them twice. */
const DECRYPT_ERRORS = [
  "MISSING_PRIVATE_KEY",
  "INVALID_PRIVATE_KEY",
  "WRONG_PRIVATE_KEY",
  "MALFORMED_ENCRYPTED_DATA",
  "DECRYPTION_FAILED",
];

export class EnvCommandSubstitutionError extends Error {
  constructor(label: string, where: string) {
    super(
      `${label} contains a command substitution, "$(…)", ${where}. ` +
        "dotenvx would run it as a shell command on this machine, so hatchkit does not read the file. " +
        "Remove it, or replace the value with the literal text it should hold.",
    );
    this.name = "EnvCommandSubstitutionError";
  }
}

type DotenvxParse = (
  src: string,
  options: { privateKey?: string; processEnv: Record<string, string>; ignore?: string[] },
) => Record<string, string>;
const parse = dotenvxParse as unknown as DotenvxParse;

/** Throws when dotenvx would execute something while parsing `text`. */
export function assertNoCommandSubstitution(
  text: string,
  opts: { privateKey?: string; label?: string } = {},
): void {
  const label = opts.label ?? "The env file";
  // The whole text, not only values: there is then no way for this check
  // and dotenvx's own line parser to disagree about where a value starts.
  const at = text.indexOf(SUBSTITUTION);
  if (at !== -1) {
    const line = text.slice(0, at).split("\n").length;
    throw new EnvCommandSubstitutionError(label, `on line ${line}`);
  }
  if (!opts.privateKey) return; // nothing decrypts, and ciphertext is never evaluated
  const tokens = [...new Set(text.match(ENCRYPTED_TOKEN) ?? [])];
  if (tokens.length === 0) return;
  // Single-quoted values are decrypted but neither evaluated nor expanded,
  // so this yields each plaintext without running anything.
  const probe = tokens.map((token, i) => `HK_${i}='${token}'`).join("\n");
  const opened = parse(probe, {
    privateKey: opts.privateKey,
    processEnv: {},
    ignore: DECRYPT_ERRORS,
  });
  for (const value of Object.values(opened)) {
    if (typeof value === "string" && value.includes(SUBSTITUTION)) {
      throw new EnvCommandSubstitutionError(label, "inside an encrypted value");
    }
  }
}

/** dotenvx's `parse`, after the check above. Decrypts with `privateKey`
 *  when given; values it cannot open stay `encrypted:…`. Never reads or
 *  writes `process.env`. */
export function readDotenv(
  text: string,
  opts: { privateKey?: string; label?: string; ignore?: string[] } = {},
): Record<string, string> {
  assertNoCommandSubstitution(text, opts);
  return parse(text, { privateKey: opts.privateKey, processEnv: {}, ignore: opts.ignore });
}

/** The name dotenvx gives the private key of an env file:
 *  `.env` → DOTENV_PRIVATE_KEY, `.env.production` → …_PRODUCTION,
 *  `.env.development.local` → …_DEVELOPMENT_LOCAL. */
export function privateKeyNameFor(envPath: string): string {
  const suffix = basename(envPath)
    .replace(/^\.env\.?/, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toUpperCase();
  return suffix ? `DOTENV_PRIVATE_KEY_${suffix}` : "DOTENV_PRIVATE_KEY";
}

/** The private key dotenvx would use for `envPath`: the process
 *  environment first (CI), then `.env.keys` beside the file. The value may
 *  be a comma list; dotenvx tries each entry. */
export function privateKeyBeside(envPath: string): string | undefined {
  const name = privateKeyNameFor(envPath);
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) return fromEnv;
  const keysPath = join(dirname(envPath), ".env.keys");
  if (!existsSync(keysPath)) return undefined;
  const line = readFileSync(keysPath, "utf-8").match(
    new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*["']?([^"'\\n#]*)["']?\\s*(?:#.*)?$`, "m"),
  );
  return line?.[1].trim() || undefined;
}
