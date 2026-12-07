#!/usr/bin/env python3
"""Apply patch releases of third-party services, with a canary and rollback.

Coolify's proxy (Traefik), Uptime Kuma and the Postgres containers of shared
services run plain official images. A patch release (Traefik/Kuma: same
major.minor, higher patch) is applied here without asking, so the owner hears
about it only when it cannot be done automatically. Postgres counts a higher
minor of the same major (18.6 -> 18.7, same on-disk format) and an upstream
rebuild of the running tag (same tag, new digest: Alpine package fixes) as a
patch. Never a major jump, never an app image.

Redis, Valkey and MongoDB (kinds `redis`, `valkey`, `mongo`) take a higher patch
of the running major.minor (7.2.16 -> 7.2.17, 7.0.45 -> 7.0.46) or a rebuild of
the running tag, and leave the compose pinned as `X.Y.Z@sha256:...`. The running
version is read from the server binary, so a compose that still names a floating
tag (`redis:7.2`, `mongo:9`, a bare digest) is taken over by the first patch.
The hatchkit-built discovery broker (kind `discovery`) is rebuilt on the host
when its Python Alpine base has a newer patch or a rebuild.

What `run` does, once an hour:

  1. Reads the update-watch ledger (never writes it) for advisories against the
     configured services, and Docker Hub for the newest patch tag of the running
     major.minor.
  2. Patches a target when a newer patch exists AND either an advisory finding is
     fixed by it (at once), or the release is at least `minAgeHours` old and the
     hour is inside the quiet `window` (UTC). Postgres also patches at once when
     the update watch reports a known-exploited package with a fix in the image the
     container runs, and the candidate image carries that fixed Alpine package
     (read with `apk` inside the pulled candidate, no network).
  3. Canary: the new image runs first with no network, on the live configuration
     (Traefik: the same command and read-only mounts, its own health test; Kuma: a
     copy of the data volume, the same user and limits, the image's health check,
     and the monitor/user/notification counts).
  4. Swap, verified:
       Traefik — every routed hostname is fetched through 127.0.0.1:443 before and
       after; the proxy's runtime-attached networks are captured before the
       recreate and reconnected right after it (a plain compose recreate drops
       them and every site hangs). The container-policy imageId pin follows the
       new image; the rewritten policy's hash is recorded so file-integrity
       accepts exactly that change.
       Kuma — stopped, its volume snapshotted, recreated on the new tag; healthy,
       same counts, its URL answers.
       Postgres — the new image must report the same major. Stopped cleanly,
       its volume snapshotted; the old image and then the new image each start
       on a copy of the snapshot with no network, and every database must
       hold the same tables with the same exact row counts in both. Then
       recreated on the new digest (imageId pin follows, as for Traefik);
       healthy, the same tables in every database, listed clients healthy.
       Redis / Valkey / MongoDB — the new image must print the same major.minor.
       Stopped cleanly, the data volume snapshotted; the old image and then
       the new image each start on one copy with no network and must read the
       same data (Redis/Valkey: per database, the keys that have no expiry or
       expire later than a fixed horizon; MongoDB: per database, the same
       collections with the same exact document counts). Recreated on the new
       digest, pin moved, healthy, data still there, listed clients healthy.
       Discovery broker — a new local image FROM the pinned base digest with
       the same /app/discovery.py (hash compared), a no-network canary on the
       live socket mount, then the routed-hostname sweep as for Traefik.
  5. Any failed check rolls back to the previous compose file, image and policy
     (Kuma: also the data snapshot; Postgres: none needed, a minor release of
     one major reads the same data directory) and pauses that target until
     `clear`.
     Routed hostnames (Traefik, discovery broker) are judged per app, not one by
     one: an app chooses its own answers, so one app that answers 200 before the
     swap and 503 after it must not be able to stop patches of the proxy. The
     swap rolls back only when more than half of the apps that answered before
     stopped answering (the new proxy is broken). Fewer are recorded on the
     attempt as `flapped` and the patch stays. A rollback caused by routes
     alone pauses the target for `routePauseHours` (24, doubling per repeat up
     to 7 days) and then tries again by itself; every other failure waits for
     `clear`.
     The daily digest lists landed patches under Fixed automatically and failures
     under Needs you.

`overlay --target <kuma target> --packages <a,b> [--dry-run]`: when a Debian
security fix is out but upstream has not rebuilt the running Kuma tag, build a
local image FROM the pinned upstream digest that only upgrades the named
packages, verify they really moved, and swap it in through the same canary and
rollback as a patch. The image is named `localhost/hatchkit-overlay/...` so no
pull can ever fetch it from a registry. While an overlay runs, `run` leaves it
for the first upstream image (a newer patch, or a rebuild of the same tag) that
carries each overlay package at the same or a newer version, and then deletes
the local image. An upstream release that still lacks a fix keeps the overlay.

`sync-coolify` (Coolify hosts only, part of `run` when configured): Coolify keeps
its own copy of the proxy compose and of each service compose and rewrites the
host file from it on a proxy restart or redeploy. When a host file differs from
Coolify's copy by exactly the image line and the container runs that image, the
copy is updated (with its change hashes) so a Coolify restart keeps the patch.
Anything else is refused and reported.

Run modes: `run`, `plan` (read-only, except that with an overlay in place it
pulls the upstream candidate to read its package versions), `status`,
`clear <target>`, `overlay`, `sync-coolify [--apply]`, and for operator tests
`run --target <t> --to <tag> [--force-rollback]`.
"""
import argparse
import base64
import concurrent.futures
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

CONFIG = Path('/etc/hatchkit-security/service-patches.json')
WORK = Path('/var/lib/hatchkit-backups')
STATE_NAME = 'service-patch-status.json'
LEDGER_NAME = 'update-watch-status.json'
POLICY = Path('/etc/hatchkit-security/container-policy.json')
# file-integrity.py accepts a container-policy change only with the hash recorded here.
POLICY_RECORD = WORK / 'service-patch-policy.json'
SNAPSHOTS = Path('/var/lib/hatchkit-service-patches')
LOCK = Path('/run/hatchkit-service-patches.lock')
HUB = 'https://hub.docker.com/v2/repositories/'

# What each kind may run. The tag pattern is the whole patch family; anything else
# (rc, nightly, a different variant) never matches.
KINDS = {
    'traefik': {'repository': 'library/traefik', 'image': 'traefik', 'watch': 'traefik',
                'tag': r'v(\d+)\.(\d+)\.(\d+)', 'line': r'traefik[:@]'},
    'kuma': {'repository': 'louislam/uptime-kuma', 'image': 'louislam/uptime-kuma', 'watch': 'uptime-kuma',
             'tag': r'(\d+)\.(\d+)\.(\d+)-rootless', 'line': r'(louislam|localhost/hatchkit-overlay)/uptime-kuma:'},
    # major.minor-alpine only: '18-alpine' floats and 'alpine3.24' pins a base we would never leave.
    'postgres': {'repository': 'library/postgres', 'image': 'postgres', 'watch': None,
                 'tag': r'(\d+)\.(\d+)-alpine', 'line': r'postgres[:@]'},
    # Exact X.Y.Z tags only (Debian default or -alpine, whichever the container runs).
    'redis': {'repository': 'library/redis', 'image': 'redis', 'watch': None,
              'tag': r'(\d+)\.(\d+)\.(\d+)(?:-alpine)?', 'line': r'redis([:@]|$)'},
    'valkey': {'repository': 'valkey/valkey', 'image': 'valkey/valkey', 'watch': None,
               'tag': r'(\d+)\.(\d+)\.(\d+)(?:-alpine)?', 'line': r'valkey/valkey([:@]|$)'},
    'mongo': {'repository': 'library/mongo', 'image': 'mongo', 'watch': None,
              'tag': r'(\d+)\.(\d+)\.(\d+)', 'line': r'mongo([:@]|$)'},
    # The broker image is built here; what is watched is its Python Alpine base.
    'discovery': {'repository': 'library/python', 'image': 'python', 'watch': None,
                  'tag': r'(\d+)\.(\d+)\.(\d+)-alpine', 'line': r'localhost/hatchkit-security/docker-discovery:'},
}
STORE_KINDS = ('redis', 'valkey', 'mongo')
STORE = {'redis': {'server': 'redis-server', 'cli': 'redis-cli', 'data': '/data'},
         'valkey': {'server': 'valkey-server', 'cli': 'valkey-cli', 'data': '/data'},
         'mongo': {'server': 'mongod', 'data': '/data/db'}}
STORE_REF = re.compile(r'(?P<repo>[^:@]+)(?::(?P<tag>[^@]+))?(?:@(?P<digest>sha256:[0-9a-f]{64}))?')
STORE_VERSION = re.compile(r'\bv=?(\d+)\.(\d+)\.(\d+)')
DISCOVERY_REPO = 'localhost/hatchkit-security/docker-discovery'
ORIGINAL_LABEL = 'io.hatchkit.security.original-image'
BASE_LABEL = 'io.hatchkit.rebuild.base'
# Local security overlays. `localhost/` makes the name a registry host no pull
# can resolve to Docker Hub, so nobody else's image can ever arrive under it.
OVERLAY_REPOS = {'kuma': 'localhost/hatchkit-overlay/uptime-kuma'}
OVERLAY_TAG = re.compile(r'(?P<base>.+)-hk(?P<n>\d+)')
OVERLAY_PACKAGE = re.compile(r'[a-z0-9][a-z0-9+.-]+')
POSTGRES_REF = re.compile(r'postgres:(?P<tag>\d+\.\d+-alpine)@(?P<digest>sha256:[0-9a-f]{64})')
BAD_STATUS = ('000', '502', '503', '504')
IMAGE_LINE = re.compile(r'^(?P<indent>[ \t]+)image:[ \t]*(?P<q>[\'"]?)(?P<ref>[^\'"\s]+)(?P=q)[ \t]*$', re.M)
COOLIFY_ROOT = '/var/www/html'


class PatchError(Exception):
    pass


def now_utc():
    return dt.datetime.now(dt.timezone.utc)


def iso(value):
    return value.isoformat(timespec='seconds')


def run(args, timeout=120, check=False, input=None, cwd=None):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, input=input, cwd=cwd)
    if check and result.returncode:
        raise PatchError('%s failed: %s' % (' '.join(args[:3]), (result.stderr or result.stdout).strip()[-200:]))
    return result


def build(ref, dockerfile):
    """`docker build` with the Dockerfile on stdin and no build context.

    buildx writes its state under $DOCKER_CONFIG, by default /root/.docker. The
    timer's unit runs with ProtectHome, where that path is read-only and the build
    stops at "mkdir /root/.docker: read-only file system". Builds therefore keep
    their state next to the snapshots. Pulls stay on the default config."""
    config = SNAPSHOTS / 'docker-config'
    config.mkdir(mode=0o700, parents=True, exist_ok=True)
    before = os.environ.get('DOCKER_CONFIG')
    os.environ['DOCKER_CONFIG'] = str(config)
    try:
        return run(['docker', 'build', '--no-cache', '-t', ref, '-'], input=dockerfile, timeout=1800, check=True)
    finally:
        if before is None:
            del os.environ['DOCKER_CONFIG']
        else:
            os.environ['DOCKER_CONFIG'] = before


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return default


def write_atomic(path, text, mode=None):
    path = Path(path)
    temp = path.with_name('.' + path.name + '.tmp')
    temp.write_text(text)
    if path.exists():
        shutil.copystat(path, temp)
    elif mode is not None:
        temp.chmod(mode)
    os.replace(temp, path)


# ---------------------------------------------------------------- versions

def parse_version(text):
    match = re.search(r'(\d+)\.(\d+)\.(\d+)', text or '')
    return tuple(int(x) for x in match.groups()) if match else None


def tag_version(kind, tag):
    match = re.fullmatch(KINDS[kind]['tag'], tag or '')
    return tuple(int(x) for x in match.groups()) if match else None


def pick_patch(kind, current, tags):
    """Newest tag of the same major.minor with a higher patch, or None."""
    best = None
    for tag in tags:
        version = tag_version(kind, tag['name'])
        if version and version[:2] == current[:2] and version[2] > current[2]:
            if best is None or version > best[0]:
                best = (version, tag)
    return best


def fmt(version):
    return '.'.join(str(part) for part in version)


def same_line(kind, a, b):
    """Postgres keeps its data format within a major; the others within a minor."""
    return a[:1] == b[:1] if kind == 'postgres' else a[:2] == b[:2]


def pick_postgres(current, digest, tags):
    """Highest minor of the running major; at the running minor only a new digest counts."""
    best = None
    for tag in tags:
        version = tag_version('postgres', tag['name'])
        if not version or version[0] != current[0] or version < current:
            continue
        if version == current and (not tag.get('digest') or tag['digest'] == digest):
            continue
        if best is None or version > best[0]:
            best = (version, tag)
    return best


def advisories_for(ledger, kind, current):
    """Advisory findings of the update watcher against this service and version."""
    if not KINDS[kind]['watch']:
        return []
    rows = []
    for finding in (ledger or {}).get('findings') or []:
        if finding.get('kind') != 'advisory' or finding.get('service') != KINDS[kind]['watch']:
            continue
        if parse_version(finding.get('version')) not in (None, current):
            continue
        fixes = [parse_version(part) for part in str(finding.get('fixed') or '').split(',')]
        same = sorted(v for v in fixes if v and v[:2] == current[:2] and v > current)
        rows.append({'id': finding.get('id') or finding.get('cve') or 'advisory',
                     'severity': finding.get('severity'), 'fixedIn': same[0] if same else None})
    return rows


