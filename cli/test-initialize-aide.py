import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('gate', Path(__file__).parent / 'src/templates/file-integrity/initialize-aide.py')
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class PackageDifferences(unittest.TestCase):
    def test_hardening_edits_pass_without_a_host_review(self):
        lines = ['??5?????? c /etc/login.defs', '??5?????? c /etc/audit/auditd.conf']
        self.assertEqual(gate.unreviewed_differences(lines, {}), [])

    def test_an_unlisted_configuration_file_is_refused(self):
        self.assertEqual(gate.unreviewed_differences(['??5?????? c /etc/nftables.conf'], {}), ['/etc/nftables.conf'])

    def test_a_reviewed_file_passes_only_at_the_reviewed_content(self):
        lines = ['??5?????? c /etc/nftables.conf']
        reviewed = {'/etc/nftables.conf': 'aaa'}
        self.assertEqual(gate.unreviewed_differences(lines, reviewed, digest=lambda path: 'aaa'), [])
        self.assertEqual(gate.unreviewed_differences(lines, reviewed, digest=lambda path: 'bbb'), ['/etc/nftables.conf'])

    def test_a_missing_file_needs_the_word_missing(self):
        lines = ['missing   c /etc/apparmor.d/example']
        self.assertEqual(gate.unreviewed_differences(lines, {'/etc/apparmor.d/example': 'missing'}), [])
        self.assertEqual(gate.unreviewed_differences(lines, {'/etc/apparmor.d/example': 'aaa'}), ['/etc/apparmor.d/example'])

    def test_a_changed_program_is_refused_even_when_listed(self):
        lines = ['??5??????   /usr/bin/example']
        self.assertEqual(gate.unreviewed_differences(lines, {'/usr/bin/example': 'aaa'}, digest=lambda path: 'aaa'),
                         ['/usr/bin/example'])

    def test_an_unreadable_reviewed_file_is_refused(self):
        def digest(path):
            raise OSError
        self.assertEqual(gate.unreviewed_differences(['??5?????? c /etc/x.conf'], {'/etc/x.conf': 'aaa'}, digest=digest),
                         ['/etc/x.conf'])


class ReviewedList(unittest.TestCase):
    def test_no_file_means_nothing_reviewed(self):
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(gate.read_reviewed(Path(folder) / 'absent.json'), {})

    def test_a_file_others_can_read_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'reviewed.json'
            path.write_text('{}')
            path.chmod(0o644)
            with patch.object(Path, 'lstat', return_value=os.stat_result((0o100644, 0, 0, 1, 0, 0, 2, 0, 0, 0))):
                with self.assertRaises(AssertionError):
                    gate.read_reviewed(path)

    def test_a_file_root_does_not_own_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'reviewed.json'
            path.write_text('{}')
            with patch.object(Path, 'lstat', return_value=os.stat_result((0o100600, 0, 0, 1, 1000, 0, 2, 0, 0, 0))):
                with self.assertRaises(AssertionError):
                    gate.read_reviewed(path)

    def test_a_private_root_file_is_read(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'reviewed.json'
            path.write_text(json.dumps({'/etc/x.conf': 'aaa'}))
            with patch.object(Path, 'lstat', return_value=os.stat_result((0o100600, 0, 0, 1, 0, 0, 2, 0, 0, 0))):
                self.assertEqual(gate.read_reviewed(path), {'/etc/x.conf': 'aaa'})

    def test_a_symlink_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / 'target.json'
            target.write_text('{}')
            link = Path(folder) / 'reviewed.json'
            link.symlink_to(target)
            with self.assertRaises(AssertionError):
                gate.read_reviewed(link)


class ProcessGate(unittest.TestCase):
    def test_a_host_with_docker_has_a_container_runtime(self):
        self.assertTrue(gate.has_container_runtime(which=lambda name: '/usr/bin/docker' if name == 'docker' else None,
                                                   exists=lambda path: False))
        self.assertTrue(gate.has_container_runtime(which=lambda name: None, exists=lambda path: path == '/var/lib/containerd'))

    def test_a_plain_host_has_none(self):
        self.assertFalse(gate.has_container_runtime(which=lambda name: None, exists=lambda path: False))

    def test_deleted_executables_lists_only_binaries_that_are_gone(self):
        with tempfile.TemporaryDirectory() as folder:
            proc = Path(folder)
            for pid, exe in (('10', '/usr/sbin/sshd'), ('11', '/usr/bin/python3.12 (deleted)'),
                             ('12', '/tmp/x (deleted)'), ('13', '/usr/bin/gone (deleted)')):
                (proc / pid).mkdir()
                (proc / pid / 'exe').symlink_to(exe)
            (proc / '14').mkdir()  # kernel thread: no exe link
            (proc / 'self').mkdir()
            # /usr/bin/python3.12 is on disk again (an upgrade); /tmp/x too, but /tmp is never an upgrade.
            found = gate.deleted_executables(str(proc), exists=lambda path: path in ('/usr/bin/python3.12', '/tmp/x'))
            self.assertEqual(found, ['12 /tmp/x', '13 /usr/bin/gone'])

    def test_a_container_host_needs_the_fresh_clean_scan(self):
        with tempfile.TemporaryDirectory() as folder:
            quick = Path(folder) / 'quick.json'
            with patch.object(gate, 'has_container_runtime', return_value=True), patch.object(gate, 'QUICK', quick):
                with self.assertRaises(OSError):
                    gate.process_gate()
                quick.write_text(json.dumps({'ok': True, 'checkedAt': '2020-01-01T00:00:00+00:00'}))
                with self.assertRaises(AssertionError):
                    gate.process_gate()

    def test_a_plain_host_is_refused_while_a_deleted_binary_runs(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            with patch.object(gate, 'has_container_runtime', return_value=False), patch.object(gate, 'ROOT', root):
                with patch.object(gate, 'deleted_executables', return_value=['12 /tmp/x']):
                    with self.assertRaises(AssertionError):
                        gate.process_gate()
                    self.assertEqual((root / 'deleted-executables.log').read_text(), '12 /tmp/x\n')
                with patch.object(gate, 'deleted_executables', return_value=[]):
                    self.assertIn('no container runtime', gate.process_gate())


if __name__ == '__main__':
    unittest.main()
