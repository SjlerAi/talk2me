"""TK2M reusable migration-plan admission (source-only, not a deployment entrypoint).

Lexical SQL parser and additive dialect adapted from proven Kloka Devtest
commit 8e3636f826449ba32cf132fc4106f4afdb72e748,
ops/mariadb_migration_plan.py, blob 11dbb59bc9feb34f3316d981a83caa9d2eeefd6b.
Retain TK2M's existing schema_migrations ledger and reviewed 039/040 baseline.
This module never opens a database connection, reads credentials, changes grants,
or installs a production entrypoint. The execution core accepts reviewed adapter
callbacks only. Reviewed SQL, exact plan approval, scoped DB identity,
independent recovery verification, and the installed paired driver remain
mandatory. Lexical screening is not a substitute for those safeguards.
"""
import hashlib
import json
import re
from collections import namedtuple

ID = re.compile(r"[0-9]{3,8}_[a-z][a-z0-9_]{0,63}\Z")
SHA256 = re.compile(r"[0-9a-f]{64}\Z")
IDENT = re.compile(r"[a-zA-Z_][a-zA-Z0-9_]{0,63}\Z")
LEDGER = "schema_migrations"
MAX_SQL = 128 * 1024


def need(ok, message):
    if not ok:
        raise RuntimeError(message)


def digest(data):
    need(type(data) is bytes, "migration evidence must be bytes")
    return hashlib.sha256(data).hexdigest()


def unique(pairs):
    obj = {}
    for key, value in pairs:
        need(key not in obj, "duplicate plan field")
        obj[key] = value
    return obj


def statements(text):
    """Split the deliberately bounded SQL dialect, preserving quoted values."""
    need(type(text) is str and len(text.encode("utf-8")) <= MAX_SQL, "SQL size")
    need(not any(ord(c) < 32 and c not in "\t\r\n" for c in text)
         and "\\" not in text, "ambiguous SQL escape or control character")
    out, part, quote, i = [], [], None, 0
    while i < len(text):
        c = text[i]
        if quote:
            part.append(c)
            if c == quote:
                if i + 1 < len(text) and text[i + 1] == quote:
                    part.append(c)
                    i += 1
                else:
                    quote = None
        elif c in ("'", '"', chr(96)):
            quote = c
            part.append(c)
        elif text.startswith("/*", i) or c == "#":
            raise RuntimeError("block or hash SQL comments not supported")
        elif text.startswith("--", i) and (i + 2 == len(text) or text[i+2].isspace()):
            end = text.find("\n", i)
            part.append(" ")
            i = len(text) if end < 0 else end
            continue
        elif c == ";":
            value = "".join(part).strip()
            if value:
                out.append(value)
            part = []
        else:
            part.append(c)
        i += 1
    need(quote is None and not "".join(part).strip(), "SQL must use complete semicolon-terminated statements")
    need(0 < len(out) <= 64, "SQL statement count")
    return out


TOKEN = re.compile(r"""'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|[A-Za-z_][A-Za-z0-9_$]*|[^\s]""")


def words(sql):
    result = []
    for token in TOKEN.findall(sql):
        if token.startswith(("'", '"')):
            result.append("<literal>")
        elif token.startswith(chr(96)):
            name = token[1:-1].replace(chr(96)*2, chr(96))
            need(IDENT.fullmatch(name), "unsupported quoted identifier")
            result.append(name.upper())
        else:
            result.append(token.upper())
    return result


FORBIDDEN = {"DROP", "TRUNCATE", "GRANT", "REVOKE", "RENAME", "CHANGE", "MODIFY",
             "DEFINER", "OUTFILE", "DUMPFILE", "LOAD_FILE", "SLEEP", "BENCHMARK",
             "GET_LOCK", "RELEASE_LOCK", "IS_FREE_LOCK", "LOCK", "UNLOCK",
             "KILL", "PROCEDURE", "FUNCTION", "TRIGGER", "EVENT", "HANDLER",
             "PREPARE", "EXECUTE", "DEALLOCATE", "SHUTDOWN", "FLUSH"}


