#!/usr/bin/env python3
"""Run the real recovery helper using ONLY the existing disposable CI MariaDB."""
import gzip
import fcntl
import hashlib
import json
import os
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = "tk2m_recovery_source_qa"
TARGET = "tk2m_recovery_target_qa"
OTHER = "tk2m_recovery_other_qa"
USER = "tk2m_recovery_qa"
PASSWORD = "synthetic-recovery-fixture-only-2026"
ROOT_PASSWORD = "synthetic-ci-only-not-a-production-secret"
REQUEST = "tk2m-recovery-fixture-0001"
RELEASE = "a" * 40
M039 = "039_account_intelligence.sql"
M040 = "040_account_intelligence_identity_decisions.sql"
H039 = "bdc61b1de332999927e60f34d9f3da8b538be0e947f0a088567c7e6b1e35e779"
H040 = "5e09f62e8026f03301bb6efcfe4a5cf54152ea9a8798457699a6177520d860f6"
CID = os.environ.get("QA_DB_CONTAINER", "")
assert os.environ.get("GITHUB_ACTIONS") == "true"
assert os.environ.get("QA_DB_PASSWORD") == ROOT_PASSWORD
assert re.fullmatch(r"[a-f0-9]{12,64}", CID)


def run(args, data=None, timeout=180):
    r = subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    assert r.returncode == 0, (args[0], r.stderr.decode(errors="replace")[-3000:])
    return r.stdout


image = run(["docker", "inspect", "--format", "{{.Config.Image}}", CID]).decode().strip()
assert image == "mariadb:10.11", image


def db(sql, database=None):
    args = ["docker", "exec", "-i", "-e", "MYSQL_PWD=" + ROOT_PASSWORD, CID,
            "mariadb", "-uroot", "--batch", "--skip-column-names", "--raw"]
    if database:
        args.append(database)
    return run(args, sql.encode()).decode().strip()


