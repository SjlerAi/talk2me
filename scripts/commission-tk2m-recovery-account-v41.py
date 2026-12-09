#!/usr/bin/env python3
"""One-time authorised TK2M recovery-account configuration and preservation.
No production database connection, schema reset or deployment in this step.
The existing isolated copy is retained; all credentials remain on the host.
"""
import fcntl
import gzip
import hashlib
import json
import os
import pathlib
import pwd
import secrets
import socket
import stat
import subprocess
import sys
import tempfile
import time

OPS = pathlib.Path("/home/talk/crm-live/ops")
BACKUPS = pathlib.Path("/home/talk/crm-live/backups")
NATIVE = "/home/talk/repositories/tk2m-crm-native"
CONTROL = "/home/talk/tk2m-crm-deploy-control"
APP = "/home/talk/repositories/talk2me-crm-stage"
LIVE = "51ffe4bc54cc41306d020e2befe7b49cc9c88f07"
HELPER = "4da6dc45118ce3caba48b61519eabcd28e1b0845"
BLOB = "2407b206f917cc295b2e74cef030590721019e24"
SCHEMA = "talk_crm_recovery_261209"
USER = "talk_rec261209"
RIGHTS = {"SELECT", "INSERT", "CREATE", "DROP", "REFERENCES", "INDEX",
          "ALTER", "LOCK TABLES", "CREATE VIEW", "SHOW VIEW"}
INTENT = OPS / "commission-recovery-v41-20261209.jsonl"
CONFIG = OPS / "recovery-db.cnf"
BACKUP = BACKUPS / "tk2m-recovery-retained-before-v41-20261209.sql.gz"

def need(v, label):
    if not v:
        raise RuntimeError(label)

def run(argv, timeout=20, **kwargs):
    try:
        p = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           timeout=timeout, check=False, **kwargs)
        need(p.returncode == 0, "local command refused: " + os.path.basename(argv[0]))
        return p.stdout
    except subprocess.TimeoutExpired:
        raise RuntimeError("local command timeout; reconcile") from None

def api(op, *args):
    need(op in ("list_databases", "list_users", "get_privileges_on_database",
                "set_password", "set_privileges_on_database"), "provider scope")
    p = run(["/bin/uapi", "--output=json", "Mysql", op] + list(args))
    try:
        doc = json.loads(p.decode())
        r = doc["result"]
        need(doc["apiversion"] == 3 and doc["module"] == "Mysql" and doc["func"] == op
             and type(r["status"]) is int and r["status"] == 1
             and not r["errors"] and not r["warnings"], "provider response refused")
        return r["data"]
    except Exception:
        raise RuntimeError("provider response ambiguous: " + op) from None

def inventory():
    d = {x["database"]: sorted(x.get("users", [])) for x in api("list_databases")}
    u = {x["user"]: sorted(x.get("databases", [])) for x in api("list_users")}
    need(len(d) == 7 and len(u) == 5 and d.get(SCHEMA) == [USER] and u.get(USER) == [SCHEMA],
         "existing recovery mapping differs")
    return d, u

def guard():
    need(run(["git", "-C", APP, "rev-parse", "HEAD"]).decode().strip() == LIVE,
         "live checkout differs")
    need(not run(["git", "-C", APP, "status", "--porcelain", "--untracked-files=no"]).strip(),
         "tracked source differs")
    data = json.loads(run(["curl", "-fsS", "--max-time", "10", "https://crm.tk2m.co.za/api/release"]))
    need(data.get("commit") == LIVE and data.get("workerBootCommit") == LIVE, "live worker differs")
    remote = run(["git", "-C", CONTROL, "ls-remote", "origin", "refs/heads/deploy/tk2m-crm-control"]).decode().split()
    local = run(["git", "-C", CONTROL, "rev-parse", "HEAD"]).decode().strip()
    need(len(remote) == 2 and local == remote[0], "control checkout differs from remote")
    m = json.loads(run(["git", "-C", CONTROL, "show", local + ":deploy/tk2m-crm-live-control.json"]))
    need(m["environment"] == "tk2m-production" and m["action"] == "hold"
         and m["owner_approved"] is False and "adoption" not in m, "control not idle HOLD")
    cron = run(["crontab", "-l"])
    need(b"tk2m-crm-agent-live" not in cron, "automatic scheduler not suspended")

def record(journal, phase, **kw):
    journal.write(json.dumps(dict(phase=phase, **kw), sort_keys=True) + "\n")
    journal.flush()
    os.fsync(journal.fileno())