def exploited_rows(ledger, container, image_id):
    """Known-exploited image-package findings with a fix, on the image this container runs now.

    Rows for another image ID are stale (the scan predates a recreate) and are ignored;
    image_id None skips that check (a cheap first pass before asking Docker)."""
    rows = []
    for finding in (ledger or {}).get('findings') or []:
        if finding.get('kind') != 'image-package' or not finding.get('knownExploited'):
            continue
        if container not in (finding.get('containers') or []):
            continue
        if image_id is not None and finding.get('service') != image_id:
            continue
        if finding.get('fixState') != 'fixed' or not finding.get('fixed') or not finding.get('name'):
            continue
        rows.append({'id': finding.get('id') or 'advisory', 'package': finding['name'],
                     'version': finding.get('version'), 'fixed': str(finding['fixed']).split(',')[0].strip()})
    return rows


def alpine_fixed(ref, rows):
    """-> ids of rows whose fixed package version (or newer) is installed in an Alpine image.

    Read and compared by the image's own apk, with no network."""
    packages = sorted({r['package'] for r in rows})
    script = 'for p in "$@"; do v=$(apk info -e -v "$p" 2>/dev/null) && echo "$p $v"; done'
    result = run(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'sh', ref, '-c', script, 'sh'] + packages,
                 timeout=120)
    installed = {}
    for line in result.stdout.splitlines():
        name, _, full = line.partition(' ')
        if full.startswith(name + '-'):
            installed[name] = full[len(name) + 1:]
    fixed = []
    for row in rows:
        have = installed.get(row['package'])
        if not have:
            continue
        order = run(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'apk', ref,
                     'version', '-t', have, row['fixed']], timeout=60).stdout.strip()
        if order in ('=', '>'):
            fixed.append(row['id'])
    return sorted(set(fixed))


def decide(kind, current, candidate, advisories, state, now, config, forced=None):
    """-> (action, reason, fixes); action is 'patch', 'wait', 'none' or 'paused'."""
    if forced is not None:
        return 'patch', 'operator run', []
    if is_paused(state, now):
        return 'paused', paused_reason(state), []
    if candidate is None:
        return 'none', 'no newer patch release of %s' % fmt(current[:2]), []
    version, tag = candidate
    fixes = [a['id'] for a in advisories if a['fixedIn'] and a['fixedIn'] <= version]
    if fixes:
        return 'patch', 'fixes ' + ', '.join(sorted(fixes)), sorted(fixes)
    try:
        published = dt.datetime.fromisoformat((tag.get('last_updated') or '').replace('Z', '+00:00'))
    except ValueError:
        return 'wait', 'release date unknown', []
    min_age = dt.timedelta(hours=float(config.get('minAgeHours', 24)))
    if now - published < min_age:
        return 'wait', 'released %s, waiting %s' % (iso(published), min_age), []
    start, end = config.get('window', [3, 5])
    if not start <= now.hour < end:
        return 'wait', 'outside the %02d:00-%02d:00 UTC window' % (start, end), []
    return 'patch', 'patch release', []


# ---------------------------------------------------------------- compose files

def image_line(text, kind):
    """The one image line of this kind in a compose file -> match, or raise."""
    hits = [m for m in IMAGE_LINE.finditer(text) if re.match(KINDS[kind]['line'], m.group('ref'))]
    if len(hits) != 1:
        raise PatchError('expected one %s image line, found %d' % (kind, len(hits)))
    return hits[0]


def replace_image(text, kind, new_ref):
    match = image_line(text, kind)
    line = "%simage: '%s'" % (match.group('indent'), new_ref)
    return text[:match.start()] + line + text[match.end():], match.group('ref')


# ---------------------------------------------------------------- docker

def inspect(name):
    result = run(['docker', 'inspect', name])
    if result.returncode:
        return None
    return json.loads(result.stdout)[0]


def image_id(ref):
    result = run(['docker', 'image', 'inspect', '-f', '{{.Id}}', ref])
    return result.stdout.strip() if result.returncode == 0 else None


def health(name):
    data = inspect(name) or {}
    state = data.get('State') or {}
    return {'status': (state.get('Health') or {}).get('Status') or state.get('Status'),
            'running': state.get('Running'), 'image': data.get('Image'), 'restarts': data.get('RestartCount')}


def wait_healthy(name, want_image, seconds, sleep=time.sleep):
    deadline = time.monotonic() + seconds
    last = {}
    while time.monotonic() < deadline:
        last = health(name)
        if last['status'] == 'healthy' and (want_image is None or last['image'] == want_image):
            return True, last
        if last['status'] in ('exited', 'dead', 'unhealthy') or last['running'] is False:
            return False, last
        sleep(3)
    return False, last


def hub_tags(kind, prefix, fetch=None):
    repo = KINDS[kind]['repository']
    url = HUB + repo + '/tags?' + urllib.parse.urlencode({'page_size': 100, 'name': prefix})
    tags = []
    for _ in range(5):
        if fetch:
            page = fetch(url)
        else:
            request = urllib.request.Request(url, headers={'User-Agent': 'hatchkit-service-patches'})
            with urllib.request.urlopen(request, timeout=30) as response:
                page = json.loads(response.read(4 * 1024 * 1024))
        tags += [{'name': t.get('name'), 'digest': t.get('digest'), 'last_updated': t.get('last_updated')}
                 for t in page.get('results') or []]
        url = page.get('next')
        if not url or not url.startswith(HUB):
            break
    return tags


def is_overlay(ref):
    return any((ref or '').startswith(repo + ':') for repo in OVERLAY_REPOS.values())


def pull(ref):
    if is_overlay(ref):  # built here; there is no registry to ask
        found = image_id(ref)
        if not found:
            raise PatchError('overlay image %s is not present on this host' % ref)
        return found
    run(['docker', 'pull', '-q', ref], timeout=600, check=True)
    found = image_id(ref)
    if not found:
        raise PatchError('pulled image %s is not present' % ref)
    return found


# ---------------------------------------------------------------- routes (Traefik)

def route_sources(proxy_dir):
    """Routed hostname -> what declares it: the container whose labels name it, or
    the dynamic file. One app is one source, however many hostnames it has."""
    sources = {}
    names = run(['docker', 'ps', '--format', '{{.Names}}']).stdout.split()
    for name in sorted(names):
        labels = ((inspect(name) or {}).get('Config') or {}).get('Labels') or {}
        for key, value in labels.items():
            if key.startswith('traefik.http.routers.') and key.endswith('.rule'):
                for host in re.findall(r'Host\(`([^`]+)`\)', value):
                    sources.setdefault(host, 'container:' + name)
    for path in sorted(Path(proxy_dir, 'dynamic').glob('*.y*ml')):
        try:
            for host in re.findall(r'Host\(`([^`]+)`\)', path.read_text()):
                sources.setdefault(host, 'file:' + path.name)
        except OSError:
            pass
    return {h: sources[h] for h in sorted(sources) if re.fullmatch(r'[A-Za-z0-9.-]+', h)}


def routed_hosts(proxy_dir):
    return sorted(route_sources(proxy_dir))


def fetch_status(host):
    result = run(['curl', '-sk', '-o', '/dev/null', '-m', '12', '-w', '%{http_code}',
                  '--resolve', host + ':443:127.0.0.1', 'https://' + host + '/'], timeout=20)
    return result.stdout.strip() or '000'


def statuses(hosts, fetch=fetch_status):
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        return dict(zip(hosts, pool.map(fetch, hosts)))


def regressions(before, after):
    """Hosts that answered before and fail now. A host already failing is not news."""
    return sorted(h for h, code in before.items()
                  if code not in BAD_STATUS and after.get(h, '000') in BAD_STATUS)


ROUTES_STOPPED = 'routes stopped answering: '


def proxy_at_fault(before, worse, sources):
    """True when the hosts that stopped answering say the proxy broke, not an app.

    Every app picks its own status codes, so a single app can answer 200 before a
    swap and 503 after it. A broken proxy fails the routes of most apps at once.
    Hosts are counted per source (one container, one dynamic file): more than
    half of the sources that answered before must have stopped."""
    answering = {sources.get(h, h) for h, code in before.items() if code not in BAD_STATUS}
    failing = {sources.get(h, h) for h in worse}
    return len(failing) * 2 > len(answering)


def route_sweep(before, sources, sleep=None):
    """After a swap -> (problem or None, hosts that stopped answering but do not blame the proxy)."""
    hosts = sorted(before)
    worse = regressions(before, statuses(hosts))
    if worse:
        (sleep or time.sleep)(8)
        again = statuses(worse)
        worse = [h for h in worse if again.get(h, '000') in BAD_STATUS]
    if not worse:
        return None, []
    if proxy_at_fault(before, worse, sources):
        return ROUTES_STOPPED + ', '.join(worse[:8]), []
    return None, worse


def routes_only(problem, rollback_problem):
    """The attempt failed on routed hostnames alone: nothing else was wrong with either proxy."""
    return bool(problem) and problem.startswith(ROUTES_STOPPED) and (
        rollback_problem is None or rollback_problem.startswith(ROUTES_STOPPED))


# ---------------------------------------------------------------- policy pin

def policy_pin(container, new_image_id, policy_path=None, record_path=None):
    """Point the container-policy imageId pin at the new image. -> (old text, changed)."""
    policy_path, record_path = policy_path or POLICY, record_path or POLICY_RECORD
    try:
        raw = Path(policy_path).read_text()
    except OSError:
        return None, False
    policy = json.loads(raw)
    changed = False
    for row in policy.get('policies') or []:
        if row.get('selector') == {'name': container} and 'imageId' in (row.get('expected') or {}):
            if row['expected']['imageId'] != new_image_id:
                row['expected']['imageId'] = new_image_id
                changed = True
    if changed:
        write_policy(json.dumps(policy, indent=2) + '\n', policy_path, record_path)
    return raw, changed


def write_policy(text, policy_path=None, record_path=None):
    policy_path, record_path = policy_path or POLICY, record_path or POLICY_RECORD
    write_atomic(policy_path, text)
    record = {'path': str(policy_path), 'sha256': hashlib.sha256(text.encode()).hexdigest(),
              'at': iso(now_utc()), 'by': 'service-patches'}
    write_atomic(record_path, json.dumps(record, indent=2) + '\n', mode=0o600)


# ---------------------------------------------------------------- Traefik

def traefik_version(container):
    out = run(['docker', 'exec', container, 'traefik', 'version']).stdout
    match = re.search(r'Version:\s*v?(\d+\.\d+\.\d+)', out)
    return parse_version(match.group(1)) if match else None


def traefik_canary(live, ref, workdir):
    command_canary(live, ref, workdir, 'hatchkit-patch-canary-traefik')


def command_canary(live, ref, workdir, name, identity=False):
    """New image, live command and read-only mounts, no network; its own health test must pass.

    `identity` also carries the live user and supplementary groups (the broker
    reads the Docker socket through a group)."""
    run(['docker', 'rm', '-f', name])
    config = live['Config']
    env_file = Path(workdir) / 'canary.env'
    env_file.write_text(''.join(e + '\n' for e in config.get('Env') or [] if '\n' not in e))
    env_file.chmod(0o600)
    args = ['docker', 'run', '-d', '--name', name, '--network', 'none', '--read-only', '--cap-drop', 'ALL',
            '--security-opt', 'no-new-privileges:true', '--tmpfs', '/tmp', '--memory', '512m',
            '--pids-limit', '128', '--env-file', str(env_file), '--label', 'io.hatchkit.service-patch=canary']
    if identity:
        if config.get('User'):
            args += ['--user', config['User']]
        for group in (live.get('HostConfig') or {}).get('GroupAdd') or []:
            args += ['--group-add', str(group)]
    for mount in live.get('Mounts') or []:
        source = mount.get('Name') if mount.get('Type') == 'volume' else mount.get('Source')
        args += ['-v', '%s:%s:ro' % (source, mount['Destination'])]
    if config.get('Entrypoint'):
        args += ['--entrypoint', config['Entrypoint'][0]]
        command = config['Entrypoint'][1:] + (config.get('Cmd') or [])
    else:
        command = config.get('Cmd') or []
    try:
        started = run(args + [ref] + command, timeout=60)
        env_file.unlink()
        if started.returncode:
            raise PatchError('canary did not start')
        test = (config.get('Healthcheck') or {}).get('Test') or []
        probe = test[1:] if test[:1] == ['CMD'] else ['sh', '-c', test[1]] if test[:1] == ['CMD-SHELL'] else None
        for _ in range(15):
            time.sleep(2)
            state = health(name)
            if not state['running']:
                raise PatchError('canary exited')
            if probe is None or run(['docker', 'exec', name] + probe, timeout=15).returncode == 0:
                time.sleep(4)
                if health(name)['running']:
                    return
                raise PatchError('canary exited after its health test')
        raise PatchError('canary never passed its health test')
    finally:
        run(['docker', 'rm', '-f', name])
        if env_file.exists():
            env_file.unlink()


