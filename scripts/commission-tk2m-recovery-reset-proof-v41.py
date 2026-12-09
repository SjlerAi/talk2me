#!/usr/bin/env python3
"""Approved recovery-only reset and restore proof, after preservation.
Never touch the live database or retry an ambiguous import/reset.
"""
import hashlib
import json
import fcntl
import os
import pathlib
import pwd
import socket
import stat
import sys
import tempfile
import time

FIRST = "f01aac6b87fa5698b2612c3e112ec21d7e3297d9"
FIRST_BLOB = "c9254db8e579c78b94fd9a5ca7d96bb0bf8b1ca0"
ROOT = pathlib.Path("/home/talk/crm-live/ops")
REPO = "/home/talk/repositories/tk2m-crm-native"
REQ = "tk2m-recovery-reset-verify-20261209"
ACTIVE = ROOT / "recovery-rehearsal.active"
DONE = ROOT / ("recovery-rehearsal-" + REQ + ".jsonl")

def need(ok, label):
    if not ok:
        raise RuntimeError(label)

def digest_obj(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True).encode()).hexdigest()

def main():
    os.umask(0o077)
    need(pwd.getpwuid(os.getuid()).pw_name == "talk" and socket.gethostname() == "cp47-jhb.za-dns.com",
         "wrong host/account")
    need(ROOT.resolve() == ROOT and ROOT.stat().st_uid == os.getuid()
         and stat.S_IMODE(ROOT.stat().st_mode)==0o700, "private state")
    import subprocess
    raw = subprocess.check_output(["git","-C",REPO,"show",FIRST+":scripts/commission-tk2m-recovery-account-v41.py"],
                                  stderr=subprocess.DEVNULL,timeout=15)
    need(hashlib.sha1(("blob %d\0"%len(raw)).encode()+raw).hexdigest()==FIRST_BLOB,"first script identity")
    c = {"__name__":"reset_scope"}
    exec(compile(raw,"commission scope","exec"),c)
    need(c["SCHEMA"]=="talk_crm_recovery_261209" and c["USER"]=="talk_rec261209", "recovery scope")
    raw = c["run"](["git","-C",REPO,"show",c["HELPER"]+":scripts/tk2m-crm-recovery-rehearsal-v2.py"])
    need(hashlib.sha1(("blob %d\0"%len(raw)).encode()+raw).hexdigest()==c["BLOB"],"recovery helper identity")
    h = {"__name__":"reset_helper"}
    exec(compile(raw,"recovery helper","exec"),h)
    need(h["RECOVERY"]==c["SCHEMA"] and h["USER"]==c["USER"],"helper scope")
    h["PHASE_DEADLINE"]=time.monotonic()+850
    h["SOURCE"]=c["SCHEMA"]
    h["SOURCE_DEFINER"]=c["USER"]
    locks=[]
    try:
        for name in ("production-poller.lock","deploy.lock","review-migration.lock"):
            fd=os.open(str(ROOT/name),os.O_RDWR|os.O_NOFOLLOW)
            locks.append(fd)
            st=os.fstat(fd)
            need(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and st.st_nlink==1,"lock identity")
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        locks.append(h["recovery_lock"]())
        need(not os.path.lexists(str(DONE)),"request already attempted")
        c["guard"]()
        h["file_identity"](c["INTENT"],0o600)
        records=[json.loads(x) for x in c["INTENT"].read_text().splitlines()]
        need(records[0]["phase"]=="approved_scope" and records[-1]["phase"]=="complete"
             and records[-1]["neighbors_unchanged"] is True and records[-1]["retained"] is True,
             "first commissioning not complete")
        receipts=[r for r in records if r["phase"]=="retained_backup_verified"]
        need(len(receipts)==1,"preservation receipt missing")
        r=receipts[0]
        backup=c["BACKUP"]
        need(r["name"]==backup.name and h["file_identity"](backup,0o600).st_size==r["size"]
             and h["sha256"](backup)==r["sha256"],"preserved backup identity")
        inv=c["inventory"]()
        need(digest_obj(inv)==records[0]["inventory_sha256"],"neighbor mapping drift")
        h["isolation"]()
        h["other_sessions"]()
        tables,views=h["object_inventory"]()
        need(len(tables)==r["tables"] and len(views)==r["views"] and tables and views,
             "retained inventory differs")
        counts=h["count_rows"](tables)
        checks=h["content_checksums"](tables)
        need(digest_obj(counts)==r["counts_sha256"] and digest_obj(checks)==r["checksums_sha256"],
             "preserved retained data no longer matches")
        with tempfile.TemporaryFile(dir=str(ROOT)) as verified:
            with backup.open("rb") as f:
                expected,defs,view_defs=h["inspect_dump"](f,verified)
            need(expected==counts and set(defs)==tables and set(view_defs)==views,"backup does not cover exact inventory")
            h["verify_definitions"](defs)
            h["verify_views"](view_defs)
            def gate():
                c["guard"]()
                need(c["inventory"]()==inv and h["sha256"](backup)==r["sha256"],"guard or backup changed")
                h["isolation"]()
                h["other_sessions"]()
            def exact_copy():
                need(h["object_inventory"]()==(tables,views) and h["count_rows"](tables)==counts
                     and h["content_checksums"](tables)==checks,"retained copy differs")
            def reset_exact():
                gate()
                exact_copy()
                h["query"]("DROP VIEW "+",".join(h["q"](x) for x in sorted(views))+";",timeout=180)
                h["query"]("SET FOREIGN_KEY_CHECKS=0; DROP TABLE "+",".join(h["q"](x) for x in sorted(tables))
                           +"; SET FOREIGN_KEY_CHECKS=1;",timeout=180)
                need(h["object_inventory"]()==(set(),set()),"reset not verified")
            gate()
            exact_copy()
            with ACTIVE.open("x") as j:
                h["sync_ops"]()
                c["record"](j,"reset_intent",request=REQ,backup_sha256=r["sha256"],tables=len(tables),views=len(views))
                reset_exact()
                c["record"](j,"reset_verified")
                gate()
                need(h["object_inventory"]()==(set(),set()),"target not empty")
                c["record"](j,"restore_intent")
                h["import_dump"](verified)
                exact_copy()
                h["verify_definitions"](defs)
                h["verify_views"](view_defs)
                c["record"](j,"restore_verified",table_checksums_verified=True,views_verified=True)
                c["record"](j,"cleanup_intent")
                reset_exact()
                gate()
                c["record"](j,"complete",empty=True,backup_sha256=r["sha256"],neighbors_unchanged=True)
            os.link(str(ACTIVE),str(DONE))
            ACTIVE.unlink()
            h["sync_ops"]()
        print("TK2M_RETAINED_RECOVERY_RESTORE_PASS tables=%d views=%d checksums_verified=true empty=true" %(len(tables),len(views)))
    finally:
        for fd in reversed(locks):
            os.close(fd)

if __name__=="__main__":
    try:
        need(sys.argv[1:]==[REQ],"exact approved reset invocation required")
        main()
    except Exception as e:
        print("TK2M_RECOVERY_RESET_REFUSED "+(str(e) if type(e) is RuntimeError else type(e).__name__),file=sys.stderr)
        sys.exit(1)
