/*
 * cli/src/secrets/global/backup-hosts.ts — the backup hosts as a
 * consumer of the global SES key.
 *
 * `hatchkit backup alerts` writes the SMTP login derived from the global
 * SES key into `/etc/hatchkit-backups/alert-smtp.json` on a backup host
 * (root, 0600). The file is no env var and no Coolify setting, so the
 * rotation's project and app fan-out never saw it: after the old key was
 * revoked, every alert mail of that host failed to log in, and the mail
 * that would have said so is the one that could not be sent.
 *
 * Same rules as the other consumers:
 *   · a host is rewritten only when its file logs in with the OLD key,
 *     so a host on another account is left alone;
 *   · only `username` and `password` change; host, port and TLS mode
 *     stay as they are;
 *   · a host that cannot be reached or written is `failed`, which holds
 *     the revoke (the orchestrator's rule for every failed consumer);
 *   · the plan (`--dry-run`) reads the file's login name over the same
 *     SSH path and writes nothing.
 *
 * The password travels on stdin to a root-only file. The host's answer
 * holds booleans only; nothing here logs a value.
 */

import type { BackupHost } from "../../backups/provider.js";
import { redactErrorMessage } from "../audit.js";
import type { ConsumerAuditEntry } from "./types.js";

export const ALERT_SMTP_FILE = "/etc/hatchkit-backups/alert-smtp.json";

/** Runs on the host. stdin: {old, username, password?}. With a password
 *  it rewrites a file that logs in with `old`; without one it only
 *  reports. Prints {present, matchesOld, onNew, written}. The path is a
 *  parameter only so the test can run the real script on a temp file. */
export function alertSmtpHostScript(path: string = ALERT_SMTP_FILE): string {
  return `import json,os,pathlib,sys
os.umask(0o077)
p=json.load(sys.stdin)
path=pathlib.Path(${JSON.stringify(path)})
out={'present':False,'matchesOld':False,'onNew':False,'written':False}
if path.exists():
 smtp=json.loads(path.read_text())
 out['present']=True
 out['matchesOld']=smtp.get('username')==p['old']
 out['onNew']=bool(p.get('username')) and smtp.get('username')==p.get('username')
 if out['matchesOld'] and p.get('password'):
  smtp['username']=p['username']
  smtp['password']=p['password']
  temp=path.with_name(path.name+'.tmp')
  temp.write_text(json.dumps(smtp)+'\\n')
  temp.chmod(0o600)
  temp.replace(path)
  out['written']=True
print(json.dumps(out))
`;
}

export interface BackupHostSmtpDeps {
  /** The configured backup hosts; empty when backups are not set up. */
  hosts(): BackupHost[];
  /** Run a command on a host with `input` on stdin; resolves stdout. */
  exec(host: BackupHost, command: string, input: string, timeoutMs: number): Promise<string>;
}

const hostCommand = (): string =>
  `python3 -c 'import base64;exec(base64.b64decode("${Buffer.from(alertSmtpHostScript()).toString("base64")}"))'`;

const entryFor = (host: BackupHost): ConsumerAuditEntry => ({
  kind: "service",
  name: `backup host ${host.name} alert mail`,
  keys: ["alert-smtp.json username", "alert-smtp.json password"],
  status: "planned",
});

async function ask(
  deps: BackupHostSmtpDeps,
  host: BackupHost,
  payload: { old: string; username?: string; password?: string },
): Promise<{ present: boolean; matchesOld: boolean; onNew: boolean; written: boolean }> {
  const raw = await deps.exec(host, hostCommand(), JSON.stringify(payload), 30_000);
  const line = raw.trim().split("\n").at(-1) ?? "";
  const parsed = JSON.parse(line) as Record<string, unknown>;
  return {
    present: parsed.present === true,
    matchesOld: parsed.matchesOld === true,
    onNew: parsed.onNew === true,
    written: parsed.written === true,
  };
}

function hostsOrNone(deps: BackupHostSmtpDeps): BackupHost[] {
  try {
    return deps.hosts();
  } catch {
    // Backups not configured on this machine: no such consumer.
    return [];
  }
}

const unreachable = (host: BackupHost, err: unknown): string =>
  `could not read ${ALERT_SMTP_FILE} on ${host.name}: ${redactErrorMessage((err as Error).message).split("\n")[0]}`;

/** What a rotation would do on each backup host. Reads only. */
export async function planBackupHostSmtp(
  deps: BackupHostSmtpDeps,
  oldUsername: string | undefined,
): Promise<ConsumerAuditEntry[]> {
  const out: ConsumerAuditEntry[] = [];
  for (const host of hostsOrNone(deps)) {
    const base = entryFor(host);
    if (!oldUsername) {
      out.push(base);
      continue;
    }
    try {
      const state = await ask(deps, host, { old: oldUsername });
      if (!state.present) {
        out.push({ ...base, status: "unchanged", reason: "alert mail is not set up on this host" });
      } else if (!state.matchesOld) {
        out.push({ ...base, status: "unchanged", reason: "does not log in with the old key" });
      } else {
        out.push({ ...base, reason: "logs in with the old key" });
      }
    } catch (err) {
      // The real run would fail here too and hold the old key: say so now.
      out.push({
        ...base,
        status: "skipped",
        reason: `${unreachable(host, err)}. A real run holds the old key until this host is updated`,
      });
    }
  }
  return out;
}

/** Give every backup host that logs in with the old key the new login. */
export async function swapBackupHostSmtp(
  deps: BackupHostSmtpDeps,
  login: { oldUsername: string; username: string; password: string },
): Promise<ConsumerAuditEntry[]> {
  const out: ConsumerAuditEntry[] = [];
  for (const host of hostsOrNone(deps)) {
    const base = entryFor(host);
    try {
      const state = await ask(deps, host, {
        old: login.oldUsername,
        username: login.username,
        password: login.password,
      });
      if (state.written) {
        out.push({ ...base, status: "updated", files: [ALERT_SMTP_FILE] });
      } else if (!state.present) {
        out.push({ ...base, status: "unchanged", reason: "alert mail is not set up on this host" });
      } else if (state.onNew) {
        out.push({ ...base, status: "unchanged", reason: "already on the new key" });
      } else {
        out.push({ ...base, status: "unchanged", reason: "does not log in with the old key" });
      }
    } catch (err) {
      // Unknown state: the host may still send with the old key.
      out.push({
        ...base,
        status: "failed",
        reason: `${unreachable(host, err)}. Run \`hatchkit secrets rotate --global ses --resume\` when the host answers`,
      });
    }
  }
  return out;
}
