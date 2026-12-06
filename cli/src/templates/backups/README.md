# Project data backups

Requires Python 3, Docker, GNU tar, and restic 0.16 or newer on the server.
Use a private R2 Standard bucket and a token restricted to object access in that
bucket. EU buckets require the `.eu.r2.cloudflarestorage.com` endpoint.

## Hatchkit integration

Configure the provider with `hatchkit backup configure --config provider.json`.
The input JSON has this shape; input credential files must have mode 0600:

```json
{
  "repositoryBase": "s3:https://ACCOUNT.eu.r2.cloudflarestorage.com/BUCKET",
  "host": {"transport": "tailscale", "target": "root@backup-host", "serverUuid": "COOLIFY_SERVER_UUID"},
  "autoRegister": true,
  "credentialsFile": "/private/path/credentials.json",
  "passwordFile": "/private/path/restic-password"
}
```

`"hosts": {"NAME": {...host, "schedule": "16:00"}}` configures several hosts at
once; the single `"host"` form names its host after the Tailscale hostname.

Hatchkit stores the bucket's S3 access key, secret key, and restic recovery
password in the OS keychain: service `hatchkit`, account
`backups:r2:credentials`. Provider metadata contains no credentials. Keep a
separate secure recovery copy: resetting Hatchkit or losing the Mac must not
lose the only encryption password. Backup keys never enter app environments.

`hatchkit backup install --dry-run` previews the target without reading keys.
`hatchkit backup install` retrieves those keys and sends the maintained runner
and root-only credential files over Tailscale SSH stdin. It preserves registered
sources and refuses a changed repository or recovery password. Dependencies
must already be installed. It does not enable the schedule. It also updates an
existing runner and can apply replacement R2 keys while preserving the password.

With `autoRegister: true`, `hatchkit create` registers standard managed
PostgreSQL/MongoDB/Redis and generated Compose database sources when deploying
to the Coolify server of a configured backup host. It initializes each new encrypted repository and
saves the source mapping under `<config-dir>/backups/<project>.json`. Registration
failure becomes a deferred step with a retry command. Registration precedes the
first successful capture; a manifest policy alone is not evidence of protection.
External databases, custom file mounts, servers without a backup host, existing/adopted projects,
and R2 asset buckets require explicit coverage decisions. Shared services such
as analytics and mailing lists are backed up under their service project.

For existing projects, use `hatchkit backup register --config project.json`,
where the JSON contains `serverUuid` and `project` (one of the project objects
below). `--dry-run` previews the target and sources. Registration is idempotent
and refuses to replace a different existing source policy; `--replace` swaps it.

## More than one backup host

Each host has its own bucket, `<shared-bucket>-<host>`, and a key pair that
reaches only that bucket: root on one host cannot read or delete another
host's backups. `backup install` gives a host without a runner both, and a
recovery password of its own (OS keychain, `backups:r2:host:<name>`).
Each project lives in exactly one host's policy: its restic repository is
`<host bucket>/<project>`, and two hosts writing it would prune each
other's snapshots.

### Hosts set up before per-host buckets

They hold one key pair for one bucket with every project in it.
`backup status` and `doctor` name each such host.

```sh
hatchkit backup isolate --host app-vps --dry-run   # plan, object count
hatchkit backup isolate --host app-vps             # bucket, key, copy, switch
hatchkit backup run --host app-vps                 # then: backup status
hatchkit backup isolate --revoke-shared --dry-run  # once every host moved
```

`isolate` copies the host's repositories server-side with a token that lives
for that run, holds the timer meanwhile, and switches the host only after
the new key reads every repository in the new bucket. The shared bucket is
never changed. A failed run changes nothing on the host; running it again
resumes. The host keeps its recovery password.

### History a host cannot delete

A host's key can delete in its own bucket: restic prunes with it. R2 has no
write-only permission, and a lock rule on the live repository would break
the nightly run. So the copy that survives a compromised host lives in a
second bucket:

```sh
hatchkit backup protect --setup --dry-run   # <shared-bucket>-protected
hatchkit backup protect --setup             # lock + expiry rule, proven by a write
hatchkit backup protect --dry-run           # sizes against the copy limits
hatchkit backup protect                     # weekly; one copy per isolated host
```

Each run copies a host's whole repository tree to
`generations/<id>/repository/<project>/`. A lock rule refuses overwrite and
delete under `generations/` for 90 days to every credential; objects expire
after 120. The token that copies is minted for the run and deleted after
it. No host holds a key for this bucket, and `protect` refuses a host whose
token reaches more than its own bucket. One copy holds at most 2 GiB and
4,000 objects, the bucket 20 GiB (`../protected-recovery/README.md`).
Nothing schedules `protect`: run it weekly. `status` and `doctor` report a
copy older than 8 days. To read a copy, point restic at
`s3:<endpoint>/<protected bucket>/generations/<id>/repository/<project>`
with a read-only token for that bucket and the host's recovery password.
Whoever controls the Cloudflare account can remove the lock rule.

