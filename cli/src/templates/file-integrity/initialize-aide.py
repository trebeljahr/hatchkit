#!/usr/bin/env python3
"""Explicit reviewed-state baseline, gated by package and detector review.
The resulting baseline establishes change detection; it is not proof of no compromise.

Three gates run before `aide --init`:
  1. `dpkg --verify` shows only reviewed differences: the configuration files
     Hatchkit's own hardening edits, plus the ones the operator reviewed on this
     host and pinned by content hash in REVIEWED.
  2. A fresh clean process check. A host with a container runtime needs the
     installed host-integrity scan. A host without one has no containers to
     scan, so the gate reads /proc itself for deleted executables.
  3. The policy detects a controlled change in a fixture.
"""
import argparse,datetime as dt,hashlib,json,os,pathlib,shutil,subprocess,tempfile

ROOT=pathlib.Path('/var/lib/hatchkit-security/aide-review')
DB=pathlib.Path('/var/lib/hatchkit-security/aide/aide.db')
POLICY=pathlib.Path('/etc/hatchkit-security/aide.conf')
QUICK=pathlib.Path('/var/lib/hatchkit-backups/host-integrity-quick-status.json')
# Configuration files the hardening roles edit on every host.
ALLOWED={'/etc/security/limits.conf','/etc/ssh/ssh_config','/etc/login.defs','/etc/apparmor.d/disable','/etc/audit/auditd.conf'}
# The operator's review of this host: {"<conffile path>": "<sha256 of its content>" | "missing"}.
REVIEWED=pathlib.Path('/etc/hatchkit-security/reviewed-package-differences.json')
EXPECTED_QUICK_SKIPS={'CPU not measured: the window was under 5 s.','Sustained CPU and outbound peers use the daily full scan.'}
RUNTIME_BINARIES=('docker','dockerd','containerd','podman','crictl','nerdctl')
RUNTIME_PATHS=('/var/lib/docker','/var/lib/containerd','/run/containerd','/var/lib/containers')
# A binary an upgrade replaced keeps running until its service restarts.
UPGRADE_PREFIXES=('/usr/','/bin/','/sbin/','/lib/','/lib64/')
DELETED=' (deleted)'


def read_reviewed(path=None):
    """The host's reviewed list, or {} when there is none. Refuses a file others can write or read."""
    path=path or REVIEWED
    if not path.exists() and not path.is_symlink():
        return {}
    state=path.lstat()
    assert not path.is_symlink() and state.st_uid==0 and not state.st_mode&0o077,'Reviewed list must be a root-owned 0600 file'
    reviewed=json.loads(path.read_text())
    assert isinstance(reviewed,dict) and all(isinstance(k,str) and isinstance(v,str) for k,v in reviewed.items()),'Reviewed list must map paths to hashes'
    return reviewed


def content_hash(path):
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()


def unreviewed_differences(lines,reviewed,digest=content_hash):
    """`dpkg --verify` lines nobody reviewed. Only a configuration file can be host-reviewed,
    and only at the exact content that was reviewed."""
    refused=[]
    for line in lines:
        fields=line.split()
        path=fields[-1]
        if path in ALLOWED:
            continue
        conffile=len(fields)==3 and fields[1]=='c'
        expected=reviewed.get(path)
        if conffile and expected:
            try:
                current='missing' if fields[0]=='missing' else digest(path)
            except OSError:
                current=None
            if current==expected:
                continue
        refused.append(path)
    return refused


def has_container_runtime(which=shutil.which,exists=os.path.exists):
    return any(which(name) for name in RUNTIME_BINARIES) or any(exists(path) for path in RUNTIME_PATHS)


def deleted_executables(proc='/proc',exists=os.path.exists):
    """Processes whose binary is gone from disk, except one an upgrade replaced at the same path."""
    found=[]
    for entry in sorted(pathlib.Path(proc).iterdir()):
        if not entry.name.isdigit():
            continue
        try:
            exe=os.readlink(entry/'exe')
        except OSError:
            continue  # a kernel thread, or a process that ended
        if not exe.endswith(DELETED):
            continue
        path=exe[:-len(DELETED)]
        if path.startswith(UPGRADE_PREFIXES) and exists(path):
            continue
        found.append(entry.name+' '+path)
    return found


