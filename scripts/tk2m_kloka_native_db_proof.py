#!/usr/bin/env python3
"""Phase One only: direct port of the accepted Kloka MariaDB proof.
Reference: SjlerAi/builtt-devtest@067ab6bf04172547b9db4fcaf343abb697d0d7ea, ops/devtest_driver.py.
No production SQL, application checkout, worker restart, release or cleanup.
Repository candidate only. Native invocation and actual inventory approval
must be separately verified before enabling this test in the existing driver.
"""
import hashlib
import json
import os
import re
import secrets
import selectors
import signal
import stat
import subprocess
import tempfile
import time

HOME = "/home/talk"

def need(condition, message):
    if not condition:
        raise RuntimeError(message)


# Only the exact MariaDB rehearsal uses the existing 240-second agent budget.
DB_PHASE_DEADLINE = None


def phase_timeout(seconds):
    if DB_PHASE_DEADLINE is None:
        return seconds
    left = DB_PHASE_DEADLINE - time.monotonic()
    need(left >= 1, "MariaDB release phase expired")
    return min(seconds, left)


def phase_check():
    phase_timeout(1)


def run(args, timeout=15, cwd=None, env=None):
    p = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=phase_timeout(timeout), cwd=cwd, env=env)
    phase_check()
    need(p.returncode == 0, "command failed: " + os.path.basename(args[0]))
    return p.stdout


def exact_dir(path):
    need(os.path.isdir(path) and os.path.realpath(path) == path, "unexpected directory: " + path)
    need(os.stat(path).st_uid == os.geteuid(), "wrong owner: " + path)


def regular(path):
    if not os.path.lexists(path):
        return False
    info = os.lstat(path)
    need(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid(), "unsafe file: " + path)
    return True


def file_metadata(path):
    if not regular(path):
        return None
    info = os.lstat(path)
    need(not os.listxattr(path, follow_symlinks=False), "extended metadata requires explicit review: " + path)
    return (stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)


def atomic_write(path, content, mode=None, expected=None):
    original = file_metadata(path)
    if expected is not None and original is not None:
        need(original == expected, "existing metadata changed: " + path)
    target = original or expected
    if target is not None and mode is not None:
        need(target[0] == mode, "unapproved mode change: " + path)
    fd, temp = tempfile.mkstemp(prefix=".tk2m-dbproof-stage-", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "wb") as stream:
            info = os.fstat(stream.fileno())
            if target is None:
                target = (0o644 if mode is None else mode, info.st_uid, info.st_gid)
            if (info.st_uid, info.st_gid) != target[1:]:
                os.fchown(stream.fileno(), target[1], target[2])
            os.fchmod(stream.fileno(), target[0])
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        need(file_metadata(temp) == target, "staged metadata mismatch: " + path)
        need(file_metadata(path) == original, "metadata changed during staging: " + path)
        phase_check()
        os.replace(temp, path)
        need(file_metadata(path) == target, "installed metadata mismatch: " + path)
    finally:
        if os.path.lexists(temp):
            os.unlink(temp)


DB_PROBE_REQUEST = "tk2m-kloka-dbproof-20261201"
DB_PROBE_BRANCH = "test/tk2m-kloka-native-db-phase-one-20261201"
DB_NATIVE_ROOT = HOME + "/repositories/tk2m-crm-native"
DB_SOURCE = "talk_tk2m_dbproof_261201"
DB_RECOVERY = "talk_tk2m_dbproof_restore_261201"
DB_SOURCE_USER = "talk_tk2m_src_261201"
DB_RECOVERY_USER = "talk_tk2m_rec_261201"
DB_UAPI = "/usr/bin/uapi"
DB_CLIENT = "/bin/mariadb"
DB_DUMP = "/bin/mariadb-dump"
DB_PROBE_BASELINE_COUNTS = (4, 2)
DB_PROBE_BASELINE_SHA256 = None  # fail closed until actual approved inventory digest is pinned
DB_PRIVILEGES = ("ALTER", "CREATE", "DELETE", "DROP", "INDEX", "INSERT",
                 "LOCK TABLES", "REFERENCES", "SELECT", "UPDATE")


