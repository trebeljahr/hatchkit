"""Automatic patches of Traefik, Uptime Kuma, Postgres, Redis, Valkey, MongoDB and the
discovery broker: what may be patched and when, the
compose edit, the policy pin and its file-integrity record, and the swap with its
rollback against a fake Docker. The live canary/rollback proof is recorded in
cli/src/templates/update-watch/README.md.
"""
import datetime as dt
import hashlib
import json
import re
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE / 'src/templates/update-watch'))
sp = __import__('service-patches')

NOW = dt.datetime(2026, 11, 7, 3, 30, tzinfo=dt.timezone.utc)
OLD_DAY = '2026-11-01T10:00:00Z'
CONFIG = {'window': [3, 5], 'minAgeHours': 24}
DIGEST = 'sha256:' + 'b' * 64


def tag(name, updated=OLD_DAY, digest=DIGEST):
    return {'name': name, 'digest': digest, 'last_updated': updated}


TRAEFIK_TAGS = [tag('v3.7.17'), tag('v3.7.18'), tag('v3.7.19-rc1'), tag('v3.8.0'), tag('3.7.20'), tag('v3.7.2')]
KUMA_TAGS = [tag('2.5.9-rootless'), tag('2.5.10'), tag('2.5.10-rootless'), tag('2.5.11-slim-rootless'), tag('2.6.0-rootless')]

PROXY = """name: coolify-proxy
services:
  traefik:
    container_name: coolify-proxy
    image: 'traefik@sha256:%s'
    command:
      - '--providers.docker.password=SECRET_THAT_MUST_NOT_LEAK'
  hatchkit-docker-discovery:
    image: 'hatchkit-security/docker-discovery:20261023'
""" % ('a' * 64)


class Versions(unittest.TestCase):
    def test_only_a_higher_patch_of_the_same_minor_and_variant_is_picked(self):
        version, picked = sp.pick_patch('traefik', (3, 7, 17), TRAEFIK_TAGS)
        self.assertEqual((version, picked['name']), ((3, 7, 18), 'v3.7.18'))
        version, picked = sp.pick_patch('kuma', (2, 5, 9), KUMA_TAGS)
        self.assertEqual(picked['name'], '2.5.10-rootless', 'never the non-rootless or slim variant')
        self.assertIsNone(sp.pick_patch('traefik', (3, 7, 18), TRAEFIK_TAGS), 'no minor jump, no rc')
        self.assertIsNone(sp.pick_patch('kuma', (2, 5, 10), KUMA_TAGS))

    def test_advisories_are_matched_to_a_same_minor_fix(self):
        ledger = {'findings': [
            {'kind': 'advisory', 'service': 'traefik', 'version': '3.7.17', 'id': 'GHSA-1', 'fixed': '3.6.30, 3.7.18'},
            {'kind': 'advisory', 'service': 'traefik', 'version': '3.7.17', 'id': 'GHSA-2', 'fixed': '3.8.1'},
            {'kind': 'advisory', 'service': 'coolify', 'version': '4.6.0', 'id': 'GHSA-3', 'fixed': '4.6.1'},
            {'kind': 'image-package', 'service': 'traefik', 'id': 'CVE-1'}]}
        rows = sp.advisories_for(ledger, 'traefik', (3, 7, 17))
        self.assertEqual(rows, [{'id': 'GHSA-1', 'severity': None, 'fixedIn': (3, 7, 18)},
                                {'id': 'GHSA-2', 'severity': None, 'fixedIn': None}])

    def test_an_advisory_fix_goes_at_once_a_plain_patch_waits_for_age_and_window(self):
        candidate = ((3, 7, 18), tag('v3.7.18', updated='2026-11-07T01:00:00Z'))
        advisory = [{'id': 'GHSA-1', 'severity': 'high', 'fixedIn': (3, 7, 18)}]
        afternoon = NOW.replace(hour=14)
        self.assertEqual(sp.decide('traefik', (3, 7, 17), candidate, advisory, {}, afternoon, CONFIG)[:2],
                         ('patch', 'fixes GHSA-1'))
        self.assertEqual(sp.decide('traefik', (3, 7, 17), candidate, [], {}, NOW, CONFIG)[0], 'wait', 'too new')
        aged = ((3, 7, 18), tag('v3.7.18'))
        self.assertEqual(sp.decide('traefik', (3, 7, 17), aged, [], {}, afternoon, CONFIG)[0], 'wait', 'outside window')
        self.assertEqual(sp.decide('traefik', (3, 7, 17), aged, [], {}, NOW, CONFIG)[0], 'patch')
        self.assertEqual(sp.decide('traefik', (3, 7, 17), aged, advisory, {'paused': True}, NOW, CONFIG)[0], 'paused')
        self.assertEqual(sp.decide('traefik', (3, 7, 17), None, advisory, {}, NOW, CONFIG)[0], 'none')

    def test_plan_pins_traefik_by_digest_and_refuses_a_forced_minor_jump(self):
        target = {'name': 'traefik', 'kind': 'traefik', 'container': 'coolify-proxy'}
        page = {'results': TRAEFIK_TAGS, 'next': None}
        with patch.object(sp, 'traefik_version', return_value=(3, 7, 17)):
            plan = sp.plan_target(target, {}, {}, NOW, CONFIG, fetch=lambda url: page)
            self.assertEqual(plan['ref'], 'traefik:v3.7.18@' + DIGEST)
            self.assertEqual(plan['action'], 'patch')
            with self.assertRaises(sp.PatchError):
                sp.plan_target(target, {}, {}, NOW, CONFIG, forced_tag='v3.8.0', fetch=lambda url: page)
            forced = sp.plan_target(target, {}, {}, NOW, CONFIG, forced_tag='v3.7.17', fetch=lambda url: page)
            self.assertEqual((forced['action'], forced['candidate']), ('patch', '3.7.17'))


class Compose(unittest.TestCase):
    def test_only_the_one_image_line_changes(self):
        new, old = sp.replace_image(PROXY, 'traefik', 'traefik:v3.7.18@' + DIGEST)
        self.assertEqual(old, 'traefik@sha256:' + 'a' * 64)
        changed = [(a, b) for a, b in zip(PROXY.splitlines(), new.splitlines()) if a != b]
        self.assertEqual(changed, [("    image: 'traefik@sha256:%s'" % ('a' * 64), "    image: 'traefik:v3.7.18@%s'" % DIGEST)])
        kuma = "services:\n  uptime-kuma:\n    image: 'louislam/uptime-kuma:2.5.9-rootless'\n"
        self.assertEqual(sp.kuma_version(kuma), (2, 5, 9))
        with self.assertRaises(sp.PatchError):
            sp.replace_image(PROXY + "  other:\n    image: traefik:v3\n", 'traefik', 'x')

    def test_regressions_count_only_hosts_that_answered_before(self):
        before = {'a.test': '200', 'b.test': '503', 'c.test': '302', 'd.test': '404'}
        after = {'a.test': '000', 'b.test': '503', 'c.test': '302', 'd.test': '502'}
        self.assertEqual(sp.regressions(before, after), ['a.test', 'd.test'])

    def test_policy_pin_moves_and_records_the_exact_hash_file_integrity_accepts(self):
        with tempfile.TemporaryDirectory() as folder:
            policy, record = Path(folder, 'container-policy.json'), Path(folder, 'record.json')
            policy.write_text(json.dumps({'schema': 2, 'policies': [
                {'resource': 'traefik', 'selector': {'name': 'coolify-proxy'}, 'expected': {'imageId': 'sha256:old'}},
                {'resource': 'kuma', 'selector': {'name': 'uptime-kuma-x'}, 'expected': {'uid': 1000}}]}))
            before, changed = sp.policy_pin('coolify-proxy', 'sha256:new', policy, record)
            self.assertTrue(changed)
            saved = json.loads(record.read_text())
            self.assertEqual(saved['sha256'], hashlib.sha256(policy.read_bytes()).hexdigest())
            self.assertEqual(json.loads(policy.read_text())['policies'][0]['expected']['imageId'], 'sha256:new')
            self.assertEqual(sp.policy_pin('uptime-kuma-x', 'sha256:new', policy, record)[1], False, 'no pin, no write')
            sp.write_policy(before, policy, record)
            self.assertEqual(json.loads(record.read_text())['sha256'], hashlib.sha256(before.encode()).hexdigest())


class FakeProxy:
    """Enough Docker for patch_traefik: compose up recreates, network connect reattaches."""

    def __init__(self, folder, new_routes_fail=False, flapping=()):
        self.compose = Path(folder, 'docker-compose.yml')
        self.compose.write_text(PROXY)
        self.networks = {'coolify', 'hatchkit-docker-discovery', 'app-1', 'app-2'}
        self.image = 'sha256:old'
        self.new_routes_fail = new_routes_fail
        self.flapping = set(flapping)  # hosts whose app answers 200 until the first swap, then 503
        self.swaps = 0
        self.calls = []

    def run(self, args, timeout=120, check=False, input=None, cwd=None):
        self.calls.append(args)
        if args[:2] == ['docker', 'compose']:
            self.image = 'sha256:new' if 'v3.7.18' in self.compose.read_text() else 'sha256:old'
            self.networks = {'coolify', 'hatchkit-docker-discovery'}  # the trap: runtime networks are gone
            self.swaps += 1
        elif args[:3] == ['docker', 'network', 'connect']:
            self.networks.add(args[3])
        return NS(returncode=0, stdout='', stderr='')

    def inspect(self, name):
        return {'Image': self.image, 'NetworkSettings': {'Networks': {n: {} for n in self.networks}},
                'Config': {}, 'Mounts': []}

    def statuses(self, hosts, fetch=None):
        ok = self.networks >= {'app-1', 'app-2'} and not (self.new_routes_fail and self.image == 'sha256:new')
        return {h: '503' if self.swaps and h in self.flapping else '200' if ok else '000' for h in hosts}


SOURCES = {'a.test': 'container:app-a', 'www.a.test': 'container:app-a', 'b.test': 'container:app-b',
           'c.test': 'file:c.yml'}


