#!/usr/bin/env python3
"""Fixed TK2M recovery-only rehearsal. No database/user provisioning or live restore.

This independently installed, pinned helper handles the known table and view
MariaDB dump format. Unsupported dump features or privileges fail closed.
It imports into a separately commissioned empty schema, checks every table and
row count, optionally rehearses the reviewed 040 DDL and ledger, then cleans
only after fully verified success; failed or ambiguous SQL is quarantined.
No production connection is used.
"""
import argparse
import configparser
import fcntl
import tempfile
import time
import gzip
import hashlib
import json
import os
import re
import selectors
import signal
import stat
import subprocess
import sys
from pathlib import Path

OPS = Path("/home/talk/crm-live/ops")
BACKUPS = Path("/home/talk/crm-live/backups")
CLIENT = "/bin/mariadb"
SOURCE = "talk_crm_stage"
RECOVERY = "talk_crm_recovery_261209"
USER = "talk_rec261209"
SOURCE_DEFINER = "talk_crmstg"
VIEW_NAMES = {"crm_v_master_actionable_upgrades", "crm_v_master_clients",
              "crm_v_master_service_register", "crm_v_master_upgrade_holds",
              "crm_v_mobile_events_current", "v_inquiry_daily_summary",
              "v_today_inquiries", "v_yesterday_inquiries"}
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
# Within the existing driver's 900-second helper timeout, not a measured
# provider/native-deployment budget. Keep 10 seconds for local termination and
# private evidence; no timeout extension and no automatic retry on ambiguity.
HELPER_PHASE_SECONDS = 890
PHASE_DEADLINE = None
MAX_QUERY_OUTPUT = 2 * 1024 * 1024


class Refused(Exception):
    pass


def require(ok, label):
    if not ok:
        raise Refused(label)


def phase_timeout(seconds):
    if PHASE_DEADLINE is None:
        return seconds
    left = PHASE_DEADLINE - time.monotonic()
    require(left >= 1, "recovery phase deadline exhausted")
    return min(seconds, left)


def phase_check():
    phase_timeout(1)


def q(name):
    require(bool(NAME.fullmatch(name)), "unsafe table identifier")
    return chr(96) + name + chr(96)


def file_identity(p, mode=None):
    s = p.lstat()
    require(stat.S_ISREG(s.st_mode) and not p.is_symlink()
            and p.resolve() == p and s.st_uid == os.getuid() and s.st_nlink == 1, "private file identity")
    if mode is not None:
        require(stat.S_IMODE(s.st_mode) == mode, "private file mode")
    return s


def sha256(p):
    h = hashlib.sha256()
    with p.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            phase_check()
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


def bounded_client(input_file, timeout, capture, refusal):
    # Adapt the accepted Kloka bounded database runner to a private input
    # descriptor (the verified CRM dump can exceed the synthetic probe size).
    # Never log command arguments, client output on failure, or SQL.
    end = time.monotonic() + phase_timeout(timeout)
    proc = None
    data = bytearray()
    try:
        proc = subprocess.Popen(client(), stdin=input_file,
                                stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, env=BASE_ENV,
                                start_new_session=True)
        if capture:
            with selectors.DefaultSelector() as sel:
                sel.register(proc.stdout, selectors.EVENT_READ)
                while sel.get_map():
                    left = end - time.monotonic()
                    require(left > 0, "recovery database command deadline exceeded")
                    for key, _ in sel.select(left):
                        chunk = os.read(key.fd, 16384)
                        if not chunk:
                            sel.unregister(key.fileobj)
                        else:
                            data.extend(chunk)
                            require(len(data) < MAX_QUERY_OUTPUT, "recovery database output exceeded bound")
        left = end - time.monotonic()
        require(left > 0, "recovery database command deadline exceeded")
        require(proc.wait(timeout=left) == 0, refusal)
        phase_check()
        return bytes(data)
    except BaseException as exc:
        if proc is not None:
            # The command's private process group is scoped to this attempt.
            # Client termination is NOT proof that server SQL has stopped;
            # the existing active marker keeps ambiguous imports quarantined.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                raise Refused("recovery client reap unverified; quarantine") from None
        if isinstance(exc, subprocess.TimeoutExpired):
            raise Refused("recovery database command deadline exceeded") from None
        raise
    finally:
        if proc is not None and proc.stdout is not None:
            proc.stdout.close()


def query(sql, timeout=90):
    with tempfile.TemporaryFile(dir=str(OPS)) as input_file:
        input_file.write(sql.encode("utf-8"))
        input_file.seek(0)
        result = bounded_client(input_file, timeout, True, "recovery database query refused")
    return result.decode("utf-8", errors="strict").strip()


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
               "INDEX", "ALTER", "CREATE TEMPORARY TABLES", "LOCK TABLES", "CREATE VIEW", "SHOW VIEW"}
    required = {"SELECT", "INSERT", "CREATE", "DROP", "REFERENCES", "INDEX", "ALTER", "LOCK TABLES", "CREATE VIEW", "SHOW VIEW"}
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