def validate_statement(sql, readonly=False):
    w = words(sql)
    need(w and not FORBIDDEN.intersection(w), "unsupported or unsafe SQL operation")
    need(not any(w[i:i+2] in (["DATA", "DIRECTORY"], ["INDEX", "DIRECTORY"])
                 for i in range(len(w)-1)), "external table directory refused")
    if readonly:
        need(w[0] == "SELECT" and not {"INTO", "UPDATE", "INSERT", "DELETE",
             "REPLACE", "CREATE", "ALTER", "FOR", "CALL", "SET"}.intersection(w),
             "migration assertion must be read-only SELECT")
        return
    need(LEDGER.upper() not in w, "migration cannot write deployment ledger")
    create_table = w[:2] == ["CREATE", "TABLE"]
    create_index = w[:2] == ["CREATE", "INDEX"] or w[:3] == ["CREATE", "UNIQUE", "INDEX"]
    # Every ALTER must be additive. Reject other ALTER operations anywhere.
    alter_add = len(w) >= 5 and w[:2] == ["ALTER", "TABLE"] and w[3] == "ADD"
    invoker_view = (w[:5] == ["CREATE", "SQL", "SECURITY", "INVOKER", "VIEW"]
                    or w[:7] == ["CREATE", "OR", "REPLACE", "SQL", "SECURITY", "INVOKER", "VIEW"])
    insert = w[:2] == ["INSERT", "INTO"]
    update = len(w) > 3 and w[0] == "UPDATE" and "SET" in w and "WHERE" in w
    need(create_table or create_index or alter_add or invoker_view or insert or update,
         "SQL outside reviewed additive/explicit data-change dialect")
    if alter_add:
        need(not {"ALTER", "DROP", "CHANGE", "MODIFY", "RENAME", "DISABLE", "ENABLE",
                  "DISCARD", "IMPORT", "CONVERT", "ALGORITHM", "PARTITION"}.intersection(w[2:]),
             "nonadditive ALTER")
        # Commas at depth zero may introduce an additional ALTER clause.
        # Require each such clause to start with ADD; commas inside keys,
        # types and expressions are permitted.
        depth = 0
        for i, token in enumerate(w[4:], 4):
            if token == "(":
                depth += 1
            elif token == ")":
                depth -= 1
            elif token == "," and depth == 0:
                need(i + 1 < len(w) and w[i+1] == "ADD", "nonadditive ALTER clause")
            need(depth >= 0, "unbalanced ALTER expression")
        need(depth == 0, "unbalanced ALTER expression")
    # The reviewed release SHA is the trust boundary for SQL content;
    # database-level restricted permissions are independently mandatory.



# Explicit historical anchors, not a separate ledger. Historical SQL is
# immutable. Subsequent approved migrations append descriptors, not code.
BASELINE = (
    ("039_account_intelligence.sql", "bdc61b1de332999927e60f34d9f3da8b538be0e947f0a088567c7e6b1e35e779"),
    ("040_account_intelligence_identity_decisions.sql", "5e09f62e8026f03301bb6efcfe4a5cf54152ea9a8798457699a6177520d860f6"),
)
PLAN_PATH = "migrations/plan.json"
MIGRATION_PATH = re.compile(r"migrations/[0-9]{3,8}_[a-z][a-z0-9_]{0,63}\.sql\Z")
LOWER_IDENT = re.compile(r"[a-z_][a-z0-9_]{0,63}\Z")
TRIGGER_HEADER = re.compile(
    r"CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?"
    r"([a-z_][a-z0-9_]*)\s+AFTER\s+UPDATE\s+ON\s+([a-z_][a-z0-9_]*)\s+"
    r"FOR\s+EACH\s+ROW\s+(UPDATE\s+([a-z_][a-z0-9_]*)\s+SET\s+.+)",
    re.I | re.S,
)
Migration = namedtuple("Migration", "id file sha256 plan_sha256 sql before after preserve triggers")
Assertion = namedtuple("Assertion", "sql sha256")
Trigger = namedtuple("Trigger", "name table target timing event sha256")


