#!/usr/bin/env python3
"""Real two-release MariaDB rehearsal/apply test, disposable CI service ONLY.

This is not a production restore adapter. It exercises the same reusable
core against restricted synthetic identities, exact 041 and a subsequent
synthetic additive migration, with known fixture backup and trigger mapping.
"""
import copy
import json
import os
import re
import subprocess
import tempfile

import tk2m_migration_plan as plan
import test_tk2m_migration_plan as fixtures

CID = os.environ.get("QA_DB_CONTAINER", "")
ROOT_PASSWORD = "synthetic-ci-only-not-a-production-secret"
SOURCE = ("tk2m_plan_source_qa", "tk2m_plan_src_qa")
RECOVERY = ("tk2m_plan_recovery_qa", "tk2m_plan_rec_qa")
PASSWORD = "synthetic-plan-ci-fixture-only"
assert os.environ.get("GITHUB_ACTIONS") == "true"
assert os.environ.get("QA_DB_PASSWORD") == ROOT_PASSWORD
assert re.fullmatch(r"[a-f0-9]{12,64}", CID)


def run(args, data=None):
    result = subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    if result.returncode != 0:
        raise RuntimeError("synthetic MariaDB command failed: " + result.stderr.decode(errors="replace")[-1000:])
    return result.stdout


assert run(["docker", "inspect", "--format", "{{.Config.Image}}", CID]).decode().strip() == "mariadb:10.11"


def query_for(user, password, schema=None):
    argv = ["docker", "exec", "-i", "-e", "MYSQL_PWD=" + password, CID,
            "mariadb", "-u" + user, "--batch", "--skip-column-names", "--raw",
            "--binary-mode", "--local-infile=0", "--skip-reconnect"]
    if schema is not None:
        argv.append(schema)
    def query(sql):
        return run(argv, sql.encode("utf-8") if isinstance(sql, str) else sql)
    return query


root = query_for("root", ROOT_PASSWORD)
source = query_for(SOURCE[1], PASSWORD, SOURCE[0])
recovery = query_for(RECOVERY[1], PASSWORD, RECOVERY[0])


def qi(name):
    assert re.fullmatch(r"[a-z_][a-z0-9_]{0,63}", name)
    return chr(96) + name + chr(96)


for schema, user in (SOURCE, RECOVERY):
    root("CREATE DATABASE " + qi(schema) + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
         "CREATE USER '" + user + "'@'localhost' IDENTIFIED BY '" + PASSWORD + "';")
    rights = "SELECT, INSERT, UPDATE, CREATE, ALTER, INDEX, REFERENCES, CREATE VIEW, SHOW VIEW, TRIGGER, LOCK TABLES"
    if schema == RECOVERY[0]:
        rights += ", DROP"
    root("GRANT " + rights + " ON " + chr(96) + schema.replace("_", "\\_") + chr(96)
         + ".* TO '" + user + "'@'localhost';")


source("""
CREATE TABLE staff_users (
 id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
 role ENUM('owner','manager','staff') NOT NULL,
 is_active TINYINT NOT NULL,
 deleted_at DATETIME NULL
) ENGINE=InnoDB;
CREATE TABLE fixture_customer (id INT PRIMARY KEY,label VARCHAR(40) NOT NULL) ENGINE=InnoDB;
CREATE TABLE fixture_line (id INT PRIMARY KEY,customer_id INT NOT NULL,
 FOREIGN KEY(customer_id) REFERENCES fixture_customer(id)) ENGINE=InnoDB;
CREATE TABLE schema_migrations (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 migration_name VARCHAR(255) NOT NULL UNIQUE,
 checksum CHAR(64) NOT NULL,
 application_version VARCHAR(50),
 applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;
INSERT INTO staff_users VALUES (1,'owner',1,NULL),(2,'staff',1,NULL);
INSERT INTO fixture_customer VALUES (1,'synthetic-a'),(2,'synthetic-b');
INSERT INTO fixture_line VALUES (10,1),(20,2);
""")
for name, sha in plan.BASELINE:
    source("INSERT INTO schema_migrations (migration_name,checksum,application_version) VALUES ('"
           + name + "','" + sha + "','fixture');")


def check(sql, output):
    return {"sql": sql, "sha256": plan.digest(output)}


preserved = ["SELECT id,role,is_active,deleted_at FROM staff_users ORDER BY id;",
             "SELECT id,label FROM fixture_customer ORDER BY id;",
             "SELECT id,customer_id FROM fixture_line ORDER BY id;"]
table_check = ("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() "
               "AND TABLE_NAME='tk2m_staff_delegations';")
column_check = ("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() "
                "AND TABLE_NAME='tk2m_staff_delegations' AND COLUMN_NAME='qa_revision';")