def object_inventory():
    tables, views = set(), set()
    text = query("SELECT TABLE_NAME,TABLE_TYPE,COALESCE(ENGINE,'') FROM information_schema.TABLES "
                 "WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME;")
    for row in text.splitlines():
        if not row:
            continue
        name, kind, engine = row.split("\t")
        require(bool(NAME.fullmatch(name)), "unsupported recovery object name")
        if kind == "BASE TABLE":
            require(engine == "InnoDB", "unsupported recovery table engine")
            tables.add(name)
        else:
            require(kind == "VIEW" and not engine and name in VIEW_NAMES,
                    "unsupported recovery view")
            views.add(name)
    require(len(tables) + len(views) <= MAX_TABLES, "recovery object limit")
    objects = query("SELECT (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE())"
                    "+(SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE())"
                    "+(SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE());")
    require(objects == "0", "unexpected recovery executable objects")
    return tables, views


def inventory():
    return object_inventory()[0]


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


# Deliberately limited MariaDB table-only dump grammar. Unknown formats are
# a compatibility refusal, not permission to run arbitrary backup SQL.
IDENT = rb"\x60[A-Za-z0-9_]{1,64}\x60"
WORD = rb"[A-Za-z0-9_]+"
STRING = rb"'(?:[^'\\\r\n\x00]|\\[^\r\n\x00]|'')*'"
NUMBER = rb"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
LITERAL = rb"(?:NULL|" + NUMBER + rb"|0x[0-9a-fA-F]+|[bB]'[01]+'|(?:_binary\s+)?" + STRING + rb")"
VALUE = re.compile(LITERAL, re.I)
SPACE = re.compile(rb"\s*")
TYPE = (rb"(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit|"
        rb"char|varchar|binary|varbinary|tinytext|text|mediumtext|longtext|tinyblob|blob|mediumblob|"
        rb"longblob|date|datetime|timestamp|time|year|enum|set|json)"
        rb"(?:\((?:\d+(?:,\s*\d+)?|" + STRING + rb"(?:,\s*" + STRING + rb")*)\))?")
CURRENT = rb"current_timestamp(?:\(\d*\))?"
ATTRIBUTE = (rb"(?:unsigned|zerofill|NOT NULL|NULL|AUTO_INCREMENT|CHARACTER SET " + WORD
             + rb"|COLLATE " + WORD + rb"|DEFAULT (?:" + LITERAL + rb"|" + CURRENT
             + rb")|ON UPDATE " + CURRENT + rb"|COMMENT " + STRING
             + rb"|CHECK \(json_valid\(" + IDENT + rb"\)\)"
             + rb"|CHECK \(" + IDENT + rb" IS NULL OR json_valid\(" + IDENT + rb"\)\))")
COLUMN = re.compile(IDENT + rb"\s+" + TYPE + rb"(?:\s+" + ATTRIBUTE + rb")*", re.I)
KEY_COLUMN = IDENT + rb"(?:\(\d+\))?(?:\s+(?:ASC|DESC))?"
KEY_COLUMNS = rb"\(" + KEY_COLUMN + rb"(?:,\s*" + KEY_COLUMN + rb")*\)"
KEY = re.compile(rb"(?:PRIMARY KEY|(?:UNIQUE )?KEY " + IDENT + rb") " + KEY_COLUMNS
                 + rb"(?: USING BTREE)?", re.I)
FK = re.compile(rb"CONSTRAINT " + IDENT + rb" FOREIGN KEY " + KEY_COLUMNS
                + rb" REFERENCES " + IDENT + rb"\s*" + KEY_COLUMNS
                + rb"(?: ON (?:DELETE|UPDATE) (?:RESTRICT|CASCADE|SET NULL|NO ACTION)){0,2}", re.I)
OPTIONS = re.compile(rb"\) ENGINE=InnoDB(?: (?:AUTO_INCREMENT=\d+|DEFAULT CHARSET=" + WORD
                     + rb"|COLLATE=" + WORD + rb"|ROW_FORMAT=(?:DYNAMIC|COMPACT|REDUNDANT|COMPRESSED)"
                     + rb"|COMMENT=" + STRING + rb"))*;", re.I)


def tuples(data):
    i, count = 0, 0
    def whitespace(offset):
        return SPACE.match(data, offset).end()
    while True:
        if count % 1024 == 0:
            phase_check()
        i = whitespace(i)
        require(data[i:i+1] == b"(", "unsupported INSERT tuple structure")
        i += 1
        while True:
            i = whitespace(i)
            value = VALUE.match(data, i)
            require(value is not None, "unsupported INSERT literal")
            i = whitespace(value.end())
            if data[i:i+1] == b")":
                i += 1
                count += 1
                break
            require(data[i:i+1] == b",", "unsupported INSERT literal separator")
            i += 1
        i = whitespace(i)
        if i == len(data):
            return count
        require(data[i:i+1] == b",", "unsupported INSERT tuple separator")
        i += 1