def checked_select(sql):
    need(type(sql) is str and len(sql.encode()) <= 8192, "assertion size")
    parsed = statements(sql)
    need(len(parsed) == 1, "assertion must have one statement")
    validate_statement(parsed[0], readonly=True)
    return parsed[0] + ";"


def checked_bytes(read_file, path, expected):
    need(type(expected) is str and SHA256.fullmatch(expected), "invalid SQL digest")
    raw = read_file(path)
    need(type(raw) is bytes and 0 < len(raw) <= MAX_SQL and digest(raw) == expected,
         "SQL bytes differ from reviewed digest")
    return raw


def checked_triggers(items):
    need(type(items) is list and len(items) <= 16, "trigger contract limit")
    result = {}
    for item in items:
        need(type(item) is dict and set(item) == {"name", "table", "target", "timing", "event", "sha256"},
             "invalid trigger contract fields")
        need(all(type(item[k]) is str and LOWER_IDENT.fullmatch(item[k]) for k in ("name", "table", "target")),
             "unsupported trigger identifier")
        need(item["timing"] == "AFTER" and item["event"] == "UPDATE",
             "only explicitly reviewed single-statement AFTER UPDATE triggers supported")
        need(type(item["sha256"]) is str and SHA256.fullmatch(item["sha256"]),
             "trigger statement digest")
        name = item["name"]
        need(name not in result, "duplicate trigger contract")
        need(item["table"] != item["target"] and LEDGER not in (item["table"], item["target"]),
             "trigger must not target subject or ledger")
        result[name] = Trigger(name, item["table"], item["target"], item["timing"], item["event"], item["sha256"])
    return result


def validate_sql(parsed, approved):
    seen = set()
    for sql in parsed:
        if words(sql)[:2] != ["CREATE", "TRIGGER"]:
            validate_statement(sql)
            continue
        match = TRIGGER_HEADER.fullmatch(sql)
        need(match is not None, "unsupported trigger shape; separate review required")
        name, table, body, target = match.groups()
        contract = approved.get(name)
        need(contract is not None and name not in seen and table == contract.table
             and target == contract.target and digest(sql.encode("utf-8")) == contract.sha256,
             "trigger differs from exact reviewed contract")
        # The single UPDATE body remains subject to the same additive/explicit
        # data-change screening used by Kloka. No arbitrary trigger programs,
        # DEFINER clauses, delimiter directives, routines, or compound bodies.
        validate_statement(body)
        need(words(body).count("UPDATE") == 1, "multiple trigger UPDATE operations")
        seen.add(name)
    need(seen == set(approved), "declared trigger absent from reviewed SQL")


def load_plan(raw, read_file):
    need(type(raw) is bytes and 0 < len(raw) <= 65536, "migration plan size")
    obj = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
    need(type(obj) is dict and set(obj) == {"version", "engine", "baseline", "migrations"}
         and type(obj["version"]) is int and obj["version"] == 1
         and obj["engine"] == "MariaDB", "migration plan format")
    required = [{"file": name, "sha256": sha} for name, sha in BASELINE]
    need(obj["baseline"] == required, "historical baseline differs")
    for name, sha in BASELINE:
        checked_bytes(read_file, "migrations/" + name, sha)
    entries = obj["migrations"]
    need(type(entries) is list and 0 < len(entries) <= 64, "migration plan count")
    result, previous = [], 40
    for item in entries:
        need(type(item) is dict and set(item) == {"id", "file", "sha256", "before", "after", "preserve", "triggers"},
             "migration descriptor fields")
        name = item["id"]
        need(type(name) is str and ID.fullmatch(name), "migration ID")
        number = int(name.split("_", 1)[0])
        need(number > previous and item["file"] == "migrations/" + name + ".sql",
             "migration order or exact path")
        data = checked_bytes(read_file, item["file"], item["sha256"])
        parsed = statements(data.decode("utf-8"))
        triggers = checked_triggers(item["triggers"])
        validate_sql(parsed, triggers)

        def assertions(items):
            need(type(items) is list and 0 < len(items) <= 16, "migration assertions required")
            out = []
            for check in items:
                need(type(check) is dict and set(check) == {"sql", "sha256"}
                     and type(check["sha256"]) is str and SHA256.fullmatch(check["sha256"]),
                     "assertion fields")
                out.append(Assertion(checked_select(check["sql"]), check["sha256"]))
            return tuple(out)

        preserve = item["preserve"]
        need(type(preserve) is list and 0 < len(preserve) <= 16, "preservation queries required")
        result.append(Migration(name, item["file"], item["sha256"],
                                digest(json.dumps(item, sort_keys=True, separators=(",", ":")).encode()),
                                tuple(sql + ";" for sql in parsed),
                                assertions(item["before"]), assertions(item["after"]),
                                tuple(checked_select(sql) for sql in preserve),
                                tuple(triggers[k] for k in sorted(triggers))))
        previous = number
    return tuple(result)


