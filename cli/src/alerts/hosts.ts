/* `hatchkit alerts deploy|add-host|remove-host|add-report|remove-report`: the
 * monitor Worker's code, the hosts that report to it and the report sections
 * that jobs add to its mail.
 *
 * The independent monitor (cli/src/templates/security-controller) is a Worker
 * plus one publisher per host. A host needs three things to report: a ping
 * secret that the Worker also holds, an entry in the Worker's PING_KEYS
 * variable, and the publisher files with a five-minute timer. `add-host` does
 * all three, in an order that never leaves a host that looks healthy while
 * nobody listens: keychain, Worker secret, Worker upload, then the host.
 *
 * A files-only host (`--checks files`: a hardened box with no containers and
 * no backups) owes only its AIDE file check. It holds no mail credentials: the
 * Worker mails for it.
 *
 * The Worker upload keeps every binding the Worker has. Plain bindings are
 * read back and sent again, with PING_KEYS replaced; secrets are kept with
 * `keep_bindings`, so their values never pass through this machine.
 *
 * A report section (`add-report`, security-controller/reports.mjs) is a named
 * part of the pooled mail that a job on a host fills: its own key (keychain,
 * Worker secret, REPORT_KEYS) and `hatchkit-publish-report` on the host. The
 * key writes that one report and reads nothing. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import { getCloudflareProvisioner, getStore } from "../config.js";
import { deleteSecret, getSecret, SECRET_KEYS, setSecret } from "../utils/secrets.js";
import { assertSshDestination } from "../utils/ssh-destination.js";

export const WORKER_MODULES = [
  "worker.mjs",
  "worker-core.mjs",
  "mail-core.mjs",
  "storage-watch.mjs",
  "digest-pool.mjs",
  "reports.mjs",
];
const PUBLISHER_FILES = [
  "publish-health.py",
  "hatchkit-health-publisher.service",
  "hatchkit-health-publisher.timer",
];
const API = "https://api.cloudflare.com/client/v4";

export const MONITOR_HOSTS_USAGE = `  hatchkit alerts deploy [--dry-run]
  hatchkit alerts add-host <host> --ssh <target> [--checks files] [--binding <NAME>] [--dry-run]
  hatchkit alerts remove-host <host> --ssh <target> [--dry-run]
  hatchkit alerts add-report <name> --ssh <target> [--group <unix group>] [--binding <NAME>] [--dry-run]
  hatchkit alerts remove-report <name> --ssh <target> [--dry-run]`;

type Binding = { type: string; name: string; text?: string; [field: string]: unknown };
type PingEntry = string | { key: string; checks: string[] };
type PingKeys = Record<string, PingEntry>;
type ReportKeys = Record<string, string>;
type WorkerSettings = {
  bindings: Binding[];
  compatibilityDate: string;
  compatibilityFlags: string[];
  pingKeys: PingKeys;
  reportKeys: ReportKeys;
};

export interface MonitorDeps {
  fetcher: typeof fetch;
  operator: () => Promise<{ token: string; accountId: string }>;
  monitor: () => { url: string; worker: string };
  getSecret: (key: string) => Promise<string | null | undefined>;
  setSecret: (key: string, value: string) => Promise<unknown>;
  deleteSecret: (key: string) => Promise<unknown>;
  /** Runs `command` on the host with `input` on stdin; resolves stdout. */
  ssh: (target: string, command: string, input: string) => Promise<string>;
  readTemplate: (folder: string, name: string) => string;
  newKey: () => string;
  log: (line: string) => void;
}

function sshExec(target: string, command: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let destination: string;
    try {
      destination = assertSshDestination(target);
    } catch (error) {
      reject(error);
      return;
    }
    const child = spawn("ssh", [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=15",
      "--",
      destination,
      command,
    ]);
    let stdout = "";
    const timer = setTimeout(() => child.kill(), 180_000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.resume();
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      // The host script prints {"ok": false, "error": …} for what it refuses.
      let refused: string | null = null;
      try {
        const last = JSON.parse(stdout.trim().split("\n").pop() ?? "");
        if (last?.ok === false && typeof last.error === "string") refused = last.error;
      } catch {}
      if (code === 0) resolve(stdout);
      else
        reject(
          new Error(
            refused
              ? `${target}: ${refused}`
              : `ssh ${target} failed (exit ${code ?? "signal"}). Check that \`ssh ${target} sudo -n true\` works from this terminal.`,
          ),
        );
    });
    child.stdin.end(input);
  });
}

