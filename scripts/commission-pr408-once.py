#!/usr/bin/env python3
"""One-time PR408 commissioning ONLY. Not an app release or scheduler.
Run self-test, then check, then install in the already authorized TK2M
cPanel session. No database writes, control writes, restart or permission
changes. The old exact driver and metadata remain in a private directory.
"""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile

OPS = Path("/home/talk/crm-live/ops")
APP = Path("/home/talk/repositories/talk2me-crm-stage")
CONTROL = Path("/home/talk/tk2m-crm-deploy-control")
ORIGIN = "https://github.com/SjlerAi/talk2me.git"
SHA = "526dd0a1d45b8d48c0f51d37cc6c138c3ac31998"
HOLD = "267ebefa0f36c9609f1378b607d0c6f3bc2a0d98"
OLD = "a3b3b6f5cfbe46529b95b7b1a8ff198be0d4db53"
NEW = "b806a0ce61fc2e444f7d7646dd1bec454ff7bfd6"
POLL = "8241c1372d9acbbdd298401b427666c0a79932f7"
REPORT = "efc9f3c5a28f65a6dd5bbcfbbc7a14666221e082"
LOCKS = ("production-poller.lock", "deploy.lock", "review-migration.lock", "backup.lock")
NODE = "/opt/alt/alt-nodejs20/root/usr/bin/node"

def require(ok, label):
    if not ok:
        raise RuntimeError(label)

def run(*args, input=None, cwd=None):
    p = subprocess.run(args, input=input, cwd=cwd, stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE, timeout=25, check=False)
    require(p.returncode == 0, "command refused: " + Path(args[0]).name)
    return p.stdout.decode().strip()

def blob(data):
    return hashlib.sha1(("blob %d\0" % len(data)).encode()+data).hexdigest()

def info(p, mode=None):
    s = p.lstat()
    require(p.resolve() == p and stat.S_ISREG(s.st_mode)
            and s.st_uid == os.getuid() and s.st_nlink == 1,
            "file identity: " + p.name)
    if mode is not None:
        require(stat.S_IMODE(s.st_mode) == mode, "mode: " + p.name)
    return s

def directory(p):
    s = p.lstat()
    require(p.resolve() == p and stat.S_ISDIR(s.st_mode)
            and s.st_uid == os.getuid() and stat.S_IMODE(s.st_mode) == 0o700,
            "private directory identity")

def attributes(p):
    s = info(p)
    require(not os.listxattr(p), "unexpected extended attributes")
    return (s.st_uid, s.st_gid, stat.S_IMODE(s.st_mode), s.st_dev)

def syncdir(p):
    fd = os.open(p, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def write_like(p, data, template):
    before = attributes(template)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
        f.flush()
        os.fchmod(f.fileno(), before[2])
        os.fsync(f.fileno())
    require(attributes(p) == before and p.read_bytes() == data, "staged bytes/mode")

def replace_pair(stage, targets, replacements, recheck=lambda: None, inject=False):
    originals = [p.read_bytes() for p in targets]
    prior = [attributes(p) for p in targets]
    backups = [stage / "driver.before", stage / "metadata.before"]
    staged = [stage / "driver.install", stage / "metadata.install"]
    for i, p in enumerate(targets):
        write_like(backups[i], originals[i], p)
        write_like(staged[i], replacements[i], p)
    syncdir(stage)
    recheck()
    for i, p in enumerate(targets):
        require(attributes(p) == prior[i] and p.read_bytes() == originals[i],
                "baseline changed before install")
    changed = []
    try:
        for i, p in enumerate(targets):
            os.replace(staged[i], p)
            changed.append(i)
            if inject:
                raise RuntimeError("synthetic rollback")
            require(attributes(p) == prior[i] and p.read_bytes() == replacements[i],
                    "installed bytes/mode")
            syncdir(p.parent)
        syncdir(stage)
    except BaseException:
        for i in reversed(changed):
            p = targets[i]
            rollback = stage / ("rollback-" + str(i))
            write_like(rollback, originals[i], backups[i])
            os.replace(rollback, p)
            require(attributes(p) == prior[i] and p.read_bytes() == originals[i],
                    "rollback readback")
            syncdir(p.parent)
        syncdir(stage)
        raise

def self_test():
    for inject in (False, True):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d).resolve()
            stage = root / "private"
            stage.mkdir(mode=0o700)
            a, b = root / "driver", root / "metadata"
            a.write_bytes(b"old driver"); a.chmod(0o700)
            b.write_bytes(b"old metadata"); b.chmod(0o600)
            before = [attributes(a), attributes(b)]
            try:
                replace_pair(stage, [a,b], [b"new driver", b"new metadata"], inject=inject)
                require(not inject, "injected failure did not occur")
            except RuntimeError as e:
                require(inject and str(e) == "synthetic rollback", "unexpected fixture error")
            require(a.read_bytes() == (b"old driver" if inject else b"new driver"), "fixture driver")
            require(b.read_bytes() == (b"old metadata" if inject else b"new metadata"), "fixture metadata")
            require([attributes(a), attributes(b)] == before, "fixture mode")
            require((stage/"driver.before").read_bytes() == b"old driver" and
                    (stage/"metadata.before").read_bytes() == b"old metadata", "fixture originals")
    print("PR408_SYNTHETIC_INSTALL_AND_ROLLBACK_PASS")