def admit_release(prior_raw, candidate_raw, prior_reader, candidate_reader, changes, approved_plan_sha256):
    """Pure exact-release admission for the existing one-new-SQL driver contract.

    changes is the migration-directory subset of the verified Git diff:
    (status, path) pairs. No DB operation occurs here.
    """
    need(type(approved_plan_sha256) is str and SHA256.fullmatch(approved_plan_sha256)
         and digest(candidate_raw) == approved_plan_sha256, "plan differs from exact approval")
    new = load_plan(candidate_raw, candidate_reader)
    old = () if prior_raw is None else load_plan(prior_raw, prior_reader)
    need(len(new) == len(old) + 1 and new[:-1] == old,
         "historical migration plan changed or multiple migrations requested")
    required = {("A" if prior_raw is None else "M", PLAN_PATH), ("A", new[-1].file)}
    need(type(changes) in (tuple, list) and len(changes) == 2
         and all(type(pair) in (tuple, list) and len(pair) == 2 for pair in changes)
         and set(tuple(pair) for pair in changes) == required,
         "migration diff must contain only new exact SQL and plan; no historical replay")
    return new[-1]


def pending_from_existing_ledger(plan, rows):
    """Read-only reasoning over a caller-supplied schema_migrations snapshot.

    Historical 039/040 and planned SQL checksums use TK2M's existing ledger,
    not Kloka's separate deployment_migrations table. No writes or DB access.
    A manually applied migration may only be accepted after independent schema
    and object checks in the future paired runner; this only checks history.
    """
    seen = {}
    for name, checksum in rows:
        need(type(name) is str and type(checksum) is str and SHA256.fullmatch(checksum)
             and name not in seen, "invalid existing migration ledger")
        seen[name] = checksum
    for name, checksum in BASELINE:
        need(seen.get(name) == checksum, "required historical ledger differs")
    planned = {m.file.rsplit("/", 1)[-1]: m.sha256 for m in plan}
    for name in seen:
        if MIGRATION_PATH.fullmatch("migrations/" + name) and int(name.split("_", 1)[0]) > 40:
            need(name in planned, "unplanned post-baseline ledger entry; reconcile")
    pending = []
    for m in plan:
        name = m.file.rsplit("/", 1)[-1]
        if name in seen:
            need(not pending and seen[name] == m.sha256, "changed checksum or noncontiguous migration ledger")
        else:
            pending.append(m)
    return tuple(pending)


# Reusable execution core, adapted from the Kloka rehearsal/apply sequence.
# Connections and durable journalling are supplied by separately reviewed
# adapters. No production invocation is registered by this source slice.