def db_probe_requested(req, branch):
    if req != DB_PROBE_REQUEST and branch != DB_PROBE_BRANCH:
        return False
    need(req == DB_PROBE_REQUEST and branch == DB_PROBE_BRANCH, "wrong MariaDB probe request/ref")
    need(os.getcwd() == DB_NATIVE_ROOT, "MariaDB probe requires the native checkout")
    return True


def db_process(argv, data=None, timeout=8):
    # Fixed small-output commands only; never print command arguments, provider
    # errors, config or SQL. Private anonymous input; no interactive stdin.
    limit = 1024 * 1024
    deadline = time.monotonic() + phase_timeout(timeout)
    proc = None
    try:
        with tempfile.TemporaryFile() as input_file:
            if data is not None:
                need(type(data) is bytes and len(data) <= limit, "invalid database input")
                input_file.write(data)
                input_file.seek(0)
            proc = subprocess.Popen(argv, stdin=input_file if data is not None else subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    start_new_session=True,
                                    env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "HOME": HOME})
            buffers = [bytearray(), bytearray()]
            with selectors.DefaultSelector() as sel:
                sel.register(proc.stdout, selectors.EVENT_READ, 0)
                sel.register(proc.stderr, selectors.EVENT_READ, 1)
                while sel.get_map():
                    left = deadline - time.monotonic()
                    need(left > 0, "database command timeout")
                    for key, _ in sel.select(left):
                        chunk = os.read(key.fd, 16384)
                        if not chunk:
                            sel.unregister(key.fileobj)
                        else:
                            buffers[key.data].extend(chunk)
                            need(len(buffers[key.data]) <= limit, "database output exceeded bound")
            need(proc.wait(timeout=max(0, deadline - time.monotonic())) == 0
                 and not buffers[1].strip() and time.monotonic() < deadline,
                 "database command refused")
            phase_check()
            return bytes(buffers[0])
    except Exception:
        if proc is not None:
            # A timed-out provider mutation is unknown, not a retry signal.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=1)
            except Exception:
                pass
        raise RuntimeError("database operation refused or ambiguous") from None
    finally:
        if proc is not None:
            proc.stdout.close()
            proc.stderr.close()


def unique_json(pairs):
    out = {}
    for key, value in pairs:
        need(key not in out, "duplicate provider field")
        out[key] = value
    return out


def invalid_constant(_):
    raise RuntimeError("nonfinite provider value")


def db_uapi(operation, timeout, **params):
    pairs = {DB_SOURCE: DB_SOURCE_USER, DB_RECOVERY: DB_RECOVERY_USER}
    valid = (
        operation in ("list_databases", "list_users") and not params
        or operation == "create_database" and set(params) == {"name"} and params["name"] in pairs
        or operation == "create_user" and set(params) == {"name", "password"}
        and params["name"] in pairs.values() and re.fullmatch(r"[a-f0-9]{48}aA1!", params["password"])
        or operation == "set_privileges_on_database" and set(params) == {"database", "user", "privileges"}
        and pairs.get(params["database"]) == params["user"] and params["user"] in pairs.values()
        and params["privileges"] == ",".join(DB_PRIVILEGES)
    )
    need(valid, "database operation outside fixed probe scope")
    raw = db_process([DB_UAPI, "--output=json", "Mysql", operation] +
                     [k + "=" + v for k, v in sorted(params.items())], timeout=timeout)
    try:
        obj = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_json, parse_constant=invalid_constant)
        need(type(obj) is dict and set(obj) == {"apiversion", "func", "module", "result"}
             and type(obj["apiversion"]) is int and obj["apiversion"] == 3
             and obj["module"] == "Mysql" and obj["func"] == operation
             and type(obj["result"]) is dict, "wrong database API response")
        result = obj["result"]
        need(set(result) == {"status", "errors", "warnings", "messages", "metadata", "data"}
             and type(result["status"]) is int and result["status"] == 1
             and result["errors"] in (None, []) and result["warnings"] in (None, [])
             and result["messages"] in (None, []) and type(result["metadata"]) is dict,
             "database API refused")
        if operation in ("list_databases", "list_users"):
            need(type(result["data"]) is list, "unexpected database listing")
        else:
            need(result["data"] is None or result["data"] == {}, "unreviewed provider mutation result")
        return result["data"]
    except Exception:
        raise RuntimeError("database API response refused: " + operation) from None