def main():
    os.umask(0o077)
    need(pwd.getpwuid(os.getuid()).pw_name == "talk" and socket.gethostname() == "cp47-jhb.za-dns.com",
         "wrong host/account")
    for p in (OPS, BACKUPS):
        s = p.lstat()
        need(p.resolve() == p and stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid()
             and stat.S_IMODE(s.st_mode) == 0o700, "private directory")
    need(any(x.split()[1] == "/proc" and "hidepid=2" in x.split()[3].split(",")
             for x in pathlib.Path("/proc/mounts").read_text().splitlines()), "process visibility")
    for p in pathlib.Path("/proc").iterdir():
        if p.name.isdigit():
            try:
                need(p.stat().st_uid == os.getuid() or not os.access(str(p / "cmdline"), os.R_OK),
                     "foreign command line visible")
            except FileNotFoundError:
                pass
    need(not any(os.path.lexists(str(p)) for p in (CONFIG, INTENT, BACKUP)), "prior setup exists; reconcile")
    raw = run(["git", "-C", NATIVE, "show", HELPER + ":scripts/tk2m-crm-recovery-rehearsal-v2.py"])
    need(hashlib.sha1(("blob %d\0" % len(raw)).encode()+raw).hexdigest() == BLOB, "helper digest")
    h = {"__name__": "commission_preview"}
    exec(compile(raw, "reviewed recovery helper", "exec"), h)
    need(h["RECOVERY"] == SCHEMA and h["USER"] == USER and h["CONFIG"] == CONFIG, "helper scope")
    h["PHASE_DEADLINE"] = time.monotonic()+850
    locks = []
    try:
        for name in ("production-poller.lock", "deploy.lock", "review-migration.lock"):
            fd = os.open(str(OPS / name), os.O_RDWR | os.O_NOFOLLOW)
            locks.append(fd)
            st = os.fstat(fd)
            need(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_nlink == 1,
                 "release lock identity")
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        locks.append(h["recovery_lock"]())
        guard()
        before = inventory()
        need(api("get_privileges_on_database", "database="+SCHEMA, "user="+USER) == ["ALL PRIVILEGES"],
             "unexpected prior grants")
        with INTENT.open("x") as j:
            record(j, "approved_scope", inventory_sha256=hashlib.sha256(json.dumps(before,sort_keys=True).encode()).hexdigest())
            password = secrets.token_hex(24)+"aA1!"
            with CONFIG.open("x") as f:
                f.write("[client]\nuser="+USER+"\npassword="+password+"\nhost=localhost\nprotocol=socket\n")
                f.flush()
                os.fsync(f.fileno())
            h["verify_config"]()
            record(j, "credential_rotation_intent")
            api("set_password", "user="+USER, "password="+password)
            del password
            record(j, "credential_rotated")
            identity = h["query"]("SELECT DATABASE(),CURRENT_USER(),VERSION();").split("\t")
            need(len(identity)==3 and identity[0]==SCHEMA and identity[1]==USER+"@localhost",
                 "recovery identity")
            h["other_sessions"]()
            tables, views = h["object_inventory"]()
            need(inventory() == before, "mapping drift")
            record(j, "grant_narrowing_intent")
            api("set_privileges_on_database", "database="+SCHEMA, "user="+USER,
                "privileges="+",".join(sorted(RIGHTS)))
            need(inventory() == before, "neighbor mapping drift")
            need(set(api("get_privileges_on_database", "database="+SCHEMA, "user="+USER)) == RIGHTS,
                 "provider grants differ")
            h["isolation"]()
            h["other_sessions"]()
            need(h["object_inventory"]() == (tables, views), "retained recovery inventory differs")
            record(j, "restricted_identity_verified", tables=len(tables), views=len(views))
            if tables or views:
                counts = h["count_rows"](tables)
                checksums = h["content_checksums"](tables)
                argv = ["/bin/mariadb-dump", "--defaults-file="+str(CONFIG),
                        "--protocol=socket", "--host=localhost", "--user="+USER,
                        "--single-transaction", "--quick", "--skip-lock-tables",
                        "--skip-triggers", "--default-character-set=utf8mb4", SCHEMA]
                record(j, "retained_backup_intent")
                with tempfile.TemporaryFile(dir=str(BACKUPS)) as sql:
                    p = subprocess.run(argv, stdout=sql, stderr=subprocess.DEVNULL, timeout=180)
                    need(p.returncode == 0, "retained backup refused")
                    sql.seek(0)
                    with BACKUP.open("xb") as dest:
                        with gzip.GzipFile(fileobj=dest, mode="wb") as z:
                            for block in iter(lambda:sql.read(1024*1024), b""):
                                z.write(block)
                        dest.flush()
                        os.fsync(dest.fileno())
                h["file_identity"](BACKUP, 0o600)
                digest = h["sha256"](BACKUP)
                # Inspect the preserved recovery copy using the same bounded
                # grammar, with its actual source identity; execute no SQL.
                h["SOURCE"] = SCHEMA
                h["SOURCE_DEFINER"] = USER
                with BACKUP.open("rb") as f, tempfile.TemporaryFile(dir=str(OPS)) as out:
                    expected, definitions, view_defs = h["inspect_dump"](f, out)
                need(set(expected)==tables and set(view_defs)==views and expected==counts,
                     "preserved backup row inventory differs")
                h["verify_definitions"](definitions)
                h["verify_views"](view_defs)
                need(h["count_rows"](tables)==counts and h["content_checksums"](tables)==checksums,
                     "retained data changed during backup")
                need(h["sha256"](BACKUP)==digest, "backup bytes changed")
                record(j, "retained_backup_verified", name=BACKUP.name, size=BACKUP.stat().st_size,
                       sha256=digest, tables=len(tables), views=len(views),
                       counts_sha256=hashlib.sha256(json.dumps(counts,sort_keys=True).encode()).hexdigest(),
                       checksums_sha256=hashlib.sha256(json.dumps(checksums,sort_keys=True).encode()).hexdigest())
            guard()
            need(inventory()==before and h["object_inventory"]()==(tables,views),
                 "final inventory differs")
            record(j, "complete", tables=len(tables), views=len(views), retained=True, neighbors_unchanged=True)
            print("TK2M_RECOVERY_ACCOUNT_PREPARED tables=%d views=%d retained=true neighbors_unchanged=true" % (len(tables),len(views)))
    finally:
        for fd in reversed(locks):
            os.close(fd)

if __name__=="__main__":
    try:
        need(sys.argv[1:]==["tk2m-recovery-commission-20261209"], "exact approved invocation required")
        main()
    except Exception as e:
        print("TK2M_RECOVERY_ACCOUNT_SETUP_REFUSED "+(str(e) if type(e) in (RuntimeError,) else type(e).__name__),file=sys.stderr)
        sys.exit(1)