def process_gate():
    """Returns what was checked, for the review record."""
    if has_container_runtime():
        quick=json.loads(QUICK.read_text())
        checked=dt.datetime.fromisoformat(quick['checkedAt'])
        assert quick['ok'] and set(quick.get('skipped',[]))<=EXPECTED_QUICK_SKIPS and dt.datetime.now(dt.timezone.utc)-checked<dt.timedelta(minutes=20),'Fresh clean process/file integrity check required'
        return 'host-integrity scan'
    deleted=deleted_executables()
    (ROOT/'deleted-executables.log').write_text('\n'.join(deleted)+('\n' if deleted else ''))
    assert not deleted,'A process runs a binary that was deleted from disk; inspect '+str(ROOT/'deleted-executables.log')
    return 'no container runtime; host processes checked for deleted executables'


def main():
    p=argparse.ArgumentParser();p.add_argument('--accept-reviewed-state',action='store_true',required=True);p.parse_args()
    os.umask(0o077)
    ROOT.mkdir(parents=True,exist_ok=True,mode=0o700)
    verify=subprocess.run(['dpkg','--verify'],capture_output=True,text=True,timeout=300)
    (ROOT/'dpkg-verify.log').write_text(verify.stdout+verify.stderr)
    changes=[line for line in verify.stdout.splitlines()if line.strip()]
    reviewed=read_reviewed()
    refused=unreviewed_differences(changes,reviewed)
    assert not verify.stderr and not refused,'Unreviewed package verification difference: '+', '.join(refused)
    process_check=process_gate()
    policy=POLICY.read_text()
    with tempfile.TemporaryDirectory(prefix='aide-proof-',dir=str(ROOT)) as temp:
        d=pathlib.Path(temp);fixture=d/'fixture';fixture.mkdir();f=fixture/'canary';f.write_text('before\n')
        rule=next(line for line in policy.splitlines()if line.startswith('HARDENED ='))
        cfg=d/'aide.conf';cfg.write_text('database_in=file:'+str(d/'aide.db')+'\ndatabase_out=file:'+str(d/'aide.db.new')+'\ngzip_dbout=no\nreport_url=stdout\n'+rule+'\n'+str(fixture)+' HARDENED\n')
        with (ROOT/'fixture-init.log').open('w')as log:subprocess.run(['aide','--config='+str(cfg),'--init'],stdout=log,stderr=subprocess.STDOUT,check=True,timeout=120)
        (d/'aide.db.new').replace(d/'aide.db')
        with (ROOT/'fixture-clean.log').open('w')as log:subprocess.run(['aide','--config='+str(cfg),'--check'],stdout=log,stderr=subprocess.STDOUT,check=True,timeout=120)
        f.write_text('after: deliberate detection proof\n')
        with (ROOT/'fixture-changed.log').open('w')as log:changed=subprocess.run(['aide','--config='+str(cfg),'--check'],stdout=log,stderr=subprocess.STDOUT,timeout=120)
        assert 1<=changed.returncode<=7,'AIDE did not detect controlled file change'
    assert not DB.exists(),'Existing baseline must be reviewed separately, not overwritten'
    with (ROOT/'baseline-init.log').open('w')as log:subprocess.run(['aide','--config='+str(POLICY),'--init'],stdout=log,stderr=subprocess.STDOUT,check=True,timeout=1800)
    new=DB.with_name('aide.db.new');assert new.is_file() and new.stat().st_size>0
    new.replace(DB)
    result={'acceptedAt':dt.datetime.now(dt.timezone.utc).isoformat(),'policySHA256':hashlib.sha256(policy.encode()).hexdigest(),'databaseSHA256':hashlib.sha256(DB.read_bytes()).hexdigest(),'fixtureDetectionExitCode':changed.returncode,'reviewedPackageDifferences':changes,
            'hostReviewedPaths':sorted(line.split()[-1] for line in changes if line.split()[-1] not in ALLOWED),'processCheck':process_check,'proofOfNoCompromise':False}
    (ROOT/'review.json').write_text(json.dumps(result,indent=2)+'\n')
    print(json.dumps(result),flush=True)
    subprocess.run(['systemctl','start','hatchkit-file-integrity.service'],check=True,timeout=1800)


if __name__=='__main__':
    main()