def db_inventory_digest(dbs, users):
    # Same serialization as the read-only cPanel baseline: sorted mapping keys
    # and sorted link lists, default JSON separators, UTF-8 SHA256.
    return hashlib.sha256(json.dumps([dbs, users], sort_keys=True).encode()).hexdigest()


def db_reciprocal(dbs, users):
    return {(a, b) for a, bs in dbs.items() for b in bs} == {
        (a, b) for b, aa in users.items() for a in aa}


def db_inventory(timeout):
    def mapping(rows, key, links, fields):
        need(type(rows) is list and len(rows) <= 1000, "database inventory shape")
        out = {}
        for row in rows:
            need(type(row) is dict and set(row) == set(fields)
                 and type(row[key]) is str and re.fullmatch(r"[A-Za-z0-9_]+", row[key])
                 and row[key] not in out and type(row[links]) is list
                 and all(type(v) is str and re.fullmatch(r"[A-Za-z0-9_]+", v) for v in row[links])
                 and len(set(row[links])) == len(row[links]), "database inventory identity")
            if key == "database":
                need(type(row["disk_usage"]) is int and row["disk_usage"] >= 0, "database disk usage")
            else:
                need(type(row["shortuser"]) is str and row["shortuser"], "database short user")
            out[row[key]] = sorted(row[links])
        return out
    dbs = mapping(db_uapi("list_databases", timeout()), "database", "users",
                  ("database", "users", "disk_usage"))
    users = mapping(db_uapi("list_users", timeout()), "user", "databases",
                    ("user", "shortuser", "databases"))
    need(db_reciprocal(dbs, users), "inconsistent database mappings")
    return dbs, users


def db_client_args(config, schema, user, executable=DB_CLIENT):
    return [executable, "--defaults-file=" + config, "--protocol=socket",
            "--host=localhost", "--user=" + user] + (
                ["--database=" + schema, "--batch", "--skip-column-names", "--raw",
                 "--binary-mode", "--local-infile=0", "--skip-reconnect"]
                if executable == DB_CLIENT else [])


def db_restricted_identity(query, schema, user):
    result = query("SELECT DATABASE(),CURRENT_USER(),VERSION();").decode().strip().split("\t")
    need(len(result) == 3 and result[:2] == [schema, user + "@localhost"]
         and "mariadb" in result[2].lower(), "wrong MariaDB connection identity")
    need(set(query("SHOW DATABASES;").decode().splitlines()) <= {"information_schema", schema},
         "database user can see another schema")
    # Match the literal, escaped cPanel database scope, not a wildcard grant.
    tick = chr(96)
    grantee = tick + user + tick + "@" + tick + "localhost" + tick
    scope = tick + schema.replace("_", "\\_") + tick + ".*"
    grants = set()
    usage = False
    for row in query("SHOW GRANTS;").decode().splitlines():
        m = re.fullmatch(r"GRANT (.+?) ON (.+?) TO (.+)", row)
        need(m is not None and not re.search(r"WITH (?:GRANT|ADMIN) OPTION", row, re.I),
             "unexpected database grant")
        privileges, target, actual_user = m.groups()
        if privileges == "USAGE" and target == "*.*":
            need(not usage and (actual_user == grantee or actual_user.startswith(grantee + " IDENTIFIED BY ")),
                 "unexpected global grant")
            usage = True
        else:
            need(target == scope and actual_user == grantee, "non-exclusive database grant")
            grants.update(v.strip().upper() for v in privileges.split(","))
    need(usage and grants == set(DB_PRIVILEGES), "restricted database privileges mismatch")