export function defaultDeps(): MonitorDeps {
  return {
    fetcher: fetch,
    operator: async () => {
      const op = await getCloudflareProvisioner();
      if (!op?.token || !op.accountId)
        throw new Error(
          "No Cloudflare operator token: run hatchkit config add cloudflare in your own terminal.",
        );
      return op;
    },
    monitor: () => {
      const saved = getStore().get("securityMonitor") as
        | { url?: string; worker?: string }
        | undefined;
      if (!saved?.url || !saved.worker)
        throw new Error(
          "No security monitor recorded: run hatchkit alerts setup --url <https://monitor> --worker <script name> first.",
        );
      return { url: saved.url, worker: saved.worker };
    },
    getSecret,
    setSecret,
    deleteSecret,
    ssh: sshExec,
    readTemplate: (folder, name) =>
      readFileSync(
        fileURLToPath(new URL(`../templates/${folder}/${name}`, import.meta.url)),
        "utf8",
      ),
    newKey: () => randomBytes(32).toString("base64url"),
    log: (line) => console.log(line),
  };
}

async function cf(
  deps: MonitorDeps,
  method: string,
  path: string,
  body?: BodyInit,
  contentType?: string,
): Promise<unknown> {
  const op = await deps.operator();
  const response = await deps.fetcher(`${API}/accounts/${op.accountId}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${op.token}`,
      ...(contentType ? { "Content-Type": contentType } : {}),
    },
    body,
  });
  const json = (await response.json().catch(() => null)) as {
    success?: boolean;
    result?: unknown;
    errors?: { code: number; message: string }[];
  } | null;
  if (!response.ok || json?.success === false) {
    const why = json?.errors?.map((e) => `${e.code}: ${e.message}`).join("; ") || "";
    throw new Error(`Cloudflare ${method} ${path}: HTTP ${response.status} ${why}`.trim());
  }
  return json?.result;
}

const HOST = /^[a-z0-9-]{1,63}$/;
const BINDING = /^[A-Z][A-Z0-9_]{0,63}$/;

function parsePingKeys(text: string | undefined): PingKeys {
  let value: unknown = null;
  try {
    value = JSON.parse(text ?? "");
  } catch {}
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("The Worker's PING_KEYS variable is missing or not a JSON object.");
  return value as PingKeys;
}

function parseReportKeys(text: string | undefined): ReportKeys {
  if (text === undefined || text === "") return {};
  let value: unknown = null;
  try {
    value = JSON.parse(text);
  } catch {}
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Object.values(value).every((binding) => typeof binding === "string")
  )
    throw new Error("The Worker's REPORT_KEYS variable is not a JSON object of names to bindings.");
  return value as ReportKeys;
}

/** What the deployed Worker is bound to. Refuses a Worker that does not look
 *  like the monitor, so an upload cannot drop bindings it did not read. */
export async function readWorker(deps: MonitorDeps): Promise<WorkerSettings> {
  const { worker } = deps.monitor();
  const settings = (await cf(
    deps,
    "GET",
    `/workers/scripts/${encodeURIComponent(worker)}/settings`,
  )) as {
    bindings?: Binding[];
    compatibility_date?: string;
    compatibility_flags?: string[];
  } | null;
  const bindings = settings?.bindings;
  if (!Array.isArray(bindings) || !settings?.compatibility_date)
    throw new Error(`Cloudflare returned no bindings for Worker ${worker}; nothing was changed.`);
  const has = (type: string, name: string) =>
    bindings.some((b) => b.type === type && b.name === name);
  if (!has("r2_bucket", "STATE") || !has("send_email", "EMAIL") || !has("plain_text", "PING_KEYS"))
    throw new Error(
      `Worker ${worker} lacks the monitor's STATE, EMAIL or PING_KEYS binding. Set it up once by its README; nothing was changed.`,
    );
  const pingKeys = parsePingKeys(bindings.find((b) => b.name === "PING_KEYS")?.text);
  return {
    bindings,
    compatibilityDate: settings.compatibility_date,
    compatibilityFlags: settings.compatibility_flags ?? [],
    pingKeys,
    reportKeys: parseReportKeys(
      bindings.find((b) => b.type === "plain_text" && b.name === "REPORT_KEYS")?.text,
    ),
  };
}

