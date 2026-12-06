#!/usr/bin/env python3
"""Point this host at its own backup bucket and key pair.

`hatchkit backup isolate` runs this after it copied the host's restic
repositories into the host's own bucket. Nothing changes unless the new key
pair reads every registered project's repository in the new bucket: a failed
check leaves the old key pair and location in place. It holds the policy lock
and the runner's lock, so no backup, restore or registration runs meanwhile.
A host that already points at the new bucket only gets the new key pair."""
import fcntl
import json
import os
from pathlib import Path
import sys
import time
import runner

CONFIG = Path('/etc/hatchkit-backups/config.json')


def switch(payload, config_path=CONFIG, attempts=6, sleep=time.sleep):
    new_base, expected = payload['repositoryBase'], payload['expectedRepositoryBase']
    keys = payload['credentials']
    if not new_base.startswith('s3:https://'):
        raise runner.BackupError('Invalid repository location')
    with config_path.with_name('.register.lock').open('w') as policy_lock:
        fcntl.flock(policy_lock, fcntl.LOCK_EX)
        config = json.loads(config_path.read_text())
        if config['repositoryBase'] not in (expected, new_base):
            raise runner.BackupError('This host backs up to another location; nothing was changed')
        work = Path(config.get('workDir', '/var/lib/hatchkit-backups'))
        work.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (work / '.lock').open('w') as run_lock:
            try:
                fcntl.flock(run_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise runner.BackupError('A backup or restore is running; nothing was changed') from None
            credentials_path = Path(config['credentialsFile'])
            candidate = credentials_path.with_name(credentials_path.name + '.new')
            candidate.write_text(json.dumps({'accessKeyId': keys['accessKeyId'], 'secretAccessKey': keys['secretAccessKey']}) + '\n')
            candidate.chmod(0o600)
            try:
                env = runner.credential_env({**config, 'credentialsFile': str(candidate)}, work)
                for project in config['projects']:
                    repository = new_base.rstrip('/') + '/' + project['name']
                    # A new token can be refused for a few seconds.
                    for attempt in range(attempts):
                        try:
                            runner.restic(['cat', 'config'], {**env, 'RESTIC_REPOSITORY': repository})
                            break
                        except runner.BackupError:
                            if attempt == attempts - 1:
                                raise runner.BackupError(
                                    f"The new key pair cannot read {project['name']} in the new bucket; nothing was changed") from None
                            sleep(5)
            except BaseException:
                candidate.unlink(missing_ok=True)
                raise
            candidate.replace(credentials_path)
            if config['repositoryBase'] != new_base:
                config['repositoryBase'] = new_base
                temporary = config_path.with_name('config.json.new')
                temporary.write_text(json.dumps(config, indent=2) + '\n')
                temporary.chmod(0o600)
                temporary.replace(config_path)
    return {'switched': True, 'repositoryBase': new_base, 'projects': [p['name'] for p in config['projects']]}


if __name__ == '__main__':
    os.umask(0o077)
    try:
        print(json.dumps(switch(json.load(sys.stdin))))
    except Exception as error:
        print(json.dumps({'ok': False, 'error': str(error) if isinstance(error, runner.BackupError) else type(error).__name__}))
        sys.exit(1)