```sh
hatchkit backup hosts
hatchkit backup add-host --name ops-vps --target root@ops-vps \
  --server-uuid COOLIFY_SERVER_UUID --schedule 17:00 --dry-run
hatchkit backup install --host ops-vps --dry-run
```

`add-host` only changes the local config. `--schedule` is the host's daily
start in UTC (default 16:00); start hosts that share a Coolify fleet an hour
apart. `install` writes it into the host's timer. Commands with `--project`
find the project's host by reading every host's policy; `--host` skips that.
`install`, `timer`, `alerts` and `alert-test` need `--host` once there are
several hosts. `status`, `sources`, `run` and `doctor` cover every host.

`register` targets the host whose `serverUuid` matches the registration. When
another host's policy holds the project, registration moves it: it is added to
the new host, then removed from the old one with the policy read before the
add as the guard. If the old host's policy changed in between, the add is
undone and nothing moves. `register --replace` never moves a project.
`remove-host --host NAME` refuses while that host's policy holds a project.

A config written before multi-host support keeps working: its one `host` reads
as a host named after its Tailscale hostname, and the next host change stores
`hosts`. Hatchkit builds from before this change cannot read that config.

## When a database moves or is removed

Each source names its container by an exact selector. When a database moves
(a compose `app-mongo` becomes a Coolify-managed database) or is removed (a
dropped cache, a retired service), the selector matches nothing and that
project's run fails with `state: "source-missing"` and the source names. The
alert email names them too. The run keeps failing on purpose: from the host, a
removed database looks the same as a crashed one, and skipping it would let
retention prune the last snapshots that contain its data.

```sh
hatchkit backup sources [--project NAME] --json   # read-only; exit 1 if stale
```

resolves every source against the running containers and prints the fix for
each stale one. `backup status` and `hatchkit doctor` run the same check, so a
stale source shows up before the nightly run. The fixes:

```sh
# The database moved: point the source at the new container. Only running,
# same-engine containers that no other source backs up are accepted.
hatchkit backup update-source --project NAME --source SOURCE --container NEW --dry-run
# The database was removed on purpose.
hatchkit backup update-source --project NAME --source SOURCE --remove --dry-run
# The whole project is gone. Snapshots stay in the bucket.
hatchkit backup deregister --project NAME --dry-run
```

Drop `--dry-run` to apply. Each change carries the policy it read and the host
refuses it if the policy changed in between. `hatchkit destroy` and
`hatchkit migrate-runtime --cleanup` remove the sources of the Coolify resources
they delete, once the host confirms the containers are gone.
`migrate-runtime` refuses an app that a registered source reads. One case
passes: with `--carry-volume`, a `files` source whose paths all lie inside the
carried Docker volume keeps running unchanged, because the new app mounts the
same volume and the host path stays the same. `--cleanup` leaves such a source
registered.

`hatchkit backup run` starts a full capture. `hatchkit backup status --json`
reads each project's result, missing or stale captures (36 hours), timer state,
and latest full restore drill. This read requires Tailscale access, not keychain
access. The host runs independently of the Mac once the timer is enabled.

`hatchkit backup bundle` remains available to export an explicit host policy
for manual installation. `hatchkit backup plan` reads the current manifest.

Example host config (keep outside application Git repositories):

```json
{
  "repositoryBase": "s3:https://ACCOUNT.eu.r2.cloudflarestorage.com/BUCKET",
  "credentialsFile": "/etc/hatchkit-backups/credentials.json",
  "passwordFile": "/etc/hatchkit-backups/password",
  "projects": [{
    "name": "example",
    "keepLast": 30,
    "sources": [{
      "name": "database",
      "kind": "postgres",
      "selector": {"project": "COOLIFY_RESOURCE_UUID", "service": "postgres"}
    }, {
      "name": "uploads",
      "kind": "files",
      "paths": ["/absolute/upload/path"]
    }]
  }]
}
```

Selectors must match exactly one running container. A container's Compose
project/service labels survive redeployments. Supported database kinds:
`postgres`, `mongo`, `clickhouse`, `redis`. The runner reads database credentials
inside each container. Custom authentication requires an adapter; a failed
source aborts that project's backup and retains its previous generations.

`kuma-mariadb` captures Uptime Kuma v2's embedded MariaDB through its local
socket using a single-transaction SQL dump. Pair it with a file source for
`/app/data`'s host mount and `"exclude": ["mariadb", "run", "error.log"]`.
The file adapter rejects recognized raw database directories so they cannot
silently pass as consistent file backups. SQLite is still copied with its
online backup API. Update source mappings when applications change engines
(see "When a database moves or is removed").

