/* `hatchkit alerts deploy|add-host|remove-host` against an in-memory Cloudflare
 * and a recorded ssh.
 *
 * Pinned here:
 *   1. An upload sends back every plain binding it read, keeps secrets with
 *      keep_bindings, and changes only PING_KEYS.
 *   2. add-host order: keychain, Worker secret, Worker upload, then the host.
 *      The ping key travels on ssh stdin, never in the command line or output.
 *   3. A files-only host gets {"key","checks":["files"]} and the current file check.
 *   4. --dry-run writes nothing anywhere; a Worker that is not the monitor is refused.
 *   5. remove-host takes the host out of PING_KEYS and deletes both key copies.
 *   6. add-report: keychain, Worker secret, upload with REPORT_KEYS, then the
 *      host; hosts stay as they were. remove-report takes all of it back.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  addMonitorHost,
  addMonitorReport,
  deployMonitor,
  type MonitorDeps,
  removeMonitorHost,
  removeMonitorReport,
  runMonitorHostsCommand,
  WORKER_MODULES,
} from "./src/alerts/hosts.js";
import { SECRET_KEYS } from "./src/utils/secrets.js";

type Binding = { type: string; name: string; [field: string]: unknown };
function fixture(pingKeys: unknown = { "app-vps": "APP_PING_KEY" }) {
  const events: string[] = [];
  const keychain = new Map<string, string>();
  const worker = {
    bindings: [
      { type: "r2_bucket", name: "STATE", bucket_name: "monitor-state" },
      { type: "send_email", name: "EMAIL", destination_address: "owner@example.com" },
      { type: "plain_text", name: "MAIL_FROM", text: "security@example.com" },
      { type: "plain_text", name: "PING_KEYS", text: JSON.stringify(pingKeys) },
      { type: "plain_text", name: "POOL_MAIL", text: "1" },
      { type: "secret_text", name: "APP_PING_KEY" },
      { type: "secret_text", name: "READER_KEY" },
    ] as Binding[],
    secrets: new Map<string, string>(),
    modules: [] as string[],
    uploads: [] as Record<string, unknown>[],
  };
  const sshCalls: { target: string; command: string; input: Record<string, unknown> }[] = [];
  let sshFails = false;
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const path = url.replace("https://api.cloudflare.com/client/v4/accounts/acct", "");
    const method = init.method ?? "GET";
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer operator-token");
    const ok = (result: unknown = null) => new Response(JSON.stringify({ success: true, result }));
    if (method === "GET" && path === "/workers/scripts/monitor/settings")
      return ok({
        bindings: worker.bindings,
        compatibility_date: "2026-10-01",
        compatibility_flags: [],
      });
    if (method === "PUT" && path === "/workers/scripts/monitor") {
      const form = init.body as FormData;
      const metadata = JSON.parse(await (form.get("metadata") as Blob).text());
      events.push("upload");
      worker.uploads.push(metadata);
      worker.modules = [...form.keys()].filter((key) => key !== "metadata");
      assert.deepEqual(metadata.keep_bindings, ["secret_text"]);
      assert(!metadata.bindings.some((b: Binding) => b.type === "secret_text"));
      worker.bindings = [
        ...metadata.bindings,
        ...worker.bindings.filter((b) => b.type === "secret_text"),
      ];
      return ok();
    }
    if (method === "PUT" && path === "/workers/scripts/monitor/secrets") {
      const body = JSON.parse(init.body as string);
      events.push(`secret:${body.name}`);
      worker.secrets.set(body.name, body.text);
      worker.bindings = [
        ...worker.bindings.filter((b) => b.name !== body.name),
        { type: "secret_text", name: body.name },
      ];
      return ok();
    }
    const gone = path.match(/^\/workers\/scripts\/monitor\/secrets\/(\w+)$/)?.[1];
    if (method === "DELETE" && gone) {
      events.push(`delete-secret:${gone}`);
      worker.bindings = worker.bindings.filter((b) => b.name !== gone);
      return ok();
    }
    return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: path }] }), {
      status: 404,
    });
  }) as unknown as typeof fetch;
  const out: string[] = [];
  const deps: MonitorDeps = {
    fetcher,
    operator: async () => ({ token: "operator-token", accountId: "acct" }),
    monitor: () => ({ url: "https://monitor.example.com", worker: "monitor" }),
    getSecret: async (key) => keychain.get(key),
    setSecret: async (key, value) => {
      events.push(`keychain:${key}`);
      keychain.set(key, value);
    },
    deleteSecret: async (key) => {
      events.push(`keychain-delete:${key}`);
      keychain.delete(key);
    },
    ssh: async (target, command, input) => {
      const payload = JSON.parse(input);
      events.push(`ssh:${payload.action}${payload.dryRun ? ":dry" : ""}`);
      sshCalls.push({ target, command, input: payload });
      if (sshFails) throw new Error(`${target}: the file check is not installed here`);
      if ("name" in payload)
        return JSON.stringify(
          payload.action === "remove"
            ? { ok: true, applied: !payload.dryRun, removed: ["/etc/hatchkit-reports/x.json"] }
            : payload.dryRun
              ? { ok: true, applied: false, wouldWrite: ["/etc/hatchkit-reports/x.json"] }
              : { ok: true, applied: true, written: ["/etc/hatchkit-reports/x.json"] },
        );
      if (payload.action === "remove")
        return JSON.stringify(
          payload.dryRun
            ? { ok: true, applied: false, wouldRemove: ["/opt/hatchkit-backups/publish-health.py"] }
            : { ok: true, applied: true, removed: ["/opt/hatchkit-backups/publish-health.py"] },
        );
      return JSON.stringify(
        payload.dryRun
          ? { ok: true, applied: false, wouldWrite: ["/etc/hatchkit-security/publisher.json"] }
          : {
              ok: true,
              applied: true,
              written: ["/etc/hatchkit-security/publisher.json"],
              firstPublish: "accepted",
              publishedAt: "2026-12-05T09:00:00+00:00",
            },
      );
    },
    readTemplate: (folder, name) => `// ${folder}/${name}`,
    newKey: () => "K".repeat(43),
    log: (line) => out.push(line),
  };
  return {
    deps,
    events,
    keychain,
    worker,
    sshCalls,
    out,
    failSsh: () => {
      sshFails = true;
    },
    pingKeys: () => JSON.parse(worker.bindings.find((b) => b.name === "PING_KEYS")?.text as string),
    reportKeys: () => {
      const text = worker.bindings.find((b) => b.name === "REPORT_KEYS")?.text as
        | string
        | undefined;
      return text === undefined ? undefined : JSON.parse(text);
    },
  };
}
const plain = (bindings: Binding[]) => bindings.filter((b) => b.type !== "secret_text");

// 1. deploy: code only, bindings as they were.
{
  const f = fixture();
  const before = structuredClone(plain(f.worker.bindings));
  const dry = await deployMonitor(true, f.deps);
  assert.equal(dry.applied, false);
  assert.deepEqual(f.events, []);
  await deployMonitor(false, f.deps);
  assert.deepEqual(f.events, ["upload"]);
  assert.deepEqual(f.worker.modules, WORKER_MODULES);
  assert.deepEqual(plain(f.worker.bindings), before);
  assert.equal(f.worker.uploads[0].main_module, "worker.mjs");
  assert.equal(f.worker.uploads[0].compatibility_date, "2026-10-01");
  assert(f.worker.bindings.some((b) => b.name === "READER_KEY"));
}

// 2 + 3. add-host for a files-only box.
{
  const f = fixture();
  const dry = await addMonitorHost(
    { host: "box-1", ssh: "admin@box-1", checks: ["files"], dryRun: true },
    f.deps,
  );
  assert.deepEqual(f.events, ["ssh:install:dry"]);
  assert.equal(f.sshCalls[0].input.token, "");
  assert.equal(f.keychain.size, 0);
  assert.deepEqual(dry.hostWouldWrite, ["/etc/hatchkit-security/publisher.json"]);
  assert(dry.steps.some((step) => step === "host box-1: added (files only)"));
  assert(dry.steps.some((step) => step === "host app-vps: unchanged (every check)"));

  f.events.length = 0;
  const done = await addMonitorHost(
    { host: "box-1", ssh: "admin@box-1", checks: ["files"], dryRun: false },
    f.deps,
  );
  const slot = SECRET_KEYS.securityMonitorPingKey("box-1");
  assert.deepEqual(f.events, [
    `keychain:${slot}`,
    "secret:BOX_1_PING_KEY",
    "upload",
    "ssh:install",
  ]);
  assert.deepEqual(f.pingKeys(), {
    "app-vps": "APP_PING_KEY",
    "box-1": { key: "BOX_1_PING_KEY", checks: ["files"] },
  });
  assert.equal(f.worker.secrets.get("BOX_1_PING_KEY"), "K".repeat(43));
  const call = f.sshCalls[1];
  assert.equal(call.target, "admin@box-1");
  assert.equal(call.input.token, "K".repeat(43));
  assert.equal(call.input.url, "https://monitor.example.com/ping/box-1");
  assert.deepEqual(call.input.checks, ["files"]);
  assert.deepEqual(Object.keys(call.input.files as object).sort(), [
    "file-integrity.py",
    "hatchkit-health-publisher.service",
    "hatchkit-health-publisher.timer",
    "publish-health.py",
  ]);
  assert(!call.command.includes("K".repeat(43)), "the key is not in the command line");
  assert(!JSON.stringify(done).includes("K".repeat(43)), "the key is not in the result");
  assert.equal(done.firstPublish, "accepted");
  // The host script is valid Python.
  const encoded = call.command.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/)?.[1] ?? "";
  const compiled = spawnSync(
    "python3",
    ["-c", "import sys;compile(sys.stdin.read(),'host','exec')"],
    {
      input: Buffer.from(encoded, "base64").toString(),
    },
  );
  assert.equal(compiled.status, 0, compiled.stderr?.toString());
  assert(call.command.startsWith("sudo -n env PYTHONDONTWRITEBYTECODE=1 python3 -c "));

  // Running it again reuses the key and changes nothing on the Worker's host list.
  f.events.length = 0;
  await addMonitorHost(
    { host: "box-1", ssh: "admin@box-1", checks: ["files"], dryRun: false },
    f.deps,
  );
  assert.deepEqual(f.events, ["secret:BOX_1_PING_KEY", "upload", "ssh:install"]);

  // 5. remove-host.
  f.events.length = 0;
  await removeMonitorHost({ host: "box-1", ssh: "admin@box-1", dryRun: true }, f.deps);
  assert.deepEqual(f.events, ["ssh:remove:dry"]);
  f.events.length = 0;
  await removeMonitorHost({ host: "box-1", ssh: "admin@box-1", dryRun: false }, f.deps);
  assert.deepEqual(f.events, [
    "ssh:remove",
    "upload",
    "delete-secret:BOX_1_PING_KEY",
    `keychain-delete:${slot}`,
  ]);
  assert.deepEqual(f.pingKeys(), { "app-vps": "APP_PING_KEY" });
  await assert.rejects(
    removeMonitorHost({ host: "app-vps", ssh: "x", dryRun: true }, f.deps),
    /last host/,
  );
}

// A backup host keeps the plain form; a host whose key lives elsewhere is not re-keyed.
{
  const f = fixture();
  await addMonitorHost({ host: "ops-vps", ssh: "root@ops-vps", dryRun: false }, f.deps);
  assert.deepEqual(f.pingKeys(), { "app-vps": "APP_PING_KEY", "ops-vps": "OPS_VPS_PING_KEY" });
  assert.equal(f.sshCalls[0].input.checks, null);
  assert(!("file-integrity.py" in (f.sshCalls[0].input.files as object)));
  await assert.rejects(
    addMonitorHost({ host: "app-vps", ssh: "root@app-vps", dryRun: false }, f.deps),
    /keychain does not hold/,
  );
  await assert.rejects(
    addMonitorHost({ host: "new-1", ssh: "x", binding: "APP_PING_KEY", dryRun: true }, f.deps),
    /already belongs to host app-vps/,
  );
  await assert.rejects(
    addMonitorHost({ host: "box-1", ssh: "x", checks: ["process"], dryRun: true }, f.deps),
    /only `files`/,
  );
  await assert.rejects(
    addMonitorHost({ host: "Box 1", ssh: "x", dryRun: true }, f.deps),
    /hostname/,
  );
}

// A host that refuses the install leaves a clear way back.
{
  const f = fixture();
  f.failSsh();
  await assert.rejects(
    addMonitorHost({ host: "box-1", ssh: "admin@box-1", checks: ["files"], dryRun: false }, f.deps),
    /file check is not installed[\s\S]*remove-host box-1 --ssh admin@box-1/,
  );
}

// 4. A Worker that is not the monitor is refused before any write.
{
  const f = fixture();
  f.worker.bindings = f.worker.bindings.filter((b) => b.name !== "STATE");
  await assert.rejects(deployMonitor(false, f.deps), /lacks the monitor's STATE/);
  assert.deepEqual(f.events, []);
  const g = fixture("not-an-object");
  await assert.rejects(deployMonitor(false, g.deps), /PING_KEYS variable is missing/);
}

// The command line.
{
  const f = fixture();
  assert.equal(await runMonitorHostsCommand("open", [], f.deps), false);
  await runMonitorHostsCommand(
    "add-host",
    ["box-1", "--ssh", "admin@box-1", "--checks", "files", "--dry-run"],
    f.deps,
  );
  assert(f.out.join("\n").includes("host box-1: added (files only)"));
  assert.deepEqual(f.events, ["ssh:install:dry"]);
  await assert.rejects(runMonitorHostsCommand("add-host", ["box-1"], f.deps), /Usage/);
  await assert.rejects(
    runMonitorHostsCommand("deploy", ["--checks", "files"], f.deps),
    /Unknown argument/,
  );
}
// 6. add-report / remove-report.
{
  const f = fixture();
  const before = f.pingKeys();
  const dry = await addMonitorReport(
    { name: "dependencies", ssh: "admin@box-1", group: "jobs", dryRun: true },
    f.deps,
  );
  assert.deepEqual(f.events, ["ssh:install:dry"]);
  assert.equal(f.sshCalls[0].input.token, "");
  assert.equal(f.keychain.size, 0);
  assert(dry.steps.includes("report dependencies: added"));
  assert(dry.steps.includes("host app-vps: unchanged (every check)"));

  f.events.length = 0;
  const done = await addMonitorReport(
    { name: "dependencies", ssh: "admin@box-1", group: "jobs", dryRun: false },
    f.deps,
  );
  const slot = SECRET_KEYS.securityMonitorReportKey("dependencies");
  assert.equal(slot, "security-monitor:report:dependencies");
  assert.deepEqual(f.events, [
    `keychain:${slot}`,
    "secret:DEPENDENCIES_REPORT_KEY",
    "upload",
    "ssh:install",
  ]);
  assert.deepEqual(f.reportKeys(), { dependencies: "DEPENDENCIES_REPORT_KEY" });
  assert.deepEqual(f.pingKeys(), before);
  assert(f.worker.bindings.some((b) => b.name === "READER_KEY" && b.type === "secret_text"));
  const call = f.sshCalls[1];
  assert.equal(call.input.url, "https://monitor.example.com/report/dependencies");
  assert.equal(call.input.group, "jobs");
  assert.equal(call.input.token, "K".repeat(43));
  assert.equal(call.input.publisher, "// security-controller/publish-report.py");
  assert(!call.command.includes("K".repeat(43)));
  assert(!JSON.stringify(done).includes("K".repeat(43)));
  const encoded = call.command.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/)?.[1] ?? "";
  const compiled = spawnSync(
    "python3",
    ["-c", "import sys;compile(sys.stdin.read(),'host','exec')"],
    { input: Buffer.from(encoded, "base64").toString() },
  );
  assert.equal(compiled.status, 0, compiled.stderr?.toString());
  // The folder's mode is set, not left to root's umask: with 027 the job's user could not reach its key.
  assert(Buffer.from(encoded, "base64").toString().includes("folder.chmod(0o755)"));

  // A later plain deploy and a host change keep the report.
  await deployMonitor(false, f.deps);
  await addMonitorHost({ host: "ops-vps", ssh: "root@ops-vps", dryRun: false }, f.deps);
  assert.deepEqual(f.reportKeys(), { dependencies: "DEPENDENCIES_REPORT_KEY" });

  await assert.rejects(
    addMonitorReport({ name: "other", ssh: "x", binding: "APP_PING_KEY", dryRun: true }, f.deps),
    /already belongs to app-vps/,
  );
  await assert.rejects(
    addMonitorReport({ name: "Deps!", ssh: "x", dryRun: true }, f.deps),
    /report name/,
  );
  await assert.rejects(
    removeMonitorReport({ name: "nope", ssh: "x", dryRun: true }, f.deps),
    /no report named nope/,
  );

  f.events.length = 0;
  await runMonitorHostsCommand("remove-report", ["dependencies", "--ssh", "admin@box-1"], f.deps);
  assert.deepEqual(f.events, [
    "ssh:remove",
    "upload",
    "delete-secret:DEPENDENCIES_REPORT_KEY",
    `keychain-delete:${slot}`,
  ]);
  assert.equal(f.reportKeys(), undefined, "the variable goes with the last report");
  assert.deepEqual(f.pingKeys(), { ...before, "ops-vps": "OPS_VPS_PING_KEY" });
}
console.log(
  "alerts hosts: deploy, add-host, remove-host, add-report, remove-report, key secrecy and refusals passed.",
);