class Swap(unittest.TestCase):
    def swap(self, sources=None, **fake_options):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fake = FakeProxy(folder.name, **fake_options)
        policy = Path(folder.name, 'policy.json')
        policy.write_text(json.dumps({'policies': [{'selector': {'name': 'coolify-proxy'},
                                                    'expected': {'imageId': 'sha256:old'}}]}))
        target = {'name': 'traefik', 'kind': 'traefik', 'container': 'coolify-proxy', 'compose': str(fake.compose)}
        with patch.object(sp, 'run', fake.run), patch.object(sp, 'inspect', fake.inspect), \
                patch.object(sp, 'statuses', fake.statuses), patch.object(sp, 'pull', return_value='sha256:new'), \
                patch.object(sp, 'traefik_canary'), \
                patch.object(sp, 'route_sources', return_value=sources or {'a.test': 'container:a', 'b.test': 'container:b'}), \
                patch.object(sp, 'wait_healthy', lambda name, image, seconds: (fake.image == image, {})), \
                patch.object(sp, 'SNAPSHOTS', Path(folder.name, 'snap')), patch.object(sp, 'POLICY', policy), \
                patch.object(sp, 'POLICY_RECORD', Path(folder.name, 'record.json')), patch.object(sp.time, 'sleep'):
            try:
                result = sp.patch_traefik(target, 'traefik:v3.7.18@' + DIGEST, False, lambda m: None)
            except sp.RolledBack as error:
                result = error
        return fake, policy, result

    def test_a_good_patch_reconnects_the_app_networks_and_moves_the_pin(self):
        fake, policy, result = self.swap()
        self.assertEqual(result['to'], 'traefik:v3.7.18@' + DIGEST)
        self.assertEqual(fake.image, 'sha256:new')
        self.assertLessEqual({'app-1', 'app-2'}, fake.networks)
        self.assertEqual(json.loads(policy.read_text())['policies'][0]['expected']['imageId'], 'sha256:new')
        self.assertIn(['docker', 'compose', '-f', str(fake.compose), 'up', '-d', '--no-deps', '--force-recreate', 'traefik'], fake.calls)
        self.assertTrue(list(Path(fake.compose.parent, 'backups').glob('docker-compose.before-service-patch-*.yml')))

    def test_failing_routes_roll_back_compose_image_and_pin(self):
        fake, policy, result = self.swap(new_routes_fail=True)
        self.assertIsInstance(result, sp.RolledBack)
        self.assertIn('routes stopped answering: a.test, b.test', result.reason)
        self.assertIsNone(result.rollback_problem)
        self.assertEqual(fake.compose.read_text(), PROXY)
        self.assertEqual(fake.image, 'sha256:old')
        self.assertLessEqual({'app-1', 'app-2'}, fake.networks)
        self.assertEqual(json.loads(policy.read_text())['policies'][0]['expected']['imageId'], 'sha256:old')
        self.assertTrue(result.routes, 'nothing but routes failed')

    def test_one_app_that_turns_503_after_the_swap_cannot_stop_the_patch(self):
        # Both hostnames of one app: 200 before, 503 after, as an app that wants to hold the proxy back would.
        fake, policy, result = self.swap(sources=SOURCES, flapping=('a.test', 'www.a.test'))
        self.assertNotIsInstance(result, Exception)
        self.assertEqual(result['flapped'], ['a.test', 'www.a.test'])
        self.assertEqual(result['hostsChecked'], 4)
        self.assertEqual(fake.image, 'sha256:new')
        self.assertEqual(json.loads(policy.read_text())['policies'][0]['expected']['imageId'], 'sha256:new')

    def test_most_apps_failing_is_the_proxy_and_rolls_back(self):
        fake, policy, result = self.swap(sources=SOURCES, flapping=('a.test', 'b.test'))
        self.assertIsInstance(result, sp.RolledBack)
        self.assertIn('routes stopped answering: a.test, b.test', result.reason)
        self.assertEqual(fake.image, 'sha256:old')
        # They still fail on the old proxy: recorded, and still a failure on routes alone.
        self.assertIn('routes stopped answering', result.rollback_problem)
        self.assertTrue(result.routes)

    def test_the_verdict_counts_apps_not_hostnames(self):
        before = {'a.test': '200', 'www.a.test': '200', 'x.a.test': '200', 'b.test': '200', 'c.test': '200', 'd.test': '503'}
        sources = dict(SOURCES, **{'x.a.test': 'container:app-a', 'd.test': 'container:app-d'})
        self.assertFalse(sp.proxy_at_fault(before, ['a.test', 'www.a.test', 'x.a.test'], sources), 'one app of three')
        self.assertTrue(sp.proxy_at_fault(before, ['a.test', 'b.test'], sources), 'two apps of three')
        self.assertFalse(sp.proxy_at_fault({'a.test': '200', 'b.test': '200'}, ['a.test'], sources), 'one of two')
        self.assertTrue(sp.proxy_at_fault({'a.test': '200'}, ['a.test'], sources), 'the only app: cannot tell, roll back')
        self.assertTrue(sp.proxy_at_fault(before, ['a.test', 'www.a.test', 'x.a.test'], {}), 'unknown sources count one each')

    def test_sources_group_hostnames_by_container_and_dynamic_file(self):
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, 'dynamic').mkdir()
            Path(folder, 'dynamic', 'c.yml').write_text('rule: Host(`c.test`) || Host(`bad host`)\n')
            labels = {'app-a': {'traefik.http.routers.x.rule': 'Host(`a.test`) || Host(`www.a.test`)'},
                      'app-b': {'traefik.http.routers.y.rule': 'Host(`b.test`)', 'other': 'Host(`no.test`)'}}
            with patch.object(sp, 'run', return_value=NS(stdout='app-b\napp-a\n')), \
                    patch.object(sp, 'inspect', lambda name: {'Config': {'Labels': labels[name]}}):
                self.assertEqual(sp.route_sources(folder), SOURCES)
                self.assertEqual(sp.routed_hosts(folder), ['a.test', 'b.test', 'c.test', 'www.a.test'])


PG_OLD = 'postgres:18.6-alpine@sha256:' + 'a' * 64
PG_COMPOSE = """services:
  listmonk:
    image: 'hatchkit-security/listmonk-x:20261024'
  postgres:
    image: '%s'
    environment:
      POSTGRES_PASSWORD: SECRET_THAT_MUST_NOT_LEAK
""" % PG_OLD
PG_TAGS = [tag('18.6-alpine', digest='sha256:' + 'a' * 64), tag('18.6-alpine3.24'), tag('18.6'),
           tag('18-alpine'), tag('19.0-alpine'), tag('17.9-alpine'), tag('18.6-bookworm')]


