#!/usr/bin/env python3
"""Real committed migration chain + next additive migration, disposable CI MariaDB ONLY.

Commissioning regression usable by any TK2M operator (ChatGPT or Claude):
1. Apply the REAL committed migrations 041 -> 044, one release at a time, through
   the shared rehearse-then-apply core (backup, isolated restore, rehearsal,
   source apply, ledger readback, preservation), with synthetic rows added
   between releases so preservation is proven on real data shapes.
2. Apply a synthetic `045_qa_commissioning_probe` (never committed as a real
   migration) of the same shape as the planned Owner Priorities follow-up.
3. Prove a replay is refused and the source is unchanged.

No production identity, configuration, backup or customer data is used.
"""
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import tk2m_migration_plan as plan  # noqa: E402
import tk2m_migration_manifest as manifest  # noqa: E402
import test_tk2m_next_migration_admission as nextm  # noqa: E402

CID = os.environ.get("QA_DB_CONTAINER", "")
ROOT_PASSWORD = "synthetic-ci-only-not-a-production-secret"
SOURCE = ("tk2m_next_src_qa", "tk2m_next_src_u")
RECOVERY = ("tk2m_next_rec_qa", "tk2m_next_rec_u")
PASSWORD = "synthetic-next-migration-ci-only"
assert os.environ.get("GITHUB_ACTIONS") == "true"
assert os.environ.get("QA_DB_PASSWORD") == ROOT_PASSWORD
assert re.fullmatch(r"[a-f0-9]{12,64}", CID)


def run(args, data=None):
    result = subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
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


def qi(name):
    assert re.fullmatch(r"[a-z_][a-z0-9_]{0,63}", name)
    return chr(96) + name + chr(96)


root = query_for("root", ROOT_PASSWORD)
for schema, user in (SOURCE, RECOVERY):
    root("CREATE DATABASE " + qi(schema) + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
         "CREATE USER '" + user + "'@'localhost' IDENTIFIED BY '" + PASSWORD + "';")
    rights = "SELECT, INSERT, UPDATE, CREATE, ALTER, INDEX, REFERENCES, CREATE VIEW, SHOW VIEW, TRIGGER, LOCK TABLES"
    if schema == RECOVERY[0]:
        rights += ", DROP"
    root("GRANT " + rights + " ON " + chr(96) + schema.replace("_", "\\_") + chr(96)
         + ".* TO '" + user + "'@'localhost';")
source = query_for(SOURCE[1], PASSWORD, SOURCE[0])
recovery = query_for(RECOVERY[1], PASSWORD, RECOVERY[0])

# Minimal synthetic prerequisites named by the real 041-044 before/preserve contracts.
source("""
CREATE TABLE staff_users (id BIGINT UNSIGNED NOT NULL PRIMARY KEY, role ENUM('owner','manager','staff') NOT NULL,
 is_active TINYINT NOT NULL, deleted_at DATETIME NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE customer_accounts (id INT NOT NULL PRIMARY KEY, account_number VARCHAR(40) NOT NULL) ENGINE=InnoDB;
CREATE TABLE clients (id INT NOT NULL PRIMARY KEY, customer_account_id INT NOT NULL,
 FOREIGN KEY (customer_account_id) REFERENCES customer_accounts(id)) ENGINE=InnoDB;
CREATE TABLE staff_tasks (id INT NOT NULL PRIMARY KEY, assigned_to BIGINT UNSIGNED NOT NULL) ENGINE=InnoDB;
CREATE TABLE tk2m_upgrade_worklist_items (id INT NOT NULL PRIMARY KEY, client_id INT NOT NULL) ENGINE=InnoDB;
CREATE TABLE staff_attention_acknowledgments (id INT NOT NULL PRIMARY KEY, staff_id BIGINT UNSIGNED NOT NULL) ENGINE=InnoDB;
CREATE TABLE schema_migrations (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 migration_name VARCHAR(255) NOT NULL UNIQUE, checksum CHAR(64) NOT NULL, application_version VARCHAR(50),
 applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;
INSERT INTO staff_users VALUES (1,'owner',1,NULL),(2,'staff',1,NULL),(3,'staff',1,NULL);
INSERT INTO customer_accounts VALUES (1,'SYNTH-A'),(2,'SYNTH-B');
INSERT INTO clients VALUES (10,1),(11,1),(20,2);
INSERT INTO staff_tasks VALUES (1,2),(2,3);
INSERT INTO tk2m_upgrade_worklist_items VALUES (1,10);
INSERT INTO staff_attention_acknowledgments VALUES (1,2);
""")
for name, sha in plan.BASELINE:
    source("INSERT INTO schema_migrations (migration_name,checksum,application_version) VALUES ('"
           + name + "','" + sha + "','fixture');")