def control_check():
    require(run("git","-C",str(CONTROL),"rev-parse","HEAD") == HOLD, "local HOLD")
    require(run("git","-C",str(CONTROL),"remote","get-url","--all","origin") == ORIGIN, "control origin")
    require(run("git","-C",str(CONTROL),"status","--porcelain","--untracked-files=all") == "", "control checkout")
    require(run("git","-C",str(CONTROL),"ls-remote",ORIGIN,"refs/heads/deploy/tk2m-crm-control").split()[0] == HOLD, "remote HOLD")
    manifest=CONTROL/"deploy/tk2m-crm-live-control.json"
    info(manifest)
    require(blob(manifest.read_bytes()) == "7c5c200c2a3a7a283533a8b43d6265bcd6ae7ccd", "HOLD bytes")
    m=json.loads(manifest.read_bytes())
    require(m["action"]=="hold" and m["route"]=="none" and m["owner_approved"] is False
            and m["release_sha"]==m["expected_previous_sha"]==SHA, "HOLD identity")

def live_evidence():
    release=json.loads(run("curl","-fsS","--max-time","8","https://crm.tk2m.co.za/api/release"))
    health=json.loads(run("curl","-fsS","--max-time","8","https://crm.tk2m.co.za/api/health"))
    code=r"""
const fs=require('node:fs'),path=require('node:path'),a=require('node:assert/strict');
const [ops,sha,hold]=process.argv.slice(1),helper=require(path.join(ops,'tk2m-release-receipt-v1.js'));
const {release,health}=JSON.parse(fs.readFileSync(0,'utf8'));
const b=helper.readBaseline(ops),j=helper.scanJournals(ops,b),r=helper.loadReport(ops,release);
a.equal(b.commit,sha);a.equal(r.status,'verified_at_observation');a.equal(r.hold.controlCommit,hold);a.equal(r.hold.acknowledged,true);
helper.makeReport({baseline:b,journal:j,hold:{controlCommit:hold,request:b.request,releaseCommit:sha,branch:b.branch},sourceCommit:sha,release,health,observedAt:new Date().toISOString()});
console.log(JSON.stringify({name:j.backup.name,sha256:j.backup.sha256,size:j.backup.size}));
"""
    evidence=json.loads(run(NODE,"-e",code,"--",str(OPS),SHA,HOLD,
                            input=json.dumps({"release":release,"health":health}).encode()))
    require(re.fullmatch(r"[A-Za-z0-9_.-]+\.sql\.gz",evidence["name"]), "backup name")
    backup=OPS.parent/"backups"/evidence["name"]
    s=info(backup)
    require(s.st_size==evidence["size"] and stat.S_IMODE(s.st_mode)&0o077==0, "backup identity")
    digest=hashlib.sha256()
    with backup.open("rb") as f:
        for chunk in iter(lambda:f.read(1024*1024),b""):
            digest.update(chunk)
    require(digest.hexdigest()==evidence["sha256"], "backup digest")
    return release