grant_data = "SELECT staff_id,capability,granted_role,starts_on,ends_on,granted_by,invalidated_at FROM tk2m_staff_delegations ORDER BY staff_id,capability;"
doc1 = fixtures.document()
doc1["migrations"][0]["before"] = [check(table_check, b"0\n")]
doc1["migrations"][0]["after"] = [check(table_check, b"1\n"),
                                    check("SELECT COUNT(*) FROM tk2m_staff_delegations;", b"0\n")]
doc1["migrations"][0]["preserve"] = preserved
doc2 = copy.deepcopy(doc1)
second = fixtures.descriptor(fixtures.SECOND_ID, fixtures.SECOND, [])
second["before"] = [check(column_check, b"0\n")]
second["after"] = [check(column_check, b"1\n")]
second["preserve"] = preserved + [grant_data]
doc2["migrations"].append(second)


def snapshot(query, identity):
    names = query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME;").decode().splitlines()
    result = []
    for name in names:
        result.append((name, query("SHOW CREATE TABLE " + qi(name) + ";")))
        if name == "schema_migrations":
            # Applied-at timestamps may legitimately differ between rehearsal
            # and source. The exact names, digests, and version must agree.
            result.append(query("SELECT id,migration_name,checksum,application_version FROM schema_migrations ORDER BY id;"))
        else:
            checksum = query("CHECKSUM TABLE " + qi(name) + " EXTENDED;").decode().strip().split("\t")
            assert len(checksum) == 2 and checksum[0] == identity[0] + "." + name and checksum[1].isdigit()
            result.append((name, checksum[1]))
    # Compare logical trigger definitions; each definer is independently
    # verified against its own restricted identity by the migration core.
    result.append(query("SELECT TRIGGER_NAME,EVENT_OBJECT_TABLE,ACTION_TIMING,EVENT_MANIPULATION,HEX(ACTION_STATEMENT) "
                        "FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME;"))
    return tuple(result)


def dump(include_triggers):
    return run(["docker", "exec", "-e", "MYSQL_PWD=" + ROOT_PASSWORD, CID,
                "mariadb-dump", "-uroot", "--single-transaction", "--quick",
                "--skip-add-drop-table", "--skip-lock-tables", "--skip-routines", "--skip-events",
                "--triggers" if include_triggers else "--skip-triggers", SOURCE[0]])