Credentials JSON contains `accessKeyId` and `secretAccessKey`. Both that file and
the restic password file must have mode 0600. Keep a copy of the password and
recovery instructions outside the server, in an existing secure store. Never
put credentials in the manifest, host config, Git, arguments, or logs.

Run `sh install.sh`. Initialize a new project with
`python3 /opt/hatchkit-backups/runner.py init --project example`, then run
`python3 /opt/hatchkit-backups/runner.py run --project example`. Initialization
is separate from backup so an authentication failure never resets a repository.

After the first verified backups and an isolated database restore, enable the
timer with `hatchkit backup timer --enable [--host NAME]` (or
`systemctl enable --now hatchkit-backups.timer` on the host). It refuses until
every registered project has a fresh verified capture. The default schedule runs
daily from 16:00–16:15 UTC (03:00–03:15 AEDT), outside release hours; a host's
`schedule` moves it. Inspect `runner.py status`, `systemctl status
hatchkit-backups.service`, and `journalctl -u hatchkit-backups.service`. Connect
the failed-service status to the operator's existing monitoring or enable email
alerts below. The installer preserves existing alert settings and timer state.

Run `hatchkit backup restore-check [--project example]` (on the host:
`python3 /opt/hatchkit-backups/restore-check.py`) for the maintained restore drill. It verifies archive member checksums and
restores native exports into disposable Docker containers with `--network none`,
no published ports, existing images only, and CPU/memory limits. It checks SQLite
integrity from restored files, removes its containers and volumes, and writes
`/var/lib/hatchkit-backups/restore-check-all.json`. This requires enough free
host resources and does not modify production data. The initial rollout checks
every configured source; daily jobs verify downloaded bytes without starting
restore containers. Repeat native drills after engine upgrades or source changes.

Each project has a separate encrypted restic repository. Every run creates
native database exports and consistent SQLite copies, uploads an archive,
downloads it and checks its SHA-256, then keeps the configured verified snapshots (30 by default for new policies) and
prunes unreferenced data. One snapshot beyond the configured `keepLast` count exists briefly before verification
and pruning. Failures never prune previous snapshots. File archives can fail if
files change while copied; retry after quiescing the relevant writer.

PostgreSQL uses `pg_dumpall` including roles. MongoDB briefly locks writes for a
consistent dump; a watchdog unlocks after ten minutes if the process is lost.
ClickHouse uses its native `BACKUP ALL` File archive; its configuration must
allow the relative `backups` path. Redis uses a replication RDB. These exports
are consistent per engine; related PostgreSQL and ClickHouse databases are not
one atomic transaction. Coordinate application writes if that is required.

Restore into an isolated environment first. Supply the same restic credentials,
password file, and project repository, then `restic snapshots` and `restic dump
SNAPSHOT /project.tar > project.tar`. Extract into an empty directory. The
manifest records engine image versions, original paths, sizes and checksums.
Restore PostgreSQL SQL with `psql`, Mongo archives with `mongorestore --archive
--gzip`, ClickHouse archives with native `RESTORE`, and Redis with its RDB
startup flow. Keep restore containers off production networks and ports.

To add a project, register every live data source in the host config, initialize
that project's repository, and complete the same backup/restore checks. Extra
or duplicate database resources should not replace the application's actual
data store. The runner deliberately does not guess which stores are disposable.

Rollback: `systemctl disable --now hatchkit-backups.timer`. Stop an active backup
through systemd if needed; allow its cleanup/watchdog to release any Mongo write
lock. Disabling the timer leaves retained backups and credentials intact.

## Failure email alerts

After installing the current bundle, use the existing SES provider in Hatchkit:

```sh
hatchkit backup alerts --to owner@example.com --from noreply@mail.example.com --dry-run
hatchkit backup alerts --to owner@example.com --from noreply@mail.example.com
hatchkit backup alert-test
```

The sender must already be verified in SES and permitted by its sending policy.
`alerts` reads the existing SES credential from OS Keychain, derives an SMTP
password, and sends it over Tailscale stdin to
`/etc/hatchkit-backups/alert-smtp.json` (0600). The SES API secret stays in
Keychain. Recipients and the credential-file path are stored in the host policy;
credentials never appear in command arguments, project manifests, or logs.
Re-run `alerts` after rotating SES credentials or changing the destination.

A failed backup systemd unit starts `hatchkit-backup-alerts.service` immediately.
The hourly `hatchkit-backup-alerts.timer` also checks for failed/missing project
captures, captures older than 36 hours, and an inactive daily backup timer.
Newly registered projects are included automatically. A new failure mails at
once; a restore-drill issue waits for the digest. Open issues repeat in the daily
digest and leave it when they clear, so no further mail means an issue cleared.
Normal success sends no mail. SMTP failures leave the alert retryable at the next
hourly check. `alert-test` sends one clearly labeled test without changing backup
results or the alert's failure state.