def patch_traefik(target, new_ref, force_rollback, log):
    container = target['container']
    compose = Path(target['compose'])
    proxy_dir = compose.parent
    live = inspect(container)
    if not live:
        raise PatchError('container %s is not running' % container)
    old_text = compose.read_text()
    new_text, old_ref = replace_image(old_text, 'traefik', new_ref)
    if old_ref == new_ref and not force_rollback:
        raise PatchError('compose already names ' + new_ref)
    old_image = live['Image']
    new_image = pull(new_ref)
    snap = SNAPSHOTS / target['name']
    snap.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(dir=snap) as workdir:
        traefik_canary(live, new_ref, workdir)
    log('canary passed')
    networks = sorted(live['NetworkSettings']['Networks'])
    sources = route_sources(proxy_dir)
    hosts = sorted(sources)
    before = statuses(hosts)
    log('%d routed hosts checked before' % len(hosts))
    stamp = now_utc().strftime('%Y%m%dT%H%M%SZ')
    backup = proxy_dir / 'backups' / ('docker-compose.before-service-patch-%s.yml' % stamp)
    backup.parent.mkdir(exist_ok=True)
    shutil.copy2(compose, backup)
    policy_before, pinned = policy_pin(container, new_image)

    def up():
        result = run(['docker', 'compose', '-f', str(compose), 'up', '-d', '--no-deps', '--force-recreate',
                      target.get('composeService', 'traefik')],
                     timeout=300, cwd=str(proxy_dir))
        missing = []
        for network in networks:
            connect = run(['docker', 'network', 'connect', network, container])
            if connect.returncode and 'already exists' not in connect.stderr:
                missing.append(network)
        return result.returncode, missing

    def verify(want_image):
        ok, state = wait_healthy(container, want_image, 120)
        if not ok:
            return 'proxy not healthy on the expected image (%s)' % state.get('status'), []
        time.sleep(5)
        return route_sweep(before, sources)

    flapped = []
    try:
        write_atomic(compose, new_text)
        code, missing = up()
        problem = 'compose up failed' if code else ('networks not reconnected: ' + ', '.join(missing) if missing else None)
        if not problem:
            problem, flapped = verify(new_image)
    except Exception as error:  # whatever broke, put the old proxy back
        problem = 'crashed during the swap: %s' % error
    if problem is None and not force_rollback:
        return landed_detail({'from': old_ref, 'to': new_ref, 'hostsChecked': len(hosts), 'backup': str(backup)},
                             flapped, log)
    reason = problem or 'operator test: forced rollback after every check passed'
    log('rolling back: ' + reason)
    write_atomic(compose, old_text)
    if pinned:
        write_policy(policy_before)
    code, missing = up()
    rollback_problem = 'compose up failed' if code else ('networks not reconnected: ' + ', '.join(missing) if missing else None)
    rollback_problem = rollback_problem or verify(old_image)[0]
    raise RolledBack(reason, rollback_problem, verified=problem is None,
                     routes=routes_only(problem, rollback_problem))


def landed_detail(detail, flapped, log):
    """The patch stays; routes of a minority of apps that stopped answering are recorded on it."""
    if flapped:
        log('kept the patch; these routes stopped answering but most apps still answer: ' + ', '.join(flapped[:8]))
        detail['flapped'] = flapped[:50]
    return detail


class RolledBack(PatchError):
    def __init__(self, reason, rollback_problem, verified=False, routes=False):
        super().__init__(reason)
        self.reason = reason
        self.rollback_problem = rollback_problem
        self.verified = verified
        self.routes = routes  # routed hostnames were the only thing that failed


# ---------------------------------------------------------------- Kuma

KUMA_COUNTS = ('select (select count(*) from monitor),(select count(*) from user),'
               '(select count(*) from notification)')


def kuma_counts(container):
    result = run(['docker', 'exec', container, 'mariadb', '-S', '/app/data/run/mariadb.sock', 'kuma', '-N',
                  '-e', KUMA_COUNTS], timeout=30)
    values = result.stdout.split()
    return [int(v) for v in values] if result.returncode == 0 and len(values) == 3 else None


def kuma_ref(compose_text):
    return image_line(compose_text, 'kuma').group('ref')


def kuma_version(compose_text):
    """Version of the compose Kuma tag; an overlay counts as the upstream tag it was built on."""
    ref = kuma_ref(compose_text)
    tag = ref.split(':', 1)[1]
    if is_overlay(ref):
        match = OVERLAY_TAG.fullmatch(tag)
        tag = match.group('base') if match else ''
    return tag_version('kuma', tag)


def volume_path(name):
    result = run(['docker', 'volume', 'inspect', '-f', '{{.Mountpoint}}', name], check=True)
    return Path(result.stdout.strip())


def kuma_run_args(live, name, volume, ref):
    return canary_run_args(live, name, volume, '/app/data', ref)


def canary_run_args(live, name, volume, destination, ref, env_file=None):
    """The live container's user, caps and limits, no network, the volume copy at `destination`."""
    host = live['HostConfig']
    args = ['docker', 'run', '-d', '--name', name, '--network', 'none', '--label', 'io.hatchkit.service-patch=canary']
    if env_file:
        args += ['--env-file', str(env_file)]
    if live['Config'].get('User'):
        args += ['--user', live['Config']['User']]
    for cap in host.get('CapDrop') or []:
        args += ['--cap-drop', cap]
    for opt in host.get('SecurityOpt') or []:
        args += ['--security-opt', opt]
    if host.get('Memory'):
        args += ['--memory', str(host['Memory'])]
    if host.get('MemorySwap'):
        args += ['--memory-swap', str(host['MemorySwap'])]
    if host.get('NanoCpus'):
        args += ['--cpus', '%g' % (host['NanoCpus'] / 1e9)]
    if host.get('PidsLimit'):
        args += ['--pids-limit', str(host['PidsLimit'])]
    for path, options in sorted((host.get('Tmpfs') or {}).items()):
        args += ['--tmpfs', path + (':' + options if options else '')]
    return args + (['-v', volume + ':' + destination] if volume else []) + [ref]


def kuma_canary(live, ref, data_dir, counts):
    name, volume = 'hatchkit-patch-canary-kuma', 'hatchkit-patch-canary-kuma'
    run(['docker', 'rm', '-f', name])
    run(['docker', 'volume', 'rm', volume])
    try:
        run(['docker', 'volume', 'create', volume], check=True)
        copy = volume_path(volume)
        run(['rsync', '-a', '--delete', '--exclude', '/run/*', str(data_dir) + '/', str(copy) + '/'],
            timeout=900, check=True)
        run(kuma_run_args(live, name, volume, ref), timeout=60, check=True)
        ok, state = wait_healthy(name, None, 240)
        if not ok:
            raise PatchError('canary not healthy (%s)' % state.get('status'))
        got = kuma_counts(name)
        if got != counts:
            raise PatchError('canary counts %s differ from live %s' % (got, counts))
    finally:
        run(['docker', 'rm', '-f', name])
        run(['docker', 'volume', 'rm', volume])


def url_ok(url):
    host = urllib.parse.urlparse(url).hostname
    code = run(['curl', '-sk', '-o', '/dev/null', '-m', '12', '-w', '%{http_code}', '--resolve',
                host + ':443:127.0.0.1', url], timeout=20).stdout.strip()
    return code not in BAD_STATUS and code[:1] in ('2', '3'), code


def patch_kuma(target, new_ref, force_rollback, log):
    container = target['container']
    compose = Path(target['compose'])
    live = inspect(container)
    if not live:
        raise PatchError('container %s is not running' % container)
    old_text = compose.read_text()
    new_text, old_ref = replace_image(old_text, 'kuma', new_ref)
    if old_ref == new_ref and not force_rollback:
        raise PatchError('compose already names ' + new_ref)
    new_image = pull(new_ref)
    user = run(['docker', 'image', 'inspect', '-f', '{{.Config.User}}', new_ref]).stdout.strip()
    if user not in ('node', '1000', '1000:1000'):
        raise PatchError('new image does not run as node (User=%r)' % user)
    data_dir = volume_path(target['volume'])
    counts = kuma_counts(container)
    if counts is None:
        raise PatchError('could not read live Kuma counts')
    kuma_canary(live, new_ref, data_dir, counts)
    log('canary passed with counts %s' % counts)
    snap = SNAPSHOTS / target['name']
    snap.mkdir(parents=True, exist_ok=True, mode=0o700)
    (snap / 'data').mkdir(exist_ok=True, mode=0o700)
    shutil.copy2(compose, snap / 'compose.before.yml')
    project_dir = compose.parent
    project = target.get('project') or project_dir.name

    def up():
        return run(['docker', 'compose', '-p', project, '-f', str(compose), 'up', '-d', '--force-recreate'], timeout=300,
                   cwd=str(project_dir)).returncode

    def verify(want_image):
        ok, state = wait_healthy(container, want_image, 300)
        if not ok:
            return 'Kuma not healthy on the expected image (%s)' % state.get('status')
        now_counts = kuma_counts(container)
        if now_counts != counts:
            return 'counts %s differ from %s' % (now_counts, counts)
        good, code = url_ok(target['url'])
        return None if good else '%s answered %s' % (target['url'], code)

    old_image = live['Image']
    run(['docker', 'stop', '-t', '60', container], timeout=120, check=True)
    snapshot = run(['rsync', '-a', '--delete', str(data_dir) + '/', str(snap / 'data') + '/'], timeout=900)
    if snapshot.returncode:
        run(['docker', 'start', container])
        raise PatchError('data snapshot failed; the old container was started again')
    try:
        write_atomic(compose, new_text)
        problem = 'compose up failed' if up() else None
        problem = problem or verify(new_image)
    except Exception as error:  # whatever broke, put the old Kuma and its data back
        problem = 'crashed during the swap: %s' % error
    if problem is None and not force_rollback:
        return {'from': old_ref, 'to': new_ref, 'counts': counts, 'snapshot': str(snap / 'data')}
    reason = problem or 'operator test: forced rollback after every check passed'
    log('rolling back: ' + reason)
    run(['docker', 'stop', '-t', '60', container], timeout=120)
    restore = run(['rsync', '-a', '--delete', str(snap / 'data') + '/', str(data_dir) + '/'], timeout=900)
    write_atomic(compose, old_text)
    rollback_problem = 'data restore failed' if restore.returncode else None
    rollback_problem = rollback_problem or ('compose up failed' if up() else None) or verify(old_image)
    raise RolledBack(reason, rollback_problem, verified=problem is None)


# ---------------------------------------------------------------- overlays

def package_versions(ref, packages):
    """{package: version} installed in an image, read with no network. Missing packages are left out."""
    result = run(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'dpkg-query', ref,
                  '-W', '-f', '${Package}\t${Version}\n'] + list(packages), timeout=120)
    versions = {}
    for line in result.stdout.splitlines():
        name, _, version = line.partition('\t')
        name = name.split(':', 1)[0]
        if name in packages and version:
            versions[name] = version
    return versions


def version_ge(a, b):
    """Debian version order, by the host's own dpkg."""
    return run(['dpkg', '--compare-versions', a, 'ge', b], timeout=15).returncode == 0


def overlay_dockerfile(base_ref, user, packages):
    """Only the named packages move; the image keeps its entrypoint, health check and user."""
    # original-image lets update-watch keep matching upstream advisories to this container.
    labels = 'LABEL io.hatchkit.overlay.base="%s" io.hatchkit.overlay.packages="%s" io.hatchkit.security.original-image="%s"' % (
        base_ref, ','.join(packages), base_ref.split('@', 1)[0])
    return '\n'.join([
        'FROM ' + base_ref,
        labels,
        'USER root',
        'RUN apt-get update \\',
        ' && DEBIAN_FRONTEND=noninteractive apt-get install -y --only-upgrade --no-install-recommends '
        + ' '.join(packages) + ' \\',
        ' && apt-get clean && rm -rf /var/lib/apt/lists/*',
        'USER ' + user, ''])


def build_overlay(target, packages, record, log):
    """Build the overlay image for a Kuma target. -> overlay record (not yet deployed)."""
    if target['kind'] != 'kuma':
        raise PatchError('overlays are only supported for kuma targets')
    packages = sorted(set(p for p in packages if p))
    if not packages or any(not OVERLAY_PACKAGE.fullmatch(p) for p in packages):
        raise PatchError('--packages must name Debian packages')
    ref = kuma_ref(Path(target['compose']).read_text())
    previous = record.get('overlay') or {}
    if is_overlay(ref):
        if previous.get('ref') != ref:
            raise PatchError('compose names overlay %s but the state has no record of it' % ref)
        tag = previous['baseTag']
        upstream = KINDS['kuma']['image'] + ':' + tag
    else:
        upstream, tag = ref, ref.split(':', 1)[1]
    if not tag_version('kuma', tag):
        raise PatchError('compose does not name a %s tag' % KINDS['kuma']['tag'])
    pull(upstream)
    digests = run(['docker', 'image', 'inspect', '-f', '{{json .RepoDigests}}', upstream], check=True).stdout
    digest = next((d.split('@', 1)[1] for d in json.loads(digests) if d.split('@', 1)[0] == KINDS['kuma']['image']), None)
    if not digest:
        raise PatchError('no registry digest for ' + upstream)
    base = upstream + '@' + digest
    user = run(['docker', 'image', 'inspect', '-f', '{{.Config.User}}', base], check=True).stdout.strip()
    if user not in ('node', '1000', '1000:1000'):
        raise PatchError('base image does not run as node (User=%r)' % user)
    before = package_versions(base, packages)
    missing = [p for p in packages if p not in before]
    if missing:
        raise PatchError('not installed in %s: %s' % (upstream, ', '.join(missing)))
    number = int(previous.get('n') or 0) + 1
    overlay_ref = '%s:%s-hk%d' % (OVERLAY_REPOS['kuma'], tag, number)
    log('building %s from %s' % (overlay_ref, base))
    build(overlay_ref, overlay_dockerfile(base, user, packages))
    after = package_versions(overlay_ref, packages)
    moved = {p: after[p] for p in packages if p in after and not version_ge(before[p], after[p])}
    if not moved:
        run(['docker', 'image', 'rm', overlay_ref])
        raise PatchError('no newer version of %s is available; nothing to overlay' % ', '.join(packages))
    return {'ref': overlay_ref, 'n': number, 'base': base, 'baseTag': tag, 'packages': moved,
            'unchanged': sorted(set(packages) - set(moved)), 'from': {p: before[p] for p in moved},
            'builtAt': iso(now_utc())}