const describeEntry = (entry: PingEntry) =>
  typeof entry === "string" ? "every check" : `${entry.checks.join(", ")} only`;
const bindingOf = (entry: PingEntry) => (typeof entry === "string" ? entry : entry.key);

async function upload(
  deps: MonitorDeps,
  current: WorkerSettings,
  pingKeys: PingKeys,
  reportKeys: ReportKeys = current.reportKeys,
) {
  const { worker } = deps.monitor();
  const script = `/workers/scripts/${encodeURIComponent(worker)}`;
  const wanted = JSON.stringify(pingKeys);
  const wantedReports = JSON.stringify(reportKeys);
  const bindings = current.bindings
    .filter((b) => b.type !== "secret_text" && b.name !== "REPORT_KEYS")
    .map((b) =>
      b.name === "PING_KEYS" ? { type: "plain_text", name: "PING_KEYS", text: wanted } : b,
    );
  // The variable exists only while a report does, so a Worker without reports stays as it was.
  if (Object.keys(reportKeys).length)
    bindings.push({ type: "plain_text", name: "REPORT_KEYS", text: wantedReports });
  const form = new FormData();
  form.append(
    "metadata",
    new Blob(
      [
        JSON.stringify({
          main_module: WORKER_MODULES[0],
          compatibility_date: current.compatibilityDate,
          compatibility_flags: current.compatibilityFlags,
          bindings,
          keep_bindings: ["secret_text"],
        }),
      ],
      { type: "application/json" },
    ),
  );
  for (const name of WORKER_MODULES)
    form.append(
      name,
      new Blob([deps.readTemplate("security-controller", name)], {
        type: "application/javascript+module",
      }),
      name,
    );
  await cf(deps, "PUT", script, form);
  // Read back: the upload must leave every binding in place.
  const after = await readWorker(deps);
  const names = (list: Binding[]) => list.map((b) => `${b.type}:${b.name}`).sort();
  const lost = names(current.bindings).filter(
    (name) => name !== "plain_text:REPORT_KEYS" && !names(after.bindings).includes(name),
  );
  if (
    lost.length ||
    JSON.stringify(after.pingKeys) !== wanted ||
    JSON.stringify(after.reportKeys) !== wantedReports
  )
    throw new Error(
      `Worker ${worker} was uploaded but its bindings differ from the plan${lost.length ? ` (missing: ${lost.join(", ")})` : " (PING_KEYS or REPORT_KEYS)"}. Check it in the Cloudflare dashboard now.`,
    );
}

function planLines(
  current: WorkerSettings,
  next: PingKeys,
  nextReports: ReportKeys = current.reportKeys,
): string[] {
  const lines = [
    `upload ${WORKER_MODULES.join(", ")} (compatibility date ${current.compatibilityDate} unchanged)`,
    `keep ${current.bindings.length} binding(s): ${current.bindings.map((b) => b.name).join(", ")}`,
  ];
  const hosts = new Set([...Object.keys(current.pingKeys), ...Object.keys(next)]);
  for (const host of hosts) {
    const before = current.pingKeys[host];
    const after = next[host];
    if (JSON.stringify(before) === JSON.stringify(after))
      lines.push(`host ${host}: unchanged (${describeEntry(after)})`);
    else if (!before) lines.push(`host ${host}: added (${describeEntry(after)})`);
    else if (!after) lines.push(`host ${host}: removed`);
    else lines.push(`host ${host}: ${describeEntry(before)} → ${describeEntry(after)}`);
  }
  for (const name of new Set([...Object.keys(current.reportKeys), ...Object.keys(nextReports)])) {
    const before = current.reportKeys[name];
    const after = nextReports[name];
    lines.push(
      `report ${name}: ${before === after ? "unchanged" : !before ? "added" : !after ? "removed" : `${before} → ${after}`}`,
    );
  }
  return lines;
}

