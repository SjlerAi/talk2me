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
db("CREATE DATABASE " + qi(SOURCE) + "; CREATE DATABASE " + qi(TARGET) + "; CREATE DATABASE "
   + qi(OTHER) + "; CREATE USER '" + USER + "'@'localhost' IDENTIFIED BY '" + PASSWORD + "';")
grant("SELECT, INSERT, CREATE, DROP, REFERENCES, INDEX, ALTER, LOCK TABLES", TARGET)
db("""
CREATE TABLE customer_accounts (id INT PRIMARY KEY,label VARCHAR(120) NOT NULL) ENGINE=InnoDB;
CREATE TABLE clients (id INT PRIMARY KEY,account_id INT NOT NULL,FOREIGN KEY(account_id) REFERENCES customer_accounts(id)) ENGINE=InnoDB;
CREATE TABLE fixed_accounts (id INT PRIMARY KEY) ENGINE=InnoDB;
CREATE TABLE staff_users (id INT PRIMARY KEY) ENGINE=InnoDB;
CREATE TABLE schema_migrations (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 migration_name VARCHAR(255) NOT NULL UNIQUE,checksum CHAR(64) NOT NULL,
 application_version VARCHAR(50),applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;
INSERT INTO customer_accounts VALUES (1,'synthetic, (a) and quote ''example'''),(2,'synthetic two');
INSERT INTO clients VALUES (10,1),(20,2);
INSERT INTO staff_users VALUES (1);
""", SOURCE)
db((ROOT / "migrations" / M039).read_text(), SOURCE)
db("INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES ('"
   + M039 + "','" + H039 + "','fixture');", SOURCE)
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
        'CLIENT = "/bin/mariadb"': 'CLIENT = "' + str(wrapper) + '"',
        'SOURCE = "talk_crm_stage"': 'SOURCE = "' + SOURCE + '"',
        'RECOVERY = "talk_crm_recovery"': 'RECOVERY = "' + TARGET + '"',
        'USER = "talk_crm_recover"': 'USER = "' + USER + '"',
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

    def attempt(p, *, expected=None, migration=False, bad_hash=False, request=REQUEST, table_count=10):
        args = [sys.executable, str(helper), "--request", request, "--release", RELEASE,
                "--backup", p.name, "--backup-sha256", "f"*64 if bad_hash else digest(p),
                "--size", str(p.stat().st_size)]
        if migration:
            staged = ops / "release-journals-v2" / request / "candidate" / "migrations" / M040
            staged.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / "migrations" / M040, staged)
            args += ["--migration-file", str(staged), "--migration-sha", H040]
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
        return v

    p = backup("synthetic", dump)
    v = attempt(p)
    assert v["migration"] is None
    empty()
    print("PASS exact restricted MariaDB backup restore, all table row counts, cleanup", flush=True)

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
                             b"INSERT INTO \x60customer_accounts\x60 VALUES (1,'duplicate');\n-- Dump completed", 1)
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