def plan_overlay_exit(target, record, current, tags, versions=None):
    """With an overlay running: leave it for the first upstream image that carries every fix.

    -> (candidate, action, reason). A newer patch release counts, and so does a
    rebuild of the overlay's base tag (a new digest)."""
    overlay = record['overlay']

    def read(ref):
        pull(ref)
        return package_versions(ref, sorted(overlay['packages']))
    versions = versions or read
    candidate = pick_patch('kuma', current, tags)
    if candidate is None:
        base_digest = overlay['base'].split('@', 1)[1]
        rebuilt = [t for t in tags if t['name'] == overlay['baseTag'] and t.get('digest') and t['digest'] != base_digest]
        candidate = (current, rebuilt[0]) if rebuilt else None
    if candidate is None:
        return None, 'none', 'overlay %s in place; upstream has no newer image yet' % overlay['ref']
    upstream = KINDS['kuma']['image'] + ':' + candidate[1]['name']
    have = versions(upstream)
    lacking = sorted(p for p, v in overlay['packages'].items() if p not in have or not version_ge(have[p], v))
    if lacking:
        return candidate, 'wait', 'upstream %s still lacks %s; keeping overlay %s' % (
            candidate[1]['name'], ', '.join('%s %s' % (p, overlay['packages'][p]) for p in lacking), overlay['ref'])
    return candidate, 'patch', 'upstream %s carries the overlay fixes (%s); leaving the overlay' % (
        candidate[1]['name'], ', '.join(sorted(overlay['packages'])))


# ---------------------------------------------------------------- Postgres

PSQL = 'exec psql -XAtq -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-postgres}" -d "$1" -c "$2"'
DATABASES_SQL = 'select datname from pg_database where datallowconn and not datistemplate order by 1'
# Exact rows: every heap is read, so a new image that cannot read the data fails here.
ROWS_SQL = ("select count(*), coalesce(sum((xpath('/row/c/text()', query_to_xml(format("
            "'select count(*) as c from %I.%I', schemaname, relname), false, true, '')))[1]::text::bigint), 0) "
            "from pg_stat_user_tables")
TABLES_SQL = 'select count(*) from pg_stat_user_tables'


def psql(container, database, sql, timeout=300):
    result = run(['docker', 'exec', container, 'sh', '-c', PSQL, 'sh', database, sql], timeout=timeout)
    if result.returncode:
        raise PatchError('psql in %s failed' % container)  # stderr can name roles; keep it out
    return result.stdout.split()


def pg_shape(container, exact=True):
    """{database: [tables, exact rows]} (exact) or {database: tables}."""
    shape = {}
    for database in psql(container, 'postgres', DATABASES_SQL):
        if exact:
            tables, rows = psql(container, database, ROWS_SQL)[0].split('|')
            shape[database] = [int(tables), int(rows)]
        else:
            shape[database] = int(psql(container, database, TABLES_SQL)[0])
    return shape


def pg_ready(container, seconds=120, sleep=time.sleep):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if not health(container)['running']:
            return False
        if run(['docker', 'exec', container, 'sh', '-c',
                'pg_isready -q -U "${POSTGRES_USER:-postgres}" -d postgres'], timeout=15).returncode == 0:
            return True
        sleep(2)
    return False


def pg_major(args):
    match = re.search(r'\(PostgreSQL\) (\d+)\.', run(args, timeout=60).stdout)
    return int(match.group(1)) if match else None


def postgres_ref(compose_text):
    """-> ((major, minor), digest) of the compose image line, which must be a digest-pinned tag."""
    ref = image_line(compose_text, 'postgres').group('ref')
    match = POSTGRES_REF.fullmatch(ref)
    if not match:
        raise PatchError('compose names %s, not postgres:<major>.<minor>-alpine@sha256:<digest>' % ref)
    return tag_version('postgres', match.group('tag')), match.group('digest')


def data_mount(live):
    mounts = [m for m in live.get('Mounts') or []
              if m.get('Type') == 'volume' and m['Destination'].startswith('/var/lib/postgresql')]
    if len(mounts) != 1:
        raise PatchError('expected one Postgres data volume, found %d' % len(mounts))
    return mounts[0]


def postgres_canaries(live, old_ref, new_ref, snapshot, destination, workdir):
    """Old image, then new image, on one copy of the stopped data. -> (old shape, new shape)."""
    name, volume = 'hatchkit-patch-canary-postgres', 'hatchkit-patch-canary-postgres'
    env_file = Path(workdir) / 'canary.env'
    env_file.write_text(''.join(e + '\n' for e in live['Config'].get('Env') or [] if '\n' not in e))
    env_file.chmod(0o600)
    shapes = []
    run(['docker', 'rm', '-f', name])
    run(['docker', 'volume', 'rm', volume])
    try:
        run(['docker', 'volume', 'create', volume], check=True)
        run(['rsync', '-a', '--delete', str(snapshot) + '/', str(volume_path(volume)) + '/'], timeout=900, check=True)
        for label, ref in (('old', old_ref), ('new', new_ref)):
            run(canary_run_args(live, name, volume, destination, ref, env_file), timeout=60, check=True)
            if not pg_ready(name):
                raise PatchError('%s-image canary never accepted connections' % label)
            shapes.append(pg_shape(name))
            run(['docker', 'stop', '-t', '60', name], timeout=120)
            run(['docker', 'rm', '-f', name])
    finally:
        env_file.unlink(missing_ok=True)
        run(['docker', 'rm', '-f', name])
        run(['docker', 'volume', 'rm', volume])
    if shapes[0] != shapes[1]:
        raise PatchError('canary tables/rows %s differ from the old image on the same data %s' % (shapes[1], shapes[0]))
    return shapes


def client_names(patterns):
    """Exact names, or `prefix*` for image apps whose container name carries a deploy stamp."""
    running = run(['docker', 'ps', '--format', '{{.Names}}']).stdout.split()
    names = []
    for pattern in patterns:
        names += sorted(n for n in running if n.startswith(pattern[:-1])) if pattern.endswith('*') else [pattern]
    return names


def client_health(patterns, seconds=120, sleep=time.sleep):
    """Clients may restart once on the dropped connection; report, never roll back for them."""
    names = client_names(patterns) if patterns else []
    deadline = time.monotonic() + seconds
    states = {}
    while True:
        states = {n: health(n) for n in names}
        if all(s['status'] in ('healthy', 'running') for s in states.values()) or time.monotonic() > deadline:
            return {n: s['status'] for n, s in states.items()}
        sleep(5)


def patch_postgres(target, new_ref, force_rollback, log):
    container = target['container']
    compose = Path(target['compose'])
    live = inspect(container)
    if not live or not (live.get('State') or {}).get('Running'):
        raise PatchError('container %s is not running' % container)
    old_text = compose.read_text()
    new_text, old_ref = replace_image(old_text, 'postgres', new_ref)
    if old_ref == new_ref and not force_rollback:
        raise PatchError('compose already names ' + new_ref)
    if live['Config'].get('Image') != old_ref:
        raise PatchError('the container does not run the compose image')
    mount = data_mount(live)
    new_image = pull(new_ref)
    running = pg_major(['docker', 'exec', container, 'postgres', '--version'])
    coming = pg_major(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'postgres', new_ref, '--version'])
    if running is None or running != coming:
        raise PatchError('new image runs Postgres %s, the container runs %s' % (coming, running))
    old_image = live['Image']
    tables = pg_shape(container, exact=False)
    snap = SNAPSHOTS / target['name']
    snap.mkdir(parents=True, exist_ok=True, mode=0o700)
    (snap / 'data').mkdir(exist_ok=True, mode=0o700)
    shutil.copy2(compose, snap / 'compose.before.yml')
    data_dir = volume_path(mount['Name'])
    project = target.get('project') or compose.parent.name
    service = target['composeService']

    def up():
        return run(['docker', 'compose', '-p', project, '-f', str(compose), 'up', '-d', '--no-deps', '--force-recreate',
                    service], timeout=300, cwd=str(compose.parent)).returncode

    def verify(want_image):
        ok, state = wait_healthy(container, want_image, 180)
        if not ok:
            return 'Postgres not healthy on the expected image (%s)' % state.get('status')
        now_tables = pg_shape(container, exact=False)
        return None if now_tables == tables else 'tables per database %s differ from %s' % (now_tables, tables)

    # A clean stop gives a copy the canaries can open without crash recovery.
    run(['docker', 'stop', '-t', '120', container], timeout=180, check=True)
    snapshot = run(['rsync', '-a', '--delete', str(data_dir) + '/', str(snap / 'data') + '/'], timeout=900)
    try:
        if snapshot.returncode:
            raise PatchError('data snapshot failed')
        with tempfile.TemporaryDirectory(dir=snap) as workdir:
            shapes = postgres_canaries(live, old_ref, new_ref, snap / 'data', mount['Destination'], workdir)
        log('canaries agree: %s' % shapes[1])
    except Exception:
        run(['docker', 'start', container])
        raise
    policy_before, pinned = policy_pin(container, new_image)
    try:
        write_atomic(compose, new_text)
        problem = 'compose up failed' if up() else None
        problem = problem or verify(new_image)
    except Exception as error:  # whatever broke, put the old image back on the same data
        problem = 'crashed during the swap: %s' % error
    if problem is None and not force_rollback:
        clients = client_health(target.get('clients') or [])
        return {'from': old_ref, 'to': new_ref, 'databases': shapes[1], 'clients': clients,
                'snapshot': str(snap / 'data')}
    reason = problem or 'operator test: forced rollback after every check passed'
    log('rolling back: ' + reason)
    write_atomic(compose, old_text)
    if pinned:
        write_policy(policy_before)
    rollback_problem = ('compose up failed' if up() else None) or verify(old_image)
    raise RolledBack(reason, rollback_problem, verified=problem is None)


# ---------------------------------------------------------------- Redis, Valkey, MongoDB

# The password stays inside the container: the CLI reads it from the container's own environment.
REDIS_SH = ('if [ -n "${%s:-}" ]; then REDISCLI_AUTH="${%s}"; VALKEYCLI_AUTH="${%s}"; '
            'export REDISCLI_AUTH VALKEYCLI_AUTH; fi; exec "$@"')
# Keys that cannot have expired between two reads: no expiry, or one later than the horizon (ms).
REDIS_DURABLE = ("local t=tonumber(ARGV[1]) local n=0 for _,k in ipairs(redis.call('KEYS','*')) do "
                 "local e=redis.call('PEXPIRETIME',k) if e==-1 or e>t then n=n+1 end end return n")
REDIS_HORIZON = 30 * 60 * 1000
# `local` grows a startup-log row per start and `config` holds session bookkeeping; neither is user data.
MONGO_SHAPE = '''const admin = db.getSiblingDB('admin');
if (process.env.MONGO_INITDB_ROOT_USERNAME && process.env.MONGO_INITDB_ROOT_PASSWORD) {
  admin.auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD);
}
db.getMongo().setReadPref('primaryPreferred');
const out = {};
for (const name of admin.adminCommand({listDatabases: 1, nameOnly: true}).databases.map(d => d.name).sort()) {
  if (name === 'local' || name === 'config') continue;
  const one = db.getSiblingDB(name);
  const names = one.getCollectionInfos({type: 'collection'}).map(c => c.name).sort();
  out[name] = EXACT ? Object.fromEntries(names.map(c => [c, Number(one.getCollection(c).countDocuments({}))])) : names;
}
print('HKSHAPE ' + JSON.stringify(out));'''
MONGO_PING = 'quit(db.adminCommand({ping: 1}).ok === 1 ? 0 : 1)'


def store_version(args):
    match = STORE_VERSION.search(run(args, timeout=60).stdout)
    return tuple(int(x) for x in match.groups()) if match else None


def store_tag_version(kind, tag, alpine):
    """Version of an exact tag of the variant the container runs, or None."""
    version = tag_version(kind, tag)
    if version and kind in ('redis', 'valkey') and tag.endswith('-alpine') != bool(alpine):
        return None
    return version


def repo_digests(image, repo):
    result = run(['docker', 'image', 'inspect', '-f', '{{json .RepoDigests}}', image])
    rows = json.loads(result.stdout) if result.returncode == 0 and result.stdout.strip() else []
    return {row.split('@', 1)[1] for row in rows or [] if row.split('@', 1)[0] == repo}


def store_info(target):
    """What runs now: version from the server binary, variant from the OS, digests from the image."""
    kind = target['kind']
    ref = image_line(Path(target['compose']).read_text(), kind).group('ref')
    match = STORE_REF.fullmatch(ref)
    if not match or match.group('repo') != KINDS[kind]['image']:
        raise PatchError('compose names %s, not an official %s image' % (ref, KINDS[kind]['image']))
    container = target['container']
    live = inspect(container)
    if not live or not (live.get('State') or {}).get('Running'):
        raise PatchError('container %s is not running' % container)
    if live['Config'].get('Image') != ref:
        raise PatchError('the container does not run the compose image')
    version = store_version(['docker', 'exec', container, STORE[kind]['server'], '--version'])
    if not version:
        raise PatchError('cannot read the running %s version' % kind)
    alpine = kind != 'mongo' and run(['docker', 'exec', container, 'test', '-f', '/etc/alpine-release']).returncode == 0
    digests = repo_digests(live['Image'], KINDS[kind]['image'])
    if match.group('digest'):
        digests.add(match.group('digest'))
    tag = match.group('tag')
    pinned = bool(match.group('digest')) and store_tag_version(kind, tag or '', alpine) == version
    return {'ref': ref, 'tag': tag, 'version': version, 'alpine': alpine, 'digests': digests, 'pinned': pinned}