/** Upload the template to the recorded Worker. Hosts and bindings stay as they are. */
export async function deployMonitor(dryRun: boolean, deps: MonitorDeps = defaultDeps()) {
  const current = await readWorker(deps);
  const steps = planLines(current, current.pingKeys);
  if (!dryRun) await upload(deps, current, current.pingKeys);
  return { applied: !dryRun, worker: deps.monitor().worker, steps };
}

// Runs as root on the host. Payload on stdin; prints one JSON line.
const HOST_SCRIPT = String.raw`
import hashlib,json,os,pathlib,socket,subprocess,sys
p=json.load(sys.stdin)
def fail(message):
 print(json.dumps({'ok':False,'error':message}));sys.exit(1)
if os.geteuid()!=0:fail('this needs root (sudo -n)')
if socket.gethostname()!=p['host']:fail('this machine calls itself '+socket.gethostname()+', not '+p['host']+'; the publisher posts under its own hostname')
opt=pathlib.Path('/opt/hatchkit-backups');units=pathlib.Path('/etc/systemd/system');security=pathlib.Path('/etc/hatchkit-security');work=pathlib.Path('/var/lib/hatchkit-backups')
timer='hatchkit-health-publisher.timer';service='hatchkit-health-publisher.service'
paths={'publish-health.py':opt/'publish-health.py',service:units/service,timer:units/timer,'publisher.json':security/'publisher.json','file-integrity.py':opt/'file-integrity.py'}
def run(*args):return subprocess.run(args,capture_output=True,text=True)
if p['action']=='remove':
 present=[str(paths[n]) for n in ('publish-health.py',service,timer,'publisher.json') if paths[n].exists()]
 if p['dryRun']:print(json.dumps({'ok':True,'applied':False,'wouldRemove':present}));sys.exit(0)
 run('systemctl','disable','--now',timer)
 for path in present:pathlib.Path(path).unlink()
 run('systemctl','daemon-reload')
 print(json.dumps({'ok':True,'applied':True,'removed':present}));sys.exit(0)
if p['checks']==['files']:
 if not paths['file-integrity.py'].is_file() or not (units/'hatchkit-file-integrity.timer').is_file():
  fail('the file check is not installed here; run the file_integrity Ansible role (playbooks/harden.yml) first')
elif not pathlib.Path('/etc/hatchkit-backups/config.json').is_file():
 fail('this host has no backup bundle; a host without containers and backups needs --checks files')
files=dict(p['files'])
config={'url':p['url'],'token':p['token']}
if p['checks']:config['checks']=p['checks']
files['publisher.json']=json.dumps(config,indent=2)+'\n'
def same(name):
 try:return hashlib.sha256(paths[name].read_bytes()).hexdigest()==hashlib.sha256(files[name].encode()).hexdigest()
 except OSError:return False
changed=[str(paths[name]) for name in files if not same(name)]
if p['dryRun']:print(json.dumps({'ok':True,'applied':False,'wouldWrite':changed}));sys.exit(0)
for folder in (opt,security,work):folder.mkdir(mode=0o700,parents=True,exist_ok=True)
for name in files:
 if same(name):continue
 target=paths[name];temp=target.with_name(target.name+'.tmp')
 fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
 with os.fdopen(fd,'w') as handle:handle.write(files[name])
 temp.chmod(0o700 if name.endswith('.py') else 0o600 if name.endswith('.json') else 0o644)
 temp.replace(target)
for args in (('daemon-reload',),('enable','--now',timer)):
 step=run('systemctl',*args)
 if step.returncode!=0:fail('systemctl '+args[0]+' failed; the files are in place but the timer may not run')
first=run('systemctl','start',service)
try:published=json.loads((work/'health-publisher-status.json').read_text()).get('checkedAt')
except (OSError,ValueError):published=None
print(json.dumps({'ok':True,'applied':True,'written':changed,'firstPublish':'accepted' if first.returncode==0 else 'failed','publishedAt':published}))
`;

function hostCommand(): string {
  const encoded = Buffer.from(HOST_SCRIPT).toString("base64");
  return `sudo -n env PYTHONDONTWRITEBYTECODE=1 python3 -c 'import base64;exec(base64.b64decode("${encoded}"))'`;
}

