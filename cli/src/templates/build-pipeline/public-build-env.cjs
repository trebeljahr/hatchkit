// Writes the build's environment: the values of an encrypted env file that
// are no secret, and nothing else.
//
//   node public-build-env.cjs <env-file> <out-file> -- <dotenvx command…>
//
// The image build runs this in its own RUN step, the only one that has the
// dotenvx private key mounted. The next step sources <out-file> and runs
// the build with no key in reach. A build executes every build-time
// dependency of the project; under `dotenvx run` each of them could read
// every production secret. This way they see only what is public anyway.
//
// Selected:
//   - every value the file stores in plaintext (it is committed in the
//     clear, so it is configuration, not a secret);
//   - encrypted values whose name has one of the PUBLIC_PREFIXES below;
//   - the names in BUILD_ENV_KEYS (space or comma separated), for a build
//     that really needs a server-side secret, e.g. a database URL for pages
//     rendered at build time. Values named there are written to a layer of
//     the build stage.
//
// Fails when the file cannot be decrypted, and when a selected value is
// still ciphertext: a bundle with "encrypted:…" baked in builds green and
// breaks in the browser.
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");

const PUBLIC_PREFIXES = [
  "NEXT_PUBLIC_",
  "VITE_",
  "PUBLIC_",
  "NUXT_PUBLIC_",
  "REACT_APP_",
  "GATSBY_",
  "EXPO_PUBLIC_",
];

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const split = args.indexOf("--");
const [envFile, outFile] = args;
const dotenvx = split === -1 ? [] : args.slice(split + 1);
if (split !== 2 || !envFile || !outFile || dotenvx.length === 0) {
  fail("usage: public-build-env.cjs <env-file> <out-file> -- <dotenvx command…>");
}

// Which names the file holds as ciphertext. `dotenvx get` returns every value
// decrypted, so this is read from the file itself.
const encrypted = new Set();
let raw;
try {
  raw = readFileSync(envFile, "utf8");
} catch {
  fail(`${envFile} does not exist in the build context.`);
}
for (const line of raw.split("\n")) {
  const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*["'`]?encrypted:/.exec(line);
  if (match) encrypted.add(match[1]);
}

let all;
try {
  const json = execFileSync(dotenvx[0], [...dotenvx.slice(1), "get", "-f", envFile, "--strict"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 16 * 1024 * 1024,
  });
  // The last line that is a JSON object: a package runner in front of
  // dotenvx (`pnpm dlx`) may print its own progress first.
  const line = json
    .split("\n")
    .reverse()
    .find((candidate) => candidate.trim().startsWith("{"));
  all = JSON.parse(line ?? "");
} catch (error) {
  fail(
    `could not decrypt ${envFile} (${error instanceof Error ? error.message.split("\n")[0] : error}). ` +
      "Is the dotenvx_private_key build secret the key this file was encrypted with?",
  );
}

const extra = (process.env.BUILD_ENV_KEYS || "").split(/[\s,]+/).filter(Boolean);
const wanted = (name) =>
  !encrypted.has(name) ||
  extra.includes(name) ||
  PUBLIC_PREFIXES.some((prefix) => name.startsWith(prefix));

const lines = [];
const names = [];
let withheld = 0;
for (const [name, value] of Object.entries(all)) {
  if (name.startsWith("DOTENV_PUBLIC_KEY") || name.startsWith("DOTENV_PRIVATE_KEY")) continue;
  if (!wanted(name)) {
    withheld += 1;
    continue;
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`${name} is not a variable name a shell can export.`);
  if (typeof value !== "string") fail(`${name} has no string value.`);
  if (value.startsWith("encrypted:")) fail(`${name} is still encrypted after decryption.`);
  // Single-quoted for `.`: nothing inside is expanded.
  lines.push(`export ${name}='${value.replace(/'/g, "'\\''")}'`);
  names.push(name);
}
for (const name of extra) {
  if (!names.includes(name)) fail(`BUILD_ENV_KEYS names ${name}, which ${envFile} does not set.`);
}

writeFileSync(outFile, `${lines.join("\n")}\n`, { mode: 0o600 });
// Names only, never values.
console.log(
  `build environment: ${names.length ? names.join(", ") : "(no values)"}; ` +
    `${withheld} secret(s) withheld from the build`,
);