def discovery_info(target):
    """The broker's base: Python version from its original-image label, digest from the rebuild label."""
    container = target['container']
    live = inspect(container)
    if not live or not (live.get('State') or {}).get('Running'):
        raise PatchError('container %s is not running' % container)
    ref = image_line(Path(target['compose']).read_text(), 'discovery').group('ref')
    if live['Config'].get('Image') != ref:
        raise PatchError('the container does not run the compose image')
    result = run(['docker', 'image', 'inspect', '-f', '{{json .Config.Labels}}', live['Image']], check=True)
    labels = json.loads(result.stdout) or {}
    original = re.fullmatch(r'python:(\d+\.\d+\.\d+-alpine)', labels.get(ORIGINAL_LABEL) or '')
    if not original:
        raise PatchError('the broker image has no python:X.Y.Z-alpine %s label' % ORIGINAL_LABEL)
    base = labels.get(BASE_LABEL) or ''
    digest = base.split('@', 1)[1] if '@' in base else None
    return {'ref': ref, 'tag': original.group(1), 'version': tag_version('discovery', original.group(1)),
            'alpine': True, 'digests': {digest} if digest else set(), 'pinned': bool(digest)}


def pick_pinned(kind, info, tags):
    """Highest patch of the running major.minor; at the running version a new digest, or a ref still to pin."""
    current, best = info['version'], None
    for tag in tags:
        version = store_tag_version(kind, tag['name'], info['alpine'])
        if not version or version[:2] != current[:2] or version < current or not tag.get('digest'):
            continue
        if version == current and info['pinned'] and tag['digest'] in info['digests']:
            continue
        if best is None or version > best[0]:
            best = (version, tag)
    return best


def coolify_upgrade_running():
    return run(['pgrep', '-f', '/data/coolify/source/upgrade.sh']).returncode == 0


def plan_pinned(target, state, now, config, forced_tag=None, fetch=None):
    kind = target['kind']
    info = discovery_info(target) if kind == 'discovery' else store_info(target)
    current = info['version']
    floating = bool(target.get('floating')) and kind in STORE_KINDS
    if floating:
        # Coolify's own compose: the tag stays as Coolify wrote it; only its image moves.
        if not info['tag'] or '@' in info['ref']:
            raise PatchError('a floating target needs a plain tag in the compose file')
        if forced_tag and forced_tag != info['tag']:
            raise PatchError('--to must be the compose tag %s for a floating target' % info['tag'])
        tags = [t for t in hub_tags(kind, info['tag'], fetch) if t['name'] == info['tag'] and t.get('digest')]
        fresh = [t for t in tags if forced_tag or t['digest'] not in info['digests']]
        candidate = (current, fresh[0]) if fresh else None
    else:
        tags = hub_tags(kind, '%d.%d.' % current[:2], fetch)
        if forced_tag:
            version = store_tag_version(kind, forced_tag, info['alpine'])
            if not version or version[:2] != current[:2] or version < current:
                raise PatchError('--to must be a %s tag of the running line %s at or above the running version'
                                 % (kind, fmt(current[:2])))
            match = [t for t in tags if t['name'] == forced_tag]
            if not match:
                raise PatchError('Docker Hub has no tag ' + forced_tag)
            candidate = (version, match[0])
        else:
            candidate = pick_pinned(kind, info, tags)
    action, reason, fixes = decide(kind, current, candidate, [], state, now, config, forced=forced_tag)
    if action == 'patch' and not forced_tag and candidate[0] == current:
        known = candidate[1]['digest'] in info['digests']
        reason = 'pins the running tag by digest' if known else 'rebuilt image of the running tag'
    if floating and action == 'patch' and not forced_tag and coolify_upgrade_running():
        action, reason = 'wait', "Coolify's own upgrade is running"
    plan = {'target': target['name'], 'kind': kind, 'current': fmt(current), 'action': action, 'reason': reason,
            'fixes': fixes, 'advisories': [], 'unpatchable': []}
    if candidate:
        plan['candidate'] = fmt(candidate[0])
        if candidate[0] == current:
            plan['rebuild'] = candidate[1].get('digest')
        if action == 'patch':
            plan['ref'] = new_ref_for(kind, candidate[0], candidate[1])
    return plan


def redis_cli(container, kind, args, password_env='REDIS_PASSWORD', timeout=60):
    if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', password_env):
        raise PatchError('passwordEnv must be an environment variable name')
    script = REDIS_SH % (password_env, password_env, password_env)
    result = run(['docker', 'exec', container, 'sh', '-c', script, 'sh', STORE[kind]['cli'], '--no-auth-warning']
                 + list(args), timeout=timeout)
    if result.returncode:
        raise PatchError('%s in %s failed' % (STORE[kind]['cli'], container))  # stderr may echo arguments
    return result.stdout


def redis_keyspace(container, kind, password_env='REDIS_PASSWORD'):
    """{db number: keys} of a server that answers INFO."""
    out = redis_cli(container, kind, ['INFO', 'keyspace'], password_env)
    if '# Keyspace' not in out:
        raise PatchError('cannot read the keyspace of %s' % container)
    return {int(m.group(1)): int(m.group(2)) for m in re.finditer(r'^db(\d+):keys=(\d+)', out, re.M)}


def redis_shape(container, kind, horizon, password_env='REDIS_PASSWORD'):
    """{'db0': durable keys}: every key is read by KEYS, so data the image cannot load is missing here."""
    shape = {}
    for number in sorted(redis_keyspace(container, kind, password_env)):
        out = redis_cli(container, kind, ['-n', str(number), 'EVAL', REDIS_DURABLE, '0', str(horizon)],
                        password_env, timeout=600).strip()
        if not out.isdigit():
            raise PatchError('cannot count the keys of db%d in %s' % (number, container))
        if int(out):
            shape['db%d' % number] = int(out)
    return shape


def redis_ready(container, kind, password_env='REDIS_PASSWORD', seconds=180, sleep=time.sleep):
    """PONG only once the data set is loaded (LOADING and NOAUTH are error replies)."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if not health(container)['running']:
            return False
        try:
            if redis_cli(container, kind, ['PING'], password_env, timeout=15).strip() == 'PONG':
                return True
        except PatchError:
            pass
        sleep(2)
    return False


def mongo_shape(container, exact=True, timeout=900):
    """{database: {collection: documents}} (exact) or {database: [collections]}."""
    script = MONGO_SHAPE.replace('EXACT', 'true' if exact else 'false')
    result = run(['docker', 'exec', container, 'mongosh', '--quiet', '--norc', '--eval', script], timeout=timeout)
    line = next((l for l in result.stdout.splitlines() if l.startswith('HKSHAPE ')), None)
    if result.returncode or not line:
        raise PatchError('mongosh in %s failed' % container)  # its output can name users; keep it out
    return json.loads(line[len('HKSHAPE '):])


def mongo_ready(container, seconds=180, sleep=time.sleep):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if not health(container)['running']:
            return False
        if run(['docker', 'exec', container, 'mongosh', '--quiet', '--norc', '--eval', MONGO_PING],
               timeout=30).returncode == 0:
            return True
        sleep(2)
    return False


def store_live_shape(kind, container, password_env, seconds=0, sleep=time.sleep):
    """What a running server holds, cheaply. Retried for `seconds` (a replica set elects its primary first)."""
    deadline = time.monotonic() + seconds
    while True:
        try:
            if kind == 'mongo':
                return mongo_shape(container, exact=False, timeout=120)
            return sorted('db%d' % n for n in redis_keyspace(container, kind, password_env))
        except PatchError:
            if time.monotonic() >= deadline:
                raise
            sleep(3)


def store_missing(kind, before, after):
    """Data that was there before and is gone now. New databases or collections are a client's work."""
    if kind == 'mongo':
        return sorted('%s.%s' % (database, name) for database, names in before.items()
                      for name in names if name not in (after.get(database) or []))
    return sorted(set(before) - set(after))


def wait_up(name, want_image, seconds, sleep=time.sleep):
    """wait_healthy, or for a container without a health check: still running on the image after a pause."""
    test = (((inspect(name) or {}).get('Config') or {}).get('Healthcheck') or {}).get('Test') or []
    if test and test != ['NONE']:
        return wait_healthy(name, want_image, seconds)
    sleep(5)
    state = health(name)
    return bool(state['running']) and state['status'] == 'running' and state['image'] == want_image, state


LIMITS = (('Memory', '--memory', str), ('MemorySwap', '--memory-swap', str),
          ('NanoCpus', '--cpus', lambda value: '%g' % (value / 1e9)), ('PidsLimit', '--pids-limit', str))


def keep_limits(container, live):
    """Give a recreated container the limits the old one ran with. -> docker's exit code.

    Limits set with `docker update` are not in the compose file, so a recreate drops them."""
    now = (inspect(container) or {}).get('HostConfig') or {}
    args = []
    for key, flag, text in LIMITS:
        want = (live.get('HostConfig') or {}).get(key)
        if want and want > 0 and now.get(key) != want:
            args += [flag, text(want)]
    return run(['docker', 'update'] + args + [container]).returncode if args else 0


def store_canaries(kind, live, old_ref, new_ref, snapshot, destination, workdir, password_env='REDIS_PASSWORD'):
    """Old image, then new image, on one copy of the stopped data. -> (old shape, new shape).

    Redis/Valkey run the live command and environment (0600 env file, removed
    after the last start) with bind mounts read-only. MongoDB runs a plain
    standalone `mongod` with no environment: without the root variables the
    image starts it without access control, so no credential reaches the
    canary and a replica-set member needs no peers. `snapshot` None (no data
    volume): only the new image is started and must answer."""
    name = volume = 'hatchkit-patch-canary-' + kind
    config = live['Config']
    env_file = None
    extra = []
    if kind == 'mongo':
        command = ['mongod', '--bind_ip', '127.0.0.1', '--dbpath', destination]
    else:
        env_file = Path(workdir) / 'canary.env'
        env_file.write_text(''.join(e + '\n' for e in config.get('Env') or [] if '\n' not in e))
        env_file.chmod(0o600)
        for mount in live.get('Mounts') or []:
            if mount.get('Type') == 'bind':
                extra += ['-v', '%s:%s:ro' % (mount['Source'], mount['Destination'])]
        command = list(config.get('Cmd') or [])
        if config.get('Entrypoint'):
            extra += ['--entrypoint', config['Entrypoint'][0]]
            command = config['Entrypoint'][1:] + command
    horizon = int(time.time() * 1000) + REDIS_HORIZON
    shapes = []
    run(['docker', 'rm', '-f', name])
    run(['docker', 'volume', 'rm', volume])
    try:
        if snapshot is not None:
            run(['docker', 'volume', 'create', volume], check=True)
            run(['rsync', '-a', '--delete', str(snapshot) + '/', str(volume_path(volume)) + '/'], timeout=900, check=True)
        for label, ref in (('old', old_ref), ('new', new_ref)) if snapshot is not None else (('new', new_ref),):
            args = canary_run_args(live, name, volume if snapshot is not None else None, destination, ref, env_file)
            run(args[:-1] + extra + [ref] + command, timeout=60, check=True)
            ready = mongo_ready(name) if kind == 'mongo' else redis_ready(name, kind, password_env)
            if not ready:
                raise PatchError('%s-image canary never answered' % label)
            if snapshot is not None:
                shapes.append(mongo_shape(name) if kind == 'mongo' else redis_shape(name, kind, horizon, password_env))
            run(['docker', 'stop', '-t', '60', name], timeout=120)
            run(['docker', 'rm', '-f', name])
    finally:
        if env_file:
            env_file.unlink(missing_ok=True)
        run(['docker', 'rm', '-f', name])
        run(['docker', 'volume', 'rm', volume])
    if snapshot is not None and shapes[0] != shapes[1]:
        raise PatchError('canary data %s differs from the old image on the same data %s' % (shapes[1], shapes[0]))
    return shapes


