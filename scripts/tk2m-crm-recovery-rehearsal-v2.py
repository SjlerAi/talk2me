#!/usr/bin/env python3
"""Fixed TK2M recovery-only rehearsal. No database/user provisioning or live restore.

This independently installed, pinned helper handles only the known table-only
MariaDB dump format. Unsupported dump features or privileges fail closed.
It imports into a separately commissioned empty schema, checks every table and
row count, optionally rehearses the reviewed 040 DDL and ledger, then empties
only the tables created by this attempt. No production connection is used.
"""
import argparse
import configparser
import gzip
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

OPS = Path("/home/talk/crm-live/ops")
BACKUPS = Path("/home/talk/crm-live/backups")
CLIENT = "/bin/mariadb"
SOURCE = "talk_crm_stage"
RECOVERY = "talk_crm_recovery"
USER = "talk_crm_recover"
CONFIG = OPS / "recovery-db.cnf"
M040 = "040_account_intelligence_identity_decisions.sql"
H040 = "5e09f62e8026f03301bb6efcfe4a5cf54152ea9a8798457699a6177520d860f6"
M039 = "039_account_intelligence.sql"
H039 = "bdc61b1de332999927e60f34d9f3da8b538be0e947f0a088567c7e6b1e35e779"
PRIOR = {
    "account_intelligence_documents", "account_intelligence_entries",
    "account_intelligence_reviews", "account_intelligence_account_links",
    "account_intelligence_email_drafts",
}
ADDED = {
    "account_intelligence_identity_decisions", "account_intelligence_identity_history",
    "account_intelligence_identity_import_proposals", "account_intelligence_communication_reviews",
}
REQUIRED = {"customer_accounts", "clients", "fixed_accounts", "staff_users", "schema_migrations"}
NAME = re.compile(r"[A-Za-z0-9_]{1,64}\Z")
HEX = re.compile(r"[a-f0-9]{64}\Z")
MAX_COMPRESSED = 512 * 1024 * 1024
MAX_EXPANDED = 2 * 1024 * 1024 * 1024
MAX_LINE = 32 * 1024 * 1024
MAX_TABLES = 1000
BASE_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C"}


class Refused(Exception):
    pass


def require(ok, label):
    if not ok:
        raise Refused(label)


def q(name):
    require(bool(NAME.fullmatch(name)), "unsafe table identifier")
    return chr(96) + name + chr(96)


def file_identity(p, mode=None):
    s = p.lstat()
    require(stat.S_ISREG(s.st_mode) and not p.is_symlink()
            and p.resolve() == p and s.st_uid == os.getuid(), "private file identity")
    if mode is not None:
        require(stat.S_IMODE(s.st_mode) == mode, "private file mode")
    return s


def sha256(p):
    h = hashlib.sha256()
    with p.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def verify_config():
    s = OPS.lstat()
    require(OPS.resolve() == OPS and stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid()
            and stat.S_IMODE(s.st_mode) == 0o700, "private ops root")
    s = file_identity(CONFIG, 0o600)
    require(0 < s.st_size <= 4096, "recovery config size")
    # Only the fixed client options are allowed. No includes, network target,
    # alternate identity, extra client commands or production config.
    cfg = configparser.ConfigParser(interpolation=None, strict=True)
    cfg.read_string(CONFIG.read_text(encoding="utf-8"))
    require(cfg.sections() == ["client"] and not cfg.defaults(), "recovery config sections")
    opts = cfg["client"]
    require(set(opts) == {"user", "password", "host", "protocol"}
            and opts["user"] == USER and opts["host"] == "localhost"
            and opts["protocol"] == "socket" and 16 <= len(opts["password"]) <= 256
            and not any(c in opts["password"] for c in "\r\n"), "recovery config identity")


def client():
    return [CLIENT, "--defaults-file=" + str(CONFIG), "--protocol=socket",
            "--host=localhost", "--user=" + USER, "--database=" + RECOVERY,
            "--batch", "--skip-column-names", "--raw", "--binary-mode",
            "--local-infile=0", "--skip-reconnect"]


def query(sql, timeout=90):
    result = subprocess.run(client(), input=sql.encode("utf-8"), stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, env=BASE_ENV, timeout=timeout)
    require(result.returncode == 0 and len(result.stdout) < 2 * 1024 * 1024,
            "recovery database query refused")
    return result.stdout.decode("utf-8", errors="strict").strip()