### Daily digest

The same hourly service runs `ops_digest.py`, so a host with alert mail needs no
new unit. At about 09:00 Sydney time it reads the status files of the backup, update
watch, host integrity and file integrity checks and sends at most one mail. A day
with nothing open sends none. A failed send retries at the next hourly run. The state
is `digest-status.json`; it holds no findings. The independent monitor reports a
digest that fails or stops running.

Unreviewed scanner matches cause a digest only for the weekly review, after 09:00 on
Monday in Sydney. A new vendor-blocked item causes one digest, then waits for that
review. Any other open item appears daily.

`hatchkit_mail.py` renders every Hatchkit alert: text plus HTML, the shared theme,
and the icon as a CID part. `security-controller/mail-core.mjs` is its Worker copy;
`cli/test-ops-digest.py` checks that both produce the same bytes. Each host sends its
own digest because package findings do not cross the Worker's metadata boundary.

`backup status` includes alert configuration, last accepted notification/check,
alert timer state, and whether the alert service itself failed. Acceptance by
SMTP is not proof of inbox delivery. This monitor runs on the backup host;
whole-host outages and loss of outbound connectivity need external monitoring.

The host config may also be set manually with
`"alerts": {"enabled": true, "to": "owner@example.com", "from": "Hatchkit Alerts <noreply@mail.example.com>", "smtpFile": "/etc/hatchkit-backups/alert-smtp.json"}`.
The private SMTP JSON contains `host`, `port`, `username`, `password`, and
`tls` (`starttls` or `tls`, both with certificate validation).

To disable email only, set `alerts.enabled` to false in the host policy and run
`systemctl disable --now hatchkit-backup-alerts.timer`. Backup scheduling and
stored recovery points stay intact. The normal bundle/install includes and
maintains these alert scripts and units.

## Project package scripts and selectable recovery

New scaffolds and `hatchkit update` add `backup:status`, `backup:list`, and
`backup:restore` to the root package.json, with the backup project name explicit.
Existing custom scripts are preserved and reported. For a focused retrofit,
run `hatchkit backup scripts --project NAME --dry-run`, then the same command
without `--dry-run` from the project directory. Hatchkit must be installed on PATH.
No credentials are written into package.json. Static/unregistered projects have
scripts too; registration and a successful capture are still required.

```sh
pnpm backup:status
pnpm backup:list
pnpm backup:restore
# Select an explicit verified snapshot without a terminal picker:
pnpm backup:restore --snapshot SNAPSHOT_ID --dry-run --json
```

The picker lists verified snapshots newest first. Noninteractive recovery requires
an explicit `--snapshot`; it never silently chooses latest. `--dry-run` lists and
checks the selection without downloading archives or starting containers.
Update the host bundle with `hatchkit backup install` before using snapshot and
recovery commands. Installing is a separate, authorized host operation.

Recovery downloads the selected archive into a new 0700 directory under
`/var/lib/hatchkit-backups/recovery/`, verifies file checksums, and imports each
native database into a bounded, network-isolated container using an existing
engine image. Successful containers are stopped and retained, with their IDs,
source results and exact cleanup scope in `recovery.json`. Failed imports remove
their container; earlier successful imports and files remain in the report.
No application is stopped, production database replaced, or traffic moved.
The backup/pruning lock prevents a concurrent scheduled capture during recovery.

This is data recovery, not an automatic production cutover. Inspect the result,
confirm the application's matching code/schema version, identify its actual live
store, pause writes, preserve the current state, then review the engine-specific
import or volume switch before changing production. Shared-service restores can
affect several applications. Do not import a whole shared-service dump into one
client project's database. File archives preserve original metadata and symlinks;
the safe inspection copy deliberately extracts regular files only. Use the
retained original archive when planning a metadata-preserving file recovery.

### Weekly native recovery drills

The bundle includes `hatchkit-restore-check.service` and `.timer`. Enable the timer after an initial successful full drill. It restores every registered project serially into disposable, network-isolated database containers, checks checksums/SQLite integrity and records native import results plus elapsed time. It publishes no ports and mounts no production data. Keep the source engine image IDs available; a missing image fails visibly rather than pulling an unreviewed replacement.

The weekly timer uses Sunday 02:00 UTC with up to one hour jitter. Its independent freshness limit is nine days. Once the drill units are installed, backup alerts also report failed/missing/stale project restores and a stopped drill timer. A native engine import does not prove full application startup; run application recovery checks separately, especially before changing a database-backed runtime.
