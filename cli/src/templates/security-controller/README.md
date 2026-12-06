# Security controller (independent monitor Worker)

A Cloudflare Worker outside the VPSs. It does two jobs on a `*/5 * * * *` cron:

1. **VPS monitor.** Each host's `publish-health.py` (timer
   `hatchkit-health-publisher.timer`) posts timestamps and counts to
   `POST /ping/<host>`. The Worker mails when a check goes dark, fails or
   needs attention.
2. **Cloudflare storage watch** (`storage-watch.mjs`, optional). Once a day it
   reads the size of every R2 bucket, Workers KV namespace and D1 database in
   one account. It mails when one passes 80 % of its limit or grows more than
   a set amount in a day.

3. **Pooled digest** (`digest-pool.mjs`, on with `POOL_MAIL=1`). Hosts with
   `alerts.pool` post their open digest items hourly to `POST /digest/<host>`
   (the host's ping key) and send no mail. The Worker mails once a day at the
   digest hour for all hosts: Needs you and Not checked only, merged across
   hosts, nothing on a quiet day. On `WEEKLY_UTC_DAY` (default 0, Sunday) the
   mail also lists Waiting on vendor, Fixed automatically and the raw scanner
   matches. With `POOL_MAIL=1` the VPS monitor's own issues go into that mail
   instead of mailing at once. `GET /open` (READER_KEY or RESOLVER_KEY) lists
   the merged items with IDs; `POST /resolve {ids, note}` (RESOLVER_KEY only)
   hides items for 26 h, after which an item a host still reports comes back
   flagged. Mac side: `hatchkit alerts setup|open|resolve`.

4. **Report sections** (`reports.mjs`). A job on a host adds its own named
   part to the pooled mail: `POST /report/<name>` with that report's key
   (`REPORT_KEYS`). The post is `{schema: 1, title, generatedAt, needs: [item],
   info: [line]}`. `needs` is the report's whole open list: each post replaces
   the last and an empty list clears it. Those items go under Needs you with
   the title in front, get an ID and repeat daily like every other item.
   `info` lines never cause a mail: they wait on the Worker and ride along
   with the next mail under the report's title, at the latest in the weekly
   review, then they are dropped (also after 14 days unsent). Needs
   `POOL_MAIL=1`. `GET /open` lists the waiting lines under `reports`.

All of them send the same mail document as the hosts' digests (`mail-core.mjs`, a
copy of `backups/hatchkit_mail.py`; `cli/test-ops-digest.py` compares them).

Heartbeats carry fixed health metadata only: timestamps, counts, sizes and
resource names. Pooled digest posts also carry finding text (package,
advisory, container name, deadline, command). No application records, logs or
secrets.

A host's ping key writes rows for that host only (`digest-pool.mjs`). The text
of a post is the host's choice, so the Worker keeps a "Run:" command only when
it is one of its own templates (`HOST_COMMANDS`; a template that names a host
must name the poster), removes control characters, never merges a host's row
into one it made itself (monitor issues, report sections), and lets no paste
row open another host's section. A new command in `backups/ops_digest.py`
needs its template there, or the pooled mail shows the row without a command.

## Files

Upload as one ES-module Worker, `worker.mjs` as the main module:

| File | Role |
| --- | --- |
| `worker.mjs` | Entry point; wraps the `send_email` binding |
| `worker-core.mjs` | Pings, VPS sweep, `/status`, `/test` |
| `storage-watch.mjs` | Cloudflare storage watch |
| `digest-pool.mjs` | Pooled digest: `/digest`, `/open`, `/resolve`, the daily and weekly mail |
| `reports.mjs` | Report sections: `/report/<name>` and its storage |
| `mail-core.mjs` | Mail renderer and raw MIME message |

## Bindings

| Name | Kind | Notes |
| --- | --- | --- |
| `STATE` | R2 bucket | `hosts/<host>.json`, `sweep.json`, `storage.json`, `reports/<name>.json` |
| `EMAIL` | send_email | Destination `MAIL_TO` must be a verified Email Routing address |
| `MAIL_FROM`, `MAIL_TO` | variables | |
| `PING_KEYS` | variable | JSON, host → ping-secret binding name, e.g. `{"app-vps":"APP_PING_KEY"}`. A host that owes only some checks: `{"box-1":{"key":"BOX_1_PING_KEY","checks":["files"]}}` |
| `<HOST>_PING_KEY` | secrets | One per host, named in `PING_KEYS` |
| `REPORT_KEYS` | variable | Optional. JSON, report name → key binding name, e.g. `{"dependencies":"DEPENDENCIES_REPORT_KEY"}`; set by `hatchkit alerts add-report` |
| `<NAME>_REPORT_KEY` | secrets | One per report, named in `REPORT_KEYS`. Writes that report, reads nothing |
| `READER_KEY` | secret | Bearer for `GET /status`, `GET /open` and `POST /test` |
| `POOL_MAIL` | variable | `1`: send the pooled digest instead of the monitor's own mail |
| `RESOLVER_KEY` | secret | Bearer for `POST /resolve`; set by `hatchkit alerts setup` |
| `WEEKLY_UTC_DAY` | variable | Optional, 0-6, default 0 (Sunday) |
| `DIGEST_UTC_HOUR` | variable | Optional, default 22 |
| `CF_ACCOUNT_ID` | variable | Storage watch: the account to watch |
| `CF_USAGE_TOKEN` | secret | Storage watch: Account Analytics Read token (below) |
| `STORAGE_LIMITS` | variable | Storage watch: optional limits (below) |
| `STORAGE_DAILY_GROWTH` | variable | Storage watch: optional, default `1GB` |

