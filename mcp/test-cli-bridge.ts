import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  childEnv,
  parseHatchkitResult,
  parseJsonOutput,
  resolveHatchkitBinary,
  runHatchkit,
  scrubCliDiagnostic,
  withoutKeyMaterial,
} from "./src/cli-bridge.js";

test("parses JSON after migration notices", () => {
  assert.deepEqual(parseJsonOutput('Seeded email intent: { old: true }\n{\n  "ok": true\n}\n'), {
    ok: true,
  });
});

test("returns child exit status and output", async () => {
  const result = await runHatchkit(
    ["-e", "process.stdout.write('{\"ok\":true}');process.exit(7)"],
    {
      bin: process.execPath,
    },
  );
  assert.equal(result.code, 7);
  assert.deepEqual(parseJsonOutput(result.stdout), { ok: true });
});

test("stops a hung child", async () => {
  await assert.rejects(
    runHatchkit(["-e", "setInterval(() => {}, 1000)"], {
      bin: process.execPath,
      timeoutMs: 400,
    }),
    /timed out/,
  );
});

test("bounds child output", async () => {
  await assert.rejects(
    runHatchkit(["-e", "process.stdout.write('x'.repeat(4096))"], {
      bin: process.execPath,
      maxOutputBytes: 128,
    }),
    /output exceeded/,
  );
});

test("returns structured failure JSON even when the CLI exits nonzero", () => {
  const payload = { project: "demo", found: false, error: "No stored key" };
  assert.deepEqual(
    parseHatchkitResult({
      stdout: JSON.stringify(payload),
      stderr: "notice",
      code: 1,
    }),
    payload,
  );
});

test("a key check result never carries key material", () => {
  // What an older CLI's `keys show --json` printed. The bridge no longer
  // runs that command; if a binary answers with a key anyway, it is cut.
  const leaked = {
    project: "demo",
    found: true,
    key: "a".repeat(64),
    envKeys: { path: "/p/.env.keys", note: `current ${"b".repeat(64)}` },
  };
  const safe = JSON.stringify(withoutKeyMaterial(leaked));
  assert.equal(safe.includes("a".repeat(64)), false);
  assert.equal(safe.includes("b".repeat(64)), false);
  assert.match(safe, /"found":true/);
  assert.match(safe, /\.env\.keys/);
});

