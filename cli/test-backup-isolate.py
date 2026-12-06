import fcntl
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('runner', Path(__file__).parent / 'src/templates/backups/runner.py')
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
sys.modules['runner'] = runner
isolate_spec = importlib.util.spec_from_file_location('isolate', Path(__file__).parent / 'src/templates/backups/isolate.py')
isolate = importlib.util.module_from_spec(isolate_spec)
isolate_spec.loader.exec_module(isolate)

OLD = 's3:https://account.r2.cloudflarestorage.com/shared'
NEW = 's3:https://account.r2.cloudflarestorage.com/shared-app-vps'
OLD_KEYS = {'accessKeyId': 'old-id', 'secretAccessKey': 'old-secret'}
NEW_KEYS = {'accessKeyId': 'new-id', 'secretAccessKey': 'new-secret'}


class Switch(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.config = self.root / 'config.json'
        self.credentials = self.root / 'credentials.json'
        password = self.root / 'password'
        password.write_text('fixture-password\n')
        password.chmod(0o600)
        self.credentials.write_text(json.dumps(OLD_KEYS))
        self.credentials.chmod(0o600)
        self.write(OLD)
        self.payload = {'expectedRepositoryBase': OLD, 'repositoryBase': NEW, 'credentials': NEW_KEYS}

    def tearDown(self):
        self.temp.cleanup()

    def write(self, base):
        self.config.write_text(json.dumps({
            'repositoryBase': base, 'credentialsFile': str(self.credentials), 'passwordFile': str(self.root / 'password'),
            'workDir': str(self.root / 'work'),
            'projects': [{'name': 'chess', 'sources': [{'name': 'files', 'kind': 'files', 'paths': ['/srv/chess']}]},
                         {'name': 'wiki', 'sources': [{'name': 'files', 'kind': 'files', 'paths': ['/srv/wiki']}]}]}))

    def state(self):
        return json.loads(self.config.read_text())['repositoryBase'], json.loads(self.credentials.read_text())

    def test_switches_only_after_the_new_key_reads_every_repository(self):
        seen = []

        def restic(args, env):
            # Checked with the candidate key, before either file changes.
            seen.append((env['RESTIC_REPOSITORY'], env['AWS_ACCESS_KEY_ID'], self.state()))
        with patch.object(runner, 'restic', restic):
            result = isolate.switch(self.payload, self.config)
        self.assertEqual(result, {'switched': True, 'repositoryBase': NEW, 'projects': ['chess', 'wiki']})
        self.assertEqual([s[0] for s in seen], [NEW + '/chess', NEW + '/wiki'])
        self.assertTrue(all(s[1] == 'new-id' and s[2] == (OLD, OLD_KEYS) for s in seen))
        self.assertEqual(self.state(), (NEW, NEW_KEYS))
        self.assertEqual(self.credentials.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertFalse((self.root / 'credentials.json.new').exists())

    def test_a_repository_the_new_key_cannot_read_changes_nothing(self):
        def restic(args, env):
            if env['RESTIC_REPOSITORY'].endswith('/wiki'):
                raise runner.BackupError('restic failed (exit 1)')
        with patch.object(runner, 'restic', restic):
            with self.assertRaisesRegex(runner.BackupError, 'cannot read wiki .* nothing was changed'):
                isolate.switch(self.payload, self.config, sleep=lambda seconds: None)
        self.assertEqual(self.state(), (OLD, OLD_KEYS))
        self.assertFalse((self.root / 'credentials.json.new').exists())

    def test_a_refused_new_token_is_retried(self):
        calls = []

        def restic(args, env):
            calls.append(env['RESTIC_REPOSITORY'])
            if len(calls) < 3:
                raise runner.BackupError('restic failed (exit 1)')
        with patch.object(runner, 'restic', restic):
            isolate.switch(self.payload, self.config, sleep=lambda seconds: None)
        self.assertEqual(self.state(), (NEW, NEW_KEYS))

    def test_another_location_is_refused(self):
        self.write('s3:https://account.r2.cloudflarestorage.com/elsewhere')
        with patch.object(runner, 'restic') as restic:
            with self.assertRaisesRegex(runner.BackupError, 'another location'):
                isolate.switch(self.payload, self.config)
        restic.assert_not_called()
        self.assertEqual(self.state()[1], OLD_KEYS)

    def test_a_host_already_on_its_bucket_only_gets_the_key(self):
        self.write(NEW)
        before = self.config.read_text()
        with patch.object(runner, 'restic'):
            isolate.switch(self.payload, self.config)
        self.assertEqual(self.config.read_text(), before)
        self.assertEqual(self.state(), (NEW, NEW_KEYS))

    def test_a_running_backup_blocks_the_switch(self):
        work = self.root / 'work'
        work.mkdir()
        with (work / '.lock').open('w') as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            with patch.object(runner, 'restic') as restic:
                with self.assertRaisesRegex(runner.BackupError, 'is running'):
                    isolate.switch(self.payload, self.config)
            restic.assert_not_called()
        self.assertEqual(self.state(), (OLD, OLD_KEYS))


if __name__ == '__main__':
    unittest.main()