def verify_database_identity(query, identity, needs_trigger, recovery=False):
    schema, user = identity
    need(type(schema) is str and LOWER_IDENT.fullmatch(schema)
         and type(user) is str and LOWER_IDENT.fullmatch(user), "database identity format")
    actual = query("SELECT DATABASE(),CURRENT_USER(),VERSION();").decode().strip().split("\t")
    need(len(actual) == 3 and actual[0] == schema and actual[1] == user + "@localhost"
         and "mariadb" in actual[2].lower(), "database connection identity mismatch")
    need("ANSI_QUOTES" not in query("SELECT @@SESSION.sql_mode;").decode().strip().split(","),
         "unsupported SQL mode")
    need(set(query("SHOW DATABASES;").decode().splitlines()) <= {"information_schema", schema},
         "database identity can access neighboring schemas")
    tick = chr(96)
    scope = tick + schema.replace("_", "\\_") + tick + ".*"
    principal = tick + user + tick + "@" + tick + "localhost" + tick
    allowed = {"SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "INDEX",
               "REFERENCES", "CREATE VIEW", "SHOW VIEW", "LOCK TABLES", "TRIGGER",
               "CREATE TEMPORARY TABLES"}
    if recovery:
        allowed.add("DROP")
    required = {"SELECT", "INSERT", "UPDATE", "CREATE", "ALTER", "INDEX",
                "REFERENCES", "CREATE VIEW", "SHOW VIEW"}
    if needs_trigger:
        required.add("TRIGGER")
    privileges, usage = set(), False
    for row in query("SHOW GRANTS;").decode().splitlines():
        match = re.fullmatch(r"GRANT (.+?) ON (.+?) TO (.+)", row)
        need(match is not None and not re.search(r"WITH (?:GRANT|ADMIN) OPTION", row, re.I),
             "unexpected database grant")
        rights, target, grantee = match.groups()
        if rights == "USAGE" and target == "*.*":
            need(not usage and (grantee == principal or grantee.startswith(principal + " IDENTIFIED BY ")),
                 "unexpected global grant")
            usage = True
        else:
            need(target == scope and grantee == principal, "nonexclusive database grant")
            privileges.update(x.strip().upper() for x in rights.split(","))
    need(usage and required <= privileges <= allowed, "database privileges differ from reviewed scope")


def ledger_rows(query):
    raw = query("SELECT migration_name,checksum FROM schema_migrations ORDER BY migration_name;")
    need(type(raw) is bytes and len(raw) <= 1024 * 1024, "migration ledger result bound")
    rows = []
    for row in raw.decode("utf-8").splitlines():
        fields = row.split("\t")
        need(len(fields) == 2, "migration ledger row format")
        rows.append(tuple(fields))
    need(len(rows) <= 4096, "migration ledger size")
    return tuple(rows)


def trigger_inventory(query, applied, identity):
    """Verify exact reviewed executable objects, including mapped definer.

    The plan is additive: previously applied trigger definitions may not be
    edited. A restored trigger must use the restricted recovery identity,
    never the production definer. This inspects only object metadata.
    """
    expected = {}
    for migration in applied:
        for sql in migration.sql:
            match = TRIGGER_HEADER.fullmatch(sql[:-1])
            if match is None:
                continue
            name, table, body, target = match.groups()
            need(name not in expected, "duplicate historical trigger name")
            expected[name] = (table, "AFTER", "UPDATE", "ROW",
                              identity[1] + "@localhost", tuple(TOKEN.findall(body)))
    raw = query("SELECT TRIGGER_NAME,EVENT_OBJECT_TABLE,ACTION_TIMING,EVENT_MANIPULATION,"
                "ACTION_ORIENTATION,DEFINER,HEX(ACTION_STATEMENT) FROM information_schema.TRIGGERS "
                "WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME;")
    need(type(raw) is bytes and len(raw) <= 1024 * 1024, "trigger metadata bound")
    actual = {}
    for row in raw.decode("utf-8").splitlines():
        fields = row.split("\t")
        need(len(fields) == 7 and fields[0] not in actual, "trigger metadata format")
        name, table, timing, event, orientation, definer, body_hex = fields
        body = bytes.fromhex(body_hex).decode("utf-8").strip()
        if body.endswith(";"):
            body = body[:-1].rstrip()
        actual[name] = (table, timing, event, orientation, definer, tuple(TOKEN.findall(body)))
    need(actual == expected, "trigger definition, inventory or definer differs")
    need(query("SELECT (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE())"
               "+(SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE());").strip() == b"0",
         "unexpected routine or event")
    return tuple(sorted(actual))


def verify_assertions(query, checks):
    for check in checks:
        need(digest(query(check.sql)) == check.sha256, "reviewed migration assertion failed")