function lastJson(stdout: string): Record<string, unknown> {
  return JSON.parse(stdout.trim().split("\n").pop() ?? "");
}

export interface AddHostOptions {
  host: string;
  ssh: string;
  checks?: string[];
  binding?: string;
  dryRun: boolean;
}

export async function addMonitorHost(opts: AddHostOptions, deps: MonitorDeps = defaultDeps()) {
  if (!HOST.test(opts.host))
    throw new Error("The host name must be the machine's hostname: a-z, 0-9 and -.");
  if (opts.checks && opts.checks.join() !== "files")
    throw new Error("--checks takes only `files`. Leave it out for a backup host.");
  const { url } = deps.monitor();
  const current = await readWorker(deps);
  const existing = current.pingKeys[opts.host];
  const binding =
    opts.binding ??
    (existing
      ? bindingOf(existing)
      : `${opts.host.toUpperCase().replace(/-/g, "_")}_PING_KEY`.replace(/^(?=[^A-Z])/, "H_"));
  if (!BINDING.test(binding)) throw new Error(`Not a binding name: ${binding}`);
  const taken = Object.entries(current.pingKeys).find(
    ([host, entry]) => host !== opts.host && bindingOf(entry) === binding,
  );
  if (taken) throw new Error(`Binding ${binding} already belongs to host ${taken[0]}.`);
  const next: PingKeys = {
    ...current.pingKeys,
    [opts.host]: opts.checks ? { key: binding, checks: opts.checks } : binding,
  };
  const slot = SECRET_KEYS.securityMonitorPingKey(opts.host);
  const stored = await deps.getSecret(slot);
  if (existing && !stored)
    throw new Error(
      `Host ${opts.host} already reports with a ping key this keychain does not hold (${slot}). Remove it first (hatchkit alerts remove-host) or keep managing it where its key lives.`,
    );
  const files: Record<string, string> = Object.fromEntries(
    PUBLISHER_FILES.map((name) => [name, deps.readTemplate("security-controller", name)]),
  );
  // A files-only host mails through the monitor, which the current file check knows.
  if (opts.checks)
    files["file-integrity.py"] = deps.readTemplate("file-integrity", "file-integrity.py");
  const payload = {
    action: "install",
    host: opts.host,
    url: `${url}/ping/${opts.host}`,
    checks: opts.checks ?? null,
    files,
  };
  const steps = [
    `${stored ? "reuse" : "create"} the ping key in the keychain (${slot}) and set it on the Worker as ${binding}`,
    ...planLines(current, next),
  ];
  if (opts.dryRun) {
    const probe = lastJson(
      await deps.ssh(
        opts.ssh,
        hostCommand(),
        JSON.stringify({ ...payload, token: "", dryRun: true }),
      ),
    );
    return { applied: false, host: opts.host, steps, hostWouldWrite: probe.wouldWrite };
  }
  const key = stored ?? deps.newKey();
  if (!stored) await deps.setSecret(slot, key);
  const script = `/workers/scripts/${encodeURIComponent(deps.monitor().worker)}`;
  await cf(
    deps,
    "PUT",
    `${script}/secrets`,
    JSON.stringify({ name: binding, text: key, type: "secret_text" }),
    "application/json",
  );
  // The secret exists now, so the fresh read lists it and the upload keeps it.
  await upload(deps, await readWorker(deps), next);
  let result: Record<string, unknown>;
  try {
    result = lastJson(
      await deps.ssh(
        opts.ssh,
        hostCommand(),
        JSON.stringify({ ...payload, token: key, dryRun: false }),
      ),
    );
  } catch (error) {
    throw new Error(
      `${(error as Error).message}\nThe monitor already expects ${opts.host} and will report it missing after 20 minutes. Fix the host and run the same command again, or undo with: hatchkit alerts remove-host ${opts.host} --ssh ${opts.ssh}`,
    );
  }
  return {
    applied: true,
    host: opts.host,
    steps,
    hostWritten: result.written,
    firstPublish: result.firstPublish,
    publishedAt: result.publishedAt,
    undo: `hatchkit alerts remove-host ${opts.host} --ssh ${opts.ssh}`,
  };
}