def commission(stage, install):
    require(run("id","-un")=="talk", "hosting identity")
    directory(OPS);directory(stage)
    require(stage.parent==OPS and re.fullmatch(r"pr408\.[A-Za-z0-9]+",stage.name), "stage scope")
    info(OPS.parent/"PRODUCTION_ACTIVE")
    require(APP.resolve()==APP and CONTROL.resolve()==CONTROL, "root identity")
    driver=OPS/"deploy-tk2m-live"; meta=APP/".talk2me-release.json"
    candidate=stage/"driver.new"; poller=Path("/home/talk/bin/tk2m-crm-agent-live")
    helper=OPS/"tk2m-release-receipt-v1.js"
    with contextlib.ExitStack() as stack:
        for name in LOCKS:
            p=OPS/name; s=info(p)
            fd=os.open(p,os.O_RDWR|os.O_NOFOLLOW)
            stack.callback(os.close,fd)
            require(os.fstat(fd).st_ino==s.st_ino, "lock identity")
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        control_check()
        require(run("git","-C",str(APP),"rev-parse","HEAD")==SHA, "live source")
        require(run("git","-C",str(APP),"status","--porcelain")=="?? .talk2me-release.json", "live checkout")
        info(driver,0o700);info(meta,0o600);info(candidate,0o600)
        info(poller,0o700);info(helper,0o700)
        require(blob(driver.read_bytes())==OLD and blob(candidate.read_bytes())==NEW, "driver blobs")
        require(blob(poller.read_bytes())==POLL and blob(helper.read_bytes())==REPORT, "existing poller/helper")
        cron=run("crontab","-l")
        require(sum("/home/talk/bin/tk2m-crm-agent-live" in l for l in cron.splitlines())==1, "scheduler identity")
        run("bash","-n",str(candidate))
        script=candidate.read_text()
        start=script.index("'use strict';\n")
        end=script.rindex("\nTK2M_DRIVER_NODE")
        run(NODE,"--check",input=script[start:end].encode())
        release=live_evidence()
        old_meta=json.loads(meta.read_bytes())
        require(old_meta["commit"]==SHA and old_meta["sourceBranch"]==release["sourceBranch"] and
                str(old_meta.get("validationWorkflowRunId"))=="48340729868" and
                old_meta.get("validationWorkflowRunId")==release.get("validationWorkflowRunId"), "metadata identity")
        attributes(driver);attributes(meta)
        new_meta=dict(old_meta);del new_meta["validationWorkflowRunId"]
        print("PR408_PREFLIGHT_PASS exact HOLD, live worker, recovery and backup digest",flush=True)
        if not install:
            return
        data=(json.dumps(new_meta,indent=2)+"\n").encode()
        replace_pair(stage,[driver,meta],[candidate.read_bytes(),data],recheck=control_check)
        require(blob(driver.read_bytes())==NEW and json.loads(meta.read_bytes())==new_meta, "commission readback")
        require(run("crontab","-l")==cron and blob(poller.read_bytes())==POLL and
                blob(helper.read_bytes())==REPORT, "unrelated components unchanged")
        print("PR408_COMMISSIONED exact driver, corrected metadata, private originals preserved",flush=True)

def main():
    os.umask(0o077)
    p=argparse.ArgumentParser()
    p.add_argument("mode",choices=("self-test","check","install"))
    p.add_argument("stage",nargs="?")
    a=p.parse_args()
    if a.mode=="self-test":
        self_test()
    else:
        require(a.stage is not None,"private stage required")
        commission(Path(a.stage),a.mode=="install")

if __name__=="__main__":
    try:
        main()
    except Exception as e:
        print("PR408_REFUSED:", type(e).__name__, str(e) if isinstance(e,RuntimeError) else "inspect exact gate")
        raise SystemExit(1)