Keep existing secrets when you upload a new version (`keep_bindings:
["secret_text"]` in the upload metadata, or `wrangler deploy` with the
secrets set once through `wrangler secret put`).

## Hosts and code updates

After the Worker exists with the bindings above, the CLI maintains it. Each
command takes `--dry-run`.

```bash
hatchkit alerts setup --url <https://monitor> --worker <script name>
hatchkit alerts deploy
hatchkit alerts add-host <host> --ssh <target> [--checks files]
hatchkit alerts remove-host <host> --ssh <target>
hatchkit alerts add-report <name> --ssh <target> [--group <unix group>]
hatchkit alerts remove-report <name> --ssh <target>
```

- `deploy` uploads these six modules. It reads the Worker's bindings and
  sends the plain ones back unchanged; secrets stay (`keep_bindings`).
- `add-host` creates the ping key (keychain `security-monitor:ping:<host>`),
  sets it as the secret `<HOST>_PING_KEY`, adds the host to `PING_KEYS`,
  uploads, then installs `publish-health.py`, its units and
  `/etc/hatchkit-security/publisher.json` over SSH and starts the timer.
- `add-report` creates the report's key (keychain
  `security-monitor:report:<name>`), sets it as the secret
  `<NAME>_REPORT_KEY`, adds the name to `REPORT_KEYS`, uploads, then installs
  `publish-report.py` as `/usr/local/bin/hatchkit-publish-report` and
  `/etc/hatchkit-reports/<name>.json` (url and key; root only, or readable by
  `--group`) over SSH. The job then runs
  `hatchkit-publish-report <name> < report.json` with
  `{"title", "needs": [{"what", "detail", "command", "deadline", "flags"}], "info": [line]}`.
  Exit 3 means the report is not set up on that host.
- `--checks files` is for a host with no containers and no backups. It owes
  only the `files` check (AIDE) and holds no mail credentials. The Worker
  refuses a post that carries fewer checks than `PING_KEYS` lists for that
  host, so a host cannot lower its own coverage.

## Storage watch setup

The watch is off until both `CF_ACCOUNT_ID` and `CF_USAGE_TOKEN` are set.
With only one of them, or with invalid `STORAGE_LIMITS`, it reports
"Not checked". It never falls back to healthy.

### 1. Create the read-only token

Dashboard → **Manage Account → Account API Tokens → Create Token → Custom
token** (an account-owned token survives a user leaving the account):

- Name: `hatchkit-storage-watch`
- Permission: Account → **Account Analytics** → Read. Nothing else.
- Account resources: only the account to watch.
- No TTL, or a long one with a calendar reminder: an expired token shows as
  "Not checked" within a day.

The mail names R2 buckets. KV namespaces and D1 databases appear by id,
because the grants that list their names (Workers KV Storage Read, D1 Read)
also read stored values and run SQL. Adding them gives names, but the token
can then read application data, which breaks the boundary above. Look up an
id with `npx wrangler kv namespace list` or `npx wrangler d1 list`.

### 2. Set the Worker settings

```bash
wrangler secret put CF_USAGE_TOKEN --name <worker>
```

Set `CF_ACCOUNT_ID` (32 hex characters) as a plain variable.

### 3. Set limits for what is already large

Defaults are the free-plan limits, used both per resource and for each
kind's account total: R2 10 GB, KV 1 GB, D1 5 GB. On a paid plan these are
billing thresholds, not hard limits, so set your own before the first run,
or the first mail lists every resource that is already above 8 GB.

`STORAGE_LIMITS` is a JSON object. Values are bytes or strings such as
`"50GB"` and `"500MB"` (decimal units):

```json
{
  "r2": "200GB",
  "r2/*": "20GB",
  "r2/example-assets": "100GB",
  "kv/<namespace title or id>": "2GB",
  "d1": "5GB"
}
```

- `r2`, `kv`, `d1`: the account total for that kind.
- `r2/*`, `kv/*`, `d1/*`: the default for one resource of that kind.
- `r2/<bucket>`, `kv/<id>`, `d1/<id>` (or the title/name, if the token can list them): one resource. R2
  buckets with a jurisdiction are named with its prefix, e.g. `eu_backups`.

`STORAGE_DAILY_GROWTH` (default `1GB`) is the growth per day that alerts.
After missed days it is scaled by the days since the last good read.

### When it mails

- A resource or total passes 80 % of its limit, or grows more than
  `STORAGE_DAILY_GROWTH` since the last read: **Needs you**, once per
  crossing. It mails again only after the value falls back and crosses again.
- A read fails: it retries hourly. After 26 hours without a good read (two
  hours if it never had one) it mails **Not checked** once.
- `GET /status` (bearer `READER_KEY`) shows the last state under `storage`.

## App storage

Apps store their data in the same account's R2, KV and D1, so this watch
already sees abnormal growth in any of them. It does not poll app endpoints
for their own quotas: an app enforces those itself, and a token for such an
endpoint often reads the app's records too.