def patch_store(target, new_ref, force_rollback, log):
    kind = target['kind']
    spec = STORE[kind]
    container = target['container']
    compose = Path(target['compose'])
    floating = bool(target.get('floating'))
    password_env = target.get('passwordEnv', 'REDIS_PASSWORD')
    live = inspect(container)
    if not live or not (live.get('State') or {}).get('Running'):
        raise PatchError('container %s is not running' % container)
    old_text = compose.read_text()
    old_ref = image_line(old_text, kind).group('ref')
    # A floating target keeps Coolify's own file; the local tag is pointed at the new image instead.
    new_text = old_text if floating else replace_image(old_text, kind, new_ref)[0]
    if old_ref == new_ref and not force_rollback:
        raise PatchError('compose already names ' + new_ref)
    if live['Config'].get('Image') != old_ref:
        raise PatchError('the container does not run the compose image')
    mounts = [m for m in live.get('Mounts') or [] if m.get('Type') == 'volume' and m['Destination'] == spec['data']]
    if len(mounts) > 1:
        raise PatchError('expected one %s data volume, found %d' % (kind, len(mounts)))
    mount = mounts[0] if mounts else None
    old_image = live['Image']
    new_image = pull(new_ref)
    running = store_version(['docker', 'exec', container, spec['server'], '--version'])
    coming = store_version(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', spec['server'], new_ref,
                            '--version'])
    if not running or not coming or running[:2] != coming[:2] or coming < running:
        raise PatchError('new image runs %s %s, the container runs %s'
                         % (kind, fmt(coming) if coming else '?', fmt(running) if running else '?'))
    before = store_live_shape(kind, container, password_env)
    snap = SNAPSHOTS / target['name']
    snap.mkdir(parents=True, exist_ok=True, mode=0o700)
    (snap / 'data').mkdir(exist_ok=True, mode=0o700)
    shutil.copy2(compose, snap / 'compose.before.yml')
    project = target.get('project') or compose.parent.name
    service = target['composeService']
    files = target.get('composeFiles') or [str(compose)]
    base = ['docker', 'compose', '-p', project]
    if target.get('envFile'):
        base += ['--env-file', target['envFile']]
    for path in files:
        base += ['-f', path]

    def up(image):
        # A tag without a digest starts whatever the local tag points at, and that need not be
        # the image that ran (a later pull moves the tag). Point it at the exact image first.
        if (floating or (image == old_image and '@' not in old_ref)) and run(['docker', 'tag', image, old_ref]).returncode:
            return 1
        return run(base + ['up', '-d', '--no-deps', '--force-recreate', service], timeout=300,
                   cwd=str(compose.parent)).returncode or keep_limits(container, live)

    def verify(want_image):
        ok, state = wait_up(container, want_image, 180)
        if not ok:
            return '%s not up on the expected image (%s)' % (kind, state.get('status'))
        if kind != 'mongo' and not redis_ready(container, kind, password_env):
            return '%s does not answer PING' % kind
        try:
            now_shape = store_live_shape(kind, container, password_env, seconds=120)
        except PatchError as error:
            return str(error)
        gone = store_missing(kind, expected['shape'], now_shape)
        return 'data missing after the swap: ' + ', '.join(gone[:8]) if gone else None

    # MongoDB: the collections seen before the stop. Redis/Valkey: the databases that hold
    # durable keys in the snapshot (a database of short-lived keys may be empty by then).
    expected = {'shape': before if kind == 'mongo' else []}
    shapes = None
    with tempfile.TemporaryDirectory(dir=snap) as workdir:
        if mount:
            # A clean stop gives a copy the canaries open without recovery.
            run(['docker', 'stop', '-t', '120', container], timeout=180, check=True)
            snapshot = run(['rsync', '-a', '--delete', str(volume_path(mount['Name'])) + '/', str(snap / 'data') + '/'],
                           timeout=900)
            try:
                if snapshot.returncode:
                    raise PatchError('data snapshot failed')
                shapes = store_canaries(kind, live, old_image, new_ref, snap / 'data',
                                        mount['Destination'], workdir, password_env)
                log('canaries agree: %s' % shapes[1])
                if kind != 'mongo':
                    expected['shape'] = sorted(shapes[1])
            except Exception:
                run(['docker', 'start', container])
                raise
        else:
            store_canaries(kind, live, old_image, new_ref, None, spec['data'], workdir, password_env)
            log('canary answered; the container keeps no data volume')
    policy_before, pinned = policy_pin(container, new_image)
    try:
        write_atomic(compose, new_text)
        problem = 'recreate failed' if up(new_image) else None
        problem = problem or verify(new_image)
    except Exception as error:  # whatever broke, put the old image back on the same data
        problem = 'crashed during the swap: %s' % error
    if problem is None and not force_rollback:
        clients = client_health(target.get('clients') or [])
        return {'from': old_ref, 'to': new_ref, 'data': shapes[1] if shapes else None, 'clients': clients,
                'snapshot': str(snap / 'data') if mount else None}
    reason = problem or 'operator test: forced rollback after every check passed'
    log('rolling back: ' + reason)
    write_atomic(compose, old_text)
    if pinned:
        write_policy(policy_before)
    rollback_problem = ('recreate failed' if up(old_image) else None) or verify(old_image)
    raise RolledBack(reason, rollback_problem, verified=problem is None)


# ---------------------------------------------------------------- discovery broker

def discovery_dockerfile(old_ref, base_ref, user):
    """cli/src/templates/docker-discovery/Dockerfile on a new base, with the running image's own discovery.py."""
    return '\n'.join([
        'FROM %s AS previous' % old_ref,
        'FROM ' + base_ref,
        'USER root',
        'RUN apk update && apk upgrade --no-cache && update-ca-certificates',
        'COPY --from=previous --chmod=0444 /app/discovery.py /app/discovery.py',
        'RUN chmod 0755 /app && chmod 0444 /app/discovery.py',
        'ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1',
        'LABEL %s="%s" %s="%s"' % (ORIGINAL_LABEL, base_ref.split('@', 1)[0], BASE_LABEL, base_ref),
        'USER ' + user,
        'ENTRYPOINT ["python3", "/app/discovery.py"]', ''])


def file_hash(ref, path):
    result = run(['docker', 'run', '--rm', '--network', 'none', '--entrypoint', 'sha256sum', ref, path], timeout=60)
    return result.stdout.split()[0] if result.returncode == 0 and result.stdout.split() else None


def patch_discovery(target, base_ref, force_rollback, log):
    container = target['container']
    compose = Path(target['compose'])
    proxy_dir = compose.parent
    proxy = target.get('proxy', 'coolify-proxy')
    live = inspect(container)
    if not live or not (live.get('State') or {}).get('Running'):
        raise PatchError('container %s is not running' % container)
    old_text = compose.read_text()
    old_ref = image_line(old_text, 'discovery').group('ref')
    if live['Config'].get('Image') != old_ref:
        raise PatchError('the container does not run the compose image')
    user = live['Config'].get('User') or ''
    if not re.fullmatch(r'\d+(:\d+)?', user) or user.split(':')[0] == '0':
        raise PatchError('the broker does not run as a numeric non-root user (User=%r)' % user)
    old_image = live['Image']
    code = file_hash(old_image, '/app/discovery.py')
    if not code:
        raise PatchError('cannot read /app/discovery.py from the running image')
    pull(base_ref)
    stamp = now_utc().strftime('%Y%m%d')
    new_ref, n = '%s:%s' % (DISCOVERY_REPO, stamp), 1
    while image_id(new_ref):
        n += 1
        new_ref = '%s:%s-%d' % (DISCOVERY_REPO, stamp, n)
    log('building %s from %s' % (new_ref, base_ref))
    build(new_ref, discovery_dockerfile(old_ref, base_ref, user))
    landed = False
    try:
        new_image = image_id(new_ref)
        if not new_image or file_hash(new_ref, '/app/discovery.py') != code:
            raise PatchError('the rebuilt image does not carry the running discovery.py')
        new_text = replace_image(old_text, 'discovery', new_ref)[0]
        snap = SNAPSHOTS / target['name']
        snap.mkdir(parents=True, exist_ok=True, mode=0o700)
        with tempfile.TemporaryDirectory(dir=snap) as workdir:
            command_canary(live, new_ref, workdir, 'hatchkit-patch-canary-discovery', identity=True)
        log('canary passed')
        sources = route_sources(proxy_dir)
        hosts = sorted(sources)
        before = statuses(hosts)
        log('%d routed hosts checked before' % len(hosts))
        backup = proxy_dir / 'backups' / ('docker-compose.before-service-patch-%s.yml'
                                          % now_utc().strftime('%Y%m%dT%H%M%SZ'))
        backup.parent.mkdir(exist_ok=True)
        shutil.copy2(compose, backup)
        policy_before, pinned = policy_pin(container, new_image)

        def up():
            return run(['docker', 'compose', '-f', str(compose), 'up', '-d', '--no-deps', '--force-recreate',
                        target.get('composeService', 'hatchkit-docker-discovery')], timeout=300,
                       cwd=str(proxy_dir)).returncode

        def verify(want_image):
            ok, state = wait_healthy(container, want_image, 120)
            if not ok:
                return 'broker not healthy on the expected image (%s)' % state.get('status'), []
            time.sleep(5)
            if health(proxy)['status'] != 'healthy':
                return 'the proxy is not healthy after the broker restart', []
            return route_sweep(before, sources)

        flapped = []
        try:
            write_atomic(compose, new_text)
            problem = 'compose up failed' if up() else None
            if not problem:
                problem, flapped = verify(new_image)
        except Exception as error:  # whatever broke, put the old broker back
            problem = 'crashed during the swap: %s' % error
        if problem is None and not force_rollback:
            landed = True
            return landed_detail({'from': old_ref, 'to': new_ref, 'base': base_ref, 'hostsChecked': len(hosts),
                                  'backup': str(backup)}, flapped, log)
        reason = problem or 'operator test: forced rollback after every check passed'
        log('rolling back: ' + reason)
        write_atomic(compose, old_text)
        if pinned:
            write_policy(policy_before)
        rollback_problem = ('compose up failed' if up() else None) or verify(old_image)[0]
        raise RolledBack(reason, rollback_problem, verified=problem is None,
                         routes=routes_only(problem, rollback_problem))
    finally:
        if not landed:
            run(['docker', 'image', 'rm', new_ref])


PATCHERS = {'traefik': patch_traefik, 'kuma': patch_kuma, 'postgres': patch_postgres,
            'redis': patch_store, 'valkey': patch_store, 'mongo': patch_store, 'discovery': patch_discovery}


# ---------------------------------------------------------------- planning

def current_version(target):
    if target['kind'] == 'postgres':
        return postgres_ref(Path(target['compose']).read_text())[0]
    if target['kind'] == 'traefik':
        version = traefik_version(target['container'])
        if not version:
            raise PatchError('cannot read the running Traefik version')
        return version
    version = kuma_version(Path(target['compose']).read_text())
    if not version:
        raise PatchError('compose does not name a %s tag' % KINDS['kuma']['tag'])
    return version


def new_ref_for(kind, version, tag):
    ref = KINDS[kind]['image'] + ':' + tag['name']
    if kind != 'kuma':
        digest = tag.get('digest') or ''
        if not re.fullmatch(r'sha256:[0-9a-f]{64}', digest):
            raise PatchError('Docker Hub gave no digest for ' + ref)
        ref += '@' + digest
    return ref


def plan_target(target, state, ledger, now, config, forced_tag=None, fetch=None, versions=None, apk_fixed=None):
    kind = target['kind']
    if kind in STORE_KINDS or kind == 'discovery':
        return plan_pinned(target, state, now, config, forced_tag, fetch)
    current = current_version(target)
    advisories = advisories_for(ledger, kind, current)
    prefix = {'traefik': 'v%d.%d.' % current[:2], 'postgres': '%d.' % current[0]}.get(kind, '%d.%d.' % current[:2])
    tags = hub_tags(kind, prefix, fetch)
    if forced_tag:
        version = tag_version(kind, forced_tag)
        if not version or not same_line(kind, version, current) or version < current:
            raise PatchError('--to must be a %s tag of the running line %s at or above the running version'
                             % (kind, fmt(current[:1] if kind == 'postgres' else current[:2])))
        match = [t for t in tags if t['name'] == forced_tag]
        if not match:
            raise PatchError('Docker Hub has no tag ' + forced_tag)
        candidate = (version, match[0])
    elif kind == 'postgres':
        candidate = pick_postgres(current, postgres_ref(Path(target['compose']).read_text())[1], tags)
    else:
        candidate = pick_patch(kind, current, tags)
    overlay = None
    if kind == 'kuma' and not forced_tag and is_overlay(kuma_ref(Path(target['compose']).read_text())):
        overlay = (state or {}).get('overlay') or {}
        if overlay.get('ref') != kuma_ref(Path(target['compose']).read_text()):
            raise PatchError('compose names an overlay the state has no record of; rebuild it with `overlay`')
    if overlay and is_paused(state, now):
        action, reason, fixes = 'paused', paused_reason(state), []
    elif overlay:
        # A plain patch release must not undo a fix the overlay carries, so it
        # is taken only once it has every overlay package too.
        candidate, action, reason = plan_overlay_exit(target, state, current, tags, versions)
        fixes = []
    else:
        action, reason, fixes = decide(kind, current, candidate, advisories, state, now, config,
                                       forced=forced_tag)
    exploited, lacking = [], []
    if kind == 'postgres' and not forced_tag:
        exploited = exploited_rows(ledger, target['container'], None)
        if exploited:
            # Only now ask Docker which image runs: rows of an older image are stale.
            exploited = exploited_rows(ledger, target['container'], (inspect(target['container']) or {}).get('Image'))
        if exploited and candidate and action not in ('patch', 'paused'):
            ref = new_ref_for(kind, candidate[0], candidate[1])
            if apk_fixed is None:
                pull(ref)
            have = (apk_fixed or alpine_fixed)(ref, exploited)
            lacking = sorted({r['id'] for r in exploited} - set(have))
            if have:
                action, fixes = 'patch', have
                reason = 'fixes known-exploited ' + ', '.join(have)
        elif exploited and not candidate:
            lacking = sorted({r['id'] for r in exploited})
    plan = {'target': target['name'], 'kind': kind, 'current': fmt(current),
            'action': action, 'reason': reason, 'fixes': fixes,
            'advisories': [a['id'] for a in advisories] + sorted({r['id'] for r in exploited}),
            'unpatchable': sorted(a['id'] for a in advisories if not a['fixedIn'])}
    if lacking:
        # Known exploited, fixed upstream in Alpine, but no Postgres image of this
        # line carries it yet: say so instead of waiting silently.
        plan['exploitedUnfixed'] = lacking
    if overlay:
        plan['overlay'] = overlay['ref']
    if candidate:
        plan['candidate'] = fmt(candidate[0])
        if candidate[0] == current:
            plan['rebuild'] = candidate[1].get('digest')
        if action == 'patch':
            plan['ref'] = new_ref_for(kind, candidate[0], candidate[1])
    return plan


# ---------------------------------------------------------------- Coolify copy

