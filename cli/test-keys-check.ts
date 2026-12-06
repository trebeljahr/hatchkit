/** `hatchkit keys check`: where the dotenvx key is and whether it fits,
 *  never the key. This is what the MCP server hands a model, so the
 *  test fails on any output that holds key material. Fixture keychain
 *  and generated keys only. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrivateKey } from "eciesjs";
import { checkProjectKey } from "./src/deploy/keys.js";
import { deleteSecret, SECRET_KEYS, setSecret } from "./src/utils/secrets.js";

assert.ok(process.env.HATCHKIT_TEST_KEYCHAIN_DIR, "requires the isolated runner");

const project = `keys-check-${process.pid}`;
const account = SECRET_KEYS.dotenvxPrivateKey(project);
const pair = () => {
  const sk = new PrivateKey();
  return { secret: sk.toHex(), pub: sk.publicKey.toHex() };
};
const right = pair();
const wrong = pair();
const dir = mkdtempSync(join(tmpdir(), "hatchkit-keys-check-"));
const none = mkdtempSync(join(tmpdir(), "hatchkit-keys-check-none-"));

const leaks = (value: unknown): boolean => {
  const text = JSON.stringify(value);
  return text.includes(right.secret) || text.includes(wrong.secret);
};

try {
  mkdirSync(join(dir, "packages", "server"), { recursive: true });
  writeFileSync(join(dir, ".env.production"), `DOTENV_PUBLIC_KEY_PRODUCTION="${right.pub}"\nA=1\n`);

  // Nothing stored, no .env.keys.
  let result = await checkProjectKey(project, { projectDir: dir });
  assert.equal(result.found, false);
  assert.equal(result.store, "os-keychain");
  assert.match(result.location, new RegExp(account));
  assert.equal(result.envProduction.hasPublicKey, true);
  assert.equal(result.storedKeyMatchesPublicKey, null);
  assert.deepEqual(result.envKeys, {
    path: null,
    present: false,
    entries: 0,
    matchesPublicKey: null,
    matchesStoredKey: null,
  });

  // Stored key fits; .env.keys holds an old key first, the current one last.
  await setSecret(account, right.secret);
  writeFileSync(
    join(dir, ".env.keys"),
    `DOTENV_PRIVATE_KEY_PRODUCTION="${wrong.secret},${right.secret}"\n`,
  );
  result = await checkProjectKey(project, { projectDir: dir });
  assert.equal(result.found, true);
  assert.equal(result.storedKeyMatchesPublicKey, true);
  assert.equal(result.envKeys.entries, 2);
  assert.equal(result.envKeys.matchesPublicKey, true);
  assert.equal(result.envKeys.matchesStoredKey, true);
  assert.equal(leaks(result), false, "the result holds a private key");
  assert.match(result.show, /hatchkit keys show/);

  // Stored key does not fit the project.
  await setSecret(account, wrong.secret);
  result = await checkProjectKey(project, { projectDir: dir });
  assert.equal(result.storedKeyMatchesPublicKey, false);
  assert.equal(result.envKeys.matchesStoredKey, false);
  assert.equal(leaks(result), false);

  // Access denied (the MCP default): found is unknown, the file checks
  // still answer, and the error text names no value.
  process.env.HATCHKIT_KEYCHAIN_ACCESS = "deny";
  result = await checkProjectKey(project, { projectDir: dir });
  assert.equal(result.found, null);
  assert.match(result.storeError ?? "", /access is disabled/);
  assert.equal(result.storedKeyMatchesPublicKey, null);
  assert.equal(result.envKeys.matchesPublicKey, true);
  assert.equal(leaks(result), false);
  process.env.HATCHKIT_KEYCHAIN_ACCESS = "allow";

  // A key passed in the environment is reported as such, not printed.
  const envName = "HATCHKIT_SECRET_DOTENVX_" + project.toUpperCase().replace(/-/g, "_") + "_PRODUCTION_PRIVATE_KEY";
  process.env[envName] = right.secret;
  result = await checkProjectKey(project, { projectDir: none });
  assert.equal(result.store, "environment");
  assert.equal(result.location, envName);
  assert.equal(result.found, true);
  assert.equal(result.envProduction.path, null);
  assert.equal(leaks(result), false);
  Reflect.deleteProperty(process.env, envName);
} finally {
  process.env.HATCHKIT_KEYCHAIN_ACCESS = "allow";
  await deleteSecret(account).catch(() => {});
  rmSync(dir, { recursive: true, force: true });
  rmSync(none, { recursive: true, force: true });
}

console.log("✓ keys check: location, presence and fit, never the key");