def snapshot(query, identity):
    names = query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME;").decode().splitlines()
    result = []
    for name in names:
        result.append((name, re.sub(rb" AUTO_INCREMENT=\d+", b"", query("SHOW CREATE TABLE " + qi(name) + ";"))))
        if name == "schema_migrations":
            result.append(query("SELECT id,migration_name,checksum,application_version FROM schema_migrations ORDER BY id;"))
        else:
            checksum = query("CHECKSUM TABLE " + qi(name) + " EXTENDED;").decode().strip().split("\t")
            assert len(checksum) == 2 and checksum[0] == identity[0] + "." + name and checksum[1].isdigit()
            result.append((name, checksum[1]))
    result.append(query("SELECT TRIGGER_NAME,EVENT_OBJECT_TABLE,ACTION_TIMING,EVENT_MANIPULATION,HEX(ACTION_STATEMENT) "
                        "FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME;"))
    return tuple(result)


def dump(include_triggers):
    return run(["docker", "exec", "-e", "MYSQL_PWD=" + ROOT_PASSWORD, CID,
                "mariadb-dump", "-uroot", "--single-transaction", "--quick",
                "--skip-add-drop-table", "--skip-lock-tables", "--skip-routines", "--skip-events",
                "--triggers" if include_triggers else "--skip-triggers", SOURCE[0]])


def backup_restore(applied, archive):
    # Disposable test adapter only (production uses the reviewed recovery helper).
    plan.trigger_inventory(source, applied, SOURCE)
    full = dump(True)
    assert b"-- Dump completed" in full
    archive.write(full)
    archive.flush()
    os.fsync(archive.fileno())
    archive.seek(0)
    assert plan.digest(archive.read()) == plan.digest(full), "backup readback differs"
    root("DROP DATABASE " + qi(RECOVERY[0]) + "; CREATE DATABASE " + qi(RECOVERY[0])
         + " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;")
    query_for("root", ROOT_PASSWORD, RECOVERY[0])(dump(False))
    for migration in applied:
        for sql in migration.sql:
            if plan.TRIGGER_HEADER.fullmatch(sql[:-1]):
                recovery(sql)
    plan.trigger_inventory(recovery, applied, RECOVERY)


def guard():
    assert os.environ.get("GITHUB_ACTIONS") == "true"
    assert SOURCE[0] != RECOVERY[0] and SOURCE[1] != RECOVERY[1]


real_reader = plan.repository_reader(str(HERE.parent))


def reader(name):
    if name == "migrations/" + nextm.PROBE_FILE:
        return nextm.PROBE_SQL
    return real_reader(name)


EXPECTED = ["backup_intent", "restore_verified", "recovery_migration_intent", "recovery_migration_verified",
            "rehearsal_verified", "source_migration_intent", "source_migration_verified", "source_verified"]


def release(prior_doc, doc):
    raw = manifest.canonical(doc)
    prior_raw = None if prior_doc is None else manifest.canonical(prior_doc)
    latest = doc["migrations"][-1]
    changes = [("A" if prior_doc is None else "M", plan.PLAN_PATH), ("A", latest["file"])]
    migration = plan.admit_release(prior_raw, raw, reader, reader, changes, plan.digest(raw))
    loaded = plan.load_plan(raw, reader)
    stages = []
    with tempfile.TemporaryFile() as archive:
        def record(stage, **fields):
            stages.append(stage)
        assert plan.rehearse_then_apply(source, recovery, loaded, migration,
                                        source_identity=SOURCE, recovery_identity=RECOVERY,
                                        backup_restore=lambda: backup_restore(loaded[:-1], archive),
                                        snapshot=snapshot, guard=guard, record=record) == migration.id
    assert stages == EXPECTED, stages
    assert plan.pending_from_existing_ledger(loaded, plan.ledger_rows(source)) == ()
    assert plan.pending_from_existing_ledger(loaded, plan.ledger_rows(recovery)) == ()
    print("TK2M_NEXT_MIGRATION_RELEASE_APPLIED " + migration.id + " sql=" + migration.sha256[:12]
          + " plan=" + plan.digest(raw)[:12])
    return loaded