class Postgres(unittest.TestCase):
    def test_a_rebuild_of_the_running_tag_or_a_higher_minor_of_the_major_is_picked(self):
        current, running = (18, 6), 'sha256:' + 'a' * 64
        self.assertIsNone(sp.pick_postgres(current, running, PG_TAGS))
        rebuilt = PG_TAGS + [tag('18.6-alpine', digest=DIGEST)]
        self.assertEqual(sp.pick_postgres(current, running, rebuilt[-1:])[1]['digest'], DIGEST)
        self.assertEqual(sp.pick_postgres(current, running, PG_TAGS + [tag('18.7-alpine')])[0], (18, 7))

    def plan(self, compose_text, tags, **options):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        compose = Path(folder.name, 'docker-compose.yml')
        compose.write_text(compose_text)
        target = {'name': 'listmonk-db', 'kind': 'postgres', 'container': 'postgres-x', 'compose': str(compose)}
        return sp.plan_target(target, {}, {}, NOW, CONFIG, fetch=lambda url: {'results': tags}, **options)

    def test_plan_pins_the_rebuild_by_digest_and_never_crosses_a_major(self):
        plan = self.plan(PG_COMPOSE, [tag('18.6-alpine', digest=DIGEST), tag('19.0-alpine')])
        self.assertEqual((plan['action'], plan['ref'], plan['rebuild']), ('patch', 'postgres:18.6-alpine@' + DIGEST, DIGEST))
        self.assertEqual(self.plan(PG_COMPOSE, PG_TAGS)['action'], 'none')
        with self.assertRaises(sp.PatchError):
            self.plan(PG_COMPOSE, [tag('19.0-alpine')], forced_tag='19.0-alpine')
        self.assertNotIn('SECRET', json.dumps(plan))

    def test_a_floating_or_derived_compose_image_is_refused(self):
        for ref in ('postgres:18-alpine', 'postgres:18.6-alpine', 'hatchkit-security/postgres:listmonk-18.6'):
            with self.assertRaises(sp.PatchError):
                sp.postgres_ref(PG_COMPOSE.replace(PG_OLD, ref))

    def test_canaries_must_agree(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        shapes = iter([{'listmonk': [9, 400]}, {'listmonk': [9, 399]}])
        with patch.object(sp, 'run', return_value=NS(returncode=0, stdout='', stderr='')), \
                patch.object(sp, 'volume_path', return_value=Path(folder.name)), \
                patch.object(sp, 'pg_ready', return_value=True), patch.object(sp, 'pg_shape', lambda name: next(shapes)):
            with self.assertRaisesRegex(sp.PatchError, 'differ from the old image'):
                sp.postgres_canaries({'Config': {'Env': ['POSTGRES_USER=x']}, 'HostConfig': {}}, PG_OLD,
                                     'postgres:18.6-alpine@' + DIGEST, Path(folder.name), '/var/lib/postgresql', folder.name)
        self.assertEqual(list(Path(folder.name).glob('canary.env')), [])


RUNNING_IMAGE = 'sha256:' + 'c' * 64


def kev_row(**over):
    row = {'kind': 'image-package', 'service': RUNNING_IMAGE, 'name': 'libxslt', 'id': 'CVE-2026-0001',
           'version': '1.1.43-r3', 'fixed': '1.1.43-r4', 'fixState': 'fixed', 'containers': ['postgres-x'],
           'knownExploited': True}
    row.update(over)
    return row


class PostgresKnownExploited(unittest.TestCase):
    """A known-exploited package fix in a newer Postgres image is taken at once, not in the window."""
    LATER = NOW.replace(hour=14)
    FRESH = '2026-11-07T12:00:00Z'

    def plan(self, rows, apk_fixed, tags=None, image=RUNNING_IMAGE):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        compose = Path(folder.name, 'docker-compose.yml')
        compose.write_text(PG_COMPOSE)
        target = {'name': 'listmonk-db', 'kind': 'postgres', 'container': 'postgres-x', 'compose': str(compose)}
        tags = tags or [tag('18.7-alpine', updated=self.FRESH)]
        inspected = []

        def fake_inspect(name):
            inspected.append(name)
            return {'Image': image}
        with patch.object(sp, 'inspect', fake_inspect):
            plan = sp.plan_target(target, {}, {'findings': rows}, self.LATER, CONFIG,
                                  fetch=lambda url: {'results': tags}, apk_fixed=apk_fixed)
        return plan, inspected

    def test_a_candidate_that_carries_the_fix_is_patched_outside_the_window_and_age(self):
        seen = []

        def apk_fixed(ref, rows):
            seen.append((ref, [r['package'] for r in rows]))
            return ['CVE-2026-0001']
        plan, _ = self.plan([kev_row()], apk_fixed)
        self.assertEqual((plan['action'], plan['fixes']), ('patch', ['CVE-2026-0001']))
        self.assertIn('known-exploited', plan['reason'])
        self.assertEqual(plan['ref'], 'postgres:18.7-alpine@' + DIGEST)
        self.assertEqual(seen, [('postgres:18.7-alpine@' + DIGEST, ['libxslt'])])
        self.assertIn('CVE-2026-0001', plan['advisories'])

    def test_a_candidate_without_the_fix_keeps_waiting_and_names_the_finding(self):
        plan, _ = self.plan([kev_row()], lambda ref, rows: [])
        self.assertEqual(plan['action'], 'wait')
        self.assertEqual(plan['exploitedUnfixed'], ['CVE-2026-0001'])

    def test_no_candidate_names_the_unfixed_finding(self):
        plan, _ = self.plan([kev_row()], lambda ref, rows: self.fail('nothing to check'),
                            tags=[tag('18.6-alpine', digest='sha256:' + 'a' * 64)])
        self.assertEqual((plan['action'], plan['exploitedUnfixed']), ('none', ['CVE-2026-0001']))

    def test_stale_unexploited_unfixed_or_foreign_rows_change_nothing(self):
        never = lambda ref, rows: self.fail('no row should reach the image check')
        for row in (kev_row(service='sha256:' + 'd' * 64), kev_row(knownExploited=False),
                    kev_row(fixState='not-fixed', fixed=None), kev_row(containers=['other'])):
            plan, _ = self.plan([row], never)
            self.assertEqual(plan['action'], 'wait', row)
            self.assertNotIn('exploitedUnfixed', plan)

    def test_docker_is_asked_only_when_the_ledger_names_the_container(self):
        _, inspected = self.plan([kev_row(containers=['other'])], lambda ref, rows: [])
        self.assertEqual(inspected, [])

    def test_alpine_fixed_reads_and_compares_with_the_images_own_apk(self):
        calls = []

        def fake_run(args, timeout=120, check=False, input=None, cwd=None):
            calls.append(args)
            if args[-4:-2] == ['version', '-t']:
                order = {('1.1.43-r4', '1.1.43-r4'): '=', ('1.22.2-r1', '1.22.3-r0'): '<'}[tuple(args[-2:])]
                return NS(returncode=0, stdout=order + '\n', stderr='')
            return NS(returncode=0, stdout='libxslt libxslt-1.1.43-r4\nkrb5-libs krb5-libs-1.22.2-r1\n', stderr='')
        rows = [kev_row(), kev_row(id='CVE-2026-0002', name='krb5-libs', fixed='1.22.3-r0'), kev_row(id='CVE-2026-0003', name='zlib')]
        rows = sp.exploited_rows({'findings': rows}, 'postgres-x', RUNNING_IMAGE)
        with patch.object(sp, 'run', fake_run):
            self.assertEqual(sp.alpine_fixed('postgres:18.7-alpine@' + DIGEST, rows), ['CVE-2026-0001'])
        self.assertTrue(all('--network' in c and 'none' in c for c in calls))


class Sync(unittest.TestCase):
    def test_the_script_goes_over_stdin_with_database_parts_and_standalone_rows(self):
        calls = []

        def fake_run(args, timeout=120, check=False, input=None, cwd=None):
            calls.append((args, input))
            return NS(returncode=0, stdout='[]\n', stderr='')
        sync = {'services': [{'uuid': 'u1', 'app': 'postgres', 'container': 'postgres-u1', 'kind': 'postgres',
                              'part': 'database'}], 'standalonePostgres': ['g145']}
        with patch.object(sp, 'run', fake_run):
            sp.sync_coolify(sync, False)
        (args, stdin), = calls
        self.assertEqual((args[-1], stdin), ('php', sp.SYNC_PHP))
        self.assertFalse(any('/tmp' in a for a in args))
        sent = json.loads(next(a for a in args if a.startswith('HK_ARGS='))[len('HK_ARGS='):])
        self.assertEqual((sent['services'][0]['part'], sent['services'][0]['prefix']), ('database', 'postgres:'))
        self.assertEqual(sent['standalone'][0]['uuid'], 'g145')
        # Coolify's own user: a root run leaves a root-owned SSH mux socket that
        # breaks every later Coolify job on that server.
        self.assertEqual(args[args.index('-u') + 1], 'www-data')

    def test_only_a_local_rebuild_may_move_its_provenance_label(self):
        calls = []
        with patch.object(sp, 'run', lambda args, **k: calls.append(args) or NS(returncode=0, stdout='[]\n', stderr='')):
            sp.sync_coolify({'services': [{'uuid': 'u1', 'app': 'plausible', 'container': 'plausible-u1', 'kind': 'local'},
                                          {'uuid': 'u2', 'app': 'valkey', 'container': 'valkey-u2', 'kind': 'valkey'}]}, False)
        sent = json.loads(next(a for a in calls[0] if a.startswith('HK_ARGS='))[len('HK_ARGS='):])['services']
        self.assertEqual([s['labels'] for s in sent], [True, False])
        self.assertEqual(sent[0]['prefix'], 'localhost/hatchkit-security/plausible-u1:')
        # The PHP itself was exercised with Coolify's PHP (image+label accepted; any other
        # changed, added or second image line refused). Here: the flag reaches hk_swap and
        # the only extra line it admits is the provenance label.
        self.assertIn("hk_swap($db, $host, $s['prefix'], !empty($s['labels']))", sp.SYNC_PHP)
        self.assertEqual(sp.SYNC_PHP.count('io\\.hatchkit\\.security\\.original-image='), 1)
        self.assertIn("if ($labels) return hk_swap_local($db, $host, $prefix);", sp.SYNC_PHP)

    def test_the_service_update_closure_captures_every_variable_it_reads(self):
        # PHP closures see only what `use` names; a missing one fails at apply
        # time as "Undefined variable", after the dry run passed.
        for match in re.finditer(r'function \(\) use \(([^)]*)\) \{(.*?)\n\s*\}\);', sp.SYNC_PHP, re.S):
            captured = set(re.findall(r'\$(\w+)', match.group(1)))
            used = set(re.findall(r'\$(\w+)', match.group(2))) - {'this'}
            self.assertEqual(used - captured, set(), match.group(0)[:80])


class Clients(unittest.TestCase):
    def test_a_prefix_finds_the_stamped_app_container(self):
        ps = NS(returncode=0, stdout='o5uf-20261106T055016\nazwms\no5uf-old-rollback\n', stderr='')
        with patch.object(sp, 'run', return_value=ps):
            self.assertEqual(sp.client_names(['o5uf-2*', 'listmonk-x']), ['o5uf-20261106T055016', 'listmonk-x'])


class FakePostgres:
    """Enough Docker for patch_postgres: compose up recreates on whatever the file names."""

    def __init__(self, folder, new_fails=False):
        self.compose = Path(folder, 'docker-compose.yml')
        self.compose.write_text(PG_COMPOSE)
        self.image = 'sha256:old'
        self.new_fails = new_fails
        self.calls = []

    def run(self, args, timeout=120, check=False, input=None, cwd=None):
        self.calls.append(args)
        if args[:2] == ['docker', 'compose']:
            self.image = 'sha256:new' if DIGEST in self.compose.read_text() else 'sha256:old'
        return NS(returncode=0, stdout='', stderr='')

    def inspect(self, name):
        ref = PG_OLD if self.image == 'sha256:old' else 'postgres:18.6-alpine@' + DIGEST
        return {'Image': self.image, 'State': {'Running': True}, 'HostConfig': {},
                'Config': {'Image': ref, 'Env': []},
                'Mounts': [{'Type': 'volume', 'Name': 'x_postgres-data', 'Destination': '/var/lib/postgresql'}]}

    def wait_healthy(self, name, image, seconds):
        return (self.image == image and not (self.new_fails and image == 'sha256:new')), {'status': 'unhealthy'}


class PostgresSwap(unittest.TestCase):
    def swap(self, **fake_options):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fake = FakePostgres(folder.name, **fake_options)
        policy = Path(folder.name, 'policy.json')
        policy.write_text(json.dumps({'policies': [{'selector': {'name': 'postgres-x'},
                                                    'expected': {'imageId': 'sha256:old'}}]}))
        target = {'name': 'listmonk-db', 'kind': 'postgres', 'container': 'postgres-x', 'compose': str(fake.compose),
                  'project': 'x', 'composeService': 'postgres', 'clients': ['listmonk-x']}
        with patch.object(sp, 'run', fake.run), patch.object(sp, 'inspect', fake.inspect), \
                patch.object(sp, 'pull', return_value='sha256:new'), patch.object(sp, 'pg_major', return_value=18), \
                patch.object(sp, 'pg_shape', return_value={'listmonk': 9}), \
                patch.object(sp, 'postgres_canaries', return_value=[{'listmonk': [9, 4]}] * 2), \
                patch.object(sp, 'volume_path', return_value=Path(folder.name, 'vol')), \
                patch.object(sp, 'client_health', return_value={'listmonk-x': 'healthy'}), \
                patch.object(sp, 'wait_healthy', fake.wait_healthy), \
                patch.object(sp, 'SNAPSHOTS', Path(folder.name, 'snap')), patch.object(sp, 'POLICY', policy), \
                patch.object(sp, 'POLICY_RECORD', Path(folder.name, 'record.json')):
            try:
                result = sp.patch_postgres(target, 'postgres:18.6-alpine@' + DIGEST, False, lambda m: None)
            except sp.RolledBack as error:
                result = error
        return fake, policy, result

    def test_a_good_rebuild_lands_with_the_pin_and_only_the_db_service_recreated(self):
        fake, policy, result = self.swap()
        self.assertEqual((result['to'], result['clients']), ('postgres:18.6-alpine@' + DIGEST, {'listmonk-x': 'healthy'}))
        self.assertEqual(json.loads(policy.read_text())['policies'][0]['expected']['imageId'], 'sha256:new')
        self.assertIn(['docker', 'compose', '-p', 'x', '-f', str(fake.compose), 'up', '-d', '--no-deps',
                       '--force-recreate', 'postgres'], fake.calls)
        self.assertIn("hatchkit-security/listmonk-x:20261024", fake.compose.read_text())
        self.assertLess(fake.calls.index(['docker', 'stop', '-t', '120', 'postgres-x']),
                        next(i for i, c in enumerate(fake.calls) if c[:2] == ['docker', 'compose']))

    def test_an_unhealthy_new_image_rolls_back_compose_and_pin_without_touching_data(self):
        fake, policy, result = self.swap(new_fails=True)
        self.assertIsInstance(result, sp.RolledBack)
        self.assertIsNone(result.rollback_problem)
        self.assertEqual((fake.compose.read_text(), fake.image), (PG_COMPOSE, 'sha256:old'))
        self.assertEqual(json.loads(policy.read_text())['policies'][0]['expected']['imageId'], 'sha256:old')
        restores = [c for c in fake.calls if c[0] == 'rsync' and c[-1].rstrip('/').endswith('vol')]
        self.assertEqual(restores, [])


OLD_DIGEST = 'sha256:' + 'a' * 64
REDIS_COMPOSE = """services:
  cache-x:
    image: 'redis:7.2'
    command: "redis-server --requirepass SECRET_THAT_MUST_NOT_LEAK --appendonly yes"
"""
MONGO_COMPOSE = "services:\n  mongo-x:\n    image: 'mongo@%s'\n" % OLD_DIGEST
REDIS_TAGS = [tag('7.2.16', digest=OLD_DIGEST), tag('7.2.17'), tag('7.2.17-alpine'), tag('7.2'), tag('7.4.0'),
              tag('7.2.18-rc1'), tag('7.2.17-bookworm'), tag('8.0.0')]


def info(version, **over):
    row = {'ref': 'redis:7.2', 'tag': '7.2', 'version': version, 'alpine': False, 'digests': {OLD_DIGEST},
           'pinned': False}
    row.update(over)
    return row


class StoreVersions(unittest.TestCase):
    def test_only_an_exact_tag_of_the_running_minor_and_variant_is_picked(self):
        version, picked = sp.pick_pinned('redis', info((7, 2, 16)), REDIS_TAGS)
        self.assertEqual((version, picked['name']), ((7, 2, 17), '7.2.17'), 'no alpine, rc, bookworm, 7.4 or 8')
        version, picked = sp.pick_pinned('redis', info((7, 2, 16), alpine=True), REDIS_TAGS)
        self.assertEqual(picked['name'], '7.2.17-alpine')
        self.assertIsNone(sp.pick_pinned('mongo', info((7, 0, 45)), [tag('7.1.0'), tag('8.0.1'), tag('7.0.44'), tag('7.0')]))
        self.assertEqual(sp.pick_pinned('valkey', info((9, 0, 1)), [tag('9.0.2'), tag('9.1.0')])[0], (9, 0, 2))

    def test_at_the_running_version_a_rebuild_counts_and_a_floating_ref_is_pinned_once(self):
        same = [tag('7.2.16', digest=OLD_DIGEST)]
        self.assertEqual(sp.pick_pinned('redis', info((7, 2, 16)), same)[1]['digest'], OLD_DIGEST, 'not pinned yet')
        pinned = info((7, 2, 16), pinned=True)
        self.assertIsNone(sp.pick_pinned('redis', pinned, same))
        self.assertEqual(sp.pick_pinned('redis', pinned, [tag('7.2.16')])[1]['digest'], DIGEST, 'rebuilt tag')
        self.assertIsNone(sp.pick_pinned('redis', pinned, [tag('7.2.16', digest=None)]), 'no digest, no pin')

    def plan(self, kind, state, tags, target=None, hour=3, **options):
        target = dict({'name': 'app-cache', 'kind': kind, 'container': 'cache-x'}, **(target or {}))
        with patch.object(sp, 'store_info', return_value=state), patch.object(sp, 'discovery_info', return_value=state), \
                patch.object(sp, 'coolify_upgrade_running', return_value=options.pop('upgrading', False)):
            return sp.plan_target(target, {}, {}, NOW.replace(hour=hour), CONFIG, fetch=lambda url: {'results': tags},
                                  **options)

    def test_plan_pins_the_patch_by_digest_and_never_leaves_the_minor(self):
        plan = self.plan('redis', info((7, 2, 16)), REDIS_TAGS)
        self.assertEqual((plan['action'], plan['ref'], plan['candidate']), ('patch', 'redis:7.2.17@' + DIGEST, '7.2.17'))
        self.assertEqual(self.plan('redis', info((7, 2, 16)), REDIS_TAGS, hour=14)['action'], 'wait')
        with self.assertRaises(sp.PatchError):
            self.plan('redis', info((7, 2, 16)), REDIS_TAGS, forced_tag='7.4.0')
        with self.assertRaises(sp.PatchError):
            self.plan('redis', info((7, 2, 16)), REDIS_TAGS, forced_tag='7.2.17-alpine')
        mongo = self.plan('mongo', info((7, 0, 45), ref='mongo@' + OLD_DIGEST, tag=None), [tag('7.0.46'), tag('8.0.0')])
        self.assertEqual(mongo['ref'], 'mongo:7.0.46@' + DIGEST)
        valkey = self.plan('valkey', info((9, 0, 1)), [tag('9.0.1')])
        self.assertEqual((valkey['ref'], valkey['reason']), ('valkey/valkey:9.0.1@' + DIGEST, 'rebuilt image of the running tag'))

    def test_a_running_tag_that_only_needs_its_pin_says_so(self):
        plan = self.plan('redis', info((7, 2, 16)), [tag('7.2.16', digest=OLD_DIGEST)])
        self.assertEqual((plan['action'], plan['reason'], plan['ref']),
                         ('patch', 'pins the running tag by digest', 'redis:7.2.16@' + OLD_DIGEST))
        self.assertEqual(self.plan('redis', info((7, 2, 16), pinned=True), [tag('7.2.16', digest=OLD_DIGEST)])['action'], 'none')

    def test_a_floating_target_follows_only_its_own_tag_and_yields_to_a_coolify_upgrade(self):
        state = info((7, 4, 12), ref='redis:7-alpine', tag='7-alpine', alpine=True)
        tags = [tag('7-alpine'), tag('7.4.13-alpine'), tag('7-alpine3.22')]
        floating = {'floating': True}
        plan = self.plan('redis', state, tags, floating)
        self.assertEqual((plan['action'], plan['ref']), ('patch', 'redis:7-alpine@' + DIGEST))
        self.assertEqual(self.plan('redis', state, [tag('7-alpine', digest=OLD_DIGEST)], floating)['action'], 'none')
        self.assertEqual(self.plan('redis', state, tags, floating, upgrading=True)['action'], 'wait')
        with self.assertRaises(sp.PatchError):
            self.plan('redis', state, tags, floating, forced_tag='7.4.13-alpine')
        with self.assertRaises(sp.PatchError):
            self.plan('redis', info((7, 2, 16), ref='redis@' + OLD_DIGEST, tag=None), tags, floating)

    def test_the_discovery_base_is_rebuilt_on_a_python_patch_or_an_unknown_base_digest(self):
        state = {'ref': sp.DISCOVERY_REPO + ':20261023', 'tag': '3.14.9-alpine', 'version': (3, 14, 9), 'alpine': True,
                 'digests': set(), 'pinned': False}
        tags = [tag('3.14.9-alpine'), tag('3.14.10-alpine'), tag('3.14.10'), tag('3.15.0-alpine'), tag('3.14-alpine')]
        plan = self.plan('discovery', state, tags, {'name': 'discovery'})
        self.assertEqual((plan['action'], plan['ref']), ('patch', 'python:3.14.10-alpine@' + DIGEST))
        first = self.plan('discovery', state, tags[:1], {'name': 'discovery'})
        self.assertEqual((first['action'], first['ref']), ('patch', 'python:3.14.9-alpine@' + DIGEST), 'base digest unknown')
        known = dict(state, digests={DIGEST}, pinned=True)
        self.assertEqual(self.plan('discovery', known, tags[:1], {'name': 'discovery'})['action'], 'none')


class StoreInfo(unittest.TestCase):
    def read(self, kind, compose_text, image, version_line, alpine=False, digests=()):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        compose = Path(folder.name, 'docker-compose.yml')
        compose.write_text(compose_text)

        def fake_run(args, timeout=120, check=False, input=None, cwd=None):
            if args[:3] == ['docker', 'image', 'inspect']:
                return NS(returncode=0, stdout=json.dumps(list(digests)), stderr='')
            if args[-1] == '--version':
                return NS(returncode=0, stdout=version_line, stderr='')
            return NS(returncode=0 if alpine else 1, stdout='', stderr='')
        live = {'State': {'Running': True}, 'Image': 'sha256:id', 'Config': {'Image': image}}
        with patch.object(sp, 'run', fake_run), patch.object(sp, 'inspect', return_value=live):
            return sp.store_info({'kind': kind, 'container': 'c', 'compose': str(compose)})

    def test_the_version_comes_from_the_binary_and_the_digests_from_the_image(self):
        got = self.read('redis', REDIS_COMPOSE, 'redis:7.2', 'Redis server v=7.2.16 sha=00000000:0 malloc=jemalloc-5.3.0',
                        digests=['redis@' + OLD_DIGEST, 'other/redis@' + DIGEST])
        self.assertEqual((got['version'], got['alpine'], got['digests'], got['pinned']),
                         ((7, 2, 16), False, {OLD_DIGEST}, False))
        got = self.read('mongo', MONGO_COMPOSE, 'mongo@' + OLD_DIGEST, 'db version v7.0.45\nBuild Info: {')
        self.assertEqual((got['version'], got['tag'], got['digests'], got['pinned']), ((7, 0, 45), None, {OLD_DIGEST}, False))
        pinned = "services:\n  v:\n    image: 'valkey/valkey:9.0.1-alpine@%s'\n" % OLD_DIGEST
        got = self.read('valkey', pinned, 'valkey/valkey:9.0.1-alpine@' + OLD_DIGEST, 'Valkey server v=9.0.1 sha=0', alpine=True)
        self.assertEqual((got['version'], got['pinned']), ((9, 0, 1), True))

    def test_a_derived_image_or_a_container_on_another_image_is_refused(self):
        with self.assertRaises(sp.PatchError):
            self.read('redis', REDIS_COMPOSE.replace('redis:7.2', 'redis-stack:7.2'), 'redis-stack:7.2', 'v=7.2.16')
        with self.assertRaises(sp.PatchError):
            self.read('redis', REDIS_COMPOSE.replace('redis:7.2', 'bitnami/redis:7.2'), 'bitnami/redis:7.2', 'v=7.2.16')
        with self.assertRaisesRegex(sp.PatchError, 'does not run the compose image'):
            self.read('redis', REDIS_COMPOSE, 'redis:7.4', 'v=7.4.1')


class StoreReads(unittest.TestCase):
    def test_the_redis_password_never_enters_a_host_command_line(self):
        calls = []

        def fake_run(args, timeout=120, check=False, input=None, cwd=None):
            calls.append(args)
            if 'EVAL' in args:
                return NS(returncode=0, stdout='41\n' if args[args.index('-n') + 1] == '0' else '0\n', stderr='')
            return NS(returncode=0, stdout='# Keyspace\ndb0:keys=50,expires=9,avg_ttl=1\ndb3:keys=2,expires=2\n', stderr='')
        with patch.object(sp, 'run', fake_run):
            self.assertEqual(sp.redis_shape('cache-x', 'redis', 1234), {'db0': 41}, 'a db of expiring keys only is left out')
        for args in calls:
            self.assertEqual(args[:5], ['docker', 'exec', 'cache-x', 'sh', '-c'])
            self.assertIn('REDISCLI_AUTH="${REDIS_PASSWORD}"', args[5])
            self.assertNotIn('-a', args)
            self.assertNotIn('-e', args, 'no docker exec -e NAME=value either')
        with self.assertRaises(sp.PatchError):
            sp.redis_cli('cache-x', 'redis', ['PING'], password_env='X; echo injected')

    def test_an_error_reply_is_not_a_keyspace(self):
        reply = NS(returncode=0, stdout='NOAUTH Authentication required.\n', stderr='')
        with patch.object(sp, 'run', return_value=reply):
            with self.assertRaises(sp.PatchError):
                sp.redis_keyspace('cache-x', 'redis')

    def test_mongo_counts_come_from_one_marked_line_and_credentials_from_the_container_env(self):
        out = 'Warning: something\nHKSHAPE {"app": {"users": 12, "games": 3400}, "admin": {"system.users": 1}}\n'
        calls = []
        with patch.object(sp, 'run', side_effect=lambda args, **k: calls.append(args) or NS(returncode=0, stdout=out, stderr='')):
            self.assertEqual(sp.mongo_shape('mongo-x'), {'app': {'users': 12, 'games': 3400}, 'admin': {'system.users': 1}})
        script = calls[0][-1]
        self.assertIn('process.env.MONGO_INITDB_ROOT_PASSWORD', script)
        self.assertIn("name === 'local' || name === 'config'", script)
        self.assertFalse([a for a in calls[0] if a in ('-u', '-p', '--password')])
        with patch.object(sp, 'run', return_value=NS(returncode=1, stdout='MongoServerError: Authentication failed', stderr='')):
            with self.assertRaisesRegex(sp.PatchError, '^mongosh in mongo-x failed$'):
                sp.mongo_shape('mongo-x')

    def test_missing_data_is_what_was_there_before(self):
        self.assertEqual(sp.store_missing('mongo', {'app': ['a', 'b'], 'old': ['x']}, {'app': ['a', 'c']}), ['app.b', 'old.x'])
        self.assertEqual(sp.store_missing('redis', ['db0', 'db1'], ['db0', 'db2']), ['db1'])


class StoreCanaries(unittest.TestCase):
    def canaries(self, kind, live, shapes, snapshot=True):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        calls, seen_env = [], []

        def fake_run(args, timeout=120, check=False, input=None, cwd=None):
            calls.append(args)
            if args[:2] == ['docker', 'run'] and '--env-file' in args:
                seen_env.append(Path(args[args.index('--env-file') + 1]).read_text())
            return NS(returncode=0, stdout='', stderr='')
        shapes = iter(shapes)
        with patch.object(sp, 'run', fake_run), patch.object(sp, 'volume_path', return_value=Path(folder.name, 'vol')), \
                patch.object(sp, 'redis_ready', return_value=True), patch.object(sp, 'mongo_ready', return_value=True), \
                patch.object(sp, 'redis_shape', lambda *a: next(shapes)), patch.object(sp, 'mongo_shape', lambda *a: next(shapes)):
            try:
                result = sp.store_canaries(kind, live, 'sha256:old', 'new@' + DIGEST,
                                           Path(folder.name) if snapshot else None, sp.STORE[kind]['data'], folder.name)
            except sp.PatchError as error:
                result = error
        self.assertEqual(list(Path(folder.name).glob('canary.env')), [])
        return result, [c for c in calls if c[:2] == ['docker', 'run']], seen_env

    REDIS_LIVE = {'HostConfig': {'Memory': 268435456}, 'Config': {
        'Env': ['REDIS_PASSWORD=SECRET_THAT_MUST_NOT_LEAK'], 'Entrypoint': ['docker-entrypoint.sh'],
        'Cmd': ['redis-server', '--appendonly', 'yes']},
        'Mounts': [{'Type': 'volume', 'Name': 'data', 'Destination': '/data'},
                   {'Type': 'bind', 'Source': '/srv/redis.conf', 'Destination': '/usr/local/etc/redis/redis.conf'}]}

    def test_redis_runs_the_live_command_with_the_env_from_a_private_file(self):
        result, runs, env = self.canaries('redis', self.REDIS_LIVE, [{'db0': 41}, {'db0': 41}])
        self.assertEqual(result, [{'db0': 41}, {'db0': 41}])
        self.assertEqual([r[r.index('--entrypoint') + 2] for r in runs], ['sha256:old', 'new@' + DIGEST], 'old first, then new')
        first = runs[0]
        self.assertEqual(first[first.index('sha256:old') + 1:], ['redis-server', '--appendonly', 'yes'])
        self.assertIn('/srv/redis.conf:/usr/local/etc/redis/redis.conf:ro', first)
        self.assertEqual(first[first.index('--network') + 1], 'none')
        self.assertEqual(env, ['REDIS_PASSWORD=SECRET_THAT_MUST_NOT_LEAK\n'] * 2)
        self.assertNotIn('SECRET', json.dumps(runs))

    def test_canaries_must_read_the_same_data(self):
        result, _, _ = self.canaries('redis', self.REDIS_LIVE, [{'db0': 41}, {'db0': 40}])
        self.assertRegex(str(result), 'differs from the old image')

    def test_mongo_runs_standalone_without_any_credential(self):
        live = {'HostConfig': {}, 'Mounts': [{'Type': 'bind', 'Source': '/srv/mongod.conf', 'Destination': '/etc/mongo/mongod.conf'}],
                'Config': {'Env': ['MONGO_INITDB_ROOT_PASSWORD=SECRET_THAT_MUST_NOT_LEAK'], 'Entrypoint': ['docker-entrypoint.sh'],
                           'Cmd': ['mongod', '--config', '/etc/mongo/mongod.conf']}}
        shape = {'app': {'users': 12}}
        result, runs, env = self.canaries('mongo', live, [shape, shape])
        self.assertEqual(result, [shape, shape])
        self.assertEqual(env, [], 'no env file: the image then starts mongod without access control')
        for call in runs:
            self.assertEqual(call[-5:], ['mongod', '--bind_ip', '127.0.0.1', '--dbpath', '/data/db'])
            self.assertNotIn('--config', call)
            self.assertFalse([a for a in call if 'mongod.conf' in a], 'no replica-set config in the canary')

    def test_without_a_data_volume_only_the_new_image_is_started(self):
        live = {'HostConfig': {}, 'Mounts': [], 'Config': {'Env': [], 'Entrypoint': ['tini', '--', 'docker-entrypoint.sh'],
                                                             'Cmd': ['valkey-server']}}
        result, runs, _ = self.canaries('valkey', live, [], snapshot=False)
        self.assertEqual(result, [])
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0][-4:], ['new@' + DIGEST, '--', 'docker-entrypoint.sh', 'valkey-server'])
        self.assertNotIn('-v', runs[0])