def isolation():
    verify_config()
    identity = query("SELECT DATABASE(),CURRENT_USER(),VERSION();").split("\t")
    require(len(identity) == 3 and identity[0] == RECOVERY
            and identity[1] == USER + "@localhost" and "mariadb" in identity[2].lower(),
            "recovery connection identity")
    # MariaDB database-level grants interpret underscores as patterns unless
    # escaped. Require the literal escaped schema, no roles, no global rights,
    # no grant option, no routines/events/triggers/views or file privileges.
    target = q(USER) + "@" + q("localhost")
    literal_scope = chr(96) + RECOVERY.replace("_", "\\_") + chr(96) + ".*"
    allowed = {"SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "REFERENCES",
               "INDEX", "ALTER", "CREATE TEMPORARY TABLES", "LOCK TABLES"}
    required = {"SELECT", "INSERT", "CREATE", "DROP", "REFERENCES", "INDEX", "ALTER", "LOCK TABLES"}
    seen = set()
    for row in query("SHOW GRANTS;").splitlines():
        match = re.fullmatch(r"GRANT (.+?) ON (.+?) TO (.+)", row)
        require(bool(match) and not re.search(r"WITH (?:GRANT|ADMIN) OPTION", row, re.I),
                "recovery grant scope")
        privs, scope, grantee = match.groups()
        if scope == "*.*" and privs == "USAGE":
            require(grantee == target or grantee.startswith(target + " IDENTIFIED BY "),
                    "recovery global usage identity")
        else:
            require(scope == literal_scope and grantee == target, "non-exclusive recovery grant")
            names = {v.strip().upper() for v in privs.split(",")}
            require(names <= allowed, "unsupported recovery privilege")
            seen.update(names)
    require(required <= seen, "recovery privileges incomplete")
    require(set(query("SHOW DATABASES;").splitlines()) <= {"information_schema", RECOVERY},
            "recovery account sees other databases")


def inventory():
    result = {}
    text = query("SELECT TABLE_NAME,TABLE_TYPE,ENGINE FROM information_schema.TABLES "
                 "WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME;")
    for row in text.splitlines():
        if not row:
            continue
        name, kind, engine = row.split("\t")
        require(bool(NAME.fullmatch(name)) and kind == "BASE TABLE" and engine == "InnoDB",
                "unsupported recovery object")
        result[name] = None
    require(len(result) <= MAX_TABLES, "recovery table limit")
    objects = query("SELECT (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE())"
                    "+(SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE())"
                    "+(SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE());")
    require(objects == "0", "unexpected recovery executable objects")
    return set(result)


def count_rows(names):
    if not names:
        return {}
    sql = " UNION ALL ".join("SELECT '" + n + "',COUNT(*) FROM " + q(n) for n in sorted(names)) + ";"
    result = {}
    for row in query(sql, timeout=180).splitlines():
        name, count = row.split("\t")
        require(name in names and name not in result and count.isdecimal(), "recovery row count receipt")
        result[name] = int(count)
    require(set(result) == set(names), "recovery row count incomplete")
    return result


def tuples(data):
    # mysqldump extended INSERT syntax, single-line values. Count only the
    # outer tuples, respecting quoted strings, escapes, and doubled quotes.
    count, depth, quoted, need_tuple = 0, 0, 0, True
    i = 0
    while i < len(data):
        c = data[i]
        if quoted:
            if c == 92:
                i += 2
                continue
            if c == quoted:
                if i + 1 < len(data) and data[i + 1] == c:
                    i += 2
                    continue
                quoted = 0
        elif depth:
            if c in (39, 34):
                quoted = c
            elif c == 41:
                depth = 0
                need_tuple = False
            elif c in (40, 59, 96, 35) or data[i:i+2] in (b"--", b"/*"):
                raise Refused("unsupported INSERT expression")
        elif c in b" \t":
            pass
        elif c == 40 and need_tuple:
            count += 1
            depth = 1
        elif c == 44 and not need_tuple:
            need_tuple = True
        else:
            raise Refused("unsupported INSERT tuple structure")
        i += 1
    require(count > 0 and depth == 0 and quoted == 0 and not need_tuple, "incomplete INSERT tuples")
    return count