def validate_ddl(ddl):
    lines = ddl.splitlines()
    require(len(lines) >= 3 and OPTIONS.fullmatch(lines[-1]) is not None,
            "unsupported table DDL options")
    for n, line in enumerate(lines[1:-1]):
        comma = n != len(lines[1:-1]) - 1
        require(line.endswith(b",") == comma, "unsupported table DDL separator")
        body = line[:-1] if comma else line
        require(any(pattern.fullmatch(body) for pattern in (COLUMN, KEY, FK)),
                "unsupported table DDL definition")


def allowed_session(line):
    # Only the known session-local mysqldump prologue/epilogue statements.
    # Do not accept arbitrary SET assignments or executable expressions.
    m = re.fullmatch(rb"/\*!(\d{5}) SET\s+([^;]+) \*/;", line, re.I)
    if not m:
        plain = re.fullmatch(rb"SET\s+([^;]+);", line, re.I)
        if plain is None:
            return False
        value = re.sub(rb"\s*=\s*", b"=", plain[1].strip()).upper()
        # MariaDB's temporary-view charset wrapper can be emitted without a
        # versioned comment. Admit only the three known session assignments.
        return value in {b"@SAVED_CS_CLIENT=@@CHARACTER_SET_CLIENT",
                         b"CHARACTER_SET_CLIENT=UTF8MB4",
                         b"CHARACTER_SET_CLIENT=@SAVED_CS_CLIENT"}
    version, value = m.groups()
    value = re.sub(rb"\s*=\s*", b"=", value.strip()).upper()
    value = re.sub(rb",\s*", b",", value)
    exact = {
        b"40101": {
            b"@OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT",
            b"@OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS",
            b"@OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION",
            b"NAMES UTF8MB4", b"NAMES UTF8",
            b"@OLD_SQL_MODE=@@SQL_MODE,SQL_MODE='NO_AUTO_VALUE_ON_ZERO'",
            b"SQL_MODE=@OLD_SQL_MODE",
            b"CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT",
            b"CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS",
            b"COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION",
            b"@SAVED_CS_CLIENT=@@CHARACTER_SET_CLIENT",
            b"CHARACTER_SET_CLIENT=UTF8MB4", b"CHARACTER_SET_CLIENT=UTF8",
            b"CHARACTER_SET_CLIENT=@SAVED_CS_CLIENT",
        },
        b"40103": {b"@OLD_TIME_ZONE=@@TIME_ZONE", b"TIME_ZONE='+00:00'",
                   b"TIME_ZONE=@OLD_TIME_ZONE"},
        b"40014": {b"@OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS,UNIQUE_CHECKS=0",
                   b"@OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS,FOREIGN_KEY_CHECKS=0",
                   b"UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS", b"FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS"},
        b"40111": {b"@OLD_SQL_NOTES=@@SQL_NOTES,SQL_NOTES=0", b"SQL_NOTES=@OLD_SQL_NOTES"},
        b"50001": {
            b"@SAVED_CS_CLIENT=@@CHARACTER_SET_CLIENT",
            b"@SAVED_CS_RESULTS=@@CHARACTER_SET_RESULTS",
            b"@SAVED_COL_CONNECTION=@@COLLATION_CONNECTION",
            b"CHARACTER_SET_CLIENT=UTF8MB4", b"CHARACTER_SET_RESULTS=UTF8MB4",
            b"COLLATION_CONNECTION=UTF8MB4_GENERAL_CI",
            b"CHARACTER_SET_CLIENT=@SAVED_CS_CLIENT",
            b"CHARACTER_SET_RESULTS=@SAVED_CS_RESULTS",
            b"COLLATION_CONNECTION=@SAVED_COL_CONNECTION",
        },
    }
    return value in exact.get(version, set())


# MariaDB emits multiline dummy views, then final canonical CREATE VIEW
# fragments. Preserve security type and logical SQL, map only the explicitly
# reviewed source definer to the restricted recovery account, and reject any
# executable object other than the known views. No arbitrary dump DROP runs.
VIEW_TOKEN = re.compile(rb"\x60[A-Za-z0-9_]{1,64}\x60|" + STRING +
                        rb"|[A-Za-z_][A-Za-z0-9_$]*|[0-9]+(?:\.[0-9]+)?|[^\s]")
DANGEROUS_VIEW_WORDS = {b"INTO", b"OUTFILE", b"DUMPFILE", b"LOAD_FILE", b"SLEEP",
                        b"BENCHMARK", b"GET_LOCK", b"RELEASE_LOCK", b"IS_FREE_LOCK",
                        b"IS_USED_LOCK", b"MASTER_POS_WAIT", b"FOUND_ROWS"}