real = nextm.real_plan()
assert [m["id"] for m in real["migrations"]] == ["041_staff_delegations", "042_staff_daily_priorities",
                                                  "043_merge_proposal_storage", "044_owner_priorities",
                                                  "045_owner_priority_note_important", "046_cellbase_history",
                                                  "047_repairs", "048_repair_cellbase_links"]
prior = None
synthetic_rows = {
    "041_staff_delegations": "INSERT INTO tk2m_staff_delegations(staff_id,capability,granted_role,starts_on,granted_by)"
                             " VALUES (2,'work.assign_priorities','staff','2026-12-01',1);",
    "042_staff_daily_priorities": "INSERT INTO tk2m_staff_priorities(staff_id,planned_for,priority_rank,source_kind,title)"
                                  " VALUES (2,'2026-12-17',1,'manual','Synthetic priority');",
    "043_merge_proposal_storage": None,
    "044_owner_priorities": "INSERT INTO tk2m_owner_priorities(sender_id,request_id,staff_id,instruction,due_on,acknowledged_at)"
                            " VALUES (1,'00000000-0000-4000-8000-000000000001',2,'Synthetic A','2026-12-17',NULL),"
                            "(1,'00000000-0000-4000-8000-000000000001',3,'Synthetic A','2026-12-17','2026-12-17 08:00:00'),"
                            "(1,'00000000-0000-4000-8000-000000000002',2,'Synthetic B','2026-12-18',NULL);",
    "045_owner_priority_note_important": "UPDATE tk2m_owner_priorities SET important=1,waiting_note='Synthetic note' WHERE id=3;",
    "046_cellbase_history": None,
    "047_repairs": None,
    "048_repair_cellbase_links": None,
}
for index in range(len(real["migrations"])):
    doc = dict(real, migrations=real["migrations"][:index + 1])
    release(prior, doc)
    insert = synthetic_rows[doc["migrations"][-1]["id"]]
    if insert:
        source(insert)
    prior = doc

owner_rows_before = source(nextm.OWNER_ROWS)
ledger_before = plan.ledger_rows(source)
probe_doc = dict(real, migrations=real["migrations"] + [nextm.probe_descriptor()])
loaded = release(prior, probe_doc)
assert source(nextm.OWNER_ROWS) == recovery(nextm.OWNER_ROWS) == owner_rows_before
assert source("SELECT COUNT(*),SUM(qa_important),SUM(qa_waiting_note IS NULL) FROM tk2m_owner_priorities;") == b"3\t0\t3\n"
assert source("SELECT id,important,waiting_note FROM tk2m_owner_priorities ORDER BY id;") == b"1\t0\tNULL\n2\t0\tNULL\n3\t1\tSynthetic note\n"
assert source("SELECT COUNT(*) FROM tk2m_qa_commissioning_probe;") == b"0\n"
assert source("SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() "
              "AND INDEX_NAME='idx_tk2m_owner_priorities_qa_important';") != b"0\n"
ledger_after = plan.ledger_rows(source)
assert set(ledger_before) < set(ledger_after) and len(ledger_after) == len(ledger_before) + 1
assert (nextm.PROBE_FILE, plan.digest(nextm.PROBE_SQL)) in ledger_after
assert source("SELECT application_version FROM schema_migrations WHERE migration_name='" + nextm.PROBE_FILE + "';") == b"tk2m-plan-v1\n"
assert source("SELECT COUNT(*) FROM tk2m_staff_delegations WHERE invalidated_at IS NULL;") == b"1\n"

before_replay = snapshot(source, SOURCE)
try:
    plan.apply_pending(source, loaded, loaded[-1], SOURCE, guard,
                       lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("replay reached mutation")))
    raise AssertionError("duplicate migration accepted")
except RuntimeError:
    pass
assert snapshot(source, SOURCE) == before_replay
print("TK2M_REAL_041_048_CHAIN_AND_NEXT_049_REHEARSED_APPLIED_PRESERVED_PASS")
print("TK2M_NEXT_MIGRATION_REPLAY_REFUSED_SOURCE_UNCHANGED_PASS")