class FakeStore:
    """Enough Docker for patch_store: compose up recreates on what the file (or the moved local tag) names."""

    def __init__(self, folder, compose_text, old_ref, new_fails=False, mounts=True, floating=False, moved_tag='sha256:old'):
        self.compose = Path(folder, 'docker-compose.yml')
        self.compose.write_text(compose_text)
        self.old_ref, self.image, self.tagged = old_ref, 'sha256:old', moved_tag
        self.host = {}
        self.new_fails, self.mounts, self.floating = new_fails, mounts, floating
        self.calls = []

    def run(self, args, timeout=120, check=False, input=None, cwd=None):
        self.calls.append(args)
        if args[:2] == ['docker', 'tag']:
            self.tagged = args[2]
        elif args[:2] == ['docker', 'update']:
            self.host = dict(self.before_update)
        elif args[:2] == ['docker', 'compose']:
            self.before_update, self.host = self.host, {}  # the compose file carries no limits
            # An unpinned line starts what the local tag points at: 'sha256:newer' models a tag a later pull moved.
            self.image = self.tagged if self.floating else ('sha256:new' if DIGEST in self.compose.read_text() else self.tagged)
        return NS(returncode=0, stdout='', stderr='')

    def inspect(self, name):
        hits = [m.group('ref') for m in sp.IMAGE_LINE.finditer(self.compose.read_text())]
        mounts = [{'Type': 'volume', 'Name': 'x_data', 'Destination': '/data'},
                  {'Type': 'volume', 'Name': 'x_db', 'Destination': '/data/db'},
                  {'Type': 'volume', 'Name': 'x_configdb', 'Destination': '/data/configdb'}] if self.mounts else []
        return {'Image': self.image, 'State': {'Running': True}, 'HostConfig': dict(self.host),
                'Config': {'Image': hits[-1], 'Env': [], 'Healthcheck': {'Test': ['CMD', 'x']}}, 'Mounts': mounts}

    def wait_healthy(self, name, image, seconds):
        return (self.image == image and not (self.new_fails and image == 'sha256:new')), {'status': 'unhealthy'}


