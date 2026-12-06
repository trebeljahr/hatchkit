/**
 * utils/dotenv-read.ts: an env file must never run a command.
 *
 * dotenvx executes `$(…)` in values, also after decrypting them. A marker
 * file proves nothing ran: each hostile value would create it.
 *
 * Run: `pnpm test` (via the script in cli/package.json).
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveEnvFile } from "./src/deploy/env-resolve.js";
import {
  EnvCommandSubstitutionError,
  privateKeyBeside,
  privateKeyNameFor,
  readDotenv,
} from "./src/utils/dotenv-read.js";
import { dotenvxSet } from "./src/utils/dotenvx-safe.js";

const failures: string[] = [];
async function expect(label: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✓ ${label}`);
  } catch (err) {
    failures.push(`${label}: ${(err as Error).message}`);
    console.log(`  ✗ ${label}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "hatchkit-dotenv-read-"));
const marker = join(dir, "ran");
const hostile = `$(touch ${marker})`;

console.log("readDotenv:");

await expect("refuses a plaintext command substitution, in any quoting", () => {
  for (const line of [`A=${hostile}`, `A="x-${hostile}"`, `A=\`${hostile}\``, `# ${hostile}`]) {
    assert.throws(() => readDotenv(`OK=1\n${line}\n`), EnvCommandSubstitutionError, line);
  }
  assert.equal(existsSync(marker), false);
});

await expect("names the file and the line", () => {
  assert.throws(
    () => readDotenv(`OK=1\nA=${hostile}\n`, { label: ".env.production" }),
    /\.env\.production contains a command substitution.*on line 2/,
  );
});

await expect("reads ordinary values, with expansion, and touches no process.env", () => {
  const before = { ...process.env };
  const env = readDotenv(`HOST=example.com\nURL="https://\${HOST}/x"\nP='a$b'\n`);
  assert.deepEqual(env, { HOST: "example.com", URL: "https://example.com/x", P: "a$b" });
  assert.deepEqual({ ...process.env }, before);
});

// An encrypted value whose plaintext is a command: made with the public
// key alone, the way an outsider with the committed file would make it.
const envPath = join(dir, ".env.production");
writeFileSync(envPath, "SAFE=1\n");
dotenvxSet("SAFE", "plain-secret", { path: envPath, encrypt: true });
dotenvxSet("EVIL", hostile, { path: envPath, encrypt: true });
const encryptedText = readFileSync(envPath, "utf-8");
const privateKey = privateKeyBeside(envPath);

await expect("the fixture is really encrypted and has a key beside it", () => {
  assert.match(encryptedText, /^EVIL="?encrypted:/m);
  assert.equal(encryptedText.includes("$("), false);
  assert.ok(privateKey && privateKey.length > 20);
});

await expect("refuses a command substitution hidden in an encrypted value", () => {
  assert.throws(() => readDotenv(encryptedText, { privateKey }), /inside an encrypted value/);
  assert.equal(existsSync(marker), false);
});

await expect("without the key the ciphertext stays ciphertext and nothing runs", () => {
  const env = readDotenv(encryptedText, { ignore: ["MISSING_PRIVATE_KEY"] });
  assert.match(env.EVIL, /^encrypted:/);
  assert.equal(existsSync(marker), false);
});

await expect("resolveEnvFile refuses the file instead of falling back", async () => {
  await assert.rejects(() => resolveEnvFile(envPath, dir), EnvCommandSubstitutionError);
  assert.equal(existsSync(marker), false);
});

await expect("resolveEnvFile still decrypts an honest file with the key beside it", async () => {
  const honest = join(dir, "honest");
  const path = join(mkdtempSync(`${honest}-`), ".env.production");
  writeFileSync(path, "PLAIN=1\n");
  dotenvxSet("TOKEN", "s3cret", { path, encrypt: true });
  const resolved = await resolveEnvFile(path, dir);
  assert.equal(resolved.values.TOKEN, "s3cret");
  assert.equal(resolved.values.PLAIN, "1");
  assert.deepEqual(resolved.undecrypted, []);
});

console.log("privateKeyNameFor:");

await expect("follows dotenvx's naming", () => {
  assert.equal(privateKeyNameFor("/x/.env"), "DOTENV_PRIVATE_KEY");
  assert.equal(privateKeyNameFor("/x/.env.production"), "DOTENV_PRIVATE_KEY_PRODUCTION");
  assert.equal(
    privateKeyNameFor("/x/.env.development.local"),
    "DOTENV_PRIVATE_KEY_DEVELOPMENT_LOCAL",
  );
});

console.log("call sites:");

await expect("no other module hands a project file to dotenvx's parse, config or get", () => {
  const offenders: string[] = [];
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "templates") walk(path);
        continue;
      }
      if (!entry.name.endsWith(".ts") || path.endsWith(join("utils", "dotenv-read.ts"))) continue;
      const text = readFileSync(path, "utf-8");
      for (const m of text.matchAll(
        /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*"@dotenvx\/dotenvx"/g,
      )) {
        if (/\b(parse|config|get)\b/.test(m[1])) offenders.push(path);
      }
      if (/import\(\s*"@dotenvx\/dotenvx"\s*\)/.test(text)) offenders.push(path);
    }
  };
  walk(new URL("./src", import.meta.url).pathname);
  assert.deepEqual(offenders, []);
});

rmSync(dir, { recursive: true, force: true });
if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s):\n${failures.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nAll dotenv-read tests passed.");