def view_tokens(sql, normalize=False):
    require(0 < len(sql) <= 2 * 1024 * 1024, "view definition bound")
    tokens = [m for m in VIEW_TOKEN.finditer(sql)]
    require(tokens and tokens[0].group().upper() == b"SELECT", "view must be SELECT")
    result, pos, skip_until = [], 0, -1
    for i, token in enumerate(tokens):
        require(not sql[pos:token.start()].strip(), "unrecognised view token")
        pos = token.end()
        if i <= skip_until:
            continue
        value = token.group()
        plain = value.strip(b"\x60").upper()
        following = tokens[i + 1].group() if i + 1 < len(tokens) else b""
        require(value not in (b";", b"@", b"#", b"\\") and
                not (value == b"/" and following == b"*") and
                not (value == b"-" and following == b"-"),
                "unsafe view statement delimiter")
        if not value.startswith(b"'"):
            require(plain not in DANGEROUS_VIEW_WORDS, "unsafe view SELECT function")
        if following == b"." and not value.startswith(b"'"):
            require(plain not in (b"MYSQL", b"INFORMATION_SCHEMA", b"PERFORMANCE_SCHEMA", b"SYS"),
                    "cross-system view reference")
            if plain in (SOURCE.upper().encode(), RECOVERY.upper().encode()):
                require(normalize or plain == SOURCE.upper().encode(), "unexpected recovery qualifier in source")
                if normalize:
                    skip_until = i + 1
                    continue
                value = q(RECOVERY).encode()
        # Preserve original token spelling for literals and identifiers.
        result.append(value)
    require(not sql[pos:].strip(), "unrecognised view suffix")
    return result


def mapped_view_sql(sql):
    # Replace exact source identifier qualifiers only, never quoted literals.
    view_tokens(sql)
    tokens = list(VIEW_TOKEN.finditer(sql))
    edits = []
    for i, token in enumerate(tokens[:-1]):
        if token.group().strip(b"\x60").lower() == SOURCE.lower().encode() and \
                tokens[i+1].group() == b".":
            edits.append((token.start(), token.end()))
    for start, end in reversed(edits):
        sql = sql[:start] + q(RECOVERY).encode() + sql[end:]
    return sql


def verify_views(views):
    for name, definition in views.items():
        fields = query("SHOW CREATE VIEW " + q(name) + ";").split("\t")
        require(len(fields) == 4 and fields[0] == name and fields[2:] == ["utf8mb4", "utf8mb4_general_ci"],
                "restored view metadata missing")
        prefix = ("CREATE ALGORITHM=" + definition["algorithm"] + " DEFINER=" +
                  q(USER) + "@" + q("localhost") + " SQL SECURITY " +
                  definition["security"] + " VIEW " + q(name) + " AS ")
        require(fields[1].startswith(prefix), "restored view identity differs")
        actual = fields[1][len(prefix):].encode()
        require(view_tokens(actual, normalize=True) ==
                view_tokens(definition["select"], normalize=True), "restored view definition differs")
        # A successful SELECT also establishes effective restored access.
        require(query("SELECT COUNT(*) FROM " + q(name) + ";", timeout=180).isdecimal(),
                "restored view readback failed")