def apply_pending(query, plan, migration, identity, guard, record, recovery=False):
    """Execute only the single newly approved, unapplied migration.

    Caller must hold exclusive maintenance/release locks, quiesce relevant
    writers, and supply an approval guard and a durable journal. No automatic
    adoption, replay or rollback of implicitly committed DDL is attempted.
    """
    need(plan and migration == plan[-1], "only the latest exact migration is admitted")
    needs_trigger = any(m.triggers for m in plan)
    guard()
    verify_database_identity(query, identity, needs_trigger, recovery)
    need(pending_from_existing_ledger(plan, ledger_rows(query)) == (migration,),
         "migration not the sole pending entry; reconcile without replay")
    trigger_inventory(query, plan[:-1], identity)
    verify_assertions(query, migration.before)
    preserved = tuple(digest(query(sql)) for sql in migration.preserve)
    fields = {"migration": migration.id, "sql_sha256": migration.sha256,
              "plan_sha256": migration.plan_sha256}
    # Durable request intent precedes any potentially auto-committed DDL.
    record("migration_intent", **fields)
    try:
        for sql in migration.sql:
            guard()
            query(sql)
        verify_assertions(query, migration.after)
        need(tuple(digest(query(sql)) for sql in migration.preserve) == preserved,
             "protected data changed")
        trigger_inventory(query, plan, identity)
        guard()
        verify_database_identity(query, identity, needs_trigger, recovery)
        need(pending_from_existing_ledger(plan, ledger_rows(query)) == (migration,),
             "migration ledger changed during execution")
        name = migration.file.rsplit("/", 1)[-1]
        need(MIGRATION_PATH.fullmatch(migration.file) and SHA256.fullmatch(migration.sha256),
             "invalid reviewed ledger binding")
        query("INSERT INTO schema_migrations (migration_name,checksum,application_version) VALUES ('"
              + name + "','" + migration.sha256 + "','tk2m-plan-v1');")
        need(not pending_from_existing_ledger(plan, ledger_rows(query)), "migration ledger readback incomplete")
        record("migration_verified", **fields)
    except BaseException:
        record("migration_uncertain", **fields)
        raise
    return migration.id


def rehearse_then_apply(source, recovery, plan, migration, *, source_identity, recovery_identity,
                        backup_restore, snapshot, guard, record):
    """Shared Kloka-style workflow, with the existing TK2M migration ledger.

    Adapters must be independently reviewed: snapshot covers schema and data
    with only expected source/recovery definer mapping normalized; recovery
    restore verifies the exact protected backup. Guard covers exclusive
    maintenance, immutable approval and target identities throughout.
    A failed rehearsal never reaches the source mutation phase.
    """
    need(source_identity[0] != recovery_identity[0] and source_identity[1] != recovery_identity[1],
         "recovery must be isolated by both schema and principal")
    guard()
    needs_trigger = any(m.triggers for m in plan)
    verify_database_identity(source, source_identity, needs_trigger)
    need(pending_from_existing_ledger(plan, ledger_rows(source)) == (migration,),
         "source migration is not the sole exact pending entry")
    trigger_inventory(source, plan[:-1], source_identity)
    original = snapshot(source, source_identity)
    record("backup_intent")
    backup_restore()
    verify_database_identity(recovery, recovery_identity, needs_trigger, True)
    trigger_inventory(recovery, plan[:-1], recovery_identity)
    need(snapshot(recovery, recovery_identity) == original
         and snapshot(source, source_identity) == original, "restore differs from protected source baseline")
    record("restore_verified")
    def rehearsal_record(stage, **fields):
        record("recovery_" + stage, **fields)
    def source_record(stage, **fields):
        record("source_" + stage, **fields)
    need(apply_pending(recovery, plan, migration, recovery_identity, guard, rehearsal_record, True)
         == migration.id, "recovery migration incomplete")
    rehearsed = snapshot(recovery, recovery_identity)
    need(snapshot(source, source_identity) == original, "source changed during rehearsal")
    record("rehearsal_verified")
    guard()
    need(apply_pending(source, plan, migration, source_identity, guard, source_record) == migration.id,
         "source migration incomplete")
    need(snapshot(source, source_identity) == rehearsed, "source result differs from rehearsed migration")
    record("source_verified")
    return migration.id


