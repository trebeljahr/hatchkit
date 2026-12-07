# Alert mail

The watcher writes the full ledger on every run and mails only a crash or a new
urgent finding: known exploited, or critical with explicitly affected internet
exposure. An urgent finding announced once is announced again only if it clears and
returns. Everything else reaches the owner through the host's daily digest
(`backups/ops_digest.py`). Advisory changes and overdue repeats no longer send their
own mail. This changes when mail is sent, not what is recorded: deadlines never reset,
and skipped checks appear under Not checked and bypass the weekly review gate.

The watcher records, per running container, how a reported package fix reaches
it (`containerFixPaths`): `automatic` (a service-patches target), `host-rebuild`
(an image built on the host, `localhost/...`), `app-pipeline` (a Coolify
application, shipped by its own repository) or `upstream` (the vendor's next
image). The weekly review lists only the middle two under Needs you, host
rebuilds first; fixes that arrive by themselves wait with the advisories that
have no fix. Every row and deadline stays in the ledger either way.

# Reviewed image applicability

Runtime trust checks probe actual `php -v` and `php-fpm -v`, separately from
image tags. The known `coolify` controller requires both probes; missing or
unrecognized output is incomplete coverage. Optional binaries absent from
unrelated containers are normal. Supported PHP2Shell floors are 8.2.35,
8.3.36, 8.4.27 and 8.5.12; an affected binary keeps its 24-hour advisory clock
through a still-affected upgrade. Other branches require an explicit supported
release/backport review. This does not discover differently named SAPIs or
establish application reachability. Review the separate October 23 session
upload-progress advisory and actual web-SAPI configuration too; a version floor
alone does not establish that configuration predicate.

Application dependency review must compare source-audit results with the final
image and actual enabled features. Multi-workspace production graphs can include
docs tools and optional peers that the server never executes. Check existing
image reports for the GHSA before creating a duplicate feed. Raw matches remain
visible while applicability is reviewed; they are not incident counts.

Confirm that a proposed fixed release is published. If the registry cannot
supply the advisory's suggested version, preserve its deadline and record the
missing fix plus vendor mitigation/review expiry. Test an upstream-supported
worker or adapter branch against its actual build/protocol before pinning it.
Authentication updates also require matching integration versions, replay and
2FA checks, and review of custom verification-identifier hooks. Use synthetic
accounts to prove OAuth state cannot act as a Magic Link and cannot consume
another flow's state. Restart pending links/flows as the vendor requires.

Public RCE/authentication-bypass notices need immediate operator applicability
review. Positive exposure ingestion is not yet automatic. Keep named ownership,
evidence and expiry; only use automated assessments with an implemented, tested
predicate. Never add an unsupported predicate or broad severity exemption to
silence a notification. The weekly raw queue does not replace urgent review.