SYNC_PHP = r'''<?php
require '/var/www/html/vendor/autoload.php';
$app = require '/var/www/html/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
$args = json_decode(getenv('HK_ARGS'), true);
$apply = (bool) $args['apply'];
function hk_line($text, $prefix) {
  preg_match_all('/^([ \t]+)image:[ \t]*([\'"]?)([^\'"\s]+)\2[ \t]*$/m', $text, $m, PREG_SET_ORDER);
  $prefixes = (array) $prefix;
  $hits = array_values(array_filter($m, function ($x) use ($prefixes) {
    foreach ($prefixes as $p) { if (str_starts_with($x[3], $p)) return true; }
    return false;
  }));
  return count($hits) === 1 ? $hits[0] : null;
}
function hk_remote($server, $cmd) { return trim((string) instant_remote_process([$cmd], $server, false)); }
// A local rebuild (`kind: local`): the host file may differ from Coolify's copy in image lines
// that all move from one image of this container's repository to another (a service can run one
// image in several containers), and in `io.hatchkit.security.original-image` label lines (the
// upstream release update-watch matches advisories against). Nothing else.
function hk_swap_local($db, $host, $prefix) {
  $x = explode("\n", rtrim($db)); $y = explode("\n", rtrim($host));
  if (count($x) !== count($y)) return [null, 'host file differs from Coolify beyond the image line'];
  $image = '/^[ \t]+image:[ \t]*([\'"]?)([^\'"\s]+)\1[ \t]*$/';
  $label = '/^[ \t]+-[ \t]*([\'"]?)(io\.hatchkit\.security\.original-image=[^\'"\s]+)\1[ \t]*$/';
  $refs = []; $pairs = [];
  foreach ($x as $i => $line) {
    if ($line === $y[$i]) continue;
    if (preg_match($image, $line, $m) && preg_match($image, $y[$i], $n)) {
      if (!str_starts_with($m[2], $prefix) || !str_starts_with($n[2], $prefix)) return [null, 'another image line differs'];
      $refs[$m[2] . ' ' . $n[2]] = [$m[2], $n[2]];
    } elseif (preg_match($label, $line, $m) && preg_match($label, $y[$i], $n)) { $pairs[$m[2] . ' ' . $n[2]] = [$m[2], $n[2]]; }
    else return [null, 'host file differs from Coolify beyond the image line'];
  }
  if (count($refs) !== 1) return [null, $refs ? 'more than one image moved' : 'image lines already match but files differ'];
  [$from, $to] = array_values($refs)[0];
  return [[rtrim($host) . "\n", $from, $to, array_values($pairs)], null];
}
function hk_swap($db, $host, $prefix, $labels = false) {
  if ($labels) return hk_swap_local($db, $host, $prefix);
  $a = hk_line($db, $prefix); $b = hk_line($host, $prefix);
  if (!$a || !$b) return [null, 'no single image line'];
  if ($a[3] === $b[3]) return [null, 'image lines already match but files differ'];
  if (substr_count($db, $a[0]) !== 1) return [null, 'image line not unique'];
  $candidate = str_replace($a[0], $b[0], $db);
  if (rtrim($candidate) !== rtrim($host)) return [null, 'host file differs from Coolify beyond the image line'];
  return [[$candidate, $a[3], $b[3], []], null];
}
$out = [];
foreach ($args['proxies'] as $p) {
  $r = ['kind' => 'proxy', 'server' => $p['server']];
  try {
    $server = App\Models\Server::where('uuid', $p['server'])->firstOrFail();
    $path = rtrim($server->proxyPath(), '/') . '/docker-compose.yml';
    $host = base64_decode(hk_remote($server, 'base64 -w0 ' . escapeshellarg($path)), true);
    $db = (string) $server->proxy->get('last_saved_proxy_configuration');
    if ($host === false || $host === '') { $r['status'] = 'refused'; $r['reason'] = 'cannot read the host file'; }
    elseif (rtrim($db) === rtrim($host)) { $r['status'] = 'in-sync'; $r['image'] = (hk_line($db, $p['lines'][0]['prefix']) ?? [3 => null])[3]; }
    else {
      // The proxy file holds Traefik and the discovery broker; each may have moved since the last run.
      $candidate = $db; $from = []; $to = []; $why = null;
      foreach ($p['lines'] as $l) {
        $a = hk_line($candidate, $l['prefix']); $b = hk_line($host, $l['prefix']);
        if (!$a && !$b && !$l['required']) continue;
        if (!$a || !$b) { $why = 'no single image line'; break; }
        if ($a[3] === $b[3]) continue;
        if (substr_count($candidate, $a[0]) !== 1) { $why = 'image line not unique'; break; }
        $running = hk_remote($server, "docker inspect -f '{{.Config.Image}}' " . escapeshellarg($l['container']));
        if ($running !== $b[3]) { $why = $l['container'] . ' does not run the host file image'; break; }
        if (!preg_match($l['pattern'], $b[3])) { $why = 'unexpected image ' . $b[3]; break; }
        $candidate = str_replace($a[0], $b[0], $candidate); $from[] = $a[3]; $to[] = $b[3];
      }
      if (!$why && !$to) $why = 'image lines already match but files differ';
      if (!$why && rtrim($candidate) !== rtrim($host)) $why = 'host file differs from Coolify beyond the image line';
      if ($why) { $r['status'] = 'refused'; $r['reason'] = $why; }
      else {
        App\Services\ProxyPortParser::fromConfiguration($candidate);
        $r += ['from' => implode(', ', $from), 'to' => implode(', ', $to), 'status' => $apply ? 'updated' : 'would-update'];
        if ($apply) {
          $saved = $server->proxy->get('last_saved_settings');
          $applied = $server->proxy->get('last_applied_settings');
          $hash = md5(base64_encode($candidate));
          $server->proxy->last_saved_proxy_configuration = $candidate;
          $server->proxy->last_saved_settings = $hash;
          if ($saved && $saved === $applied) { $server->proxy->last_applied_settings = $hash; }
          $server->save();
        }
      }
    }
  } catch (Throwable $e) { $r['status'] = 'refused'; $r['reason'] = substr(get_class($e) . ': ' . $e->getMessage(), 0, 200); }
  $out[] = $r;
}
foreach ($args['services'] as $s) {
  $r = ['kind' => 'service', 'service' => $s['uuid'], 'app' => $s['app']];
  try {
    $service = App\Models\Service::where('uuid', $s['uuid'])->firstOrFail();
    $isDb = ($s['part'] ?? 'application') === 'database';
    $application = ($isDb ? $service->databases() : $service->applications())->where('name', $s['app'])->firstOrFail();
    $server = $service->destination->server;
    $path = '/data/coolify/services/' . $service->uuid . '/docker-compose.yml';
    $host = base64_decode(hk_remote($server, 'base64 -w0 ' . escapeshellarg($path)), true);
    $running = hk_remote($server, "docker inspect -f '{{.Config.Image}}' " . escapeshellarg($s['container']));
    $db = (string) $service->docker_compose;
    if ($host === false || $host === '') { $r['status'] = 'refused'; $r['reason'] = 'cannot read the host file'; }
    elseif (rtrim($db) === rtrim($host) && $application->image === $running) { $r['status'] = 'in-sync'; $r['image'] = $running; }
    elseif (!empty($s['labels']) && rtrim($db) === rtrim($host) && preg_match($s['pattern'], $running)
        && substr_count($db, "image: '" . $running . "'") >= 1) {
      // The compose already names the running rebuild (another container of the same image
      // moved it). Coolify's per-app image field follows only where it already names a local
      // rebuild; a field that still names the upstream image was never moved and is left alone.
      if (!preg_match($s['pattern'], (string) $application->image)) { $r['status'] = 'in-sync'; $r['image'] = $running; }
      else {
        $r += ['from' => $application->image, 'to' => $running, 'status' => $apply ? 'updated' : 'would-update'];
        if ($apply) { Illuminate\Support\Facades\DB::table($isDb ? 'service_databases' : 'service_applications')->where('id', $application->id)->update(['image' => $running]); }
      }
    }
    else {
      [$swap, $why] = rtrim($db) === rtrim($host) ? [null, 'Coolify app image differs from the running image'] : hk_swap($db, $host, $s['prefix'], !empty($s['labels']));
      $raw = (string) $service->docker_compose_raw;
      $rawLabels = $raw;
      foreach ($swap ? $swap[3] : [] as $pair) {
        if (substr_count($rawLabels, $pair[0]) !== 1) { $swap = null; $why = 'Coolify raw compose does not name the label ' . $pair[0]; break; }
        $rawLabels = str_replace($pair[0], $pair[1], $rawLabels);
      }
      if (!$swap) { $r['status'] = 'refused'; $r['reason'] = $why; }
      elseif ($running !== $swap[2]) { $r['status'] = 'refused'; $r['reason'] = 'the container does not run the host file image'; }
      elseif (!preg_match($s['pattern'], $swap[2])) { $r['status'] = 'refused'; $r['reason'] = 'unexpected image ' . $swap[2]; }
      elseif (empty($s['labels']) ? (substr_count($raw, $swap[1]) !== 1 || $application->image !== $swap[1]) : substr_count($raw, $swap[1]) < 1) { $r['status'] = 'refused'; $r['reason'] = 'Coolify raw compose or app image does not name ' . $swap[1]; }
      else {
        $newRaw = str_replace($swap[1], $swap[2], $rawLabels);
        Symfony\Component\Yaml\Yaml::parse($newRaw); Symfony\Component\Yaml\Yaml::parse($swap[0]);
        $r += ['from' => $swap[1], 'to' => $swap[2], 'status' => $apply ? 'updated' : 'would-update'];
        if ($apply) {
          Illuminate\Support\Facades\DB::transaction(function () use ($service, $application, $newRaw, $swap, $isDb) {
            Illuminate\Support\Facades\DB::table('services')->where('id', $service->id)->update(['docker_compose_raw' => $newRaw, 'docker_compose' => $swap[0]]);
            if ($application->image === $swap[1]) { Illuminate\Support\Facades\DB::table($isDb ? 'service_databases' : 'service_applications')->where('id', $application->id)->update(['image' => $swap[2]]); }
          });
        }
      }
    }
  } catch (Throwable $e) { $r['status'] = 'refused'; $r['reason'] = substr(get_class($e) . ': ' . $e->getMessage(), 0, 200); }
  $out[] = $r;
}
// Standalone databases: Coolify writes their compose from the model at start, so only the image field follows.
$models = ['postgres' => 'App\Models\StandalonePostgresql', 'redis' => 'App\Models\StandaloneRedis', 'mongo' => 'App\Models\StandaloneMongodb'];
foreach ($args['standalone'] ?? [] as $s) {
  $r = ['kind' => 'standalone', 'database' => $s['uuid']];
  try {
    $class = $models[$s['type']];
    $db = $class::where('uuid', $s['uuid'])->firstOrFail();
    $running = hk_remote($db->destination->server, "docker inspect -f '{{.Config.Image}}' " . escapeshellarg($s['uuid']));
    if ($db->image === $running) { $r['status'] = 'in-sync'; $r['image'] = $running; }
    elseif (!preg_match($s['pattern'], $running)) { $r['status'] = 'refused'; $r['reason'] = 'unexpected image ' . $running; }
    elseif (!preg_match($s['pattern'], (string) $db->image) && !preg_match($s['loose'], (string) $db->image)) { $r['status'] = 'refused'; $r['reason'] = 'Coolify names ' . $db->image; }
    else {
      $r += ['from' => $db->image, 'to' => $running, 'status' => $apply ? 'updated' : 'would-update'];
      if ($apply) { Illuminate\Support\Facades\DB::table($db->getTable())->where('id', $db->id)->update(['image' => $running]); }
    }
  } catch (Throwable $e) { $r['status'] = 'refused'; $r['reason'] = substr(get_class($e) . ': ' . $e->getMessage(), 0, 200); }
  $out[] = $r;
}
echo json_encode($out), "\n";
'''

SYNC_PREFIXES = {'traefik': 'traefik', 'kuma': ['louislam/uptime-kuma:', OVERLAY_REPOS['kuma'] + ':'],
                 'postgres': 'postgres:', 'redis': ['redis:', 'redis@'], 'valkey': ['valkey/valkey:', 'valkey/valkey@'],
                 'mongo': ['mongo:', 'mongo@'], 'discovery': DISCOVERY_REPO + ':'}
SYNC_PATTERNS = {'traefik': '/^traefik(:v\\d+\\.\\d+\\.\\d+)?@sha256:[0-9a-f]{64}$/',
                 'kuma': ('/^(louislam\\/uptime-kuma:\\d+\\.\\d+\\.\\d+-rootless|'
                          'localhost\\/hatchkit-overlay\\/uptime-kuma:\\d+\\.\\d+\\.\\d+-rootless-hk\\d+)$/'),
                 'postgres': '/^postgres:\\d+\\.\\d+-alpine@sha256:[0-9a-f]{64}$/',
                 'redis': '/^redis:\\d+\\.\\d+\\.\\d+(-alpine)?@sha256:[0-9a-f]{64}$/',
                 'valkey': '/^valkey\\/valkey:\\d+\\.\\d+\\.\\d+(-alpine)?@sha256:[0-9a-f]{64}$/',
                 'mongo': '/^mongo:\\d+\\.\\d+\\.\\d+@sha256:[0-9a-f]{64}$/',
                 'discovery': '/^localhost\\/hatchkit-security\\/docker-discovery:\\d{8}(-\\d+)?$/'}
# What Coolify may still name for a standalone database before its first sync.
SYNC_LOOSE = {'postgres': '/^postgres:\\d+(\\.\\d+)?-alpine$/',
              'redis': '/^redis(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/',
              'mongo': '/^mongo(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/'}
SYNC_STANDALONE = (('postgres', 'standalonePostgres'), ('redis', 'standaloneRedis'), ('mongo', 'standaloneMongo'))


SYNC_USER = 'www-data'
LOCAL_REPO = 'localhost/hatchkit-security/'
LOCAL_CONTAINER = re.compile(r'[a-z0-9][a-z0-9-]*')