export async function removeMonitorHost(
  opts: { host: string; ssh: string; dryRun: boolean },
  deps: MonitorDeps = defaultDeps(),
) {
  const current = await readWorker(deps);
  const existing = current.pingKeys[opts.host];
  if (!existing) throw new Error(`The monitor has no host named ${opts.host}.`);
  const next: PingKeys = { ...current.pingKeys };
  delete next[opts.host];
  if (!Object.keys(next).length)
    throw new Error("This is the monitor's last host; the Worker needs at least one.");
  const binding = bindingOf(existing);
  const steps = [
    ...planLines(current, next),
    `delete Worker secret ${binding} and the keychain copy`,
  ];
  const payload = { action: "remove", host: opts.host, dryRun: opts.dryRun };
  // The host first: a publisher that keeps posting to a Worker that forgot it only logs 404s,
  // while a Worker that still expects a removed publisher mails "publisher missing".
  const host = lastJson(await deps.ssh(opts.ssh, hostCommand(), JSON.stringify(payload)));
  if (opts.dryRun)
    return { applied: false, host: opts.host, steps, hostWouldRemove: host.wouldRemove };
  await upload(deps, current, next);
  const script = `/workers/scripts/${encodeURIComponent(deps.monitor().worker)}`;
  await cf(deps, "DELETE", `${script}/secrets/${encodeURIComponent(binding)}`);
  await deps.deleteSecret(SECRET_KEYS.securityMonitorPingKey(opts.host));
  return { applied: true, host: opts.host, steps, hostRemoved: host.removed };
}

// Runs as root on the host. Payload on stdin; prints one JSON line.
const REPORT_HOST_SCRIPT = String.raw`
import grp,hashlib,json,os,pathlib,sys
p=json.load(sys.stdin)
def fail(message):
 print(json.dumps({'ok':False,'error':message}));sys.exit(1)
if os.geteuid()!=0:fail('this needs root (sudo -n)')
tool=pathlib.Path('/usr/local/bin/hatchkit-publish-report');folder=pathlib.Path('/etc/hatchkit-reports');config=folder/(p['name']+'.json')
if p['action']=='remove':
 present=[str(config)] if config.exists() else []
 # The publisher goes with the last report.
 if tool.exists() and not [f for f in (folder.glob('*.json') if folder.is_dir() else []) if f!=config]:present.append(str(tool))
 if p['dryRun']:print(json.dumps({'ok':True,'applied':False,'wouldRemove':present}));sys.exit(0)
 for path in present:pathlib.Path(path).unlink()
 print(json.dumps({'ok':True,'applied':True,'removed':present}));sys.exit(0)
gid=0
if p['group']:
 try:gid=grp.getgrnam(p['group']).gr_gid
 except KeyError:fail('this host has no group named '+p['group'])
files={tool:(p['publisher'],0o755,0),config:(json.dumps({'url':p['url'],'token':p['token']},indent=2)+'\n',0o640 if p['group'] else 0o600,gid)}
def same(path):
 content,mode,group=files[path]
 try:
  stat=path.stat()
  return hashlib.sha256(path.read_bytes()).hexdigest()==hashlib.sha256(content.encode()).hexdigest() and stat.st_mode&0o777==mode and stat.st_gid==group and stat.st_uid==0
 except OSError:return False
changed=[str(path) for path in files if not same(path)]
# The job's user must reach its key file: root's umask may not decide the folder's mode.
if not folder.is_dir() or folder.stat().st_mode&0o777!=0o755:changed.append(str(folder))
if p['dryRun']:print(json.dumps({'ok':True,'applied':False,'wouldWrite':changed}));sys.exit(0)
folder.mkdir(exist_ok=True);os.chown(folder,0,0);folder.chmod(0o755)
for path,(content,mode,group) in files.items():
 if same(path):continue
 temp=path.with_name('.'+path.name+'.tmp')
 fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o600)
 with os.fdopen(fd,'w') as handle:handle.write(content)
 os.chown(temp,0,group);temp.chmod(mode);temp.replace(path)
print(json.dumps({'ok':True,'applied':True,'written':changed}))
`;