def db_schema_state(query, corrected=False, empty=False):
    tables = query("SELECT TABLE_NAME,ENGINE,TABLE_TYPE FROM information_schema.TABLES "
                   "WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME;")
    expected_tables = b"" if empty else b"probe_customer\tInnoDB\tBASE TABLE\nprobe_line\tInnoDB\tBASE TABLE\n"
    need(tables == expected_tables, "unexpected probe tables")
    objects = query("SELECT (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()),"
                    "(SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE()),"
                    "(SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE());")
    need(objects == b"0\t0\t0\n", "unexpected probe executable objects")
    if empty:
        return
    columns = query("SELECT TABLE_NAME,COLUMN_NAME,DATA_TYPE,IS_NULLABLE,"
                    "COALESCE(CHARACTER_MAXIMUM_LENGTH,0) FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,ORDINAL_POSITION;")
    expected = (b"probe_customer\tid\tint\tNO\t0\nprobe_customer\tlabel\tvarchar\tNO\t32\n"
                + (b"probe_customer\tverified\ttinyint\tNO\t0\n" if corrected else b"")
                + b"probe_line\tid\tint\tNO\t0\nprobe_line\tcustomer_id\tint\tNO\t0\n")
    need(columns == expected, "unexpected probe columns")
    keys = query("SELECT TABLE_NAME,CONSTRAINT_NAME,COLUMN_NAME,"
                 "COALESCE(REFERENCED_TABLE_NAME,''),COALESCE(REFERENCED_COLUMN_NAME,''),"
                 "IF(REFERENCED_TABLE_SCHEMA IS NULL,'',IF(REFERENCED_TABLE_SCHEMA=DATABASE(),'local','foreign')) "
                 "FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() "
                 "ORDER BY TABLE_NAME,CONSTRAINT_NAME,ORDINAL_POSITION;")
    need(keys == (b"probe_customer\tPRIMARY\tid\t\t\t\n"
                  b"probe_line\tfk_probe_customer\tcustomer_id\tprobe_customer\tid\tlocal\n"
                  b"probe_line\tPRIMARY\tid\t\t\t\n"), "unexpected probe keys")
    if corrected:
        need(query("SELECT COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() "
                   "AND TABLE_NAME='probe_customer' AND COLUMN_NAME='verified';") == b"0\n",
             "unexpected correction default")