def backup_restore(applied, archive):
    # Disposable test adapter only. Keep full trigger-bearing dump evidence,
    # and restore table data to a fresh fixture schema. Recreate only exact
    # already-applied, source-verified trigger definitions under recovery user.
    plan.trigger_inventory(source, applied, SOURCE)
    full = dump(True)
    tables = dump(False)
    assert b"Database: " + SOURCE[0].encode() in full
    assert b"-- Dump completed" in full
    archive.write(full)
    archive.flush()
    os.fsync(archive.fileno())
    archive.seek(0)
    assert archive.read() == full
    for migration in applied:
        for trigger in migration.triggers:
            assert trigger.name.encode() in full
            # Exact MariaDB 10.11 trigger-envelope evidence, synthetic only.
            # Print only the bounded DDL delimiter section, not any table rows.
            lines = full.splitlines()
            for i, line in enumerate(lines):
                if trigger.name.encode() in line and b"TRIGGER" in line.upper():
                    start = max(j for j in range(i + 1) if lines[j].lstrip().startswith(b"DELIMITER "))
                    end = next(j for j in range(i + 1, len(lines)) if lines[j].lstrip().startswith(b"DELIMITER "))
                    envelope = b"\n".join(lines[start:end+1])
                    assert len(envelope) <= 8192 and b"INSERT INTO" not in envelope
                    print("TK2M_SYNTHETIC_TRIGGER_DUMP_ENVELOPE " + repr(envelope))
                    context = [line for line in lines[max(0, start-18):start] + lines[end+1:end+19] if b"SET " in line and line.lstrip().startswith(b"/*!")]
                    print("TK2M_SYNTHETIC_TRIGGER_SESSION_CONTEXT " + repr(context))
                    break
            else:
                raise AssertionError("synthetic trigger dump envelope unavailable")
    root("DROP DATABASE " + qi(RECOVERY[0]) + "; CREATE DATABASE " + qi(RECOVERY[0])
         + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;")
    query_for("root", ROOT_PASSWORD, RECOVERY[0])(tables)
    for migration in applied:
        for sql in migration.sql:
            if plan.TRIGGER_HEADER.fullmatch(sql[:-1]):
                recovery(sql)
    plan.trigger_inventory(recovery, applied, RECOVERY)


def guard():
    assert os.environ.get("GITHUB_ACTIONS") == "true"
    assert SOURCE[0] != RECOVERY[0] and SOURCE[1] != RECOVERY[1]


def run_release(old_doc, new_doc, migration_id, read_file=fixtures.read_file):
    migration = fixtures.admit(old_doc, new_doc, fixtures.changes(migration_id, old_doc is None),
                               old_reader=read_file, new_reader=read_file)
    loaded = plan.load_plan(fixtures.raw(new_doc), read_file)
    stages = []
    with tempfile.TemporaryFile() as archive, tempfile.TemporaryFile() as journal:
        def record(stage, **fields):
            journal.write((json.dumps(dict(stage=stage, **fields), sort_keys=True) + "\n").encode())
            journal.flush()
            os.fsync(journal.fileno())
            stages.append(stage)
        try:
            assert plan.rehearse_then_apply(source, recovery, loaded, migration,
                    source_identity=SOURCE, recovery_identity=RECOVERY,
                    backup_restore=lambda: backup_restore(loaded[:-1], archive),
                    snapshot=snapshot, guard=guard, record=record) == migration_id
        except RuntimeError:
            if migration_id != "043_fixture_failure":
                raise
            assert "recovery_migration_uncertain" in stages and "source_migration_intent" not in stages
            return loaded, stages
        assert stages == ["backup_intent","restore_verified","recovery_migration_intent",
                          "recovery_migration_verified","rehearsal_verified","source_migration_intent",
                          "source_migration_verified","source_verified"]
    return loaded, stages


loaded1, _ = run_release(None, doc1, fixtures.FIRST_ID)
assert source("SELECT COUNT(*) FROM tk2m_staff_delegations;") == b"0\n"
source("INSERT INTO tk2m_staff_delegations(staff_id,capability,granted_role,starts_on,granted_by) "
       "VALUES (2,'fixture-report','staff','2026-12-10',1);")
before_grant = source(grant_data)
loaded2, _ = run_release(doc1, doc2, fixtures.SECOND_ID)
assert source(grant_data) == recovery(grant_data) == before_grant
assert plan.pending_from_existing_ledger(loaded2, plan.ledger_rows(source)) == ()
assert plan.pending_from_existing_ledger(loaded2, plan.ledger_rows(recovery)) == ()
assert plan.trigger_inventory(source, loaded2, SOURCE) == plan.trigger_inventory(recovery, loaded2, RECOVERY)
for query in (source, recovery):
    query("UPDATE staff_users SET role='manager' WHERE id=2;")
    assert query("SELECT COUNT(*) FROM tk2m_staff_delegations WHERE invalidated_at IS NOT NULL;") == b"1\n"
    query("UPDATE staff_users SET role='staff' WHERE id=2;")
    assert query("SELECT COUNT(*) FROM tk2m_staff_delegations WHERE invalidated_at IS NOT NULL;") == b"1\n"

before_replay = snapshot(source, SOURCE)
try:
    plan.apply_pending(source, loaded2, loaded2[-1], SOURCE, guard,
                       lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("replay reached mutation")))
    raise AssertionError("duplicate migration accepted")
except RuntimeError:
    pass
assert snapshot(source, SOURCE) == before_replay

bad_id = "043_fixture_failure"
bad_sql = b"ALTER TABLE tk2m_staff_delegations ADD COLUMN qa_failure INT NOT NULL DEFAULT 0;\n"
bad_path = "migrations/" + bad_id + ".sql"
def bad_read(name):
    return bad_sql if name == bad_path else fixtures.read_file(name)
doc3 = copy.deepcopy(doc2)
bad = fixtures.descriptor(bad_id, bad_sql, [])
bad["before"] = [check("SELECT COUNT(*) FROM tk2m_staff_delegations;", b"1\n")]
bad["after"] = [check("SELECT COUNT(*) FROM tk2m_staff_delegations;", b"999\n")]
bad["preserve"] = preserved + [grant_data]
doc3["migrations"].append(bad)
original = snapshot(source, SOURCE)
_, failure_stages = run_release(doc2, doc3, bad_id, bad_read)
assert snapshot(source, SOURCE) == original
assert source("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() "
              "AND TABLE_NAME='tk2m_staff_delegations' AND COLUMN_NAME='qa_failure';") == b"0\n"
assert recovery("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() "
                "AND TABLE_NAME='tk2m_staff_delegations' AND COLUMN_NAME='qa_failure';") == b"1\n"
assert "source_migration_intent" not in failure_stages
print("TK2M_REUSABLE_MARIADB_TWO_RELEASES_TRIGGER_RECOVERY_PASS")
print("TK2M_REUSABLE_MARIADB_FAILED_REHEARSAL_SOURCE_UNCHANGED_PASS")