def sync_line(service):
    """-> (prefix, pattern) of the one image line a service entry may move.

    `kind: local` is an image rebuilt on the host for one container
    (`localhost/hatchkit-security/<container>:<YYYYMMDD>[-suffix]`). Nothing
    patches it automatically; the entry only lets Coolify's copy follow a
    rebuild that already runs."""
    kind = service.get('kind', 'kuma')
    if kind != 'local':
        return SYNC_PREFIXES[kind], SYNC_PATTERNS[kind]
    # `localImage`: the container the image is named after, when this entry's
    # container runs another container's image (a worker on the web image).
    container = service.get('localImage') or service['container']
    if not LOCAL_CONTAINER.fullmatch(container):
        raise PatchError('coolifySync: %r is not a container name' % container)
    repo = LOCAL_REPO + container
    return repo + ':', '/^%s:\\d{8}(-[a-z0-9.-]+)?$/' % repo.replace('/', '\\/').replace('.', '\\.')


def sync_coolify(sync, apply):
    """Follow patched host files in Coolify's own copies. Prints and returns no compose text."""
    args = {'apply': apply,
            'proxies': [{'server': s, 'lines': [
                {'prefix': SYNC_PREFIXES['traefik'], 'pattern': SYNC_PATTERNS['traefik'],
                 'container': 'coolify-proxy', 'required': True},
                {'prefix': SYNC_PREFIXES['discovery'], 'pattern': SYNC_PATTERNS['discovery'],
                 'container': 'hatchkit-docker-discovery', 'required': False}]}
                        for s in sync.get('proxies') or []],
            'services': [{'uuid': s['uuid'], 'app': s['app'], 'container': s['container'],
                          'part': s.get('part', 'application'),
                          'prefix': sync_line(s)[0], 'pattern': sync_line(s)[1],
                          'labels': s.get('kind') == 'local'}
                         for s in sync.get('services') or []],
            'standalone': [{'uuid': u, 'type': kind, 'pattern': SYNC_PATTERNS[kind], 'loose': SYNC_LOOSE[kind]}
                           for kind, key in SYNC_STANDALONE for u in sync.get(key) or []]}
    container = sync.get('container', 'coolify')
    # The script goes over stdin: a file in the container's /tmp is exactly what
    # host-integrity's temp-file detector reports (and mails).
    # It runs as Coolify's own user: as root, Coolify's SSH helper leaves a
    # root-owned ControlMaster socket under storage/app/ssh/mux, and every
    # Coolify job (www-data) to that server then fails with "Permission denied".
    result = run(['docker', 'exec', '-i', '-u', SYNC_USER, '-e', 'HK_ARGS=' + json.dumps(args), container, 'php'],
                 input=SYNC_PHP, timeout=180)
    lines = [l for l in result.stdout.splitlines() if l.startswith('[')]
    if result.returncode or not lines:
        raise PatchError('the Coolify sync script failed (exit %d)' % result.returncode)
    return json.loads(lines[-1])


# ---------------------------------------------------------------- state and main

def load_state(work):
    return read_json(work / STATE_NAME, {}) or {}


def save_state(work, state):
    write_atomic(work / STATE_NAME, json.dumps(state, indent=2, sort_keys=True) + '\n', mode=0o600)


ROUTE_PAUSE_HOURS = 24
ROUTE_PAUSE_MAX_HOURS = 7 * 24


def is_paused(state, now):
    """A pause holds until `clear`, except one with `pausedUntil` (routes alone failed), which ends by itself."""
    state = state or {}
    if not state.get('paused'):
        return False
    try:
        return now < dt.datetime.fromisoformat(state['pausedUntil'])
    except (KeyError, TypeError, ValueError):
        return True


def paused_reason(state):
    until = (state or {}).get('pausedUntil')
    if until:
        return 'paused after routes stopped answering; tries again after %s, or clear it' % until
    return 'paused after a failed attempt; clear it after review'


def record_attempt(state, name, attempt, keep=10, pause_hours=ROUTE_PAUSE_HOURS):
    target = state.setdefault('targets', {}).setdefault(name, {})
    target['attempts'] = (target.get('attempts') or [])[-(keep - 1):] + [attempt]
    failed = attempt['status'] in ('rolled-back', 'rollback-failed', 'failed', 'canary-failed')
    # An operator test that rolled back as asked is no failure; anything else is.
    if failed and not (attempt.get('test') and attempt['status'] == 'rolled-back' and attempt.get('checksPassed')):
        target['paused'] = True
        target.pop('pausedUntil', None)
        # Routed apps choose their own answers, so a failure on routes alone must not
        # hold security patches of the proxy until someone clears it: it expires, each
        # repeat waiting twice as long, and the digest lists it the whole time.
        if attempt.get('routesOnly'):
            repeats = 0
            for earlier in reversed(target['attempts']):
                if not earlier.get('routesOnly') or earlier.get('cleared'):
                    break
                repeats += 1
            hours = min(float(pause_hours) * 2 ** (repeats - 1), ROUTE_PAUSE_MAX_HOURS)
            try:
                at = dt.datetime.fromisoformat(attempt['at'])
            except (KeyError, TypeError, ValueError):
                at = now_utc()
            target['pausedUntil'] = iso(at + dt.timedelta(hours=hours))
            attempt['retryAfter'] = target['pausedUntil']
    elif attempt['status'] == 'landed' and target.pop('pausedUntil', None):
        target['paused'] = False  # the retry after an expired route pause landed
    return target


def attempt_target(target, plan, force_rollback, log):
    started = now_utc()
    attempt = {'at': iso(started), 'from': plan['current'], 'to': plan.get('candidate'), 'ref': plan.get('ref'),
               'fixes': plan.get('fixes') or [], 'reason': plan['reason']}
    if force_rollback:
        attempt['test'] = True
    try:
        detail = PATCHERS[target['kind']](target, plan['ref'], force_rollback, log)
        attempt.update(status='landed', verifiedAt=iso(now_utc()), detail=detail)
    except RolledBack as error:
        if error.rollback_problem:
            attempt.update(status='rollback-failed', error=error.reason, rollbackError=error.rollback_problem)
        else:
            attempt.update(status='rolled-back', error=error.reason, checksPassed=error.verified)
        if error.routes:
            attempt['routesOnly'] = True
    except PatchError as error:
        attempt.update(status='canary-failed' if 'canary' in str(error) else 'failed', error=str(error)[:300])
    except Exception as error:  # an unexpected crash still pauses the target
        attempt.update(status='failed', error=('%s: %s' % (type(error).__name__, error))[:300])
    attempt['seconds'] = round((now_utc() - started).total_seconds())
    return attempt


def run_minutes(config):
    return float(config.get('runMinutes', 30))


def over_budget(started, now, config):
    """True once a run has spent `runMinutes` (30): no further patch is started in it."""
    return (now - started).total_seconds() > run_minutes(config) * 60


def after_landing(kind=None):
    units = ['hatchkit-update-watch.service', 'hatchkit-container-policy.service']
    if kind == 'postgres' or kind in STORE_KINDS:  # both key on the container name, which a recreate keeps; prove it at once
        units += ['hatchkit-database-guard-check.service', 'hatchkit-database-egress-check.service']
    for unit in units:
        run(['systemctl', 'start', '--no-block', unit])


def retire_overlay(record, plan):
    """An upstream image landed over an overlay: forget the overlay and delete its local image."""
    overlay = record.get('overlay')
    if not overlay or plan.get('ref') == overlay.get('ref'):
        return
    run(['docker', 'image', 'rm', overlay['ref']])
    record['overlayRetired'] = dict(overlay, retiredAt=iso(now_utc()), retiredBy=plan.get('ref'))
    record.pop('overlay', None)


def overlay_mode(args, config, state, work):
    targets = [t for t in config.get('targets') or [] if t.get('name') == args.target]
    if not targets:
        print(json.dumps({'ok': False, 'error': 'overlay needs --target naming a configured kuma target'}))
        return 1
    target = targets[0]
    record = state.setdefault('targets', {}).setdefault(target['name'], {})
    if is_paused(record, now_utc()):
        print(json.dumps({'ok': False, 'error': 'target is ' + paused_reason(record)}))
        return 1

    def log(message):
        print('%s: %s' % (target['name'], message), flush=True)
    try:
        overlay = build_overlay(target, (args.packages or '').split(','), record, log)
    except PatchError as error:
        print(json.dumps({'ok': False, 'error': str(error)[:300]}))
        return 1
    log('overlay moves %s' % json.dumps(overlay['packages']))
    if args.dry_run:
        run(['docker', 'image', 'rm', overlay['ref']])
        print(json.dumps({'ok': True, 'dryRun': True, 'overlay': overlay}, indent=2))
        return 0
    current = fmt(current_version(target))
    plan = {'current': current, 'candidate': current, 'ref': overlay['ref'], 'fixes': [],
            'reason': 'overlay: security upgrade of ' + ', '.join(sorted(overlay['packages']))}
    attempt = attempt_target(target, plan, args.force_rollback, log)
    attempt['overlay'] = overlay
    record_attempt(state, target['name'], attempt, pause_hours=config.get('routePauseHours', ROUTE_PAUSE_HOURS))
    if attempt['status'] == 'landed':
        old = record.get('overlay')
        if old and old['ref'] != overlay['ref']:
            run(['docker', 'image', 'rm', old['ref']])
        record['overlay'] = overlay
        after_landing(target['kind'])
    else:
        run(['docker', 'image', 'rm', overlay['ref']])
    save_state(work, state)
    print(json.dumps({'ok': attempt['status'] == 'landed', 'attempt': attempt}, indent=2))
    return 0 if attempt['status'] == 'landed' else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('mode', choices=('run', 'plan', 'status', 'clear', 'sync-coolify', 'overlay'))
    parser.add_argument('name', nargs='?')
    parser.add_argument('--target')
    parser.add_argument('--to')
    parser.add_argument('--force-rollback', action='store_true')
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--packages', help='overlay: comma-separated Debian packages to upgrade')
    parser.add_argument('--dry-run', action='store_true', help='overlay: build and verify, do not deploy')
    args = parser.parse_args(argv)
    work = WORK
    if args.mode == 'status':
        print(json.dumps(load_state(work), indent=2))
        return 0
    LOCK.touch(mode=0o600)
    with open(LOCK) as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(json.dumps({'ok': False, 'error': 'another service-patches run holds the lock'}))
            return 1
        return locked(args, work)


def locked(args, work):
    state = load_state(work)
    if args.mode == 'clear':
        target = (state.get('targets') or {}).get(args.name or '')
        if not target:
            print(json.dumps({'ok': False, 'error': 'no such target in the state file'}))
            return 1
        target['paused'] = False
        target.pop('pausedUntil', None)
        for attempt in target.get('attempts') or []:
            attempt.setdefault('cleared', iso(now_utc()))
        save_state(work, state)
        print(json.dumps({'ok': True, 'cleared': args.name}))
        return 0
    config = read_json(CONFIG)
    if not isinstance(config, dict):
        print(json.dumps({'ok': False, 'error': str(CONFIG) + ' is missing or not JSON'}))
        return 1
    if args.mode == 'sync-coolify':
        results = sync_coolify(config.get('coolifySync') or {}, args.apply)
        print(json.dumps(results, indent=2))
        return 0
    if args.mode == 'overlay':
        return overlay_mode(args, config, state, work)
    now = now_utc()
    ledger = read_json(work / LEDGER_NAME, {})
    targets = [t for t in config.get('targets') or [] if t.get('kind') in KINDS]
    if args.target:
        targets = [t for t in targets if t['name'] == args.target]
        if not targets:
            print(json.dumps({'ok': False, 'error': 'no target named ' + args.target}))
            return 1
    if (args.to or args.force_rollback) and not args.target:
        print(json.dumps({'ok': False, 'error': '--to and --force-rollback need --target'}))
        return 1
    state['checkedAt'] = iso(now)
    state['error'] = None
    plans = []
    for target in targets:
        record = (state.setdefault('targets', {})).setdefault(target['name'], {})
        try:
            plan = plan_target(target, record, ledger, now, config, forced_tag=args.to)
        except Exception as error:
            plan = {'target': target['name'], 'action': 'error', 'reason': str(error)[:300]}
        if args.mode == 'run' and plan['action'] == 'patch' and not args.target and over_budget(now, now_utc(), config):
            # Many targets can come due in one window; the rest go in the next hourly run,
            # well inside the unit's start timeout.
            plan.update(action='wait', reason='this run used its %g minutes; next hourly run' % run_minutes(config))
            plan.pop('ref', None)
        record.update(lastPlan=plan, kind=target['kind'])
        plans.append(plan)
        if args.mode == 'run' and plan['action'] == 'patch':
            def log(message, name=target['name']):
                print('%s: %s' % (name, message), flush=True)
            attempt = attempt_target(target, plan, args.force_rollback, log)
            record_attempt(state, target['name'], attempt, pause_hours=config.get('routePauseHours', ROUTE_PAUSE_HOURS))
            print(json.dumps({'attempt': attempt}), flush=True)
            if attempt['status'] == 'landed':
                retire_overlay(record, plan)
                after_landing(target['kind'])
            save_state(work, state)
    if args.mode == 'run' and config.get('coolifySync'):
        try:
            state['coolifySync'] = {'at': iso(now_utc()), 'results': sync_coolify(config['coolifySync'], True)}
        except Exception as error:
            state['coolifySync'] = {'at': iso(now_utc()), 'error': str(error)[:300]}
    if args.mode == 'run':
        save_state(work, state)
    print(json.dumps({'ok': True, 'plans': plans, 'coolifySync': state.get('coolifySync') if args.mode == 'run' else None},
                     indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
