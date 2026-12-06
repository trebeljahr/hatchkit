/** What hatchkit puts on an `ssh` command line. A Coolify server's user
 *  and host come from Coolify's API; `-oProxyCommand=…` in either would
 *  run a command on the operator's machine. Uses a fake `ssh` on PATH
 *  that records its arguments; no network. */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { resolveSshTarget, sshArgs, sshExec } from "./src/utils/coolify-ssh.js";
import {
  assertSshDestination,
  isSshHost,
  isSshUser,
  sshTargetProblem,
} from "./src/utils/ssh-destination.js";

// Shapes.
for (const user of ["root", "deploy", "_svc", "a.b-c", "Ubuntu"]) assert.ok(isSshUser(user), user);
for (const user of ["", "-oProxyCommand=id", "a b", "a@b", "a;b", "root\n", "x".repeat(33), 5]) {
  assert.equal(isSshUser(user), false, String(user));
}
for (const host of ["203.0.113.7", "app-vps", "app-vps.example.com", "2001:db8::1", "fe80::1%eth0"]) {
  assert.ok(isSshHost(host), host);
}
for (const host of [
  "",
  "-oProxyCommand=id",
  "host -oProxyCommand=id",
  "a..b",
  "host;id",
  "$(id)",
  "host/path",
  "x@y",
  ".",
]) {
  assert.equal(isSshHost(host), false, host);
}
assert.equal(sshTargetProblem({ user: "root", host: "app-vps", port: 22 }), null);
assert.match(String(sshTargetProblem({ user: "root", host: "app-vps", port: 0 })), /port/);
assert.match(String(sshTargetProblem({ user: "root", host: "app-vps", port: "22 -oX" })), /port/);

// `--` stands directly before the destination, after every option.
const args = sshArgs({ uuid: "u", user: "root", host: "app-vps", port: 2222 });
assert.equal(args.at(-1), "root@app-vps");
assert.equal(args.at(-2), "--");
assert.equal(args.indexOf("--"), args.length - 2);

// A typed destination (`alerts add-host --ssh`).
assert.equal(assertSshDestination("root@ops-vps"), "root@ops-vps");
assert.equal(assertSshDestination("ops-vps"), "ops-vps");
for (const bad of ["-oProxyCommand=id", "-l root@ops-vps", "root@-oProxyCommand=id", "a b@c", ""]) {
  assert.throws(() => assertSshDestination(bad), /not an ssh destination/, bad);
}

// What Coolify reports is carried as is by resolveSshTarget and stopped
// at the spawn: the fake ssh must never run for a bad target.
const bin = mkdtempSync(join(tmpdir(), "hatchkit-fake-ssh-"));
const record = join(bin, "args.txt");
writeFileSync(join(bin, "ssh"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}"\nexit 0\n`);
chmodSync(join(bin, "ssh"), 0o755);
const savedPath = process.env.PATH;
process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
try {
  const hostile = resolveSshTarget(
    { id: 1, uuid: "srv", name: "s", ip: "203.0.113.7", user: "-oProxyCommand=touch pwned", port: 22 } as never,
    "https://coolify.example.com",
  );
  assert.ok(hostile);
  const refused = await sshExec(hostile, "true");
  assert.equal(refused.exitCode, 255);
  assert.match(refused.stderr, /did not start ssh: ssh user/);
  assert.equal(existsSync(record), false, "ssh was started for a hostile user");

  const hostileHost = await sshExec(
    { uuid: "srv", user: "root", host: "-oProxyCommand=id", port: 22 },
    "true",
  );
  assert.equal(hostileHost.exitCode, 255);
  assert.equal(existsSync(record), false, "ssh was started for a hostile host");

  const ok = await sshExec({ uuid: "srv", user: "root", host: "203.0.113.7", port: 22 }, "true");
  assert.equal(ok.exitCode, 0);
  const seen = readFileSync(record, "utf8").trim().split("\n");
  assert.deepEqual(seen.slice(-3), ["--", "root@203.0.113.7", "true"]);

  // A port outside the range falls back to 22 instead of reaching argv.
  const odd = resolveSshTarget(
    { id: 1, uuid: "srv", name: "s", ip: "203.0.113.7", user: "root", port: 700000 } as never,
    "https://coolify.example.com",
  );
  assert.equal(odd?.port, 22);
} finally {
  process.env.PATH = savedPath;
  rmSync(bin, { recursive: true, force: true });
}

console.log("✓ ssh destination: shapes, `--` before the destination, refused before spawn");