def digest(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def qi(name):
    return chr(96) + name + chr(96)


def scope(name):
    return qi(name.replace("_", "\\_")) + ".*"


def grant(privileges, name):
    db("GRANT " + privileges + " ON " + scope(name) + " TO '" + USER + "'@'localhost';")


def empty():
    assert db("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='" + TARGET + "';") == "0"


assert digest(ROOT / "migrations" / M039) == H039
assert digest(ROOT / "migrations" / M040) == H040
db("CREATE DATABASE " + qi(SOURCE) + " CHARACTER SET latin1 COLLATE latin1_swedish_ci; CREATE DATABASE " + qi(TARGET) + " CHARACTER SET latin1 COLLATE latin1_swedish_ci; CREATE DATABASE "
   + qi(OTHER) + "; CREATE USER '" + USER + "'@'localhost' IDENTIFIED BY '" + PASSWORD + "';")
grant("SELECT, INSERT, CREATE, DROP, REFERENCES, INDEX, ALTER, LOCK TABLES, CREATE VIEW, SHOW VIEW", TARGET)
db("""
CREATE TABLE customer_accounts (id INT PRIMARY KEY,label VARCHAR(120) NOT NULL, nullable_json LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (nullable_json IS NULL OR JSON_VALID(nullable_json))) ENGINE=InnoDB;
CREATE TABLE clients (id INT PRIMARY KEY,account_id INT NOT NULL,FOREIGN KEY(account_id) REFERENCES customer_accounts(id)) ENGINE=InnoDB;
CREATE TABLE fixed_accounts (id INT PRIMARY KEY) ENGINE=InnoDB;
CREATE TABLE staff_users (id BIGINT UNSIGNED PRIMARY KEY,role ENUM('owner','manager','staff') NOT NULL,is_active TINYINT NOT NULL,deleted_at DATETIME NULL) ENGINE=InnoDB;
CREATE TABLE schema_migrations (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 migration_name VARCHAR(255) NOT NULL UNIQUE,checksum CHAR(64) NOT NULL,
 application_version VARCHAR(50),applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;
INSERT INTO customer_accounts(id,label) VALUES (1,'synthetic, (a) and quote ''example'''),(2,'synthetic two');
INSERT INTO clients VALUES (10,1),(20,2);
INSERT INTO staff_users VALUES (1,'owner',1,NULL),(2,'staff',1,NULL);
""", SOURCE)
db((ROOT / "migrations" / M039).read_text(), SOURCE)
db("INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES ('"
   + M039 + "','" + H039 + "','fixture');", SOURCE)
db("SET NAMES utf8mb4 COLLATE utf8mb4_general_ci; CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW fixture_customers AS SELECT id,label FROM customer_accounts; "
   "CREATE ALGORITHM=UNDEFINED SQL SECURITY INVOKER VIEW fixture_lines AS "
   "SELECT c.id,l.account_id FROM fixture_customers c JOIN clients l ON c.id=l.account_id;", SOURCE)
db("CREATE TABLE sentinel(id INT PRIMARY KEY) ENGINE=InnoDB; INSERT INTO sentinel VALUES (77);", OTHER)
before = db("SELECT id,label FROM customer_accounts ORDER BY id; SELECT * FROM clients ORDER BY id;", SOURCE)
dump = run(["docker", "exec", "-e", "MYSQL_PWD=" + ROOT_PASSWORD, CID, "mariadb-dump", "-uroot",
            "--single-transaction", "--quick", "--routines", "--events", "--triggers", SOURCE])
assert b"Database: " + SOURCE.encode() in dump and b"-- Dump completed" in dump

with tempfile.TemporaryDirectory(prefix="tk2m-recovery-ci-") as raw:
    d = Path(raw)
    ops = d / "ops"
    backups = d / "backups"
    ops.mkdir(mode=0o700)
    backups.mkdir(mode=0o700)
    prior = d / "prior"
    (prior / "migrations").mkdir(parents=True)
    for name in (M039, M040):
        shutil.copyfile(ROOT / "migrations" / name, prior / "migrations" / name)
    plan_helper = ops / "tk2m_migration_plan.py"
    shutil.copyfile(ROOT / "scripts" / plan_helper.name, plan_helper)
    plan_helper.chmod(0o700)
    config = ops / "recovery-db.cnf"
    config.write_text("[client]\nuser=" + USER + "\npassword=" + PASSWORD
                      + "\nhost=localhost\nprotocol=socket\n")
    config.chmod(0o600)
    container_cfg = "/tmp/tk2m-recovery-synthetic-fixture.cnf"
    run(["docker", "cp", str(config), CID + ":" + container_cfg])
    wrapper = d / "mariadb-fixture"
    wrapper.write_text("#!/bin/sh\nset -eu\nshift\nexec /usr/bin/docker exec -i " + CID
                       + " mariadb --defaults-file=" + container_cfg + " \"$@\"\n")
    wrapper.chmod(0o700)
    # Only literal path/identity adaptation; the production helper logic is
    # unchanged. Every DB request goes to this disposable service container.
    text = (ROOT / "scripts" / "tk2m-crm-recovery-rehearsal-v2.py").read_text()
    substitutions = {
        '/home/talk/crm-live/ops': str(ops),
        '/home/talk/crm-live/backups': str(backups),
        '/home/talk/repositories/talk2me-crm-stage': str(prior),
        'CLIENT = "/bin/mariadb"': 'CLIENT = "' + str(wrapper) + '"',
        'SOURCE = "talk_crm_stage"': 'SOURCE = "' + SOURCE + '"',
        'RECOVERY = "talk_crm_recovery_261209"': 'RECOVERY = "' + TARGET + '"',
        'USER = "talk_rec261209"': 'USER = "' + USER + '"',
        'SOURCE_DEFINER = "talk_crmstg"': 'SOURCE_DEFINER = "root"',
        'VIEW_NAMES = {"crm_v_master_actionable_upgrades", "crm_v_master_clients",\n              "crm_v_master_service_register", "crm_v_master_upgrade_holds",\n              "crm_v_mobile_events_current", "v_inquiry_daily_summary",\n              "v_today_inquiries", "v_yesterday_inquiries"}': 'VIEW_NAMES = {"fixture_customers", "fixture_lines"}',
    }
    for old, new in substitutions.items():
        assert text.count(old) == 1, old
        text = text.replace(old, new)
    assert "/home/talk/" not in text and 'SOURCE = "talk_crm_stage"' not in text
    # Synthetic-only diagnostic: expose the exact unsupported syntax in this
    # disposable dump, never a real customer backup or production helper log.
    anchor = 'raise Refused("unsupported table-only dump format")'
    assert text.count(anchor) == 1
    text = text.replace(anchor, 'raise Refused("unsupported table-only dump format: "+repr(line[:160]))')
    ddl_anchor = '"unsupported table DDL definition"'
    assert text.count(ddl_anchor) == 1
    text = text.replace(ddl_anchor, '"unsupported table DDL definition: "+repr(body[:300])')
    helper = ops / "tk2m-recovery-rehearsal-v2.py"
    helper.write_text(text)
    helper.chmod(0o700)

    # Pure local fault tests of the exact adapted helper, not production SQL
    # or host timing proof. The fixture subprocesses have no DB access.
    module = runpy.run_path(str(helper))
    runner = module["bounded_client"]
    state = runner.__globals__
    refusal = module["Refused"]
    original_client = state["client"]
    try:
        with tempfile.TemporaryFile() as input_file:
            state["PHASE_DEADLINE"] = time.monotonic() - 1
            state["client"] = lambda: (_ for _ in ()).throw(AssertionError("expired phase spawned child"))
            try:
                runner(input_file, 10, True, "fixture refusal")
                raise AssertionError("expired phase accepted")
            except refusal as exc:
                assert "phase deadline exhausted" in str(exc)
            state["PHASE_DEADLINE"] = time.monotonic() + 30
            state["client"] = lambda: [sys.executable, "-c", "import time; time.sleep(30)"]
            started = time.monotonic()
            try:
                runner(input_file, 0.3, False, "fixture refusal")
                raise AssertionError("timeout accepted")
            except refusal as exc:
                assert "command deadline exceeded" in str(exc), str(exc)
            assert time.monotonic() - started < 5
            state["client"] = lambda: [sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'x' * 3000000); sys.stdout.flush()"]
            try:
                runner(input_file, 5, True, "fixture refusal")
                raise AssertionError("oversized output accepted")
            except refusal as exc:
                assert "output exceeded bound" in str(exc), str(exc)
    finally:
        state["client"] = original_client
        state["PHASE_DEADLINE"] = None
    print("PASS Kloka bounded runner transfer: expired phase, timeout/reap, output cap", flush=True)

    def backup(name, content):
        p = backups / (name + ".sql.gz")
        p.write_bytes(gzip.compress(content))
        p.chmod(0o600)
        return p

    def attempt(p, *, expected=None, migration=False, bad_hash=False, request=REQUEST, table_count=10,
                reviewed=None, previous=None):
        args = [sys.executable, str(helper), "--request", request, "--release", RELEASE,
                "--backup", p.name, "--backup-sha256", "f"*64 if bad_hash else digest(p),
                "--size", str(p.stat().st_size)]
        if migration:
            staged = ops / "release-journals-v2" / request / "candidate" / "migrations" / M040
            staged.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / "migrations" / M040, staged)
            args += ["--migration-file", str(staged), "--migration-sha", H040]
        if previous is not None:
            args += ["--prior-plan-sha", previous]
        if reviewed is not None:
            doc, files = reviewed
            root = ops / "release-journals-v2" / request / "candidate"
            migrations = root / "migrations"
            migrations.mkdir(parents=True, exist_ok=True)
            for name in (M039, M040):
                shutil.copyfile(ROOT / "migrations" / name, migrations / name)
            for name, data in files.items():
                (migrations / name).write_bytes(data)
            payload = json.dumps(doc, sort_keys=True).encode()
            (migrations / "plan.json").write_bytes(payload)
            latest = doc["migrations"][-1]
            args += ["--migration-file", str(root / latest["file"]), "--migration-sha", latest["sha256"],
                     "--plan-sha", hashlib.sha256(payload).hexdigest()]
        r = subprocess.run(args, capture_output=True, text=True, timeout=180)
        if expected is not None:
            assert r.returncode != 0 and expected in r.stderr, (r.returncode, r.stdout, r.stderr)
            assert "TK2M_RECOVERY_REHEARSAL_PASS" not in r.stdout
            return None
        assert r.returncode == 0, (r.stdout, r.stderr)
        prefix = "TK2M_RECOVERY_REHEARSAL_PASS "
        assert r.stdout.startswith(prefix)
        v = json.loads(r.stdout[len(prefix):])
        assert v["request"] == request and v["release"] == RELEASE
        assert v["sha256"] == digest(p) and v["size"] == p.stat().st_size
        assert v["source"] == SOURCE and v["recovery"] == TARGET
        assert v["rowCountsVerified"] and v["cleaned"] and v["tableCount"] == table_count
        assert v["viewsVerified"] and v["viewCount"] == 2
        return v

    p = backup("synthetic", dump)
    v = attempt(p)
    assert v["migration"] is None
    empty()
    print("PASS exact restricted MariaDB backup restore, table counts, mapped DEFINER/INVOKER views and cleanup", flush=True)

    # MariaDB emits these exact CHECK forms after migration 042. Restore
    # a real synthetic table with both constraints, preserving their meaning.
    db("""CREATE TABLE tk2m_staff_priorities (
      priority_rank TINYINT NOT NULL, source_kind ENUM('manual','task') NOT NULL,
      source_id BIGINT NULL,
      CONSTRAINT ck_tk2m_priority_rank CHECK (priority_rank BETWEEN 1 AND 3),
      CONSTRAINT ck_tk2m_priority_source CHECK ((source_kind='manual' AND source_id IS NULL) OR (source_kind<>'manual' AND source_id IS NOT NULL AND source_id>0))
    ) ENGINE=InnoDB; INSERT INTO tk2m_staff_priorities VALUES (1,'manual',NULL),(2,'task',42);""", SOURCE)
    priority_dump = run(["docker", "exec", "-e", "MYSQL_PWD=" + ROOT_PASSWORD, CID,
                         "mariadb-dump", "-uroot", "--single-transaction", "--quick", "--routines", "--events", "--triggers", SOURCE])
    attempt(backup("priorities-checks", priority_dump), request=REQUEST + "-priorities", table_count=11)
    empty()
    # Admit only the two canonical expressions on their exact table. The
    # original grammar must continue to reject unreviewed SQL expressions.
    rank = b"CONSTRAINT `ck_tk2m_priority_rank` CHECK (`priority_rank` between 1 and 3)"
    source_check = b"CONSTRAINT `ck_tk2m_priority_source` CHECK (`source_kind` = 'manual' and `source_id` is null or `source_kind` <> 'manual' and `source_id` is not null and `source_id` > 0)"
    for constraint in (rank, source_check):
        assert constraint in priority_dump
        ddl = lambda table, body: b"CREATE TABLE `" + table + b"` (\n" + body + b"\n) ENGINE=InnoDB;"
        module["validate_ddl"](ddl(b"tk2m_staff_priorities", constraint))
        for table, bad in ((b"other_table", constraint),
                           (b"tk2m_staff_priorities", constraint + b";"),
                           (b"tk2m_staff_priorities", constraint.replace(b"3)", b"4)").replace(b"> 0", b"> 1"))):
            try:
                module["validate_ddl"](ddl(table, bad))
                raise AssertionError("unexpected CHECK admitted")
            except refusal:
                pass
    db("DROP TABLE tk2m_staff_priorities;", SOURCE)
    print("PASS real MariaDB 042 priority CHECK restore and exact negative constraints", flush=True)

    tampered = dump.replace(b"DEFINER=\x60root\x60@\x60localhost\x60", b"DEFINER=\x60foreign\x60@\x60localhost\x60", 1)
    assert tampered != dump
    attempt(backup("wrong-definer", tampered), expected="unreviewed source view definer", request=REQUEST + "-definer")
    empty()

    attempt(p, expected="recovery request already completed")
    v = attempt(p, migration=True, request=REQUEST + "-migration")
    assert v["migration"] == {"file": M040, "sha256": H040, "status": "applied"}
    empty()
    print("PASS exact 040 additive DDL and ledger rehearsal on isolated restored fixture", flush=True)

    # Real already-applied backup, not a mocked schema or ledger.
    migration_ddl = (ROOT / "migrations" / M040).read_text()
    db(migration_ddl, SOURCE)
    db("INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES ('"
       + M040 + "','" + H040 + "','fixture');", SOURCE)
    migrated_dump = run(["docker", "exec", "-e", "MYSQL_PWD=" + ROOT_PASSWORD, CID, "mariadb-dump", "-uroot",
                         "--single-transaction", "--quick", "--routines", "--events", "--triggers", SOURCE])
    migrated = backup("synthetic-migrated", migrated_dump)
    v = attempt(migrated, migration=True, request=REQUEST + "-already-applied", table_count=14)
    assert v["migration"] == {"file": M040, "sha256": H040, "status": "already_applied"}
    empty()
    print("PASS actual already-applied 040 restore verifies exact canonical definitions", flush=True)

    # Test the exact read-only shape verifier against actual MariaDB objects
    # inside the existing isolated CI target. Only this disposable target
    # is created/dropped by the root fixture, never by the recovery helper.
    shape = module["verify_040_shape"]
    added = module["ADDED"]
    for old, new, label in [
        ("source_account VARCHAR(40) NOT NULL", "source_account VARCHAR(39) NOT NULL", "type"),
        ("DEFAULT 'pending'", "DEFAULT 'accepted'", "default"),
        ("current_identity_json JSON NOT NULL",
         "current_identity_json LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL", "check"),
    ]:
        assert old in migration_ddl
        db(migration_ddl.replace(old, new, 1), TARGET)
        try:
            shape()
            raise AssertionError("incorrect 040 " + label + " was accepted")
        except module["Refused"] as exc:
            assert "040 exact table definition differs" in str(exc), str(exc)
        finally:
            db("DROP TABLE " + ",".join(qi(n) for n in sorted(added)) + ";", TARGET)
        empty()
    print("PASS actual 040 wrong type/default/missing JSON check refused", flush=True)

    # Exact commissioned helper (only synthetic paths/identities substituted),
    # now exercised with an actual trigger-bearing source backup and subsequent
    # reviewed additive migration. Existing 039/040 history remains intact.
    import copy
    import tk2m_migration_plan as plan
    import test_tk2m_migration_plan as fixtures

    grant("UPDATE, TRIGGER", TARGET)
    first_file = fixtures.FIRST_ID + ".sql"
    second_file = fixtures.SECOND_ID + ".sql"
    first_doc = fixtures.document()
    table_check = ("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() "
                   "AND TABLE_NAME='tk2m_staff_delegations';")
    column_check = ("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() "
                    "AND TABLE_NAME='tk2m_staff_delegations' AND COLUMN_NAME='qa_revision';")
    preserve = ["SELECT id,role,is_active,deleted_at FROM staff_users ORDER BY id;",
                "SELECT id,label FROM customer_accounts ORDER BY id;",
                "SELECT id,account_id FROM clients ORDER BY id;"]
    grant_query = ("SELECT staff_id,capability,granted_role,starts_on,ends_on,granted_by,invalidated_at "
                   "FROM tk2m_staff_delegations ORDER BY staff_id,capability;")
    def check(sql, data):
        return {"sql": sql, "sha256": plan.digest(data)}
    first_doc["migrations"][0]["before"] = [check(table_check,b"0\n")]
    first_doc["migrations"][0]["after"] = [check(table_check,b"1\n"),
        check("SELECT COUNT(*) FROM tk2m_staff_delegations;",b"0\n")]
    first_doc["migrations"][0]["preserve"] = preserve
    actual_plan = ROOT / "migrations" / "plan.json"
    if actual_plan.exists():
        # Rehearse the committed release plan, not a similar synthetic contract.
        committed = json.loads(actual_plan.read_bytes())
        first_doc = copy.deepcopy(committed)
        first_doc["migrations"] = first_doc["migrations"][:1]
        preserve = first_doc["migrations"][0]["preserve"]
        assert (ROOT / "migrations" / first_file).read_bytes() == fixtures.FIRST
        import hashlib
        historical = json.dumps(first_doc, sort_keys=True).encode()
        assert hashlib.sha1(("blob %d\0" % len(historical)).encode()+historical).hexdigest() == "7706de41dd9c759b604b3df6cf0d4cb158e7beba"
        candidate = plan.load_plan(actual_plan.read_bytes(), plan.repository_reader(str(ROOT.resolve())))
        assert candidate[:1] == plan.load_plan(historical, fixtures.read_file)
        assert len(candidate) == 8 and candidate[7].id == "048_repair_cellbase_links" and candidate[6].id == "047_repairs" and candidate[5].id == "046_cellbase_history" and candidate[4].id == "045_owner_priority_note_important" and candidate[3].id == "044_owner_priorities" and candidate[1].id == "042_staff_daily_priorities" and candidate[2].id == "043_merge_proposal_storage"
        prior_042_doc = copy.deepcopy(committed)
        prior_042_doc["migrations"] = prior_042_doc["migrations"][:2]
        prior_042_raw = (json.dumps(prior_042_doc, sort_keys=True, separators=(",", ":")) + "\n").encode()
        assert plan.digest(prior_042_raw) == "f3ad6b7c5cf5294aa432351dc8bcaf4c411af998e1fcb3be51ff6852ef515139"
        print("TK2M_EXACT_COMMITTED_041_PLAN_REHEARSAL", flush=True)
    first_raw = json.dumps(first_doc, sort_keys=True).encode()
    first_sha = plan.digest(first_raw)
    first_files = {first_file: fixtures.FIRST}

    v = attempt(migrated, reviewed=(first_doc,first_files), request=REQUEST + "-generic-first", table_count=14)
    assert v["migration"]["file"] == first_file and v["migration"]["status"] == "applied"
    assert v["migration"]["planSha256"] == first_sha and v["triggersVerified"] and v["triggerCount"] == 1
    empty()
    print("PASS installed recovery helper rehearses exact first reviewed trigger migration", flush=True)

    # Simulate the first verified source release in the disposable fixture.
    db(fixtures.FIRST.decode(), SOURCE)
    db("INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES ('"
       + first_file + "','" + plan.digest(fixtures.FIRST) + "','fixture');", SOURCE)
    db("INSERT INTO tk2m_staff_delegations(staff_id,capability,granted_role,starts_on,granted_by) "
       "VALUES (2,'fixture-report','staff','2026-12-10',1);", SOURCE)
    (prior / "migrations" / first_file).write_bytes(fixtures.FIRST)
    (prior / "migrations" / "plan.json").write_bytes(first_raw)
    trigger_dump = run(["docker", "exec", "-e", "MYSQL_PWD=" + ROOT_PASSWORD, CID, "mariadb-dump",
                        "-uroot", "--single-transaction", "--quick", "--routines", "--events", "--triggers", SOURCE])
    assert b"tk2m_delegations_invalidate_staff" in trigger_dump and b"DELIMITER ;;" in trigger_dump
    print("TK2M_SYNTHETIC_041_TABLE_DDL " + repr(db("SHOW CREATE TABLE tk2m_staff_delegations;",SOURCE)),flush=True)
    trigger_backup = backup("synthetic-trigger-baseline", trigger_dump)
    grant_before = db(grant_query, SOURCE)
    v = attempt(trigger_backup, previous=first_sha, request=REQUEST + "-trigger-codeonly", table_count=15)
    assert v["migration"] is None and v["triggerCount"] == 1 and v["priorPlanSha256"] == first_sha
    empty()
    print("PASS actual trigger-bearing backup restored for subsequent code-only release", flush=True)

    second_doc = copy.deepcopy(first_doc)
    second = fixtures.descriptor(fixtures.SECOND_ID,fixtures.SECOND,[])
    second["before"] = [check(column_check,b"0\n")]
    second["after"] = [check(column_check,b"1\n")]
    second["preserve"] = preserve + [grant_query]
    second_doc["migrations"].append(second)
    v = attempt(trigger_backup, previous=first_sha, reviewed=(second_doc,{**first_files,second_file:fixtures.SECOND}),
                request=REQUEST + "-generic-second", table_count=15)
    assert v["migration"]["file"] == second_file and v["triggerCount"] == 1 and v["triggersVerified"]
    assert len(v["migration"]["preservationSha256"]) == len(preserve)+1
    assert db(grant_query, SOURCE) == grant_before
    empty()
    print("PASS actual recovery helper rehearses subsequent migration with historical trigger and grant preserved", flush=True)

    invalid = trigger_dump.replace(b"DEFINER=\x60root\x60@\x60localhost\x60*/ /*!50003 TRIGGER",
                                    b"DEFINER=\x60foreign\x60@\x60localhost\x60*/ /*!50003 TRIGGER",1)
    assert invalid != trigger_dump
    attempt(backup("wrong-trigger-definer",invalid),previous=first_sha,expected="unreviewed source trigger envelope",
            request=REQUEST+"-wrong-trigger-definer")
    empty()
    invalid = trigger_dump.replace(b"SET invalidated_at=UTC_TIMESTAMP(6)",b"SET invalidated_at=NULL",1)
    assert invalid != trigger_dump
    attempt(backup("wrong-trigger-body",invalid),previous=first_sha,expected="dumped trigger differs",
            request=REQUEST+"-wrong-trigger-body")
    empty()
    attempt(trigger_backup,expected="prior migration plan approval absent",request=REQUEST+"-trigger-without-plan")
    empty()
    print("PASS unreviewed trigger definer/body and absent historical plan refused before import", flush=True)
    # Exact successive production plans, in a disposable fixture only.
    # Preserve existing 041/042 rows and all business table checksums while
    # the new three-table proposal schema is rehearsed in isolation.
    if actual_plan.exists():
        prior_042 = committed["migrations"][1]
        file_042 = prior_042["file"].rsplit("/", 1)[-1]
        sql_042 = (ROOT / prior_042["file"]).read_bytes()
        assert plan.digest(sql_042) == prior_042["sha256"]
        latest = committed["migrations"][2]
        file_043 = latest["file"].rsplit("/", 1)[-1]
        sql_043 = (ROOT / latest["file"]).read_bytes()
        assert plan.digest(sql_043) == latest["sha256"]
        db("CREATE TABLE staff_tasks(id INT PRIMARY KEY) ENGINE=InnoDB;"
           "CREATE TABLE tk2m_upgrade_worklist_items(id INT PRIMARY KEY) ENGINE=InnoDB;"
           "CREATE TABLE staff_attention_acknowledgments(id INT PRIMARY KEY) ENGINE=InnoDB;"
           "INSERT INTO staff_tasks VALUES(1); INSERT INTO tk2m_upgrade_worklist_items VALUES(2);"
           "INSERT INTO staff_attention_acknowledgments VALUES(3);", SOURCE)
        def source_dump():
            return run(["docker", "exec", "-e", "MYSQL_PWD=" + ROOT_PASSWORD, CID,
                        "mariadb-dump", "-uroot", "--single-transaction", "--quick",
                        "--routines", "--events", "--triggers", SOURCE])
        before_042 = backup("exact-before-042", source_dump())
        receipt_042 = attempt(before_042, previous=first_sha,
            reviewed=(prior_042_doc, {**first_files, file_042: sql_042}),
            request=REQUEST+"-exact-prior-042", table_count=18)
        assert receipt_042["migration"]["newTables"] == ["tk2m_priority_audit","tk2m_staff_priorities"]
        assert receipt_042["triggerCount"] == 1 and receipt_042["triggersVerified"]
        empty()
        db(sql_042.decode(), SOURCE)
        db("INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES ('"
           + file_042 + "','" + prior_042["sha256"] + "','fixture');"
           "INSERT INTO tk2m_staff_priorities(staff_id,planned_for,priority_rank,source_kind,title)"
           " VALUES(2,'2026-12-11',1,'manual','Synthetic priority');"
           "INSERT INTO tk2m_priority_audit(staff_id,actor_staff_id,business_day,context_kind,view_id,event_type)"
           " VALUES(2,2,'2026-12-11','my_day','00000000-0000-4000-8000-000000000001','displayed');", SOURCE)
        (prior / "migrations" / file_042).write_bytes(sql_042)
        (prior / "migrations" / "plan.json").write_bytes(prior_042_raw)
        snapshot_query = ("SELECT id,staff_id,planned_for,priority_rank,source_kind,source_id,state FROM tk2m_staff_priorities ORDER BY id;"
                          "SELECT * FROM tk2m_priority_audit ORDER BY id;")
        snapshot = db(snapshot_query, SOURCE)
        prior_043 = dict(committed,migrations=committed["migrations"][:3])
        protected_backup = backup("exact-before-043", source_dump())
        v = attempt(protected_backup, previous=plan.digest(prior_042_raw),
            reviewed=(prior_043, {**first_files,file_042:sql_042,file_043:sql_043}),
            request=REQUEST+"-exact-043", table_count=20)
        assert v["migration"]["file"] == file_043 and v["migration"]["status"] == "applied"
        assert v["migration"]["newTables"] == ["tk2m_merge_case_locks","tk2m_merge_proposal_history","tk2m_merge_proposals"]
        assert v["triggerCount"] == 1 and v["triggersVerified"]
        assert db(snapshot_query, SOURCE) == snapshot
        assert db(grant_query, SOURCE) == grant_before
        assert db("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('tk2m_merge_case_locks','tk2m_merge_proposals','tk2m_merge_proposal_history');", SOURCE) == "0"
        empty()
        print("TK2M_EXACT_043_REHEARSAL_PRESERVES_PRIORITIES_GRANTS_AND_CUSTOMER_DATA_PASS", flush=True)
        raw_043 = (json.dumps(prior_043, sort_keys=True, separators=(",", ":")) + "\n").encode()
        (prior / "migrations" / file_043).write_bytes(sql_043)
        (prior / "migrations" / "plan.json").write_bytes(raw_043)
        db(sql_043.decode(), SOURCE)
        db("INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES ('" + file_043 + "','" + latest["sha256"] + "','fixture');", SOURCE)
        m = committed["migrations"][3]
        data = (ROOT / m["file"]).read_bytes()
        assert plan.digest(data) == m["sha256"]
        prior_044 = dict(committed, migrations=committed["migrations"][:4])
        v = attempt(backup("exact-before-044", source_dump()), previous=plan.digest(raw_043),
            reviewed=(prior_044, {**first_files,file_042:sql_042,file_043:sql_043,"044_owner_priorities.sql":data}),
            request=REQUEST+"-exact-044", table_count=23)
        assert v["migration"]["newTables"] == ["tk2m_owner_priorities"] and v["migration"]["status"] == "applied"
        assert db(snapshot_query, SOURCE) == snapshot and db(grant_query, SOURCE) == grant_before
        empty()
        # Exact 045: first additive ALTER on an existing, populated table.
        raw_044 = (json.dumps(prior_044, sort_keys=True, separators=(",", ":")) + "\n").encode()
        (prior / "migrations" / "044_owner_priorities.sql").write_bytes(data)
        (prior / "migrations" / "plan.json").write_bytes(raw_044)
        db(data.decode(), SOURCE)
        db("INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES ('044_owner_priorities.sql','" + m["sha256"] + "','fixture');"
           "INSERT INTO tk2m_owner_priorities(sender_id,request_id,staff_id,instruction,due_on) VALUES (1,'00000000-0000-4000-8000-000000000045',2,'Synthetic owner priority','2026-12-17');", SOURCE)
        owner_query = "SELECT id,sender_id,request_id,staff_id,instruction,due_on,assigned_at,read_at,acknowledged_at,started_at,completed_at FROM tk2m_owner_priorities ORDER BY id;"
        owner_before = db(owner_query, SOURCE)
        m5 = committed["migrations"][4]
        data5 = (ROOT / m5["file"]).read_bytes()
        assert plan.digest(data5) == m5["sha256"]
        prior_045 = copy.deepcopy(committed)
        prior_045["migrations"] = prior_045["migrations"][:5]
        v = attempt(backup("exact-before-045", source_dump()), previous=plan.digest(raw_044),
            reviewed=(prior_045, {**first_files,file_042:sql_042,file_043:sql_043,"044_owner_priorities.sql":data,
                                  "045_owner_priority_note_important.sql":data5}),
            request=REQUEST+"-exact-045", table_count=24)
        assert v["migration"]["newTables"] == [] and v["migration"]["status"] == "applied"
        assert set(v["migration"]["beforeSchemaSha256"]) == {"tk2m_owner_priorities"}
        assert v["migration"]["beforeSchemaSha256"] != v["migration"]["afterSchemaSha256"]
        assert db(owner_query, SOURCE) == owner_before and db(snapshot_query, SOURCE) == snapshot
        assert db("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='tk2m_owner_priorities' AND COLUMN_NAME IN ('waiting_note','important');", SOURCE) == "0"
        empty()
        print("TK2M_EXACT_045_RECOVERY_REHEARSAL_ADDITIVE_ALTER_PRESERVES_OWNER_PRIORITIES_PASS", flush=True)
        # Exact 046: ten new empty Cellbase history tables; populated tables keep exact rows.
        raw_045 = (json.dumps(prior_045, sort_keys=True, separators=(",", ":")) + "\n").encode()
        (prior / "migrations" / "045_owner_priority_note_important.sql").write_bytes(data5)
        (prior / "migrations" / "plan.json").write_bytes(raw_045)
        db(data5.decode(), SOURCE)
        db("INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES ('045_owner_priority_note_important.sql','" + m5["sha256"] + "','fixture');", SOURCE)
        owner_full = "SELECT id,sender_id,request_id,staff_id,instruction,due_on,important,waiting_note FROM tk2m_owner_priorities ORDER BY id;"
        owner_full_before = db(owner_full, SOURCE)
        m6 = committed["migrations"][5]
        data6 = (ROOT / m6["file"]).read_bytes()
        assert plan.digest(data6) == m6["sha256"]
        prior_046 = copy.deepcopy(committed)
        prior_046["migrations"] = prior_046["migrations"][:6]
        v = attempt(backup("exact-before-046", source_dump()), previous=plan.digest(raw_045),
            reviewed=(prior_046, {**first_files,file_042:sql_042,file_043:sql_043,"044_owner_priorities.sql":data,
                                  "045_owner_priority_note_important.sql":data5,"046_cellbase_history.sql":data6}),
            request=REQUEST+"-exact-046", table_count=24)
        assert v["migration"]["status"] == "applied"
        assert sorted(v["migration"]["newTables"]) == ["tk2m_cb_claims","tk2m_cb_customer_links","tk2m_cb_customers","tk2m_cb_devices","tk2m_cb_imeis","tk2m_cb_import_runs","tk2m_cb_invoice_lines","tk2m_cb_invoices","tk2m_cb_orders","tk2m_cb_repairs"]
        assert db(owner_full, SOURCE) == owner_full_before and db(snapshot_query, SOURCE) == snapshot
        assert db("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE 'tk2m_cb%';", SOURCE) == "0"
        empty()
        print("TK2M_EXACT_046_RECOVERY_REHEARSAL_NEW_EMPTY_CELLBASE_TABLES_PRESERVES_ROWS_PASS", flush=True)
        # Exact 047: four new empty Repairs tables; Cellbase history and populated tables keep exact rows.
        raw_046 = (json.dumps(prior_046, sort_keys=True, separators=(",", ":")) + "\n").encode()
        (prior / "migrations" / "046_cellbase_history.sql").write_bytes(data6)
        (prior / "migrations" / "plan.json").write_bytes(raw_046)
        db(data6.decode(), SOURCE)
        db("INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES ('046_cellbase_history.sql','" + m6["sha256"] + "','fixture');", SOURCE)
        db("INSERT INTO tk2m_cb_repairs(cellbase_id,customer_name,imei,ticket_status,import_run_id,imported_at) VALUES (1,'Synthetic','350000000000011','Collected',1,'2026-12-19 00:00:00');"
           "INSERT INTO tk2m_cb_customer_links(cb_customer_id,client_id,account_id,match_method,match_state,import_run_id,created_at,updated_at) VALUES (1,NULL,NULL,'none','none',1,'2026-12-19 00:00:00','2026-12-19 00:00:00');", SOURCE)
        cb_full = "SELECT cellbase_id,customer_name,imei,ticket_status FROM tk2m_cb_repairs ORDER BY cellbase_id;"
        cb_before = db(cb_full, SOURCE)
        m7 = committed["migrations"][6]
        data7 = (ROOT / m7["file"]).read_bytes()
        assert plan.digest(data7) == m7["sha256"]
        prior_047 = copy.deepcopy(committed)
        prior_047["migrations"] = prior_047["migrations"][:7]
        v = attempt(backup("exact-before-047", source_dump()), previous=plan.digest(raw_046),
            reviewed=(prior_047, {**first_files,file_042:sql_042,file_043:sql_043,"044_owner_priorities.sql":data,
                                  "045_owner_priority_note_important.sql":data5,"046_cellbase_history.sql":data6,
                                  "047_repairs.sql":data7}),
            request=REQUEST+"-exact-047", table_count=34)
        assert v["migration"]["status"] == "applied"
        assert sorted(v["migration"]["newTables"]) == ["tk2m_loan_devices","tk2m_repair_events","tk2m_repair_suppliers","tk2m_repairs"]
        assert db(cb_full, SOURCE) == cb_before and db(owner_full, SOURCE) == owner_full_before and db(snapshot_query, SOURCE) == snapshot
        assert db("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE 'tk2m_repair%';", SOURCE) == "0"
        empty()
        print("TK2M_EXACT_047_RECOVERY_REHEARSAL_NEW_EMPTY_REPAIRS_TABLES_PRESERVES_ROWS_PASS", flush=True)
        # Exact 048: one new empty link table; Repairs rows, Cellbase history and populated tables keep exact rows.
        raw_047 = (json.dumps(prior_047, sort_keys=True, separators=(",", ":")) + "\n").encode()
        (prior / "migrations" / "047_repairs.sql").write_bytes(data7)
        (prior / "migrations" / "plan.json").write_bytes(raw_047)
        db(data7.decode(), SOURCE)
        db("INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES ('047_repairs.sql','" + m7["sha256"] + "','fixture');", SOURCE)
        db("INSERT INTO tk2m_repairs(customer_name,fault_description,status,booked_by,booked_at,updated_at) VALUES ('Synthetic','Synthetic fault','booked_in',1,'2026-12-19 00:00:00','2026-12-19 00:00:00');"
           "INSERT INTO tk2m_repair_events(repair_id,kind,to_status,note,staff_id,created_at) VALUES (1,'created','booked_in','Synthetic',1,'2026-12-19 00:00:00');", SOURCE)
        rp_full = "SELECT id,customer_name,status,revision FROM tk2m_repairs ORDER BY id;"
        rp_before = db(rp_full, SOURCE)
        m8 = committed["migrations"][7]
        data8 = (ROOT / m8["file"]).read_bytes()
        assert plan.digest(data8) == m8["sha256"]
        v = attempt(backup("exact-before-048", source_dump()), previous=plan.digest(raw_047),
            reviewed=(committed, {**first_files,file_042:sql_042,file_043:sql_043,"044_owner_priorities.sql":data,
                                  "045_owner_priority_note_important.sql":data5,"046_cellbase_history.sql":data6,
                                  "047_repairs.sql":data7,"048_repair_cellbase_links.sql":data8}),
            request=REQUEST+"-exact-048", table_count=38)
        assert v["migration"]["status"] == "applied"
        assert sorted(v["migration"]["newTables"]) == ["tk2m_repair_cellbase_links"]
        assert db(rp_full, SOURCE) == rp_before and db(cb_full, SOURCE) == cb_before and db(owner_full, SOURCE) == owner_full_before and db(snapshot_query, SOURCE) == snapshot
        assert db("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='tk2m_repair_cellbase_links';", SOURCE) == "0"
        empty()
        print("TK2M_EXACT_048_RECOVERY_REHEARSAL_NEW_EMPTY_REPAIR_LINK_TABLE_PRESERVES_ROWS_PASS", flush=True)
    print("TK2M_ACTUAL_RECOVERY_HELPER_REUSABLE_TRIGGER_PLAN_PASS", flush=True)
    # Remaining legacy refusal cases deliberately use the pre-plan fixture.
    (prior / "migrations" / "plan.json").unlink()

    attempt(p, expected="exact backup digest", bad_hash=True, request=REQUEST + "-digest")
    empty()
    print("PASS wrong backup digest refused before import", flush=True)

    db("CREATE TABLE retained_fixture(id INT PRIMARY KEY) ENGINE=InnoDB; INSERT INTO retained_fixture VALUES (9);", TARGET)
    attempt(p, expected="recovery schema not empty", request=REQUEST + "-nonempty")
    assert db("SELECT id FROM retained_fixture;", TARGET) == "9"
    db("DROP TABLE retained_fixture;", TARGET)
    print("PASS nonempty recovery target retained and refused", flush=True)

    grant("SELECT", OTHER)
    attempt(p, expected="non-exclusive recovery grant", request=REQUEST + "-foreign")
    empty()
    db("REVOKE SELECT ON " + scope(OTHER) + " FROM '" + USER + "'@'localhost';")
    print("PASS unrelated schema privilege refused before import", flush=True)

    unsupported = dump.replace(b"-- Dump completed", b"USE " + SOURCE.encode() + b";\n-- Dump completed", 1)
    attempt(backup("unsupported", unsupported), expected="unsupported table-only dump format", request=REQUEST + "-unsupported")
    empty()
    print("PASS cross-schema dump directive refused before import", flush=True)

    # A concurrent cooperating entry refuses before touching the target.
    with (ops / "recovery-rehearsal.lock").open("r+b") as held:
        fcntl.flock(held.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        attempt(p, expected="recovery rehearsal already running", request=REQUEST + "-overlap")
    empty()
    # Valid grammar but deliberate duplicate-key failure: retain and quarantine,
    # never assume partial import or a timed-out server operation is settled.
    duplicate = dump.replace(b"-- Dump completed",
                             b"INSERT INTO \x60customer_accounts\x60 VALUES (1,'duplicate',NULL);\n-- Dump completed", 1)
    attempt(backup("partial-failure", duplicate), expected="isolated dump import failed", request=REQUEST + "-partial")
    assert (ops / "recovery-rehearsal.active").is_file()
    retained = db("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='" + TARGET + "';")
    assert int(retained) > 0
    attempt(p, expected="unresolved recovery attempt", request=REQUEST + "-later")
    assert db("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='" + TARGET + "';") == retained
    print("PASS actual failed import retained and quarantined; later attempt refused", flush=True)

    assert db("SELECT id,label FROM customer_accounts ORDER BY id; SELECT * FROM clients ORDER BY id;", SOURCE) == before
    assert db("SELECT id FROM sentinel;", OTHER) == "77"
    print("TK2M_REAL_RESTRICTED_RECOVERY_REHEARSAL_PASS 11 scenarios synthetic MariaDB only", flush=True)


# Kloka PR28 (067ab6bf) database lifecycle, transferred as a TEST ONLY.
# This runs against the same disposable GitHub Actions MariaDB service.
# No cPanel/UAPI/host connection or production deployment is exercised.
def kloka_database_lifecycle_fixture():
    source = "tk2m_kloka_source_qa"
    recovery = "tk2m_kloka_restore_qa"
    source_user = "tk2m_kloka_src_qa"
    recovery_user = "tk2m_kloka_rec_qa"
    pairs = ((source, source_user, "synthetic-kloka-source-fixture-only"),
             (recovery, recovery_user, "synthetic-kloka-recovery-fixture-only"))
    old_schemas = set(db("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA;").splitlines())
    old_users = set(db("SELECT CONCAT(User,'@',Host) FROM mysql.user;").splitlines())
    old_grants = db("SELECT * FROM mysql.db ORDER BY Host,Db,User;")
    assert all(s not in old_schemas and u + "@localhost" not in old_users for s, u, _ in pairs)
    assert db("SELECT id FROM sentinel;", OTHER) == "77"

    def command(program, schema, user, password, options=()):
        args = ["docker", "exec", "-i", "-e", "MYSQL_PWD=" + password, CID,
                program, "--no-defaults", "-u" + user]
        if program == "mariadb":
            args += ["--batch", "--skip-column-names", "--raw", "--database=" + schema]
        return args + list(options)

    def query(pair, sql):
        schema, user, password = pair
        return run(command("mariadb", schema, user, password), sql.encode())

    for schema, user, password in pairs:
        db("CREATE DATABASE " + qi(schema) + ";")
        db("CREATE USER '" + user + "'@'localhost' IDENTIFIED BY '" + password + "';")
        db("GRANT SELECT, INSERT, UPDATE, CREATE, ALTER, INDEX, REFERENCES ON "
           + scope(schema) + " TO '" + user + "'@'localhost';")
        assert query((schema, user, password), "SELECT DATABASE(),CURRENT_USER();") == (
            schema + "\t" + user + "@localhost\n").encode()
        grants = query((schema, user, password), "SHOW GRANTS;").decode().splitlines()
        assert len(grants) == 2 and any("GRANT USAGE ON *.*" in line for line in grants)
        assert any("ON " + scope(schema) + " TO " in line for line in grants), grants
        # Test effective isolation with a real read of the unrelated fixture.
        denied = subprocess.run(command("mariadb", schema, user, password),
                                input=("SELECT id FROM " + qi(OTHER) + ".sentinel;").encode(),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15)
        assert denied.returncode != 0 and re.search(rb"ERROR (1044|1142)", denied.stderr)
    print("PASS Kloka fixture: create two schemas, restricted identities, scoped grants and isolation", flush=True)

    # Same table/row contract and additive correction as the accepted Kloka proof.
    seed = (
        "CREATE TABLE probe_customer(id INT PRIMARY KEY,label VARCHAR(32) NOT NULL) "
        "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;"
        "CREATE TABLE probe_line(id INT PRIMARY KEY,customer_id INT NOT NULL,KEY idx_customer(customer_id),"
        "CONSTRAINT fk_probe_customer FOREIGN KEY(customer_id) REFERENCES probe_customer(id)) "
        "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;"
        "INSERT INTO probe_customer VALUES (1,'synthetic-a'),(2,'synthetic-b');"
        "INSERT INTO probe_line VALUES (10,1),(20,2);")
    read = ("SELECT id,label FROM probe_customer ORDER BY id;"
            "SELECT id,customer_id FROM probe_line ORDER BY id;")
    baseline = b"1\tsynthetic-a\n2\tsynthetic-b\n10\t1\n20\t2\n"
    query(pairs[0], seed)
    assert query(pairs[0], read) == baseline
    assert query(pairs[1], "SHOW TABLES;") == b""

    dump_bytes = run(command("mariadb-dump", *pairs[0], options=(
        "--single-transaction", "--quick", "--compact", "--skip-extended-insert",
        "--skip-set-charset", "--skip-tz-utc", "--skip-add-drop-table",
        "--skip-triggers", "--skip-lock-tables", "--skip-add-locks",
        "--skip-disable-keys", source)))
    assert 0 < len(dump_bytes) <= 65536
    assert not re.search(rb"(?im)^\s*(?:USE|CREATE DATABASE|DROP)\b", dump_bytes)
    with tempfile.TemporaryDirectory(prefix="tk2m-kloka-proof-") as tmp:
        backup_file = Path(tmp) / "mariadb-probe.sql"
        with os.fdopen(os.open(backup_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
            out.write(dump_bytes)
            out.flush()
            os.fsync(out.fileno())
        persisted = backup_file.read_bytes()
        assert backup_file.stat().st_mode & 0o777 == 0o600
        assert persisted == dump_bytes
        assert hashlib.sha256(persisted).digest() == hashlib.sha256(dump_bytes).digest()
        run(command("mariadb", *pairs[1]), persisted)
        assert query(pairs[1], read) == baseline and query(pairs[0], read) == baseline
        print("PASS Kloka fixture: restricted backup, verified persisted bytes and isolated restoration", flush=True)

        correction = ("ALTER TABLE probe_customer ADD COLUMN verified TINYINT NOT NULL DEFAULT 0;"
                      "UPDATE probe_customer SET verified=1 WHERE id=1;")
        checked = "SELECT id,label,verified FROM probe_customer ORDER BY id;"
        result = b"1\tsynthetic-a\t1\n2\tsynthetic-b\t0\n"
        query(pairs[1], correction)
        assert query(pairs[1], checked) == result and query(pairs[1], read) == baseline
        assert query(pairs[0], read) == baseline
        assert query(pairs[0], "SHOW COLUMNS FROM probe_customer LIKE 'verified';") == b""
        query(pairs[0], correction)
        for pair in pairs:
            assert query(pair, checked) == result and query(pair, read) == baseline
            assert query(pair, "SHOW TABLES;") == b"probe_customer\nprobe_line\n"
            assert query(pair, "SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS "
                         "WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_NAME='fk_probe_customer';") == b"1\n"
        assert set(db("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA;").splitlines()) == old_schemas | {source, recovery}
        assert set(db("SELECT CONCAT(User,'@',Host) FROM mysql.user;").splitlines()) == old_users | {
            source_user + "@localhost", recovery_user + "@localhost"}
        assert db("SELECT * FROM mysql.db WHERE User NOT IN ('" + source_user + "','" + recovery_user
                  + "') ORDER BY Host,Db,User;") == old_grants
        assert db("SELECT id FROM sentinel;", OTHER) == "77"
        print("PASS Kloka fixture: rehearse additive column correction, apply to source, preserve rows and neighboring inventory", flush=True)
    # Both new schemas and users are confined to the disposable service and
    # expire with the service. No real hosting resources or credentials used.
    print("TK2M_KLOKA_DATABASE_LIFECYCLE_FIXTURE_PASS", flush=True)


kloka_database_lifecycle_fixture()