class StoreSwap(unittest.TestCase):
    def swap(self, kind='redis', compose_text=REDIS_COMPOSE, old_ref='redis:7.2', new_ref='redis:7.2.17@' + DIGEST,
             target=None, force_rollback=False, after=None, limits=None, **fake_options):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fake = FakeStore(folder.name, compose_text, old_ref, **fake_options)
        fake.host = dict(limits or {})
        policy = Path(folder.name, 'policy.json')
        policy.write_text(json.dumps({'policies': [{'selector': {'name': 'cache-x'}, 'expected': {'imageId': 'sha256:old'}}]}))
        target = dict({'name': 'app-cache', 'kind': kind, 'container': 'cache-x', 'compose': str(fake.compose),
                       'project': 'x', 'composeService': 'cache-x', 'clients': ['app-x']}, **(target or {}))
        before = {'app': ['users']} if kind == 'mongo' else ['db0']
        shapes = iter([before, before if after is None else after, before])
        with patch.object(sp, 'run', fake.run), patch.object(sp, 'inspect', fake.inspect), \
                patch.object(sp, 'pull', return_value='sha256:new'), patch.object(sp, 'store_version', return_value=(7, 2, 16)), \
                patch.object(sp, 'store_live_shape', lambda *a, **k: next(shapes)), \
                patch.object(sp, 'store_canaries', return_value=[{'db0': 41}] * 2) as canaries, \
                patch.object(sp, 'redis_ready', return_value=True), \
                patch.object(sp, 'volume_path', return_value=Path(folder.name, 'vol')), \
                patch.object(sp, 'client_health', return_value={'app-x': 'healthy'}), \
                patch.object(sp, 'wait_healthy', fake.wait_healthy), \
                patch.object(sp, 'SNAPSHOTS', Path(folder.name, 'snap')), patch.object(sp, 'POLICY', policy), \
                patch.object(sp, 'POLICY_RECORD', Path(folder.name, 'record.json')):
            try:
                result = sp.patch_store(target, new_ref, force_rollback, lambda m: None)
            except sp.RolledBack as error:
                result = error
        return fake, policy, result, canaries

    def pin(self, policy):
        return json.loads(policy.read_text())['policies'][0]['expected']['imageId']

    def test_a_good_patch_pins_the_floating_tag_and_recreates_only_that_service(self):
        fake, policy, result, canaries = self.swap()
        self.assertEqual((result['to'], result['data'], result['clients']),
                         ('redis:7.2.17@' + DIGEST, {'db0': 41}, {'app-x': 'healthy'}))
        self.assertIn("image: 'redis:7.2.17@%s'" % DIGEST, fake.compose.read_text())
        self.assertIn('SECRET_THAT_MUST_NOT_LEAK', fake.compose.read_text(), 'the rest of the file is untouched')
        self.assertEqual(self.pin(policy), 'sha256:new')
        up = ['docker', 'compose', '-p', 'x', '-f', str(fake.compose), 'up', '-d', '--no-deps', '--force-recreate', 'cache-x']
        self.assertLess(fake.calls.index(['docker', 'stop', '-t', '120', 'cache-x']), fake.calls.index(up))
        self.assertEqual(canaries.call_args[0][2], 'sha256:old', 'the old canary runs the exact old image, not a tag')
        self.assertFalse([c for c in fake.calls if c[:2] == ['docker', 'tag']])

    def test_an_unhealthy_new_image_rolls_back_compose_and_pin_without_touching_data(self):
        fake, policy, result, _ = self.swap(new_fails=True)
        self.assertIsInstance(result, sp.RolledBack)
        self.assertIsNone(result.rollback_problem)
        self.assertEqual((fake.compose.read_text(), fake.image, self.pin(policy)), (REDIS_COMPOSE, 'sha256:old', 'sha256:old'))
        self.assertEqual([c for c in fake.calls if c[0] == 'rsync' and c[-1].rstrip('/').endswith('vol')], [])

    def test_data_gone_after_the_swap_rolls_back(self):
        fake, _, result, _ = self.swap(kind='mongo', compose_text=MONGO_COMPOSE, old_ref='mongo@' + OLD_DIGEST,
                                       new_ref='mongo:7.0.46@' + DIGEST, after={'app': []})
        self.assertIsInstance(result, sp.RolledBack)
        self.assertIn('data missing after the swap: app.users', result.reason)
        self.assertEqual(fake.compose.read_text(), MONGO_COMPOSE)

    def test_a_redis_database_with_durable_keys_must_still_be_there(self):
        fake, _, result, _ = self.swap(after=[])
        self.assertIsInstance(result, sp.RolledBack)
        self.assertIn('data missing after the swap: db0', result.reason)

    def test_mongo_snapshots_the_db_volume_only(self):
        fake, _, result, canaries = self.swap(kind='mongo', compose_text=MONGO_COMPOSE, old_ref='mongo@' + OLD_DIGEST,
                                              new_ref='mongo:7.0.46@' + DIGEST)
        self.assertEqual(result['to'], 'mongo:7.0.46@' + DIGEST)
        self.assertEqual(canaries.call_args[0][5], '/data/db')

    def test_rollback_to_an_unpinned_tag_starts_the_exact_image_that_ran(self):
        # Found live: `redis:7.2` pointed at a newer pull than the running container's image.
        for options in ({'force_rollback': True}, {'new_fails': True}):
            fake, policy, result, _ = self.swap(moved_tag='sha256:newer', **options)
            self.assertIsNone(result.rollback_problem)
            self.assertEqual((fake.image, self.pin(policy)), ('sha256:old', 'sha256:old'))
            self.assertIn(['docker', 'tag', 'sha256:old', 'redis:7.2'], fake.calls)

    def test_limits_set_outside_the_compose_file_survive_the_recreate_and_the_rollback(self):
        # Found live: a Redis limited with `docker update` came back unlimited.
        limits = {'Memory': 268435456, 'MemorySwap': 536870912, 'NanoCpus': 500000000, 'PidsLimit': 128}
        update = ['docker', 'update', '--memory', '268435456', '--memory-swap', '536870912', '--cpus', '0.5',
                  '--pids-limit', '128', 'cache-x']
        fake, _, result, _ = self.swap(limits=limits)
        self.assertEqual((result['to'], fake.host, fake.calls.count(update)), ('redis:7.2.17@' + DIGEST, limits, 1))
        fake, _, result, _ = self.swap(limits=limits, force_rollback=True)
        self.assertEqual((fake.host, fake.calls.count(update)), (limits, 2))
        fake, _, _, _ = self.swap()
        self.assertFalse([c for c in fake.calls if c[:2] == ['docker', 'update']], 'nothing to restore, no call')

    def test_a_forced_rollback_after_passing_checks_is_marked_verified(self):
        fake, policy, result, _ = self.swap(force_rollback=True)
        self.assertTrue(result.verified)
        self.assertEqual((fake.image, self.pin(policy), fake.compose.read_text()), ('sha256:old', 'sha256:old', REDIS_COMPOSE))

    def test_a_floating_target_moves_the_local_tag_and_never_edits_coolifys_file(self):
        text = "services:\n  postgres:\n    image: postgres:15-alpine\n  redis:\n    image: redis:7-alpine\n"
        target = {'floating': True, 'composeService': 'redis', 'project': 'source', 'envFile': '/srv/.env',
                  'composeFiles': ['/srv/a.yml', '/srv/b.yml']}
        fake, policy, result, _ = self.swap(compose_text=text, old_ref='redis:7-alpine', new_ref='redis:7-alpine@' + DIGEST,
                                            target=target, floating=True)
        self.assertEqual(result['to'], 'redis:7-alpine@' + DIGEST)
        self.assertEqual((fake.compose.read_text(), fake.image, self.pin(policy)), (text, 'sha256:new', 'sha256:new'))
        self.assertIn(['docker', 'tag', 'sha256:new', 'redis:7-alpine'], fake.calls)
        self.assertIn(['docker', 'compose', '-p', 'source', '--env-file', '/srv/.env', '-f', '/srv/a.yml', '-f', '/srv/b.yml',
                       'up', '-d', '--no-deps', '--force-recreate', 'redis'], fake.calls)
        fake, policy, result, _ = self.swap(compose_text=text, old_ref='redis:7-alpine', new_ref='redis:7-alpine@' + DIGEST,
                                            target=target, floating=True, new_fails=True)
        self.assertIsInstance(result, sp.RolledBack)
        self.assertEqual((fake.tagged, fake.image, self.pin(policy)), ('sha256:old', 'sha256:old', 'sha256:old'))

    def test_a_container_without_a_data_volume_is_never_stopped_for_a_snapshot(self):
        text = "services:\n  valkey:\n    image: 'valkey/valkey:9'\n"
        fake, _, result, canaries = self.swap(kind='valkey', compose_text=text, old_ref='valkey/valkey:9',
                                              new_ref='valkey/valkey:9.0.1@' + DIGEST, mounts=False)
        self.assertEqual((result['data'], result['snapshot']), (None, None))
        self.assertFalse([c for c in fake.calls if c[:2] == ['docker', 'stop'] or c[0] == 'rsync'])
        self.assertIsNone(canaries.call_args[0][4])

    def test_a_new_image_of_another_minor_is_refused_before_anything_stops(self):
        versions = iter([(7, 2, 16), (7, 4, 0)])
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fake = FakeStore(folder.name, REDIS_COMPOSE, 'redis:7.2')
        target = {'name': 'app-cache', 'kind': 'redis', 'container': 'cache-x', 'compose': str(fake.compose),
                  'composeService': 'cache-x'}
        with patch.object(sp, 'run', fake.run), patch.object(sp, 'inspect', fake.inspect), \
                patch.object(sp, 'pull', return_value='sha256:new'), patch.object(sp, 'store_version', lambda a: next(versions)):
            with self.assertRaisesRegex(sp.PatchError, 'new image runs redis 7.4.0, the container runs 7.2.16'):
                sp.patch_store(target, 'redis:7.2.17@' + DIGEST, False, lambda m: None)
        self.assertEqual(fake.calls, [])


