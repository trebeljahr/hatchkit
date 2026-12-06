import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hostState, isolateBackupHost } from "./isolation.js";
import {
  backupHost,
  backupHostCredentials,
  backupHostExec,
  backupProvider,
  DEFAULT_BACKUP_SCHEDULE,
  hostIsolated,
  hostRepositoryBase,
} from "./provider.js";

// The payload travels only over Tailscale SSH stdin. Secrets never become argv,
// application env variables, provider metadata, or generated project files.
const INSTALL = `import fcntl,json,os,pathlib,subprocess,sys,tempfile
os.umask(0o077)
payload=json.load(sys.stdin)
root=pathlib.Path('/etc/hatchkit-backups')
root.mkdir(mode=0o700,exist_ok=True)
with (root/'.register.lock').open('w') as lock:
 fcntl.flock(lock,fcntl.LOCK_EX)
 config_path=root/'config.json'
 config=json.loads(config_path.read_text()) if config_path.exists() else {'repositoryBase':payload['repositoryBase'],'credentialsFile':str(root/'credentials.json'),'passwordFile':str(root/'password'),'projects':[]}
 if config['repositoryBase']!=payload['repositoryBase'] or config['credentialsFile']!=str(root/'credentials.json') or config['passwordFile']!=str(root/'password'):
  raise SystemExit('Existing backup location differs; no credentials were changed')
 credentials=payload['credentials']
 password_path=root/'password'
 if password_path.exists() and password_path.read_text().strip()!=credentials['password']:
  raise SystemExit('Recovery password differs; existing backup access was preserved')
 timer=pathlib.Path('/etc/systemd/system/hatchkit-backups.timer')
 before=timer.read_text() if timer.exists() else None
 with tempfile.TemporaryDirectory(prefix='hatchkit-backup-install-') as temp:
  temp=pathlib.Path(temp)
  for name,content in payload['files'].items():
   if name not in ('alerts.py','hatchkit_mail.py','ops_digest.py','hatchkit-backup-alerts.service','hatchkit-backup-alerts.timer','runner.py','register.py','restore-check.py','recovery.py','install.sh','hatchkit-backups.service','hatchkit-backups.timer','hatchkit-restore-check.service','hatchkit-restore-check.timer','hatchkit-python-cache.conf'):
    raise SystemExit('Unexpected installer file')
   (temp/name).write_text(content)
  (temp/'config.json').write_text(config_path.read_text() if config_path.exists() else json.dumps(config,indent=2)+'\\n')
  subprocess.run(['sh',str(temp/'install.sh')],check=True,stdout=subprocess.DEVNULL)
  key_path=root/'credentials.json'
  key_path.write_text(json.dumps({'accessKeyId':credentials['accessKeyId'],'secretAccessKey':credentials['secretAccessKey']})+'\\n')
  key_path.chmod(0o600)
  if not password_path.exists(): password_path.write_text(credentials['password']+'\\n')
  password_path.chmod(0o600)
print(json.dumps({'installed':True,'scheduleChanged':before is not None and before!=payload['files']['hatchkit-backups.timer'],'credentials':'root-only host files; recovery copy in OS keychain'}))
`;

/** The timer unit with the host's daily start. Hosts sharing a Coolify
 *  fleet start an hour apart, so two captures never compete for it. */
export function backupTimer(unit: string, schedule: string): string {
  if ((unit.match(/^OnCalendar=.*$/gm) ?? []).length !== 1)
    throw new Error("hatchkit-backups.timer must have exactly one OnCalendar line.");
  return unit.replace(/^OnCalendar=.*$/m, `OnCalendar=*-*-* ${schedule}:00 UTC`);
}

export async function installBackupHost(dryRun = false, hostName?: string) {
  let host = backupHost(hostName);
  const schedule = host.schedule ?? DEFAULT_BACKUP_SCHEDULE;
  const summary = {
    host,
    schedule: `daily ${schedule} UTC (+ up to 15 min); the installer does not enable the timer`,
  };
  const sharedWarning = `${host.name} holds the key pair every older backup host shares. Move it to its own bucket: hatchkit backup isolate --host ${host.name} --dry-run`;
  if (dryRun)
    return {
      ...summary,
      repositoryBase: hostRepositoryBase(backupProvider(), host),
      storage: hostIsolated(host)
        ? "the host's own bucket and key pair"
        : "a host without a runner gets its own bucket and key pair first; a host that has one keeps the shared key pair until hatchkit backup isolate",
      applied: false,
      scheduleChanged: false,
    };
  // A new host never receives the shared key pair (backups/isolation.ts).
  if (!hostIsolated(host) && !(await hostState(host)).installed) {
    await isolateBackupHost(host.name, false);
    host = backupHost(host.name);
  }
  const provider = backupProvider();
  const directory = fileURLToPath(new URL("../templates/backups/", import.meta.url));
  const files = Object.fromEntries(
    [
      "alerts.py",
      "hatchkit_mail.py",
      "ops_digest.py",
      "hatchkit-backup-alerts.service",
      "hatchkit-backup-alerts.timer",
      "runner.py",
      "register.py",
      "restore-check.py",
      "recovery.py",
      "install.sh",
      "hatchkit-backups.service",
      "hatchkit-backups.timer",
      "hatchkit-restore-check.service",
      "hatchkit-restore-check.timer",
      "hatchkit-python-cache.conf",
    ].map((name) => [name, readFileSync(`${directory}/${name}`, "utf8")]),
  );
  files["hatchkit-backups.timer"] = backupTimer(files["hatchkit-backups.timer"], schedule);
  const payload = {
    repositoryBase: hostRepositoryBase(provider, host),
    credentials: await backupHostCredentials(host),
    files,
  };
  const script = Buffer.from(INSTALL).toString("base64");
  return {
    ...summary,
    host,
    ...(hostIsolated(host) ? {} : { warning: sharedWarning }),
    ...JSON.parse(
      await backupHostExec(
        host,
        `python3 -c 'import base64;exec(base64.b64decode("${script}"))'`,
        JSON.stringify(payload),
      ),
    ),
  };
}