Host Tailscale coverage includes its [vendor security bulletin RSS](https://tailscale.com/security-bulletins/index.xml)
as well as GitHub advisories. The required security floor is 1.104.4. Vendor
notices are maintenance review items with a 24-hour deadline; their high review
priority does not invent a vendor severity, exploitation claim or enabled
SSH/Serve feature. Confirm each feature's applicability. The bounded one-hour
cache preserves retrieval times. Missing, oversized, malformed, duplicate,
wrong-origin, future-dated or regressed feeds fail visibly. New unsupported
notice wording remains incomplete coverage for manual review. Reviewed older
notice wording through TS-2026-013 remains covered by the existing floor;
do not treat an empty GitHub advisory list as successful vendor coverage.

Keep the vendor RSS bound separate from larger JSON catalogs: 1 MiB for the
Tailscale feed and 8 MiB for JSON downloads. CISA's real catalog exceeds 1 MiB.
An oversized or unreadable catalog must remain missing coverage, never an empty
successful result. Exercise that larger-catalog case before deploying feed work.

Patch the access daemon one host at a time. Retain authenticated old/new
packages and private recovery state on the original host, run the update in
a transient system service that survives SSH disconnection, and reconnect over
the existing tailnet. Verify actual version, node identity/preferences/Serve,
container starts and containment, firewall and normal checks before the second
host. The file-integrity check accepts an AIDE diff by itself only when every
added or changed file matches, in content, mode and owner, its owning package's
`.deb` as `apt-get download` fetches and verifies it against the signed archive
index, and directories changed only their timestamps. Removed files, foreign or
shared files, conffile edits, diversions and failed downloads still mail for
review and keep the old baseline; the previous baseline is kept on disk.

The optional `/etc/hatchkit-security/image-assessments.json` is root-owned mode
0600. Start from the empty example. Reviews are explicit operator decisions;
feed text cannot create or extend one. Raw findings, severities, first-seen
timestamps and deadlines remain in the private ledger.

Image-package deadlines follow one host-level advisory/package identity across
affected versions, images and rolling container names. Raw version rows remain
separate. Migration from older per-version identities keeps the earliest clock
and deadline and combines any known-exploited classification, regardless of row
order. An upgrade that remains affected does not restart its patch window or
carry a version-bound applicability assessment to the new version.

The supported `busybox-static-httpd-awk-ash-v1` predicate covers only
CVE-2026-38753, CVE-2026-38754 and CVE-2026-38755. Bind a review to the exact
container name, immutable image ID, `busybox` package/version and advisory IDs.
Supply a named owner, reason, primary HTTPS evidence, `reviewedAt` and
`expiresAt` no more than seven days later. Duplicate/overlapping reviews fail.

A review renews itself for another seven days in its last day, and only while
its exact container, image, command and read-only content still verify, no
scanner row reports a fixed release and nothing is known exploited or exposed.
Otherwise it lapses into Not checked for a person, as before. The renewed entry
keeps its owner (marked auto-renewed), reason and evidence and names the review
it replaced; the digest lists it under Fixed automatically. The watcher records
the rewritten file's hash in `/var/lib/hatchkit-backups/review-renewal.json`,
and the file-integrity check accepts that file change only with that hash.
Coolify creates the busybox error-page container itself and recreates it on a
proxy restart, so replacing its image is not a durable fix.

Every run verifies the fixed direct `httpd` command, image and read-only
`/www` mount. The host-admin-owned content directory must contain only regular,
non-executable, non-group/world-writable 503/maintenance HTML files. Scripts,
CGI directories, symlinks, HTTP configuration overrides and unexpected paths
invalidate the review. The current fleet's trusted host-admin UIDs are 0/1000;
review that predicate before adapting it to another host.

A current assessment leaves its raw matches visible and removes them from the
unreviewed weekly maintenance queue (the digest's weekly review). Expiry or a changed live boundary becomes
incomplete coverage and bypasses the weekly gate. Resolved findings do not leave
stale-review alerts behind. Known exploitation and explicitly affected internet
exposure always bypass assessments. Add a separately reviewed predicate for a
different vulnerability or execution context; never broaden this one by editing
advisory lists. Keep the review file under manual AIDE baseline review too.

Fixture checks:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 cli/test-image-assessments.py
PYTHONDONTWRITEBYTECODE=1 python3 cli/test-update-watch.py
```

Before reporting them, the watcher installs pending trusted Ubuntu security
updates itself: it runs the host's own `unattended-upgrade` (same origins,
blacklist and needrestart policy as the nightly job) in the transient unit
`hatchkit-host-security-upgrade`, outside the watcher's memory limit, then
re-reads the security pocket. Installed packages appear under Fixed
automatically; what remains stays a finding. Pinned packages are left alone, and
a failed upgrade is reported as Not checked. File-integrity accepts the new files
only when they match the signed packages.

A pending trusted APT update is an actionable maintenance item, even when a
runtime's embedded copy was already patched. Review the current vendor notice:
the APT review priority is not a CVE severity assessment. Public code execution
uses the 24-hour patch-or-isolate target. Pin the reviewed package set, retain
authenticated recovery artifacts, patch hosts serially, restart identified
consumers and verify the actual running image inventory separately. Refresh this
watcher after successful validation so resolved host findings clear without
resetting continuing image/advisory deadlines. Keep LLM review paused when the
operator has paused it; deterministic checks and external freshness alerts remain
independent of that reviewer.

Runtime trust inspection reads known public CA bundles through the local Docker
archive API, so an image needs no `cat` or shell for those files. Requests have
a deadline and byte bounds; the parser accepts one regular expected-name file
without extracting it. Directories, hard links, sparse files, unexpected entries,
oversize archives and malformed PEM make coverage incomplete. A symbolic alias
is never followed: it is deduplicated only when its known public target was
independently read as a regular file. Arbitrary paths returned by an executable
are rejected without a read or raw diagnostic in reports.

The version inventory also includes CoreDNS and Coolify Sentinel. These roles
require the real CoreDNS version command or Sentinel's documented public local
version endpoint; an unreadable probe cannot fall back to an image tag. They use
their upstream repository advisory/release feeds with the existing bounded cache
and backoff. This adds visibility, not an automatic upgrade or finding suppression.
Existing raw-package clocks, weekly review and urgent/missed-run behavior stay
in force. Known-path CA inspection does not inventory custom application stores,
embedded roots or a program's TLS verification behavior; review those separately.

For an app dependency match, inspect the full local report's artifact locations
before choosing the source repository or override. A package under global npm
is a different installation from the app's traced production package. Review
vendor platform/feature conditions against the real deployed configuration and
record evidence without claiming scanner matches are incidents.

Qualify a dependency/lockfile patch with the app's existing native tests,
typechecks, production build and release/recovery contracts using synthetic
configuration. Preserve qualified deployment controls and persistent paths.
Verify the new immutable image and actual installed versions, then scan the
final image and refresh the watcher. Do not close a finding based only on a
source commit, reset continuing deadlines or suppress unrelated bundled copies.
Git publication and protected-record uploads retain their separate approval
boundaries; a maintenance request does not silently grant either.

Route image-scan and advisory-watcher failures to their own named handlers. An image inventory invalidated by a deployment must identify the image service and its retry, not claim the update watcher crashed or that no checks ran. Preserve the previous complete ledger and the failed attempt separately; the independent monitor still reports incomplete coverage.

The image timer checks coverage every 15 minutes with up to one minute of
jitter. Its read-only `--needs-refresh` condition skips the scanner and watcher
when the same immutable images and workload names already have current coverage.
Changed or removed images, rolling names, failed attempts, malformed provenance,
24-hour-old image reports and a ledger 23 hours old require a refresh. This keeps
database review daily without rescanning unchanged images every quarter hour.
An unavailable Docker inventory returns ExecCondition 255 and fails visibly;
only verified current coverage returns the normal skip code 1. Existing resource
limits, scan locking, failed-attempt evidence and notification deadlines remain.

For a database image's library-only patch, verify the database binary hash is
unchanged and enumerate the exact package delta. Qualify native dump/restore,
restart, current-data downgrade and reapplication on a synthetic volume first.
Capture the registered backup on the original host before deployment. Change
only the image in both native Compose documents, compare parser output in a
rolled-back transaction, deploy only that database component, then verify its
original volume, prior credential values, resources and application queries.
Review any native metadata additions explicitly. Enroll the qualified image in
the existing exact-image policy and review AIDE differences before accepting a
new baseline. A retained image alone is not a tested recovery path.

Put a meaningful regression in the application's existing publication gate.
Where native server modules matter, run compiled tests in the Linux build stage
before pruning dev dependencies, using synthetic configuration and bounded
concurrency. A failing test must stop image publication. Check both the repaired
failure path and normal requests; qualify crash regressions only on disposable
localhost fixtures, never a live workload. Source tests do not replace final
image scanning or deployment-policy checks.

Inspect a fresh production dependency closure too: in-place pruning can leave
orphaned development packages in pnpm's virtual store. Preserve legitimate
production peers and qualify native modules after any clean installation.
Skipped install scripts require an explicit, reviewed native rebuild. Pin the
manager in independently installed subprojects and verify overrides took effect.
Rolling tests should prove a late in-flight response finishes and its idle
keep-alive socket retires within the existing shutdown budget, with clean exit
and preserved state on the surviving replica.

# App image fixes

No host starts a GitHub workflow: no host holds a GitHub token. Fixes reach an
app image through the repository's own pipeline:

- Debian/Alpine packages: the runtime stage runs `apt-get upgrade` (or
  `apk upgrade`) and the push build uses no layer cache, so every deploy takes
  today's packages. Remove the base image's global npm/npx from the runtime
  stage when the app never runs them; their bundled packages are scanned too.
- npm dependencies: `cli/src/templates/dependency-updates/` holds a
  `dependabot.yml` (grouped minor/patch updates weekly after a 7-day cooldown,
  grouped security fixes as they appear, no majors) and a daily
  `dependency-updates.yml` that tests the oldest grouped Dependabot PR,
  squash-merges it and starts `build-and-deploy`. It leaves a PR that changes
  anything but `package.json` files and lockfiles for a person. Turn on Dependabot alerts and
  security updates for the repository too.
- An app nobody pushes to: run `cli/src/templates/base-refresh/base-refresh.yml`
  by hand. It rebuilds the live commit on a fresh base, deploys it after tests and
  health checks, and restores the previous image on failure.

The scanner keeps reporting what is still there; nothing here resets a deadline.

# Automatic service patches (Traefik, Uptime Kuma, Postgres, Redis, Valkey, MongoDB, discovery broker)

`service-patches.py` applies patch releases (same major.minor, higher patch) of
Coolify's proxy (Traefik) and Uptime Kuma, and new builds of the official
Postgres images that shared services and standalone databases run. For Postgres a
patch is a higher minor of the running major (18.6 -> 18.7) or Docker Hub's
rebuild of the running `X.Y-alpine` tag (a new digest, usually Alpine package
fixes); the compose must name `postgres:X.Y-alpine@sha256:…`. Never a major
jump, never an app image (those ship through the app's own pipeline).

Redis, Valkey and MongoDB (`kind: redis | valkey | mongo`) take a higher patch
of the running major.minor (7.2.16 -> 7.2.17, 7.0.45 -> 7.0.48) or Docker Hub's
rebuild of the running `X.Y.Z` tag. Never another minor: MongoDB changes its
feature compatibility version per `X.Y`, Redis and Valkey may change the RDB
format. The running version comes from the server binary (`redis-server
--version`, `mongod --version`) and the variant from the container (`-alpine`
when `/etc/alpine-release` exists), so the compose may still name a floating
tag or a bare digest (`redis:7.2`, `mongo:9`, `mongo@sha256:…`). The first
patch rewrites the line to `X.Y.Z@sha256:…`; a tag that is current but not
pinned is pinned once ("pins the running tag by digest"). Only official images
(`redis`, `valkey/valkey`, `mongo`) are accepted. Redis needs 7.0 or newer
(`PEXPIRETIME`).

The discovery broker (`kind: discovery`) is hatchkit's own image. It is rebuilt
on the host when its Python Alpine base (`io.hatchkit.security.original-image`)
has a higher patch of the same minor or a rebuild of the same tag. The base
digest of a rebuild is kept in the label `io.hatchkit.rebuild.base`; an image
without that label is rebuilt once.

When: hourly timer. A patch that fixes an update-watch advisory goes at the next
run. Any other patch waits until it is `minAgeHours` old (24) and the hour is
inside `window` (03:00-05:00 UTC). A failure pauses that service until
`service-patches.py clear <target>`. One exception: a Traefik or broker swap
that rolled back only because routed hostnames stopped answering pauses for
`routePauseHours` (24, twice as long per repeat, at most 7 days) and then tries
again, because a routed app chooses its own answers. A run that has spent `runMinutes` (30)
starts no further patch; the remaining targets go in the next hourly run.

How, per target:

- Canary first, with no network. Traefik: the new image with the live command,
  env (from a 0600 file) and every mount read-only, until the container's own
  health test passes. Kuma: a copy of the data volume, the live user, limits and
  tmpfs mounts, until the image's health check passes and the monitor, user and
  notification counts match the live ones.
- Traefik swap: routed hostnames (router labels of running containers and
  `dynamic/*.yml`) are fetched through `127.0.0.1:443` before and after. The
  proxy's networks are captured first and each is `docker network connect`ed
  right after `docker compose up -d --no-deps traefik`. The image is pinned as
  `traefik:vX.Y.Z@sha256:…` (Docker Hub's digest for that tag). A pinned
  container-policy `imageId` moves with it; the new policy's hash goes to
  `/var/lib/hatchkit-backups/service-patch-policy.json`, the one rewrite
  `file-integrity.py` accepts for that file. An unhealthy proxy rolls back
  compose, pin and image. So do hosts that answered before and fail twice
  after, when they belong to more than half of the apps (containers, dynamic
  files) that answered before. Fewer are recorded on the attempt as `flapped`
  and the patch stays: one app must not be able to hold the proxy back.
- Kuma swap: stopped, its volume rsynced to
  `/var/lib/hatchkit-service-patches/<target>/data`, recreated on the new
  `-rootless` tag. Healthy, same counts and its URL answers, or the old compose
  and that data snapshot go back.
- Postgres: the new image must print the running major. The container is
  stopped cleanly and its volume rsynced to the snapshot directory; the old
  image and then the new image each start on one copy of it with no network
  (live env from a 0600 file, live limits), and every database must hold the
  same tables with the same exact row counts in both (every heap is read). Then
  `docker compose up -d --no-deps --force-recreate <db service>` on the new
  digest, the policy `imageId` pin moves as for Traefik, and it must be healthy
  with the same tables per database. Listed `clients` are waited on and
  reported, never a rollback reason (an app without a pool `error` handler
  crashes once on the dropped connection). Rollback puts back compose, pin and
  image on the same data: a minor release reads the same data directory. The
  outage is the stop, the snapshot, two canaries and the recreate (about half a
  minute for a 70 MB database), inside the window. The guard and egress checks
  run right after a landing.
- Redis, Valkey, MongoDB: the same order as Postgres. The new image must print
  the running major.minor. Clean stop, the data volume (`/data`, MongoDB
  `/data/db`) rsynced to the snapshot directory, then the old image (by image
  ID) and the new image each start on one copy with no network and the live
  limits. They must read the same data:
  - Redis/Valkey: per database, the count of keys that have no expiry or expire
    later than 30 minutes after the canaries start (a Lua `KEYS` + `PEXPIRETIME`
    pass, so every key is read). Keys that expire sooner are left out: they may
    run out between the two reads. `DBSIZE` is therefore compared on durable
    keys, not on all keys.
  - MongoDB: per database (without `local` and `config`), the same collection
    names with the same exact `countDocuments({})`.
  Then `docker compose up -d --no-deps --force-recreate <service>` on the
  pinned digest, the policy `imageId` pin moves, the container must be healthy
  (or, without a health check, still running after 5 s), answer `PING`, and
  hold every database (MongoDB: every collection) it held before the stop.
  `clients` are waited on and reported as for Postgres. Rollback puts back
  compose, pin and image on the same data. When the old compose line has no
  digest (`redis:7.2`), the local tag is first pointed at the image that ran:
  a later pull may have moved it to a newer image. After every recreate the
  container gets the memory, swap, CPU and PID limits the old one ran with
  (`docker update`): limits set that way are not in the compose file. A container with no data volume
  (a cache inside a service) is not stopped first: the new image must start
  and answer in a canary, then the service is recreated.
- Discovery broker: `docker build --no-cache` with the Dockerfile on stdin
  (no build context): `FROM <running image> AS previous`, `FROM
  python:X.Y.Z-alpine@sha256:…`, `apk upgrade`, `COPY --from=previous
  /app/discovery.py`. The SHA-256 of `/app/discovery.py` must equal the running
  image's, so only the base moves. The image is
  `localhost/hatchkit-security/docker-discovery:<YYYYMMDD>[-n]`. Canary: no
  network, the live user, groups, env and socket mount, until the compose
  health test passes. Then the broker alone is recreated in the proxy compose;
  it must be healthy, the proxy must stay healthy, and every routed hostname
  must answer as before. Traefik keeps its last configuration while the broker
  restarts and reconnects by itself; the sweep does not prove the reconnect.
  A failed or test run deletes the new image; the previous image stays for
  rollback.

Credentials and the canaries:

- Redis/Valkey: the canary runs the live command and environment. The env goes
  through a 0600 file in the snapshot directory, deleted after the last start,
  as for Postgres. Bind mounts (a `redis.conf`) are mounted read-only. A
  `--requirepass` in the command is passed as it is in the live container.
- MongoDB: no credential reaches the canary. It runs `mongod --bind_ip
  127.0.0.1 --dbpath /data/db` with no environment and no config file. Without
  the root variables the image starts without access control, and a replica-set
  member starts as a standalone, so it needs no key file and no peers.
- Reads on the live container never put a password on a host command line:
  `redis-cli` gets `REDISCLI_AUTH` from the container's own `REDIS_PASSWORD`
  (`passwordEnv` names another variable) inside `sh -c`, and `mongosh`
  authenticates in its script from `process.env.MONGO_INITDB_ROOT_*`.

Coolify's own containers:

- `coolify-redis` can be a target with `"floating": true`. Coolify downloads
  `/data/coolify/source/docker-compose.yml` again on every upgrade, so that file
  is never edited. The loop pulls the tag the file names (`redis:7-alpine`) by
  digest, runs the same canaries, points the local tag at the new image and
  recreates the service with all of Coolify's compose files (`composeFiles`,
  `envFile`). That is what Coolify's next upgrade would do anyway. A floating
  tag that moved to another minor is refused. While
  `/data/coolify/source/upgrade.sh` runs, the plan waits.
- `coolify-db` is not covered. The Postgres kind needs a digest-pinned image
  line, and the only place for one is `docker-compose.custom.yml`. A pin there
  overrides Coolify's own line for good, also when Coolify moves to a new
  Postgres major with its `docker-compose.postgres-upgrade.yml`. Stopping the
  database also stops Coolify, which starts the jobs this loop would wait on.
  Coolify's upgrade pulls and recreates it with every Coolify release.

Coolify keeps its own copy of the proxy compose (`Server.proxy`) and of each
service compose and writes it back to the host on a proxy restart or redeploy.
Coolify's own `StartProxy` reconnects only networks of `coolify.managed`
containers and removes the proxy before starting the new one, so patches run
locally instead, and `sync-coolify` (run on the host that runs Coolify) follows
them: when a host file differs from Coolify's copy by exactly the image line and
the container runs that image, it updates the copy and its change hashes (for a
service also the raw compose and `service_applications.image`, or
`service_databases.image` for an entry with `"part": "database"`. Coolify
lists a Valkey inside a service as an application, so its entry has no `part`;
a wrong part is refused with "No query results"). An entry with
`"kind": "local"` is an image someone rebuilt on the host for that one container
(`localhost/hatchkit-security/<container>:<YYYYMMDD>[-suffix]`, for example an
upstream release with package upgrades on top). Nothing patches it
automatically; once the container runs the rebuilt image, the entry lets
Coolify's copy follow the image line and, with it, the service's
`io.hatchkit.security.original-image` compose label. Several containers of one
service may run that image (web, worker, a one-shot migrate): every image line
must move from the same old image to the same new one. Give each running
container its own entry; an entry whose container runs another container's
image names it with `"localImage": "<that container>"`. A standalone database
(`standalonePostgres`, `standaloneRedis`, `standaloneMongo`: lists of UUIDs)
has no stored compose: Coolify writes it from the model's `image` field at
start, so that field follows the running image. In the proxy compose both the
Traefik line and the discovery broker line may have moved; each is checked
against the container that runs it. The PHP goes to `php` on stdin, never into the container's /tmp,
where host-integrity would report it. Anything else is refused and listed under
Needs you.

## Images built on the host

Every image built or retagged on a host (security rebuilds, rollback copies,
overlays) is named `localhost/<namespace>/<name>:<tag>`. A bare
`hatchkit-security/x:tag` resolves to a Docker Hub namespace anyone can
register: a Coolify redeploy, `docker compose pull`, or an `up` after the image
was removed would fetch whatever that account publishes. The `localhost/`
registry host can only resolve to a registry on the host itself. Label such an
image `io.hatchkit.security.original-image=<upstream ref>` so update-watch keeps
matching the upstream's advisories (an overlay's `io.hatchkit.overlay.base`
counts too). update-watch reports any running container whose image still uses
a bare `hatchkit-security/`, `hatchkit-rollback/` or `hatchkit-overlay/` name.

## Security overlays (Uptime Kuma)

A Debian security fix can sit unshipped for weeks when upstream does not rebuild
the running tag. `service-patches.py overlay --target <kuma target> --packages
libbrotli1,chromium [--dry-run]` closes that gap on the host:

1. Pulls the running upstream tag and pins its registry digest.
2. Builds `localhost/hatchkit-overlay/uptime-kuma:<tag>-hk<n>` with a Dockerfile
   on stdin (no build context): `FROM <tag>@<digest>`, `apt-get install
   --only-upgrade` of exactly the named packages, back to the image's own user.
   The `localhost/` registry host means no pull, by hatchkit or Coolify, can
   fetch an image of that name from Docker Hub.
3. Reads the package versions in the base and in the overlay with no network.
   Packages that did not move are reported; none moving stops the run.
4. Swaps it in through the normal Kuma canary, data snapshot and rollback.
   `--dry-run` stops after step 3 and deletes the image.

The state file keeps the overlay record (base digest, package versions). While
the compose names the overlay, `run` takes the next upstream image only when it
carries every overlay package at the same or a newer version (compared with the
host's `dpkg --compare-versions`): a newer patch release, or a rebuild of the
base tag under a new digest. A release that still lacks a fix is a `wait` with
the missing packages in the reason. Once upstream lands, the overlay image is
deleted and the record moves to `overlayRetired`. A compose that names an
overlay the state does not know is an error, never a patch. The image scanner
reads the overlay's own image ID, so fixed findings clear on the next scan.

Opt-in: installed by `hatchkit host updates install`, never enabled by it. The
operator writes `/etc/hatchkit-security/service-patches.json` (start from
`service-patches.example.json`) and runs
`systemctl enable --now hatchkit-service-patches.timer`. Test a full
canary/swap/rollback without a new release:
`service-patches.py run --target <t> --to <running tag> --force-rollback`.

```sh
PYTHONDONTWRITEBYTECODE=1 python3 cli/test-service-patches.py
```