function reportHostCommand(): string {
  const encoded = Buffer.from(REPORT_HOST_SCRIPT).toString("base64");
  return `sudo -n env PYTHONDONTWRITEBYTECODE=1 python3 -c 'import base64;exec(base64.b64decode("${encoded}"))'`;
}

const REPORT = /^[a-z0-9-]{1,40}$/;
const GROUP = /^[a-z_][a-z0-9_-]{0,31}$/;

export interface AddReportOptions {
  name: string;
  ssh: string;
  /** Unix group that may read the report's key on the host; root only when absent. */
  group?: string;
  binding?: string;
  dryRun: boolean;
}

/** Give a job on a host its own section of the pooled mail. Order as for a host:
 *  keychain, Worker secret, Worker upload, then the host. */
export async function addMonitorReport(opts: AddReportOptions, deps: MonitorDeps = defaultDeps()) {
  if (!REPORT.test(opts.name)) throw new Error("A report name is a-z, 0-9 and -, up to 40.");
  if (opts.group && !GROUP.test(opts.group)) throw new Error(`Not a group name: ${opts.group}`);
  const { url } = deps.monitor();
  const current = await readWorker(deps);
  const existing = current.reportKeys[opts.name];
  const binding =
    opts.binding ??
    existing ??
    `${opts.name.toUpperCase().replace(/-/g, "_")}_REPORT_KEY`.replace(/^(?=[^A-Z])/, "R_");
  if (!BINDING.test(binding)) throw new Error(`Not a binding name: ${binding}`);
  const taken =
    Object.entries(current.reportKeys).find(([name, b]) => name !== opts.name && b === binding) ??
    Object.entries(current.pingKeys).find(([, entry]) => bindingOf(entry) === binding);
  if (taken) throw new Error(`Binding ${binding} already belongs to ${taken[0]}.`);
  const next: ReportKeys = { ...current.reportKeys, [opts.name]: binding };
  const slot = SECRET_KEYS.securityMonitorReportKey(opts.name);
  const stored = await deps.getSecret(slot);
  if (existing && !stored)
    throw new Error(
      `Report ${opts.name} already has a key this keychain does not hold (${slot}). Remove it first (hatchkit alerts remove-report) or keep managing it where its key lives.`,
    );
  const payload = {
    action: "install",
    name: opts.name,
    url: `${url}/report/${opts.name}`,
    group: opts.group ?? null,
    publisher: deps.readTemplate("security-controller", "publish-report.py"),
  };
  const steps = [
    `${stored ? "reuse" : "create"} the report key in the keychain (${slot}) and set it on the Worker as ${binding}`,
    ...planLines(current, current.pingKeys, next),
  ];
  if (opts.dryRun) {
    const probe = lastJson(
      await deps.ssh(
        opts.ssh,
        reportHostCommand(),
        JSON.stringify({ ...payload, token: "", dryRun: true }),
      ),
    );
    return { applied: false, report: opts.name, steps, hostWouldWrite: probe.wouldWrite };
  }
  const key = stored ?? deps.newKey();
  if (!stored) await deps.setSecret(slot, key);
  const script = `/workers/scripts/${encodeURIComponent(deps.monitor().worker)}`;
  await cf(
    deps,
    "PUT",
    `${script}/secrets`,
    JSON.stringify({ name: binding, text: key, type: "secret_text" }),
    "application/json",
  );
  await upload(deps, await readWorker(deps), current.pingKeys, next);
  const result = lastJson(
    await deps.ssh(
      opts.ssh,
      reportHostCommand(),
      JSON.stringify({ ...payload, token: key, dryRun: false }),
    ),
  );
  return {
    applied: true,
    report: opts.name,
    steps,
    hostWritten: result.written,
    undo: `hatchkit alerts remove-report ${opts.name} --ssh ${opts.ssh}`,
  };
}