def validate_probe_dump(dump):
    # Compact dump of two fixed synthetic tables only. No general SQL parser:
    # accept precisely the expected DDL and four data rows, plus the known
    # MariaDB sandbox marker and exact session-local character-set statements.
    need(type(dump) is bytes and 0 < len(dump) <= 65536, "invalid probe backup size")
    # Exact safe session-local statements emitted by MariaDB 10.11.20
    # even with --compact --skip-set-charset. No general comment removal.
    marker = b"/*M!999999\\- enable the sandbox mode */"
    lines = dump.splitlines()
    if lines and lines[0].rstrip() == marker:
        lines = lines[1:]
    session = (
        rb"/\*!40101 SET @saved_cs_client\s*=\s*@@character_set_client \*/;",
        rb"/\*!40101 SET character_set_client\s*=\s*utf8mb4 \*/;",
        rb"/\*!40101 SET character_set_client\s*=\s*@saved_cs_client \*/;",
    )
    commands = [i for line in lines for i, pattern in enumerate(session)
                if re.fullmatch(pattern, line.strip())]
    need(commands in ([], [0, 1, 2, 0, 1, 2]), "unexpected dump session statements")
    sql = b"\n".join(line for line in lines if not any(
        re.fullmatch(pattern, line.strip()) for pattern in session))
    normalized = re.sub(rb"\s+", b" ", sql.strip())
    ddl_customer = (rb"CREATE TABLE \x60probe_customer\x60 \( "
                    rb"\x60id\x60 int(?:\(11\))? NOT NULL, "
                    rb"\x60label\x60 varchar\(32\) NOT NULL, PRIMARY KEY \(\x60id\x60\) "
                    rb"\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;")
    ddl_line = (rb"CREATE TABLE \x60probe_line\x60 \( "
                rb"\x60id\x60 int(?:\(11\))? NOT NULL, \x60customer_id\x60 int(?:\(11\))? NOT NULL, "
                rb"PRIMARY KEY \(\x60id\x60\), KEY \x60idx_customer\x60 \(\x60customer_id\x60\), "
                rb"CONSTRAINT \x60fk_probe_customer\x60 FOREIGN KEY \(\x60customer_id\x60\) "
                rb"REFERENCES \x60probe_customer\x60 \(\x60id\x60\) "
                rb"\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;")
    inserts_customer = rb" INSERT INTO \x60probe_customer\x60 VALUES \(1,'synthetic-a'\); INSERT INTO \x60probe_customer\x60 VALUES \(2,'synthetic-b'\); "
    inserts_line = rb" INSERT INTO \x60probe_line\x60 VALUES \(10,1\); INSERT INTO \x60probe_line\x60 VALUES \(20,2\);"
    need(re.fullmatch(ddl_customer + inserts_customer + ddl_line + inserts_line, normalized) is not None,
         "unreviewed compact probe backup format")


