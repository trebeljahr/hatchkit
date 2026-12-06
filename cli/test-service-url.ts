/** The base URL of a service hatchkit sends a token to must be https,
 *  except where plain HTTP cannot be read on the way. Isolated config;
 *  the token in the fixture keychain is a made-up string. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const confDir = mkdtempSync(join(tmpdir(), "hatchkit-service-url-"));
process.env.HATCHKIT_CONF_DIR = confDir;
assert.ok(process.env.HATCHKIT_TEST_KEYCHAIN_DIR, "requires the isolated runner");

const { assertServiceUrl, isPrivateHttpHost, validateServiceUrl } = await import(
  "./src/utils/validate.js"
);

for (const url of [
  "https://coolify.example.com",
  "https://203.0.113.7:8443",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
  "http://[::1]:8000",
  "http://coolify.localhost",
  "http://listmonk.test:9000",
  "http://100.64.0.1:8000",
  "http://100.127.255.254",
  "http://app-vps.tailnet-name.ts.net:8000",
]) {
  assert.equal(validateServiceUrl(url, {}), true, url);
}
for (const url of [
  "http://coolify.example.com",
  "http://203.0.113.7:8000",
  "http://100.63.255.255", // just below the tailnet range
  "http://100.128.0.1", // just above it
  "http://10.0.0.5:8000",
  "http://192.168.1.10",
  "http://coolify", // a bare name may be anything on the LAN
  "http://example.com.ts.net.attacker.example",
  "http://127.0.0.1.attacker.example",
  "http://localhost.attacker.example",
]) {
  assert.match(String(validateServiceUrl(url, {})), /Use https:\/\//, url);
}
assert.equal(validateServiceUrl("not a url", {}), "Invalid URL");
assert.match(String(validateServiceUrl("ftp://coolify.example.com", {})), /https/);
assert.match(String(validateServiceUrl("https://user:pw@coolify.example.com", {})), /user name/);

// The explicit override names hosts; it is not a global switch.
const env = { HATCHKIT_INSECURE_HTTP_HOSTS: "coolify.lan, 10.0.0.5" };
assert.equal(validateServiceUrl("http://coolify.lan:8000", env), true);
assert.equal(validateServiceUrl("http://10.0.0.5", env), true);
assert.match(String(validateServiceUrl("http://other.lan", env)), /Use https/);
assert.match(
  String(validateServiceUrl("http://other.lan", {})),
  /HATCHKIT_INSECURE_HTTP_HOSTS=other\.lan/,
  "the refusal names the override",
);

assert.equal(isPrivateHttpHost("100.64.0.0"), true);
assert.equal(isPrivateHttpHost("100.300.0.1"), false);
assert.equal(isPrivateHttpHost("LOCALHOST"), true);
assert.throws(() => assertServiceUrl("Coolify", "http://coolify.example.com"), /config add coolify/);

// A config written by an older version: the getters refuse to join the
// token to an http:// URL, for each of the four services.
try {
  const config = await import("./src/config.js");
  const { setSecret, deleteSecret, SECRET_KEYS } = await import("./src/utils/secrets.js");
  const store = config.getStore();
  const cases = [
    ["coolify", SECRET_KEYS.coolifyToken, config.getCoolifyConfig, {}],
    ["glitchtip", SECRET_KEYS.glitchtipToken, config.getGlitchtipConfig, {}],
    ["plausible", SECRET_KEYS.plausibleApiKey, config.getPlausibleConfig, {}],
    ["listmonk", SECRET_KEYS.listmonkApiToken, config.getListmonkConfig, { apiUser: "api" }],
  ] as const;
  for (const [name, secret, get, extra] of cases) {
    await setSecret(secret, "made-up-token");
    store.set(`providers.${name}`, {
      status: "configured",
      url: `http://${name}.example.com`,
      ...extra,
    });
    await assert.rejects(get(), /Use https:\/\//, name);
    store.set(`providers.${name}.url`, `https://${name}.example.com`);
    assert.equal((await get())?.url, `https://${name}.example.com`, name);
    store.set(`providers.${name}.url`, "http://127.0.0.1:8000");
    assert.equal((await get())?.url, "http://127.0.0.1:8000", name);
    await deleteSecret(secret);
  }
} finally {
  rmSync(confDir, { recursive: true, force: true });
}

console.log("✓ service URLs: https required; loopback, .localhost, .test and tailnet excepted; per-host override");
