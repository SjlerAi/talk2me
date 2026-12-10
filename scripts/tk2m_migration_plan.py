"""TK2M reusable migration-plan admission (source-only, not a deployment entrypoint).

Lexical SQL parser and additive dialect adapted from proven Kloka Devtest
commit 8e3636f826449ba32cf132fc4106f4afdb72e748,
ops/mariadb_migration_plan.py, blob 11dbb59bc9feb34f3316d981a83caa9d2eeefd6b.
Retain TK2M's existing schema_migrations ledger and reviewed 039/040 baseline.
This module never connects to a database, reads credentials, changes grants,
or executes SQL. Reviewed SQL, exact plan approval, scoped DB identity,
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