BROKER_OLD = sp.DISCOVERY_REPO + ':20261023'
BROKER_COMPOSE = PROXY.replace('hatchkit-security/docker-discovery:20261023', BROKER_OLD)
BASE = 'python:3.14.10-alpine@' + DIGEST


class Discovery(unittest.TestCase):
    def test_the_dockerfile_is_the_template_on_a_new_base_with_the_running_code(self):
        text = sp.discovery_dockerfile(BROKER_OLD, BASE, '65532:65532')
        lines = text.splitlines()
        self.assertEqual(lines[:2], ['FROM %s AS previous' % BROKER_OLD, 'FROM ' + BASE])
        self.assertIn('COPY --from=previous --chmod=0444 /app/discovery.py /app/discovery.py', lines)
        self.assertIn('LABEL %s="python:3.14.10-alpine" %s="%s"' % (sp.ORIGINAL_LABEL, sp.BASE_LABEL, BASE), lines)
        template = (HERE / 'src/templates/docker-discovery/Dockerfile').read_text().splitlines()
        for line in template:
            if line.startswith(('RUN ', 'ENV ', 'USER ', 'ENTRYPOINT ')):
                self.assertIn(line, lines, 'the rebuild must stay in step with the template Dockerfile')

    def test_the_base_is_read_from_the_image_labels(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        compose = Path(folder.name, 'docker-compose.yml')
        compose.write_text(BROKER_COMPOSE)
        live = {'State': {'Running': True}, 'Image': 'sha256:id', 'Config': {'Image': BROKER_OLD}}
        target = {'kind': 'discovery', 'container': 'hatchkit-docker-discovery', 'compose': str(compose)}
        labels = {sp.ORIGINAL_LABEL: 'python:3.14.9-alpine'}
        with patch.object(sp, 'inspect', return_value=live), \
                patch.object(sp, 'run', side_effect=lambda *a, **k: NS(returncode=0, stdout=json.dumps(labels), stderr='')):
            got = sp.discovery_info(target)
            self.assertEqual((got['version'], got['digests'], got['pinned']), ((3, 14, 9), set(), False))
            labels[sp.BASE_LABEL] = 'python:3.14.9-alpine@' + OLD_DIGEST
            got = sp.discovery_info(target)
            self.assertEqual((got['digests'], got['pinned']), ({OLD_DIGEST}, True))
            labels[sp.ORIGINAL_LABEL] = 'node:26-alpine'
            with self.assertRaises(sp.PatchError):
                sp.discovery_info(target)

    def swap(self, new_hash='h1', force_rollback=False, new_routes_fail=False):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        compose = Path(folder.name, 'docker-compose.yml')
        compose.write_text(BROKER_COMPOSE)
        policy = Path(folder.name, 'policy.json')
        policy.write_text(json.dumps({'policies': [{'selector': {'name': 'hatchkit-docker-discovery'},
                                                    'expected': {'imageId': 'sha256:old'}}]}))
        state = {'image': 'sha256:old', 'calls': [], 'built': []}

        def fake_run(args, timeout=120, check=False, input=None, cwd=None):
            state['calls'].append(args)
            if args[:2] == ['docker', 'build']:
                state['built'].append(input)
                state['buildConfig'] = sp.os.environ.get('DOCKER_CONFIG')
            elif args[:2] == ['docker', 'compose']:
                state['image'] = 'sha256:old' if BROKER_OLD in compose.read_text() else 'sha256:new'
            return NS(returncode=0, stdout='', stderr='')

        def fake_inspect(name):
            refs = [m.group('ref') for m in sp.IMAGE_LINE.finditer(compose.read_text())]
            return {'Image': state['image'], 'State': {'Running': True}, 'HostConfig': {'GroupAdd': ['988']}, 'Mounts': [],
                    'Config': {'Image': refs[-1], 'User': '65532:65532'}}
        new_ref = '%s:%s' % (sp.DISCOVERY_REPO, sp.now_utc().strftime('%Y%m%d'))
        target = {'name': 'discovery', 'kind': 'discovery', 'container': 'hatchkit-docker-discovery', 'compose': str(compose)}
        ok = lambda hosts, fetch=None: {h: '000' if new_routes_fail and state['image'] == 'sha256:new' else '200' for h in hosts}
        with patch.object(sp, 'run', fake_run), patch.object(sp, 'inspect', fake_inspect), patch.object(sp, 'pull'), \
                patch.object(sp, 'file_hash', lambda ref, path: new_hash if ref == new_ref else 'h1'), \
                patch.object(sp, 'image_id', lambda ref: 'sha256:new' if state['built'] else None), \
                patch.object(sp, 'command_canary') as canary, patch.object(sp, 'route_sources', return_value={'a.test': 'container:a'}), \
                patch.object(sp, 'statuses', ok), patch.object(sp, 'health', return_value={'status': 'healthy'}), \
                patch.object(sp, 'wait_healthy', lambda name, image, seconds: (state['image'] == image, {})), \
                patch.object(sp, 'SNAPSHOTS', Path(folder.name, 'snap')), patch.object(sp, 'POLICY', policy), \
                patch.object(sp, 'POLICY_RECORD', Path(folder.name, 'record.json')), patch.object(sp.time, 'sleep'):
            try:
                result = sp.patch_discovery(target, BASE, force_rollback, lambda m: None)
            except sp.PatchError as error:
                result = error
        pin = json.loads(policy.read_text())['policies'][0]['expected']['imageId']
        return state, compose.read_text(), pin, result, new_ref, canary

    def test_a_rebuild_lands_with_the_pin_and_only_the_broker_recreated(self):
        state, text, pin, result, new_ref, canary = self.swap()
        self.assertEqual((result['to'], result['base'], pin), (new_ref, BASE, 'sha256:new'))
        self.assertIn("image: '%s'" % new_ref, text)
        self.assertIn("image: 'traefik@sha256:", text, 'the Traefik line is untouched')
        build = next(c for c in state['calls'] if c[:2] == ['docker', 'build'])
        self.assertEqual((build[-1], '--no-cache' in build), ('-', True), 'Dockerfile over stdin, no build context')
        # The timer's unit has ProtectHome: buildx cannot write /root/.docker there.
        self.assertTrue(state['buildConfig'].endswith('/snap/docker-config') and Path(state['buildConfig']).is_dir())
        self.assertNotEqual(sp.os.environ.get('DOCKER_CONFIG'), state['buildConfig'], 'only the build sees it')
        self.assertTrue(state['built'][0].startswith('FROM %s AS previous\nFROM %s\n' % (BROKER_OLD, BASE)))
        self.assertTrue(new_ref.startswith('localhost/'), 'a registry host, never a Docker Hub namespace')
        self.assertTrue(canary.call_args[1]['identity'])
        self.assertIn('hatchkit-docker-discovery', next(c for c in state['calls'] if c[:2] == ['docker', 'compose']))
        self.assertNotIn(['docker', 'image', 'rm', new_ref], state['calls'])

    def test_changed_code_in_the_rebuilt_image_is_refused_and_the_image_deleted(self):
        state, text, pin, result, new_ref, _ = self.swap(new_hash='h2')
        self.assertRegex(str(result), 'does not carry the running discovery.py')
        self.assertEqual((text, pin), (BROKER_COMPOSE, 'sha256:old'))
        self.assertIn(['docker', 'image', 'rm', new_ref], state['calls'])
        self.assertFalse([c for c in state['calls'] if c[:2] == ['docker', 'compose']])

    def test_failing_routes_or_a_forced_test_roll_back_and_delete_the_new_image(self):
        for options in ({'new_routes_fail': True}, {'force_rollback': True}):
            state, text, pin, result, new_ref, _ = self.swap(**options)
            self.assertIsInstance(result, sp.RolledBack)
            self.assertIsNone(result.rollback_problem)
            self.assertEqual((text, pin, state['image']), (BROKER_COMPOSE, 'sha256:old', 'sha256:old'))
            self.assertEqual(state['calls'][-1], ['docker', 'image', 'rm', new_ref])


class SyncNewKinds(unittest.TestCase):
    def test_standalone_redis_and_mongo_and_the_broker_line_are_sent(self):
        calls = []
        sync = {'proxies': ['srv1'], 'standaloneRedis': ['r1'], 'standaloneMongo': ['m1'], 'standalonePostgres': ['p1'],
                'services': [{'uuid': 'u1', 'app': 'valkey', 'container': 'valkey-u1', 'kind': 'valkey', 'part': 'database'}]}
        with patch.object(sp, 'run', side_effect=lambda args, **k: calls.append(args) or NS(returncode=0, stdout='[]\n', stderr='')):
            sp.sync_coolify(sync, False)
        sent = json.loads(next(a for a in calls[0] if a.startswith('HK_ARGS='))[len('HK_ARGS='):])
        self.assertEqual([(s['uuid'], s['type']) for s in sent['standalone']], [('p1', 'postgres'), ('r1', 'redis'), ('m1', 'mongo')])
        self.assertEqual(sent['services'][0]['prefix'], ['valkey/valkey:', 'valkey/valkey@'])
        lines = sent['proxies'][0]['lines']
        self.assertEqual([(l['container'], l['required']) for l in lines],
                         [('coolify-proxy', True), ('hatchkit-docker-discovery', False)])
        for model in ('StandalonePostgresql', 'StandaloneRedis', 'StandaloneMongodb'):
            self.assertIn("'App\\Models\\%s'" % model, sp.SYNC_PHP)

    def test_sync_patterns_accept_only_exact_pinned_refs(self):
        def ok(kind, ref):
            return bool(re.match(sp.SYNC_PATTERNS[kind].strip('/').replace('\\/', '/'), ref))
        self.assertTrue(ok('redis', 'redis:7.2.17@' + DIGEST))
        self.assertTrue(ok('redis', 'redis:7.4.13-alpine@' + DIGEST))
        self.assertFalse(ok('redis', 'redis:7.2'))
        self.assertFalse(ok('redis', 'redis:7.2.17'))
        self.assertTrue(ok('mongo', 'mongo:7.0.46@' + DIGEST))
        self.assertFalse(ok('mongo', 'mongo@' + DIGEST))
        self.assertTrue(ok('valkey', 'valkey/valkey:9.0.1@' + DIGEST))
        self.assertTrue(ok('discovery', sp.DISCOVERY_REPO + ':20261125-2'))
        self.assertFalse(ok('discovery', 'hatchkit-security/docker-discovery:20261125'), 'Docker Hub namespace')
        # A local rebuild: only this container's own repository under localhost/, dated tags.
        prefix, pattern = sp.sync_line({'kind': 'local', 'container': 'plausible-abc123'})
        local = lambda ref: bool(re.match(pattern.strip('/').replace('\\/', '/'), ref))
        self.assertEqual(prefix, 'localhost/hatchkit-security/plausible-abc123:')
        self.assertTrue(local('localhost/hatchkit-security/plausible-abc123:20261205-3.2.2'))
        self.assertTrue(local('localhost/hatchkit-security/plausible-abc123:20261205'))
        self.assertFalse(local('localhost/hatchkit-security/plausible-events-db-abc123:20261205'), 'another container')
        self.assertFalse(local('hatchkit-security/plausible-abc123:20261205'), 'Docker Hub namespace')
        self.assertFalse(local('localhost/hatchkit-security/plausible-abc123:latest'))
        self.assertFalse(local('ghcr.io/plausible/community-edition:v3.2.2'))
        with self.assertRaises(sp.PatchError):
            sp.sync_line({'kind': 'local', 'container': 'x:y/..'})
        self.assertEqual(sp.sync_line({'kind': 'postgres'}), (sp.SYNC_PREFIXES['postgres'], sp.SYNC_PATTERNS['postgres']))
        self.assertEqual(sp.sync_line({'kind': 'local', 'container': 'worker-abc', 'localImage': 'web-abc'})[0],
                         'localhost/hatchkit-security/web-abc:', 'a worker on the web image')
        loose = lambda kind, ref: bool(re.match(sp.SYNC_LOOSE[kind].strip('/'), ref))
        self.assertTrue(loose('mongo', 'mongo@' + DIGEST) and loose('mongo', 'mongo:9') and loose('redis', 'redis:7.2'))
        self.assertFalse(loose('redis', 'bitnami/redis:7.2'))


OVERLAY_REF = 'localhost/hatchkit-overlay/uptime-kuma:2.5.9-rootless-hk1'
BASE_DIGEST = 'sha256:' + 'c' * 64
OVERLAY = {'ref': OVERLAY_REF, 'n': 1, 'base': 'louislam/uptime-kuma:2.5.9-rootless@' + BASE_DIGEST,
           'baseTag': '2.5.9-rootless', 'packages': {'libbrotli1': '1.0.9-2+deb12u1', 'chromium': '156.0'}}


def string_ge(a, b):  # fixture versions are chosen so plain string order is Debian order
    return a >= b


class Overlay(unittest.TestCase):
    def compose(self, folder, ref):
        path = Path(folder) / 'docker-compose.yml'
        path.write_text("services:\n  uptime-kuma:\n    image: '%s'\n" % ref)
        return {'name': 'uptime-kuma', 'kind': 'kuma', 'compose': str(path)}

    def plan(self, tags, have, state=None, ref=OVERLAY_REF):
        with tempfile.TemporaryDirectory() as folder, patch.object(sp, 'version_ge', string_ge):
            target = self.compose(folder, ref)
            asked = []
            versions = lambda r: asked.append(r) or have
            plan = sp.plan_target(target, {'overlay': OVERLAY} if state is None else state, {}, NOW.replace(hour=14),
                                  CONFIG, fetch=lambda url: {'results': tags}, versions=versions)
            return plan, asked

    def test_an_overlay_counts_as_the_upstream_tag_it_was_built_on(self):
        text = "services:\n  uptime-kuma:\n    image: '%s'\n" % OVERLAY_REF
        self.assertEqual(sp.kuma_version(text), (2, 5, 9))
        new, old = sp.replace_image(text, 'kuma', 'louislam/uptime-kuma:2.5.10-rootless')
        self.assertEqual(old, OVERLAY_REF)
        self.assertIn("'louislam/uptime-kuma:2.5.10-rootless'", new)

    def test_the_overlay_is_never_pulled_from_a_registry(self):
        calls = []
        with patch.object(sp, 'run', side_effect=lambda args, **k: calls.append(args) or NS(returncode=0, stdout='sha256:local\n', stderr='')):
            self.assertEqual(sp.pull(OVERLAY_REF), 'sha256:local')
        self.assertFalse([c for c in calls if c[:2] == ['docker', 'pull']])
        self.assertTrue(OVERLAY_REF.startswith('localhost/'), 'a registry host, never a Docker Hub namespace')

    def test_the_dockerfile_only_upgrades_the_named_packages_and_restores_the_user(self):
        text = sp.overlay_dockerfile(OVERLAY['base'], 'node', ['chromium', 'libbrotli1'])
        lines = text.splitlines()
        self.assertEqual(lines[0], 'FROM ' + OVERLAY['base'])
        self.assertIn('--only-upgrade --no-install-recommends chromium libbrotli1', text)
        self.assertEqual(lines[-1], 'USER node')
        self.assertNotIn('upgrade -y', text.replace('--only-upgrade', ''), 'no blanket dist-upgrade')

    def test_no_newer_upstream_image_keeps_the_overlay(self):
        plan, asked = self.plan([tag('2.5.9-rootless', digest=BASE_DIGEST)], {})
        self.assertEqual((plan['action'], plan['overlay']), ('none', OVERLAY_REF))
        self.assertEqual(asked, [], 'nothing to pull when upstream has nothing new')

    def test_a_patch_release_that_still_lacks_a_fix_keeps_the_overlay(self):
        tags = [tag('2.5.9-rootless', digest=BASE_DIGEST), tag('2.5.10-rootless')]
        plan, asked = self.plan(tags, {'libbrotli1': '1.0.9-2+deb12u1', 'chromium': '155.0'})
        self.assertEqual(plan['action'], 'wait')
        self.assertIn('chromium 156.0', plan['reason'])
        self.assertEqual(asked, ['louislam/uptime-kuma:2.5.10-rootless'])

    def test_the_first_upstream_image_with_every_fix_replaces_the_overlay(self):
        tags = [tag('2.5.9-rootless', digest=BASE_DIGEST), tag('2.5.10-rootless')]
        plan, _ = self.plan(tags, {'libbrotli1': '1.0.9-2+deb12u1', 'chromium': '157.0'})
        self.assertEqual((plan['action'], plan['ref']), ('patch', 'louislam/uptime-kuma:2.5.10-rootless'))

    def test_a_rebuild_of_the_base_tag_with_the_fixes_also_replaces_it(self):
        tags = [tag('2.5.9-rootless', digest='sha256:' + 'd' * 64)]
        plan, asked = self.plan(tags, {'libbrotli1': '1.0.9-2+deb12u1', 'chromium': '156.0'})
        self.assertEqual((plan['action'], plan['ref'], plan.get('rebuild')),
                         ('patch', 'louislam/uptime-kuma:2.5.9-rootless', 'sha256:' + 'd' * 64))

    def test_a_paused_overlay_target_stays_put(self):
        tags = [tag('2.5.10-rootless')]
        plan, asked = self.plan(tags, {}, state={'overlay': OVERLAY, 'paused': True})
        self.assertEqual((plan['action'], asked), ('paused', []))

    def test_an_overlay_without_its_state_record_is_an_error_not_a_patch(self):
        with self.assertRaises(sp.PatchError):
            self.plan([tag('2.5.10-rootless')], {}, state={})

    def test_build_records_only_packages_that_really_moved(self):
        built = []
        def fake(args, **kwargs):
            out = ''
            if args[:3] == ['docker', 'image', 'inspect'] and '{{json .RepoDigests}}' in args:
                out = json.dumps(['louislam/uptime-kuma@' + BASE_DIGEST])
            elif args[:3] == ['docker', 'image', 'inspect'] and '{{.Config.User}}' in args:
                out = 'node\n'
            elif args[:3] == ['docker', 'image', 'inspect']:
                out = 'sha256:x\n'
            elif args[:2] == ['docker', 'run']:
                image = args[args.index('dpkg-query') + 1]
                rows = {'libbrotli1': '1.0.9-2+b6', 'chromium': '155.0'} if '@' in image else \
                       {'libbrotli1': '1.0.9-2+deb12u1', 'chromium': '155.0'}
                out = ''.join('%s:amd64\t%s\n' % kv for kv in rows.items())
            elif args[:2] == ['docker', 'build']:
                built.append((args, kwargs['input']))
            return NS(returncode=0, stdout=out, stderr='')
        with tempfile.TemporaryDirectory() as folder, patch.object(sp, 'run', side_effect=fake), \
                patch.object(sp, 'SNAPSHOTS', Path(folder, 'snap')), patch.object(sp, 'version_ge', string_ge):
            target = self.compose(folder, 'louislam/uptime-kuma:2.5.9-rootless')
            overlay = sp.build_overlay(target, ['libbrotli1', 'chromium'], {}, lambda m: None)
        self.assertEqual(overlay['ref'], OVERLAY_REF)
        self.assertEqual(overlay['base'], 'louislam/uptime-kuma:2.5.9-rootless@' + BASE_DIGEST)
        self.assertEqual(overlay['packages'], {'libbrotli1': '1.0.9-2+deb12u1'})
        self.assertEqual(overlay['unchanged'], ['chromium'])
        self.assertEqual(built[0][0][-1], '-', 'Dockerfile over stdin, no build context')
        self.assertTrue(built[0][1].startswith('FROM louislam/uptime-kuma:2.5.9-rootless@' + BASE_DIGEST))

    def test_landing_upstream_retires_the_overlay_and_deletes_its_image(self):
        record, removed = {'overlay': dict(OVERLAY)}, []
        with patch.object(sp, 'run', side_effect=lambda args, **k: removed.append(args)):
            sp.retire_overlay(record, {'ref': OVERLAY_REF})
            self.assertIn('overlay', record, 'landing the overlay itself retires nothing')
            sp.retire_overlay(record, {'ref': 'louislam/uptime-kuma:2.5.10-rootless'})
        self.assertNotIn('overlay', record)
        self.assertEqual(record['overlayRetired']['retiredBy'], 'louislam/uptime-kuma:2.5.10-rootless')
        self.assertEqual(removed, [['docker', 'image', 'rm', OVERLAY_REF]])

    def test_coolify_sync_accepts_the_overlay_and_upstream_but_nothing_else(self):
        import re
        pattern = re.compile(sp.SYNC_PATTERNS['kuma'].strip('/').replace('\\/', '/'))
        self.assertTrue(pattern.match(OVERLAY_REF))
        self.assertTrue(pattern.match('louislam/uptime-kuma:2.5.10-rootless'))
        self.assertFalse(pattern.match('hatchkit-overlay/uptime-kuma:2.5.9-rootless-hk1'), 'Docker Hub namespace')
        self.assertFalse(pattern.match('louislam/uptime-kuma:2.5.10'))
        self.assertEqual(sp.SYNC_PREFIXES['kuma'], ['louislam/uptime-kuma:', 'localhost/hatchkit-overlay/uptime-kuma:'])


class State(unittest.TestCase):
    def test_failures_pause_but_a_passing_operator_test_does_not(self):
        state = {}
        sp.record_attempt(state, 'traefik', {'status': 'rolled-back', 'test': True, 'checksPassed': True})
        self.assertFalse(state['targets']['traefik'].get('paused'))
        sp.record_attempt(state, 'traefik', {'status': 'rollback-failed', 'test': True})
        self.assertTrue(state['targets']['traefik']['paused'])
        state = {}
        sp.record_attempt(state, 'kuma', {'status': 'canary-failed'})
        self.assertTrue(state['targets']['kuma']['paused'])
        for _ in range(15):
            sp.record_attempt(state, 'kuma', {'status': 'landed'})
        self.assertEqual(len(state['targets']['kuma']['attempts']), 10)
        self.assertTrue(state['targets']['kuma']['paused'], 'landing an operator run does not lift a pause that needs a review')

    def test_a_pause_from_routes_alone_expires_and_waits_twice_as_long_each_time(self):
        state, hour = {}, dt.timedelta(hours=1)
        failed = lambda at: {'status': 'rolled-back', 'routesOnly': True, 'at': sp.iso(at)}
        record = sp.record_attempt(state, 'traefik', failed(NOW))
        self.assertEqual(record['pausedUntil'], sp.iso(NOW + 24 * hour))
        self.assertTrue(sp.is_paused(record, NOW + 23 * hour))
        self.assertFalse(sp.is_paused(record, NOW + 24 * hour))
        aged = ((3, 7, 18), tag('v3.7.18'))
        self.assertEqual(sp.decide('traefik', (3, 7, 17), aged, [], record, NOW + hour, CONFIG)[:2],
                         ('paused', 'paused after routes stopped answering; tries again after %s, or clear it'
                          % sp.iso(NOW + 24 * hour)))
        self.assertEqual(sp.decide('traefik', (3, 7, 17), aged, [], record, NOW + 24 * hour, CONFIG)[0], 'patch')
        # The app does it again: 48 h, then 96 h, never more than 7 days.
        second = NOW + 24 * hour
        self.assertEqual(sp.record_attempt(state, 'traefik', failed(second))['pausedUntil'], sp.iso(second + 48 * hour))
        for _ in range(5):
            record = sp.record_attempt(state, 'traefik', failed(second))
        self.assertEqual(record['pausedUntil'], sp.iso(second + 168 * hour))
        self.assertEqual(sp.record_attempt(state, 'traefik', failed(second), pause_hours=2)['pausedUntil'],
                         sp.iso(second + 168 * hour))
        # The retry lands: the pause is over without a clear.
        record = sp.record_attempt(state, 'traefik', {'status': 'landed'})
        self.assertEqual((record['paused'], 'pausedUntil' in record), (False, False))
        self.assertEqual(sp.record_attempt(state, 'traefik', failed(NOW))['pausedUntil'], sp.iso(NOW + 24 * hour),
                         'a landed patch starts the count again')

    def test_any_other_failure_still_waits_for_a_clear(self):
        state = {}
        sp.record_attempt(state, 'traefik', {'status': 'rolled-back', 'routesOnly': True, 'at': sp.iso(NOW)})
        record = sp.record_attempt(state, 'traefik', {'status': 'rollback-failed', 'at': sp.iso(NOW)})
        self.assertNotIn('pausedUntil', record)
        self.assertTrue(sp.is_paused(record, NOW + dt.timedelta(days=365)))
        self.assertEqual(sp.paused_reason(record), 'paused after a failed attempt; clear it after review')
        self.assertTrue(sp.is_paused({'paused': True, 'pausedUntil': 'not a time'}, NOW))

    def test_only_a_failure_on_routes_alone_is_marked_for_expiry(self):
        stopped = sp.ROUTES_STOPPED + 'a.test'
        self.assertTrue(sp.routes_only(stopped, None))
        self.assertTrue(sp.routes_only(stopped, stopped))
        self.assertFalse(sp.routes_only(stopped, 'compose up failed'))
        self.assertFalse(sp.routes_only('proxy not healthy on the expected image (starting)', None))
        self.assertFalse(sp.routes_only(None, None), 'a forced operator rollback')
        target = {'name': 'traefik', 'kind': 'traefik'}
        plan = {'current': '3.7.17', 'candidate': '3.7.18', 'ref': 'x', 'reason': 'patch release'}

        def rolled(target, ref, force, log):
            raise sp.RolledBack(stopped, None, routes=True)
        with patch.dict(sp.PATCHERS, {'traefik': rolled}):
            attempt = sp.attempt_target(target, plan, False, lambda m: None)
        self.assertEqual((attempt['status'], attempt['routesOnly']), ('rolled-back', True))
        record = sp.record_attempt({}, 'traefik', attempt)
        self.assertEqual(attempt['retryAfter'], record['pausedUntil'])

    def test_a_long_run_leaves_further_patches_to_the_next_hour(self):
        later = lambda minutes: NOW + dt.timedelta(minutes=minutes)
        self.assertFalse(sp.over_budget(NOW, later(29), {}))
        self.assertTrue(sp.over_budget(NOW, later(31), {}))
        self.assertFalse(sp.over_budget(NOW, later(31), {'runMinutes': 45}))

    def test_no_secret_reaches_the_output_of_a_plan(self):
        target = {'name': 'traefik', 'kind': 'traefik', 'container': 'coolify-proxy'}
        with patch.object(sp, 'traefik_version', return_value=(3, 7, 17)):
            plan = sp.plan_target(target, {}, {}, NOW, CONFIG, fetch=lambda url: {'results': TRAEFIK_TAGS})
        self.assertNotIn('SECRET', json.dumps(plan))


if __name__ == '__main__':
    unittest.main(verbosity=1)