def inspect_dump(p, verified):
    tables, definitions, referenced = {}, {}, set()
    views, placeholders, view_referenced = {}, set(), set()
    temp_view = None
    view_algorithm, view_security = None, None
    ddl = None
    ddl_name = None
    insert_name = None
    insert_chunks = []
    insert_bytes = 0
    expanded = 0
    header, completed = False, False
    p.seek(0)
    with gzip.GzipFile(fileobj=p, mode="rb") as f:
        while True:
            phase_check()
            line = f.readline(MAX_LINE + 1)
            if not line:
                break
            expanded += len(line)
            require(len(line) <= MAX_LINE and expanded <= MAX_EXPANDED, "dump bound exceeded")
            line = line.strip()
            if not line:
                continue
            if temp_view is not None:
                temp_view += b" " + line
                require(len(temp_view) <= 2 * 1024 * 1024, "temporary view bound")
                if line.endswith(b"*/;"):
                    m = re.fullmatch(rb"/\*!50001 CREATE VIEW \x60([A-Za-z0-9_]{1,64})\x60 AS SELECT\s+"
                                     rb"((?:1|NULL)\s+AS\s+" + IDENT + rb"(?:,\s*(?:1|NULL)\s+AS\s+" + IDENT + rb")*)\s*\*/;",
                                     temp_view, re.I)
                    require(m is not None, "unsupported temporary view definition")
                    name = m[1].decode()
                    require(name in VIEW_NAMES and name not in placeholders and name not in tables,
                            "temporary view identity")
                    placeholders.add(name)
                    verified.write(b"CREATE VIEW " + q(name).encode() + b" AS SELECT " + m[2] + b";\n")
                    temp_view = None
                continue
            if ddl is not None:
                ddl += b"\n" + line
                require(len(ddl) <= 2 * 1024 * 1024, "table DDL limit")
                if line.endswith(b";"):
                    validate_ddl(ddl)
                    require(ddl_name not in tables, "duplicate table DDL")
                    tables[ddl_name] = 0
                    definitions[ddl_name] = ddl
                    verified.write(ddl + b"\n")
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
                    values = b"\n".join(insert_chunks)
                    tables[insert_name] += tuples(values[:-1])
                    verified.write(b"INSERT INTO " + q(insert_name).encode() + b" VALUES " + values + b"\n")
                    insert_name = None
                    insert_chunks = []
                    insert_bytes = 0
                continue
            if line == b"--" or line.startswith(b"-- "):
                if re.match(br"-- Host:.*Database:", line):
                    require(not header and re.search(br"Database:\s*" + SOURCE.encode() + br"\s*\Z", line),
                            "backup source schema header")
                    header = True
                if line.startswith(b"-- Dump completed"):
                    completed = True
                continue
            require(not completed, "data after dump completion")
            if re.fullmatch(br"/\*M!999999\\- enable the sandbox mode \*/", line):
                verified.write(line + b"\n")
                continue
            m = re.fullmatch(rb"/\*!50001 DROP VIEW IF EXISTS \x60([A-Za-z0-9_]{1,64})\x60\s*\*/;", line, re.I)
            if m:
                view_referenced.add(m[1].decode())
                continue
            if re.match(rb"/\*!50001 CREATE VIEW ", line, re.I):
                require(not line.endswith(b"*/;") and view_algorithm is None and view_security is None,
                        "unexpected temporary view format")
                temp_view = line
                continue
            m = re.fullmatch(rb"/\*!50001 CREATE ALGORITHM=(UNDEFINED|MERGE|TEMPTABLE)\s*\*/", line, re.I)
            if m:
                require(view_algorithm is None and view_security is None, "nested view definition")
                view_algorithm = m[1].decode().upper()
                continue
            m = re.fullmatch(rb"/\*!50013 DEFINER=\x60([A-Za-z0-9_]{1,64})\x60@\x60localhost\x60 SQL SECURITY (DEFINER|INVOKER)\s*\*/", line, re.I)
            if m:
                require(view_algorithm is not None and view_security is None and m[1].decode() == SOURCE_DEFINER,
                        "unreviewed source view definer")
                view_security = m[2].decode().upper()
                continue
            m = re.fullmatch(rb"/\*!50001 VIEW \x60([A-Za-z0-9_]{1,64})\x60 AS (.+)\s*\*/;", line, re.I)
            if m:
                name = m[1].decode()
                require(view_algorithm is not None and view_security is not None and
                        name in placeholders and name not in views, "final view identity")
                body = m[2].rstrip()
                mapped = mapped_view_sql(body)
                views[name] = {"algorithm": view_algorithm, "security": view_security, "select": body}
                verified.write(("CREATE OR REPLACE ALGORITHM=" + view_algorithm + " DEFINER=" +
                                q(USER) + "@" + q("localhost") + " SQL SECURITY " +
                                view_security + " VIEW " + q(name) + " AS ").encode() + mapped + b";\n")
                view_algorithm, view_security = None, None
                continue
            if allowed_session(line):
                verified.write(line + b"\n")
                continue
            m = re.fullmatch(br"/\*!\d{5}\s+ALTER TABLE \x60([A-Za-z0-9_]{1,64})\x60 (?:DISABLE|ENABLE) KEYS \*/;", line, re.I)
            if m:
                referenced.add(m[1].decode())
                # InnoDB does not need DISABLE/ENABLE KEYS in the recovery copy.
                continue
            m = re.fullmatch(br"(?:DROP TABLE IF EXISTS \x60([A-Za-z0-9_]{1,64})\x60|LOCK TABLES \x60([A-Za-z0-9_]{1,64})\x60 WRITE);", line, re.I)
            if m:
                referenced.add((m[1] or m[2]).decode())
                # Empty target required. Never execute DROP/LOCK from a dump.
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
                    verified.write(b"INSERT INTO " + q(name).encode() + b" VALUES " + values + b"\n")
                else:
                    insert_name = name
                    insert_chunks = [values] if values is not None else []
                    insert_bytes = len(values or b"")
                continue
            raise Refused("unsupported table-only dump format")
    require(ddl is None and insert_name is None and temp_view is None and view_algorithm is None
            and view_security is None and header and completed and REQUIRED <= set(tables)
            and referenced <= set(tables) | set(views) and view_referenced == set(views)
            and placeholders == set(views) and not set(tables).intersection(views), "dump table/view inventory incomplete")
    verified.flush()
    require(verified.tell() <= MAX_EXPANDED, "verified SQL stream exceeded bound")
    verified.seek(0)
    return tables, definitions, views