def inspect_dump(p):
    tables, referenced = {}, set()
    ddl = None
    ddl_name = None
    insert_name = None
    insert_chunks = []
    insert_bytes = 0
    expanded = 0
    header, completed = False, False
    with gzip.open(p, "rb") as f:
        while True:
            line = f.readline(MAX_LINE + 1)
            if not line:
                break
            expanded += len(line)
            require(len(line) <= MAX_LINE and expanded <= MAX_EXPANDED, "dump bound exceeded")
            line = line.strip()
            if not line:
                continue
            if ddl is not None:
                ddl += b"\n" + line
                require(len(ddl) <= 2 * 1024 * 1024, "table DDL limit")
                if line.endswith(b";"):
                    require(re.search(br"\)\s+ENGINE=InnoDB\b[^\r\n]*;\Z", ddl, re.I)
                            and b";" not in ddl[:-1]
                            and not re.search(br"\b(?:DATA\s+DIRECTORY|INDEX\s+DIRECTORY|TABLESPACE|DEFINER)\b", ddl, re.I)
                            and not re.search(br"\x60\s*\.\s*\x60", ddl), "unsupported table DDL")
                    require(ddl_name not in tables, "duplicate table DDL")
                    tables[ddl_name] = 0
                    ddl = None
                    ddl_name = None
                continue
            if insert_name is not None:
                # MariaDB 10.11 emits an INSERT header followed by one or
                # more physical value lines. Bound the entire statement.
                insert_bytes += len(line)
                require(insert_bytes <= MAX_LINE, "INSERT statement limit")
                insert_chunks.append(line)
                if line.endswith(b";"):
                    tables[insert_name] += tuples(b" ".join(insert_chunks)[:-1])
                    insert_name = None
                    insert_chunks = []
                    insert_bytes = 0
                continue
            if line.startswith(b"--"):
                if re.match(br"-- Host:.*Database:", line):
                    require(not header and re.search(br"Database:\s*" + SOURCE.encode() + br"\s*\Z", line),
                            "backup source schema header")
                    header = True
                if line.startswith(b"-- Dump completed"):
                    completed = True
                continue
            require(not completed, "data after dump completion")
            if re.fullmatch(br"/\*M!999999\\- enable the sandbox mode \*/", line):
                continue
            # Ordinary session settings emitted by mysqldump only. The
            # restricted connection additionally denies global/server rights.
            if re.fullmatch(br"/\*!\d{5}\s+SET\s+[^;]+\*/;", line, re.I):
                require(not re.search(br"\b(?:GLOBAL|PERSIST|SQL_LOG_BIN|ROLE|PASSWORD)\b", line, re.I),
                        "unsupported dump session setting")
                continue
            m = re.fullmatch(br"/\*!\d{5}\s+ALTER TABLE \x60([A-Za-z0-9_]{1,64})\x60 (?:DISABLE|ENABLE) KEYS \*/;", line, re.I)
            if m:
                referenced.add(m[1].decode())
                continue
            m = re.fullmatch(br"(?:DROP TABLE IF EXISTS \x60([A-Za-z0-9_]{1,64})\x60|LOCK TABLES \x60([A-Za-z0-9_]{1,64})\x60 WRITE);", line, re.I)
            if m:
                referenced.add((m[1] or m[2]).decode())
                continue
            if line == b"UNLOCK TABLES;":
                continue
            m = re.fullmatch(br"CREATE TABLE(?: IF NOT EXISTS)? \x60([A-Za-z0-9_]{1,64})\x60 \(", line, re.I)
            if m:
                ddl_name = m[1].decode()
                ddl = line
                require(len(tables) < MAX_TABLES, "dump table limit")
                continue
            m = re.fullmatch(br"INSERT INTO \x60([A-Za-z0-9_]{1,64})\x60 VALUES(?:\s+(.+))?", line, re.I)
            if m:
                name = m[1].decode()
                require(name in tables, "INSERT before table definition")
                values = m[2]
                if values is not None and values.endswith(b";"):
                    tables[name] += tuples(values[:-1])
                else:
                    insert_name = name
                    insert_chunks = [values] if values is not None else []
                    insert_bytes = len(values or b"")
                continue
            raise Refused("unsupported table-only dump format")
    require(ddl is None and insert_name is None and header and completed and REQUIRED <= set(tables)
            and referenced <= set(tables), "dump table inventory incomplete")
    return tables


def import_dump(p):
    # No SQL/data output; no shell interpolation; client reconnect/local infile
    # disabled. The private file is not copied outside the hosting account.
    stream = subprocess.Popen(["/bin/gzip", "-dc", "--", str(p)], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, env=BASE_ENV)
    try:
        result = subprocess.run(client(), stdin=stream.stdout, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=600, env=BASE_ENV)
        stream.stdout.close()
        require(stream.wait(timeout=30) == 0 and result.returncode == 0, "isolated dump import failed")
    finally:
        if stream.poll() is None:
            stream.kill()
            stream.wait()


def migration_plan(args):
    if args.migration_file is None and args.migration_sha is None:
        return None
    require(args.migration_file is not None and args.migration_sha == H040, "no reviewed rehearsal for this migration")
    p = Path(args.migration_file)
    expected = OPS / "release-journals-v2" / args.request / "candidate" / "migrations" / M040
    require(p == expected and p.resolve() == p, "migration staging identity")
    file_identity(p)
    require(sha256(p) == H040, "migration rehearsal digest mismatch")
    return p