test("the server source runs `keys check`, never `keys show`", () => {
  const source = readFileSync(new URL("./src/index.ts", import.meta.url), "utf8");
  assert.match(source, /\["keys", "check", project, "--json"\]/);
  assert.equal(/\["keys", "show"/.test(source), false);
  assert.equal(/name: "hatchkit_keys_show"/.test(source), false, "not listed as a tool");
});

test("stored credentials are denied to CLI children unless the operator allowed them", () => {
  assert.equal(childEnv({}).HATCHKIT_KEYCHAIN_ACCESS, "deny");
  assert.equal(childEnv({ HATCHKIT_KEYCHAIN_ACCESS: "deny" }).HATCHKIT_KEYCHAIN_ACCESS, "deny");
  assert.equal(childEnv({ HATCHKIT_KEYCHAIN_ACCESS: "yes" }).HATCHKIT_KEYCHAIN_ACCESS, "deny");
  assert.equal(childEnv({ HATCHKIT_KEYCHAIN_ACCESS: "allow" }).HATCHKIT_KEYCHAIN_ACCESS, "allow");
  assert.equal(childEnv({ HATCHKIT_SECRET_STORE: "file" }).HATCHKIT_KEYCHAIN_ACCESS, "deny");
});

test("the CLI beside the package wins over PATH; relative PATH entries are skipped", () => {
  const root = mkdtempSync(join(tmpdir(), "hatchkit-mcp-bin-"));
  try {
    // <root>/pkg/node_modules/@hatchkit/mcp/dist and .../node_modules/hatchkit/dist
    const modules = join(root, "pkg", "node_modules");
    const moduleDir = join(modules, "@hatchkit", "mcp", "dist");
    const cliEntry = join(modules, "hatchkit", "dist", "index.js");
    mkdirSync(moduleDir, { recursive: true });
    mkdirSync(join(modules, "hatchkit", "dist"), { recursive: true });
    const planted = join(root, "planted");
    mkdirSync(planted);
    writeFileSync(join(planted, "hatchkit"), "#!/bin/sh\n", { mode: 0o755 });

    // Nothing beside the package yet: PATH, absolute folders only.
    const viaPath = resolveHatchkitBinary({ moduleDir, env: { PATH: planted } });
    assert.deepEqual(viaPath, { command: join(planted, "hatchkit"), prefix: [], source: "PATH" });
    for (const PATH of ["", ".", "node_modules/.bin", `.${delimiter}relative/bin`]) {
      assert.equal(resolveHatchkitBinary({ moduleDir, env: { PATH } }), null, PATH);
    }

    writeFileSync(cliEntry, "");
    const beside = resolveHatchkitBinary({ moduleDir, env: { PATH: planted } });
    assert.equal(beside?.source, "package");
    assert.equal(beside?.command, process.execPath);
    assert.equal(realpathSync(beside?.prefix[0] ?? ""), realpathSync(cliEntry));

    // The operator's explicit choice still comes first.
    assert.deepEqual(
      resolveHatchkitBinary({ moduleDir, env: { PATH: planted, HATCHKIT_BIN: "/opt/hk" } }),
      { command: "/opt/hk", prefix: [], source: "HATCHKIT_BIN" },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preserves the actionable stderr diagnosis when the CLI produces no JSON", async () => {
  const result = await runHatchkit(
    [
      "-e",
      'console.error("OS keychain access is disabled. Run in an interactive terminal."); process.exit(1)',
    ],
    {
      bin: process.execPath,
    },
  );
  assert.throws(
    () => parseHatchkitResult(result),
    /status 1.*\nOS keychain access is disabled\. Run in an interactive terminal\./,
  );
});

test("scrubs secret values before returning bounded CLI diagnostics", () => {
  const secret = "opaque-environment-credential";
  const diagnostic = scrubCliDiagnostic(
    [
      `provider rejected ${secret}`,
      'API_TOKEN="quoted value with spaces"',
      "Authorization: Bearer bearer-credential",
      "https://user:password@example.test/path?token=query-secret",
      "-----BEGIN PRIVATE KEY-----\nprivate material\n-----END PRIVATE KEY-----",
      "DOTENV_PRIVATE_KEY_PRODUCTION=" + "b".repeat(64),
      "HATCHKIT_KEYCHAIN_ACCESS=allow",
    ].join("\n"),
    { EXAMPLE_TOKEN: secret },
  );
  for (const value of [
    secret,
    "quoted value",
    "bearer-credential",
    "user:password",
    "query-secret",
    "private material",
    "b".repeat(64),
  ]) {
    assert.equal(diagnostic.includes(value), false, value);
  }
  assert.match(diagnostic, /HATCHKIT_KEYCHAIN_ACCESS=allow/);
  assert.match(scrubCliDiagnostic("x".repeat(8_000), {}), /\[diagnostic truncated\]$/);
  assert.ok(scrubCliDiagnostic("x".repeat(8_000), {}).length < 4_100);
});

test("invalid stdout is scrubbed too, including when parsing it directly", () => {
  const stdout = "PRIVATE_KEY=do-not-echo-this";
  assert.throws(
    () => parseHatchkitResult({ stdout, stderr: "", code: 1 }),
    (error: Error) => {
      assert.equal(error.message.includes("do-not-echo-this"), false);
      assert.match(error.message, /\[redacted\]/);
      return true;
    },
  );
  assert.throws(() => parseJsonOutput(stdout), /^Error: hatchkit produced no JSON$/);
});