def repository_reader(root):
    """Read only immutable migration-plan/SQL files from an exact staged root."""
    import os
    import pathlib
    import stat
    root = pathlib.Path(root)
    need(root.is_absolute() and root.resolve() == root and root.is_dir(), "staged root identity")
    migrations = root / "migrations"
    need(migrations.resolve() == migrations and migrations.is_dir(), "migration root identity")

    def read_file(name):
        need(name == PLAN_PATH or MIGRATION_PATH.fullmatch(name), "unexpected migration path")
        path = root / name
        meta = path.lstat()
        limit = 65536 if name == PLAN_PATH else MAX_SQL
        need(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1
             and path.resolve() == path and 0 < meta.st_size <= limit, "migration file identity")
        fd = os.open(str(path), os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as f:
            opened = os.fstat(f.fileno())
            need((opened.st_dev, opened.st_ino, opened.st_size, opened.st_mtime_ns) ==
                 (meta.st_dev, meta.st_ino, meta.st_size, meta.st_mtime_ns), "migration file changed")
            raw = f.read(limit + 1)
            final = os.fstat(f.fileno())
            need(len(raw) == meta.st_size and final.st_mtime_ns == meta.st_mtime_ns
                 and final.st_size == meta.st_size, "migration file changed during read")
            return raw
    return read_file


def describe_plan(plan, plan_sha):
    """Serialize only reviewed repository source, never database contents."""
    migrations = []
    for m in plan:
        contracts = []
        for sql in m.sql:
            match = TRIGGER_HEADER.fullmatch(sql[:-1])
            if match is None:
                continue
            name, table, body, target = match.groups()
            contracts.append({"name": name, "table": table, "target": target,
                              "timing": "AFTER", "event": "UPDATE",
                              "tokens": TOKEN.findall(body)})
        migrations.append({"id": m.id, "file": m.file, "sha256": m.sha256,
                           "descriptorSha256": m.plan_sha256, "sql": list(m.sql),
                           "before": [v._asdict() for v in m.before],
                           "after": [v._asdict() for v in m.after],
                           "preserve": list(m.preserve), "triggers": contracts})
    return {"planSha256": plan_sha, "baseline": list(BASELINE), "migrations": migrations}


def main():
    import argparse
    import pathlib
    parser = argparse.ArgumentParser(description="Read-only exact TK2M repository plan validation")
    parser.add_argument("--root", required=True)
    parser.add_argument("--plan-sha256", required=True)
    parser.add_argument("--migration-file")
    parser.add_argument("--migration-sha256")
    parser.add_argument("--prior-root")
    parser.add_argument("--changes")
    args = parser.parse_args()
    read_file = repository_reader(args.root)
    raw = read_file(PLAN_PATH)
    need(SHA256.fullmatch(args.plan_sha256) and digest(raw) == args.plan_sha256,
         "plan differs from exact approval")
    loaded = load_plan(raw, read_file)
    if args.migration_file is not None or args.migration_sha256 is not None:
        need(args.migration_file == loaded[-1].file.rsplit("/", 1)[-1]
             and args.migration_sha256 == loaded[-1].sha256, "exact requested migration differs")
    if args.prior_root is not None or args.changes is not None:
        need(args.prior_root is not None and args.changes is not None and args.migration_file is not None,
             "complete release-admission evidence required")
        prior_reader = repository_reader(args.prior_root)
        prior_path = pathlib.Path(args.prior_root) / PLAN_PATH
        try:
            prior_raw = prior_reader(PLAN_PATH)
        except FileNotFoundError:
            need(not prior_path.is_symlink(), "prior plan identity")
            prior_raw = None
        changes = json.loads(args.changes)
        admitted = admit_release(prior_raw, raw, prior_reader, read_file, changes, args.plan_sha256)
        need(admitted == loaded[-1], "release admission differs")
    print("TK2M_MIGRATION_PLAN " + json.dumps(describe_plan(loaded, args.plan_sha256),
                                              separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # The caller receives no SQL, filesystem details or private data
        # on refusal. Source-only fixture tests inspect errors separately.
        import sys
        print("TK2M_MIGRATION_PLAN_REFUSED", file=sys.stderr)
        sys.exit(1)