def rehearse040(p, baseline):
    require(PRIOR <= set(baseline), "039 prerequisite tables absent from restored backup")
    require(query("SELECT checksum FROM schema_migrations WHERE migration_name='" + M039 + "';") == H039,
            "restored 039 ledger mismatch")
    previous = query("SELECT checksum FROM schema_migrations WHERE migration_name='" + M040 + "';")
    if previous:
        require(previous == H040 and ADDED <= set(baseline), "restored 040 ledger or schema mismatch")
        return {"file": M040, "sha256": H040, "status": "already_applied"}
    require(not ADDED.intersection(baseline), "partial unrecorded migration in restored backup")
    # This exact previously reviewed additive SQL is pinned by digest; no
    # generic SQL runner and no live DB identity are used.
    query(p.read_text(encoding="utf-8"), timeout=180)
    require(inventory() == set(baseline) | ADDED, "rehearsed migration table inventory")
    counts = count_rows(set(baseline) | ADDED)
    require(all(counts[n] == baseline[n] for n in baseline)
            and all(counts[n] == 0 for n in ADDED), "rehearsed migration data preservation")
    query("INSERT INTO schema_migrations (migration_name,checksum,application_version) VALUES ('"
          + M040 + "','" + H040 + "','isolated-rehearsal');")
    require(query("SELECT checksum FROM schema_migrations WHERE migration_name='" + M040 + "';") == H040,
            "rehearsed migration ledger readback")
    return {"file": M040, "sha256": H040, "status": "applied"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True)
    parser.add_argument("--release", required=True)
    parser.add_argument("--backup", required=True)
    parser.add_argument("--backup-sha256", required=True)
    parser.add_argument("--size", required=True, type=int)
    parser.add_argument("--migration-file")
    parser.add_argument("--migration-sha")
    a = parser.parse_args()
    require(bool(re.fullmatch(r"tk2m-[A-Za-z0-9_-]{8,80}", a.request))
            and bool(re.fullmatch(r"[a-f0-9]{40}", a.release))
            and bool(re.fullmatch(r"[A-Za-z0-9_.-]+\.sql\.gz", a.backup))
            and ".." not in a.backup and bool(HEX.fullmatch(a.backup_sha256))
            and 0 < a.size <= MAX_COMPRESSED, "rehearsal argument identity")
    require(BACKUPS.resolve() == BACKUPS, "backup root identity")
    p = BACKUPS / a.backup
    before = file_identity(p, 0o600)
    require(before.st_size == a.size and sha256(p) == a.backup_sha256, "exact backup digest")
    mig = migration_plan(a)
    expected = inspect_dump(p)
    require(sha256(p) == a.backup_sha256, "backup changed during inspection")
    isolation()
    require(not inventory(), "recovery schema not empty; no cleanup or overwrite authorized")
    # If import/rehearsal fails, only objects from this known attempt may be
    # removed. Unexpected objects or cleanup failure quarantine the schema.
    attempted = False
    migration = None
    try:
        attempted = True
        import_dump(p)
        require(inventory() == set(expected), "restored schema inventory mismatch")
        require(count_rows(set(expected)) == expected, "restored row counts differ from backup")
        if mig is not None:
            migration = rehearse040(mig, expected)
        after = file_identity(p, 0o600)
        require(after.st_ino == before.st_ino and after.st_dev == before.st_dev
                and after.st_mtime_ns == before.st_mtime_ns and after.st_size == a.size
                and sha256(p) == a.backup_sha256, "backup identity changed during rehearsal")
    finally:
        if attempted:
            try:
                isolation()
                objects = inventory()
                require(objects <= set(expected) | (ADDED if mig is not None else set()),
                        "unexpected recovery objects; quarantine")
                if objects:
                    query("SET FOREIGN_KEY_CHECKS=0; DROP TABLE " + ",".join(q(n) for n in sorted(objects))
                          + "; SET FOREIGN_KEY_CHECKS=1;", timeout=180)
                require(not inventory(), "recovery cleanup incomplete")
            except Exception:
                raise Refused("recovery cleanup not verified; quarantine and reconcile")
    print("TK2M_RECOVERY_REHEARSAL_PASS " + json.dumps({
        "request": a.request, "release": a.release, "backup": a.backup,
        "sha256": a.backup_sha256, "size": a.size, "source": SOURCE, "recovery": RECOVERY,
        "tableCount": len(expected), "rowCountsVerified": True, "cleaned": True,
        "migration": migration,
    }, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Refused as e:
        print("TK2M_RECOVERY_REFUSED " + str(e), file=sys.stderr)
        sys.exit(1)
    except Exception:
        # Never expose credentials, child output, SQL, paths or customer rows.
        print("TK2M_RECOVERY_REFUSED unexpected error; inspect private recovery state", file=sys.stderr)
        sys.exit(1)