def mariadb_probe(backup):
    # Existing driver creates this unique private request backup directory.
    # On any uncertainty stop; keep the disposable resources and evidence.
    # No deletion, existing user changes, password rotation or production SQL.
    end = time.monotonic() + 65
    if DB_PHASE_DEADLINE is not None:
        need(DB_PHASE_DEADLINE - time.monotonic() >= 40, "insufficient MariaDB phase reserve")
        end = min(end, DB_PHASE_DEADLINE)
    def timeout():
        left = int(end - time.monotonic())
        need(left >= 2, "MariaDB proof time budget exhausted")
        return min(8, left)
    with open(backup + "/mariadb-proof.jsonl", "x", encoding="utf-8") as journal:
        def record(stage, **fields):
            journal.write(json.dumps(dict(stage=stage, **fields), sort_keys=True) + "\n")
            journal.flush()
            os.fsync(journal.fileno())
        def digest(obj):
            return db_inventory_digest(*obj)
        def snapshot():
            return db_inventory(timeout)
        expected_dbs, expected_users = snapshot()
        pairs = ((DB_SOURCE, DB_SOURCE_USER), (DB_RECOVERY, DB_RECOVERY_USER))
        need(all(s not in expected_dbs and u not in expected_users for s, u in pairs),
             "disposable database or user already exists; no reuse")
        before_counts = (len(expected_dbs), len(expected_users))
        need(db_reciprocal(expected_dbs, expected_users)
             and before_counts == DB_PROBE_BASELINE_COUNTS
             and digest([expected_dbs, expected_users]) == DB_PROBE_BASELINE_SHA256,
             "database baseline not approved")
        record("baseline", inventory_sha256=digest([expected_dbs, expected_users]),
               databases=before_counts[0], users=before_counts[1])
        def verify():
            need(snapshot() == (expected_dbs, expected_users),
                 "database inventory changed; retain and reconcile")
        connections = []
        try:
            for idx, (schema, user) in enumerate(pairs):
                verify()
                record("create_database_intent", schema=schema)
                verify()
                db_uapi("create_database", timeout(), name=schema)
                expected_dbs[schema] = []
                verify()
                record("database_created", schema=schema)
                # A fresh synthetic-only secret. The documented local cPanel
                # CLI needs a password argument; no password enters logs/Git.
                # Actual shared-host process visibility must be reviewed
                # before commissioning this test, not assumed from CI.
                password = secrets.token_hex(24) + "aA1!"
                cfg = backup + "/mariadb-probe-" + str(idx) + ".cnf"
                atomic_write(cfg, ("[client]\nuser=" + user + "\npassword=" + password +
                                   "\nhost=localhost\nprotocol=socket\n").encode(), 0o600)
                record("create_user_intent", user=user)
                verify()
                db_uapi("create_user", timeout(), name=user, password=password)
                expected_users[user] = []
                verify()
                record("grant_intent", schema=schema, user=user)
                verify()
                db_uapi("set_privileges_on_database", timeout(), database=schema, user=user,
                        privileges=",".join(DB_PRIVILEGES))
                expected_dbs[schema] = [user]
                expected_users[user] = [schema]
                verify()
                args = db_client_args(cfg, schema, user)
                def query(sql, args=args):
                    data = sql.encode("utf-8") if isinstance(sql, str) else sql
                    return db_process(args, data=data, timeout=timeout())
                db_restricted_identity(query, schema, user)
                db_schema_state(query, empty=True)
                record("restricted_identity_verified", schema=schema, user=user)
                connections.append((cfg, query))
            source_cfg, source = connections[0]
            _, recovery = connections[1]
            verify()
            db_restricted_identity(source, DB_SOURCE, DB_SOURCE_USER)
            db_schema_state(source, empty=True)
            source("CREATE TABLE probe_customer(id INT PRIMARY KEY,label VARCHAR(32) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;"
                   "CREATE TABLE probe_line(id INT PRIMARY KEY,customer_id INT NOT NULL,KEY idx_customer(customer_id),"
                   "CONSTRAINT fk_probe_customer FOREIGN KEY(customer_id) REFERENCES probe_customer(id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;"
                   "INSERT INTO probe_customer VALUES (1,'synthetic-a'),(2,'synthetic-b');"
                   "INSERT INTO probe_line VALUES (10,1),(20,2);")
            read = ("SELECT id,label FROM probe_customer ORDER BY id;"
                    "SELECT id,customer_id FROM probe_line ORDER BY id;")
            baseline = b"1\tsynthetic-a\n2\tsynthetic-b\n10\t1\n20\t2\n"
            need(source(read) == baseline, "synthetic source rows differ")
            db_schema_state(source)
            verify()
            db_restricted_identity(source, DB_SOURCE, DB_SOURCE_USER)
            dump_args = db_client_args(source_cfg, DB_SOURCE, DB_SOURCE_USER, DB_DUMP)
            dump = db_process(dump_args + ["--single-transaction", "--quick", "--compact",
                              "--skip-extended-insert", "--skip-set-charset", "--skip-tz-utc",
                              "--skip-add-drop-table", "--skip-triggers",
                              "--skip-lock-tables", "--skip-add-locks",
                              "--skip-disable-keys", DB_SOURCE], timeout=timeout())
            validate_probe_dump(dump)
            path = backup + "/mariadb-probe.sql"
            atomic_write(path, dump, 0o600)
            need(file_metadata(path)[0] == 0o600, "private probe backup required")
            with open(path, "rb") as stream:
                persisted = stream.read(65537)
            need(persisted == dump, "persisted backup differs")
            validate_probe_dump(persisted)
            record("backup_verified", sha256=hashlib.sha256(persisted).hexdigest(), bytes=len(persisted))
            # Only the exact verified persisted bytes enter a different empty
            # restricted schema. A compact backup carries no USE/source DDL.
            verify()
            db_restricted_identity(recovery, DB_RECOVERY, DB_RECOVERY_USER)
            db_schema_state(recovery, empty=True)
            recovery(persisted)
            db_schema_state(recovery)
            need(recovery(read) == baseline and source(read) == baseline,
                 "restored rows differ")
            record("restoration_verified", rows=4)
            # Rehearse a fixed additive database correction in recovery first.
            correction = ("ALTER TABLE probe_customer ADD COLUMN verified TINYINT NOT NULL DEFAULT 0;"
                          "UPDATE probe_customer SET verified=1 WHERE id=1;")
            checked = "SELECT id,label,verified FROM probe_customer ORDER BY id;"
            result = b"1\tsynthetic-a\t1\n2\tsynthetic-b\t0\n"
            verify()
            db_restricted_identity(recovery, DB_RECOVERY, DB_RECOVERY_USER)
            db_schema_state(recovery)
            recovery(correction)
            db_schema_state(recovery, corrected=True)
            need(recovery(checked) == result and recovery(read) == baseline
                 and source(read) == baseline, "isolated correction rehearsal failed")
            record("correction_rehearsal_verified")
            verify()
            db_restricted_identity(source, DB_SOURCE, DB_SOURCE_USER)
            db_schema_state(source)
            source(correction)
            db_schema_state(source, corrected=True)
            need(source(checked) == result and source(read) == baseline
                 and recovery(checked) == result, "database correction proof failed")
            verify()
            # Owner's Phase One also requires modifying an existing column
            # definition and proving representative types without losing data.
            definition = ("ALTER TABLE probe_customer MODIFY COLUMN label VARCHAR(64) NOT NULL,"
                          " ADD COLUMN amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,"
                          " ADD COLUMN checked_on DATE NULL;"
                          "UPDATE probe_customer SET amount=12.34,checked_on='2026-12-01' WHERE id=1;")
            typed = ("SELECT id,label,verified,amount,COALESCE(CAST(checked_on AS CHAR),'NULL')"
                     " FROM probe_customer ORDER BY id;")
            typed_result = b"1\tsynthetic-a\t1\t12.34\t2026-12-01\n2\tsynthetic-b\t0\t0.00\tNULL\n"
            metadata = ("SELECT COLUMN_NAME,DATA_TYPE,IS_NULLABLE,"
                        "COALESCE(CHARACTER_MAXIMUM_LENGTH,0),COALESCE(NUMERIC_PRECISION,0),"
                        "COALESCE(NUMERIC_SCALE,0) FROM information_schema.COLUMNS "
                        "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='probe_customer' "
                        "AND COLUMN_NAME IN ('label','amount','checked_on') ORDER BY COLUMN_NAME;")
            expected_metadata = b"amount\tdecimal\tNO\t0\t10\t2\nchecked_on\tdate\tYES\t0\t0\t0\nlabel\tvarchar\tNO\t64\t0\t0\n"
            for schema, user, query in ((DB_RECOVERY, DB_RECOVERY_USER, recovery),
                                        (DB_SOURCE, DB_SOURCE_USER, source)):
                verify()
                db_restricted_identity(query, schema, user)
                db_schema_state(query, corrected=True)
                record("column_definition_intent", schema=schema)
                query(definition)
                need(query(metadata) == expected_metadata and query(typed) == typed_result
                     and query(read) == baseline, "column definition or existing rows differ")
                need(query("SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS "
                           "WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_NAME='fk_probe_customer';")
                     == b"1\n", "foreign key lost")
                verify()
                record("column_definition_verified", schema=schema)
            need(source(typed) == recovery(typed) == typed_result, "typed correction parity failed")
            record("complete", databases=len(expected_dbs), users=len(expected_users),
                   inventory_sha256=digest([expected_dbs, expected_users]),
                   source_rows=4, restored_rows=4, retained=True)
            timeout()
            print("TK2M_KLOKA_NATIVE_DB_PROBE=PASS", flush=True)
        except Exception as exc:
            record("refused_or_partial", reason=type(exc).__name__, retain=True, retry=False)
            raise