def snapshot_backup(p, before, args, snapshot):
    # Private anonymous descriptor, never a named copy accessible via a
    # replacement pathname. The verified compressed bytes are the input to
    # BOTH inspection and execution. No customer rows enter a receipt.
    fd = os.open(str(p), os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as source:
        opened = os.fstat(source.fileno())
        require((opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns, opened.st_nlink)
                == (before.st_dev, before.st_ino, args.size, before.st_mtime_ns, 1),
                "backup identity changed before snapshot")
        h = hashlib.sha256()
        count = 0
        while True:
            phase_check()
            chunk = source.read(1024 * 1024)
            if not chunk:
                break
            count += len(chunk)
            require(count <= args.size, "backup snapshot exceeded approved size")
            h.update(chunk)
            snapshot.write(chunk)
        after = os.fstat(source.fileno())
        require(count == args.size and h.hexdigest() == args.backup_sha256
                and after.st_mtime_ns == opened.st_mtime_ns and after.st_size == count,
                "exact backup digest")
    snapshot.flush()
    snapshot.seek(0)


def import_dump(verified):
    # Execute only the exact validated statements in the private anonymous
    # descriptor, never the original unfiltered backup stream. No dump DROP.
    verified.seek(0)
    bounded_client(verified, 600, False, "isolated dump import failed")


def verify_definitions(definitions):
    for name, expected in definitions.items():
        raw = query("SHOW CREATE TABLE " + q(name) + ";")
        fields = raw.split("\t", 1)
        require(len(fields) == 2 and fields[0] == name, "restored table definition missing")
        actual = b"\n".join(line.strip() for line in fields[1].encode("utf-8").splitlines()) + b";"
        expected = expected.replace(b"CREATE TABLE IF NOT EXISTS ", b"CREATE TABLE ", 1)
        require(actual == expected, "restored table definition differs from backup")


def content_checksums(names):
    if not names:
        return {}
    result = {}
    rows = query("CHECKSUM TABLE " + ",".join(q(n) for n in sorted(names)) + " EXTENDED;", timeout=180)
    for row in rows.splitlines():
        name, checksum = row.split("\t")
        require(name.startswith(RECOVERY + ".") and name[len(RECOVERY)+1:] in names
                and checksum.isdecimal(), "recovery content checksum unavailable")
        result[name[len(RECOVERY)+1:]] = checksum
    require(set(result) == set(names), "recovery content checksum incomplete")
    return result


def recovery_lock():
    # All helper entrypoints share this private account-local lock. A
    # retained incident marker prevents later runs even after process exit.
    p = OPS / "recovery-rehearsal.lock"
    fd = os.open(str(p), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        st = os.fstat(fd)
        require(stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid()
                and st.st_nlink == 1 and stat.S_IMODE(st.st_mode) == 0o600,
                "recovery lock identity")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused("recovery rehearsal already running")
        require(not os.path.lexists(str(OPS / "recovery-rehearsal.active")),
                "unresolved recovery attempt; quarantine and reconcile")
        return fd
    except Exception:
        os.close(fd)
        raise


def sync_ops():
    fd = os.open(str(OPS), os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def record_phase(journal, stage, args):
    value = {"stage": stage, "request": args.request, "release": args.release,
             "backupSha256": args.backup_sha256, "size": args.size,
             "time": int(time.time())}
    journal.write(json.dumps(value, sort_keys=True) + "\n")
    journal.flush()
    os.fsync(journal.fileno())


def other_sessions():
    # MariaDB exposes this account's own sessions without PROCESS privilege.
    # External account administrators must separately guarantee sole target
    # ownership; this is not a global server-wide exclusivity assertion.
    count = query("SELECT COUNT(*) FROM information_schema.PROCESSLIST "
                  "WHERE USER=SUBSTRING_INDEX(CURRENT_USER(),'@',1) AND ID<>CONNECTION_ID();")
    require(count == "0", "other recovery connection active; quarantine")


def migration_plan(args):
    if args.migration_file is None and args.migration_sha is None:
        return None
    require(args.migration_file is not None and args.migration_sha == H040, "no reviewed rehearsal for this migration")
    p = Path(args.migration_file)
    expected = OPS / "release-journals-v2" / args.request / "candidate" / "migrations" / M040
    require(p == expected and p.resolve() == p, "migration staging identity")
    file_identity(p)
    with p.open("rb") as f:
        data = f.read(1024 * 1024 + 1)
    require(len(data) <= 1024 * 1024 and hashlib.sha256(data).hexdigest() == H040,
            "migration rehearsal digest mismatch")
    return data


def verify_040_shape():
    # Canonical MariaDB CREATE output for the pinned 040 migration. Do not
    # accept a matching ledger with altered types, defaults, nullability,
    # checks, index definitions, character sets or table constraints.
    # The only ignored property is the current auto-increment counter.
    # An unknown server representation is a compatibility refusal.
    expected = {
        "account_intelligence_identity_decisions": (
            "`decision_key` char(64) NOT NULL",
            "`source_account` varchar(40) NOT NULL",
            "`crm_account_id` bigint(20) unsigned NOT NULL",
            "`source_document_id` bigint(20) unsigned NOT NULL",
            "`decision` enum('accepted','rejected') NOT NULL",
            "`current_identity_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`current_identity_json`))",
            "`supplier_identity_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`supplier_identity_json`))",
            "`result_identity_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`result_identity_json`))",
            "`reason` varchar(400) NOT NULL",
            "`decided_by` bigint(20) unsigned NOT NULL",
            "`decided_at` datetime NOT NULL DEFAULT current_timestamp()",
            "PRIMARY KEY (`decision_key`)",
            "KEY `idx_ai_identity_decision_account` (`crm_account_id`,`decided_at`)",
            "KEY `idx_ai_identity_decision_source` (`source_account`,`decided_at`)",
        ),
        "account_intelligence_identity_history": (
            "`id` bigint(20) unsigned NOT NULL AUTO_INCREMENT",
            "`account_id` bigint(20) unsigned NOT NULL",
            "`entity_type` enum('customer_accounts','clients','fixed_accounts') NOT NULL",
            "`entity_id` bigint(20) unsigned NOT NULL",
            "`source_reference` varchar(120) NOT NULL",
            "`verified_by` bigint(20) unsigned NOT NULL",
            "`before_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`before_json`))",
            "`after_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`after_json`))",
            "`old_phone` varchar(20) DEFAULT NULL",
            "`new_phone` varchar(20) DEFAULT NULL",
            "`verified_at` datetime NOT NULL DEFAULT current_timestamp()",
            "PRIMARY KEY (`id`)",
            "KEY `idx_ai_history_entity` (`entity_type`,`entity_id`,`id`)",
            "KEY `idx_ai_history_account` (`account_id`,`id`)",
            "KEY `idx_ai_history_source` (`source_reference`,`id`)",
            "KEY `idx_ai_history_old_phone` (`old_phone`,`entity_type`)",
        ),
        "account_intelligence_identity_import_proposals": (
            "`proposal_key` char(64) NOT NULL",
            "`account_id` bigint(20) unsigned NOT NULL",
            "`client_id` bigint(20) unsigned DEFAULT NULL",
            "`original_source_row_id` bigint(20) unsigned NOT NULL",
            "`latest_source_row_id` bigint(20) unsigned NOT NULL",
            "`source_signature` char(64) NOT NULL",
            "`current_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`current_json`))",
            "`proposed_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL CHECK (json_valid(`proposed_json`))",
            "`decision` enum('pending','accepted','rejected') NOT NULL DEFAULT 'pending'",
            "`reason` varchar(400) DEFAULT NULL",
            "`decided_by` bigint(20) unsigned DEFAULT NULL",
            "`decided_at` datetime DEFAULT NULL",
            "`result_json` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (json_valid(`result_json`))",
            "`first_seen` datetime NOT NULL DEFAULT current_timestamp()",
            "`last_seen` datetime NOT NULL DEFAULT current_timestamp()",
            "PRIMARY KEY (`proposal_key`)",
            "KEY `idx_ai_import_review_queue` (`decision`,`last_seen`)",
            "KEY `idx_ai_import_review_account` (`account_id`,`decision`)",
        ),
        "account_intelligence_communication_reviews": (
            "`source_account` varchar(40) NOT NULL",
            "`billing_month` char(7) NOT NULL",
            "`identity_revision` char(64) NOT NULL",
            "`approved_by` bigint(20) unsigned NOT NULL",
            "`reason` varchar(400) NOT NULL",
            "`approved_at` datetime NOT NULL DEFAULT current_timestamp()",
            "`draft_saved_at` datetime DEFAULT NULL",
            "PRIMARY KEY (`source_account`,`billing_month`,`identity_revision`)",
        ),
    }
    require(set(expected) == ADDED, "040 definition contract incomplete")
    for table, lines in expected.items():
        fields = query("SHOW CREATE TABLE " + q(table) + ";").split("\t", 1)
        require(len(fields) == 2 and fields[0] == table, "040 table definition missing")
        actual = "\n".join(line.strip() for line in fields[1].splitlines())
        if table == "account_intelligence_identity_history":
            actual = re.sub(r"(?<=\) ENGINE=InnoDB) AUTO_INCREMENT=[1-9][0-9]*(?= DEFAULT CHARSET=)",
                            "", actual)
        canonical = "CREATE TABLE " + q(table) + " (\n" + ",\n".join(lines) + (
            "\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci")
        require(actual == canonical, "040 exact table definition differs")


def rehearse040(data, baseline):
    require(PRIOR <= set(baseline), "039 prerequisite tables absent from restored backup")
    require(query("SELECT checksum FROM schema_migrations WHERE migration_name='" + M039 + "';") == H039,
            "restored 039 ledger mismatch")
    previous = query("SELECT checksum FROM schema_migrations WHERE migration_name='" + M040 + "';")
    if previous:
        require(previous == H040 and ADDED <= set(baseline), "restored 040 ledger or schema mismatch")
        verify_040_shape()
        return {"file": M040, "sha256": H040, "status": "already_applied"}
    require(not ADDED.intersection(baseline), "partial unrecorded migration in restored backup")
    old_checksums = content_checksums(set(baseline) - {"schema_migrations"})
    # This exact previously reviewed additive SQL is pinned by digest; no
    # generic SQL runner and no live DB identity are used.
    require(hashlib.sha256(data).hexdigest() == H040, "migration rehearsal digest mismatch")
    query(data.decode("utf-8", errors="strict"), timeout=180)
    require(inventory() == set(baseline) | ADDED, "rehearsed migration table inventory")
    verify_040_shape()
    require(content_checksums(set(baseline) - {"schema_migrations"}) == old_checksums,
            "rehearsed migration changed existing table content")
    counts = count_rows(set(baseline) | ADDED)
    require(all(counts[n] == baseline[n] for n in baseline)
            and all(counts[n] == 0 for n in ADDED), "rehearsed migration data preservation")
    query("INSERT INTO schema_migrations (migration_name,checksum,application_version) VALUES ('"
          + M040 + "','" + H040 + "','isolated-rehearsal');")
    require(query("SELECT checksum FROM schema_migrations WHERE migration_name='" + M040 + "';") == H040,
            "rehearsed migration ledger readback")
    require(count_rows({"schema_migrations"})["schema_migrations"] == baseline["schema_migrations"] + 1,
            "migration ledger count differs")
    return {"file": M040, "sha256": H040, "status": "applied"}


def main():
    global PHASE_DEADLINE
    PHASE_DEADLINE = time.monotonic() + HELPER_PHASE_SECONDS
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
    os.umask(0o077)
    verify_config()
    lock = recovery_lock()
    try:
        require(BACKUPS.resolve() == BACKUPS, "backup root identity")
        require(not os.path.lexists(str(OPS / ("recovery-rehearsal-" + a.request + ".jsonl"))),
                "recovery request already completed; no replay")
        p = BACKUPS / a.backup
        before = file_identity(p, 0o600)
        require(before.st_size == a.size, "exact backup digest")
        mig = migration_plan(a)
        with tempfile.TemporaryFile(dir=str(OPS)) as snapshot, tempfile.TemporaryFile(dir=str(OPS)) as verified:
            snapshot_backup(p, before, a, snapshot)
            expected, definitions, views = inspect_dump(snapshot, verified)
            isolation()
            other_sessions()
            require(object_inventory() == (set(), set()), "recovery schema not empty; no cleanup or overwrite authorized")
            # Durable mutation boundary. Failed, timed out or interrupted SQL
            # is NOT proof of ownership or completion. Keep the marker and
            # all remaining objects, never automatically DROP after failure.
            phase_check()
            marker = OPS / "recovery-rehearsal.active"
            with marker.open("x", encoding="utf-8") as journal:
                sync_ops()
                record_phase(journal, "import_intent", a)
                isolation()
                other_sessions()
                require(object_inventory() == (set(), set()), "recovery schema changed before import")
                import_dump(verified)
                require(object_inventory() == (set(expected), set(views)), "restored schema inventory mismatch")
                require(count_rows(set(expected)) == expected, "restored row counts differ from backup")
                verify_definitions(definitions)
                verify_views(views)
                record_phase(journal, "import_verified", a)
                migration = None
                if mig is not None:
                    record_phase(journal, "migration_intent", a)
                    migration = rehearse040(mig, expected)
                after = file_identity(p, 0o600)
                require(after.st_ino == before.st_ino and after.st_dev == before.st_dev
                        and after.st_mtime_ns == before.st_mtime_ns and after.st_size == a.size
                        and sha256(p) == a.backup_sha256, "backup identity changed during rehearsal")
                isolation()
                other_sessions()
                objects, restored_views = object_inventory()
                wanted = set(expected) | (ADDED if mig is not None else set())
                require(objects == wanted and restored_views == set(views), "unexpected recovery objects; quarantine")
                phase_check()
                record_phase(journal, "cleanup_intent", a)
                # Only after completely acknowledged import/rehearsal and
                # exact inventory, under the same exclusive lock.
                isolation()
                other_sessions()
                require(object_inventory() == (wanted, set(views)), "recovery changed at cleanup boundary")
                if views:
                    query("DROP VIEW " + ",".join(q(n) for n in sorted(views)) + ";", timeout=180)
                query("SET FOREIGN_KEY_CHECKS=0; DROP TABLE " + ",".join(q(n) for n in sorted(objects))
                      + "; SET FOREIGN_KEY_CHECKS=1;", timeout=180)
                require(object_inventory() == (set(), set()), "recovery cleanup incomplete")
                other_sessions()
                record_phase(journal, "cleanup_verified", a)
            # Preserve the immutable completed attempt evidence. A repeated
            # exact request is already guarded by the driver journal; the
            # helper's unique receipt also refuses exact standalone replay.
            phase_check()
            receipt = OPS / ("recovery-rehearsal-" + a.request + ".jsonl")
            os.link(str(marker), str(receipt))
            marker.unlink()
            sync_ops()
    finally:
        os.close(lock)
    print("TK2M_RECOVERY_REHEARSAL_PASS " + json.dumps({
        "request": a.request, "release": a.release, "backup": a.backup,
        "sha256": a.backup_sha256, "size": a.size, "source": SOURCE, "recovery": RECOVERY,
        "tableCount": len(expected), "viewCount": len(views), "viewsVerified": True,
        "rowCountsVerified": True, "cleaned": True,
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