export async function removeMonitorReport(
  opts: { name: string; ssh: string; dryRun: boolean },
  deps: MonitorDeps = defaultDeps(),
) {
  const current = await readWorker(deps);
  const binding = current.reportKeys[opts.name];
  if (!binding) throw new Error(`The monitor has no report named ${opts.name}.`);
  const next: ReportKeys = { ...current.reportKeys };
  delete next[opts.name];
  const steps = [
    ...planLines(current, current.pingKeys, next),
    `delete Worker secret ${binding} and the keychain copy`,
  ];
  const payload = { action: "remove", name: opts.name, dryRun: opts.dryRun };
  const host = lastJson(await deps.ssh(opts.ssh, reportHostCommand(), JSON.stringify(payload)));
  if (opts.dryRun)
    return { applied: false, report: opts.name, steps, hostWouldRemove: host.wouldRemove };
  await upload(deps, current, current.pingKeys, next);
  const script = `/workers/scripts/${encodeURIComponent(deps.monitor().worker)}`;
  await cf(deps, "DELETE", `${script}/secrets/${encodeURIComponent(binding)}`);
  await deps.deleteSecret(SECRET_KEYS.securityMonitorReportKey(opts.name));
  return { applied: true, report: opts.name, steps, hostRemoved: host.removed };
}

function print(result: Record<string, unknown>, json: boolean, deps: MonitorDeps) {
  if (json) {
    deps.log(JSON.stringify(result, null, 2));
    return;
  }
  const mark = result.applied ? chalk.green("✓") : chalk.dim("would");
  for (const step of result.steps as string[]) deps.log(`  ${mark} ${step}`);
  for (const [label, key] of [
    ["host files written", "hostWritten"],
    ["host files to write", "hostWouldWrite"],
    ["host files removed", "hostRemoved"],
    ["host files to remove", "hostWouldRemove"],
  ]) {
    const list = result[key] as string[] | undefined;
    if (list) deps.log(`  ${mark} ${label}: ${list.length ? list.join(", ") : "none"}`);
  }
  if (result.firstPublish)
    deps.log(
      result.firstPublish === "accepted"
        ? chalk.green(`  ✓ first report accepted by the monitor (${result.publishedAt})`)
        : chalk.yellow(
            "  ! the first report failed; on the host: journalctl -u hatchkit-health-publisher.service",
          ),
    );
  if (result.undo) deps.log(chalk.dim(`  Undo: ${result.undo}`));
}

export const MONITOR_HOSTS_COMMANDS = [
  "deploy",
  "add-host",
  "remove-host",
  "add-report",
  "remove-report",
];

/** `deploy`, `add-host`, `remove-host`, `add-report`, `remove-report`; returns false for any other subcommand. */
export async function runMonitorHostsCommand(
  sub: string,
  rest: string[],
  deps: MonitorDeps = defaultDeps(),
): Promise<boolean> {
  if (!MONITOR_HOSTS_COMMANDS.includes(sub)) return false;
  let host: string | undefined;
  let ssh: string | undefined;
  let checks: string[] | undefined;
  let binding: string | undefined;
  let group: string | undefined;
  let dryRun = false;
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--json") json = true;
    else if (arg === "--ssh" && rest[i + 1]) ssh = rest[++i];
    else if (arg === "--checks" && rest[i + 1] && sub === "add-host") checks = rest[++i].split(",");
    else if (arg === "--binding" && rest[i + 1] && ["add-host", "add-report"].includes(sub))
      binding = rest[++i];
    else if (arg === "--group" && rest[i + 1] && sub === "add-report") group = rest[++i];
    else if (!arg.startsWith("-") && !host && sub !== "deploy") host = arg;
    else throw new Error(`Unknown argument ${arg}.\nUsage:\n${MONITOR_HOSTS_USAGE}`);
  }
  if (sub === "deploy") {
    print(await deployMonitor(dryRun, deps), json, deps);
    return true;
  }
  if (!host || !ssh) throw new Error(`Usage:\n${MONITOR_HOSTS_USAGE}`);
  if (sub === "add-report" || sub === "remove-report") {
    print(
      sub === "add-report"
        ? await addMonitorReport({ name: host, ssh, group, binding, dryRun }, deps)
        : await removeMonitorReport({ name: host, ssh, dryRun }, deps),
      json,
      deps,
    );
    return true;
  }
  print(
    sub === "add-host"
      ? await addMonitorHost({ host, ssh, checks, binding, dryRun }, deps)
      : await removeMonitorHost({ host, ssh, dryRun }, deps),
    json,
    deps,
  );
  return true;
}
