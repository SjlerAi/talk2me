#!/usr/bin/env python3
"""Offline commissioning regression for the NEXT additive TK2M migration.

No database, network or production access. Uses the real committed migration
chain (039/040 anchors, 041 onward) plus a synthetic next `049_qa_commissioning_probe`
that exists only in a temporary directory and is never committed or released.
Proves, for any operator (ChatGPT or Claude):

* the exact DEPLOY `migration` object is derived from committed bytes;
* the server's append-only admission (CLI with --prior-root/--changes) accepts
  exactly one new SQL file plus the modified canonical plan;
* the production recovery helper accepts the additive table/column/index
  dialect and refuses data-changing SQL even when the plan parser accepts it;
* DROP/MODIFY, edited applied migrations, two new migrations, CRLF drift,
  non-canonical plans and wrong plan digests are refused.
"""
import copy
import hashlib
import importlib.util
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import tk2m_migration_plan as plan  # noqa: E402
import tk2m_migration_manifest as manifest  # noqa: E402

ROOT = HERE.parent
PROBE_ID = "049_qa_commissioning_probe"
PROBE_FILE = PROBE_ID + ".sql"
# Same shape as the planned Owner Priorities follow-up (optional note and
# Important flag), plus one new empty table, to cover all commissioned forms.
PROBE_SQL = (b"ALTER TABLE tk2m_owner_priorities ADD COLUMN qa_waiting_note VARCHAR(500) NULL,"
             b" ADD COLUMN qa_important TINYINT(1) NOT NULL DEFAULT 0;\n"
             b"CREATE INDEX idx_tk2m_owner_priorities_qa_important ON tk2m_owner_priorities (qa_important,due_on);\n"
             b"CREATE TABLE tk2m_qa_commissioning_probe (\n"
             b"  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,\n"
             b"  label VARCHAR(80) NOT NULL\n"
             b") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;\n")
COLUMNS = ("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() "
           "AND TABLE_NAME='tk2m_owner_priorities' AND COLUMN_NAME IN ('qa_waiting_note','qa_important');")
TABLE = ("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() "
         "AND TABLE_NAME='tk2m_qa_commissioning_probe';")
OWNER_ROWS = ("SELECT id,sender_id,request_id,staff_id,instruction,due_on,assigned_at,read_at,"
              "acknowledged_at,started_at,completed_at FROM tk2m_owner_priorities ORDER BY id;")


def real_plan():
    return json.loads((ROOT / "migrations" / "plan.json").read_bytes())


def probe_descriptor(sql=PROBE_SQL, ident=PROBE_ID):
    prior = real_plan()["migrations"][-1]
    return {"id": ident, "file": "migrations/" + ident + ".sql", "sha256": plan.digest(sql),
            "before": [{"sql": COLUMNS, "sha256": plan.digest(b"0\n")},
                       {"sql": TABLE, "sha256": plan.digest(b"0\n")}],
            "after": [{"sql": COLUMNS, "sha256": plan.digest(b"2\n")},
                      {"sql": TABLE, "sha256": plan.digest(b"1\n")},
                      {"sql": "SELECT COUNT(*) FROM tk2m_qa_commissioning_probe;", "sha256": plan.digest(b"0\n")}],
            "preserve": list(prior["preserve"]) + ([] if OWNER_ROWS in prior["preserve"] else [OWNER_ROWS]), "triggers": []}


def load_recovery_helper():
    spec = importlib.util.spec_from_file_location("tk2m_recovery_helper", HERE / "tk2m-crm-recovery-rehearsal-v2.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class NextMigrationAdmission(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp()).resolve()
        self.prior = self.tmp / "prior"
        self.cand = self.tmp / "candidate"
        for target in (self.prior, self.cand):
            shutil.copytree(ROOT / "migrations", target / "migrations")

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def write_candidate(self, descriptors, files, canonical=True):
        doc = real_plan()
        doc["migrations"].extend(descriptors)
        for name, data in files.items():
            (self.cand / "migrations" / name).write_bytes(data)
        raw = manifest.canonical(doc) if canonical else json.dumps(doc, indent=2).encode()
        (self.cand / "migrations" / "plan.json").write_bytes(raw)
        return raw

    def cli(self, plan_sha, sql_sha, changes):
        return subprocess.run([sys.executable, str(HERE / "tk2m_migration_plan.py"), "--root", str(self.cand),
                               "--plan-sha256", plan_sha, "--migration-file", PROBE_FILE,
                               "--migration-sha256", sql_sha, "--prior-root", str(self.prior),
                               "--changes", json.dumps(changes)], capture_output=True, timeout=60)

    def test_manifest_object_and_server_admission(self):
        raw = self.write_candidate([probe_descriptor()], {PROBE_FILE: PROBE_SQL})
        obj = manifest.manifest_object(str(self.cand), PROBE_FILE, str(self.prior))
        self.assertEqual(obj, {"file": PROBE_FILE, "sha256": hashlib.sha256(PROBE_SQL).hexdigest(),
                               "plan_sha256": hashlib.sha256(raw).hexdigest(), "owner_approved": True})
        ok = self.cli(obj["plan_sha256"], obj["sha256"],
                      [["M", "migrations/plan.json"], ["A", "migrations/" + PROBE_FILE]])
        self.assertEqual(ok.returncode, 0, ok.stderr)
        described = json.loads(ok.stdout.decode().split(" ", 1)[1])
        self.assertEqual([m["id"] for m in described["migrations"]][-2:], [real_plan()["migrations"][-1]["id"], PROBE_ID])
        wrong = self.cli("0" * 64, obj["sha256"], [["M", "migrations/plan.json"], ["A", "migrations/" + PROBE_FILE]])
        self.assertEqual(wrong.returncode, 1)
        extra = self.cli(obj["plan_sha256"], obj["sha256"],
                         [["M", "migrations/plan.json"], ["A", "migrations/" + PROBE_FILE],
                          ["M", "migrations/044_owner_priorities.sql"]])
        self.assertEqual(extra.returncode, 1)

    def test_recovery_helper_accepts_additive_probe(self):
        self.write_candidate([probe_descriptor()], {PROBE_FILE: PROBE_SQL})
        loaded = plan.load_plan((self.cand / "migrations/plan.json").read_bytes(),
                                plan.repository_reader(str(self.cand)))
        helper = load_recovery_helper()
        baseline = {"staff_users": 2, "tk2m_owner_priorities": 3, "schema_migrations": 6}
        created, changed = helper.reviewed_migration_inventory(plan, loaded[-1], baseline, set())
        self.assertEqual((created, changed), ({"tk2m_qa_commissioning_probe"}, {"tk2m_owner_priorities"}))

    def test_data_changing_sql_passes_parser_but_recovery_refuses(self):
        data_sql = b"INSERT INTO tk2m_owner_priorities (sender_id,request_id,staff_id,instruction,due_on) VALUES (1,'x',2,'y','2099-01-01');\n"
        self.write_candidate([probe_descriptor(data_sql)], {PROBE_FILE: data_sql})
        loaded = plan.load_plan((self.cand / "migrations/plan.json").read_bytes(),
                                plan.repository_reader(str(self.cand)))
        helper = load_recovery_helper()
        with self.assertRaises(helper.Refused):
            helper.reviewed_migration_inventory(plan, loaded[-1], {"tk2m_owner_priorities": 3}, set())

    def test_destructive_sql_refused(self):
        for bad in (b"ALTER TABLE tk2m_owner_priorities DROP COLUMN due_on;\n",
                    b"ALTER TABLE tk2m_owner_priorities MODIFY instruction VARCHAR(10) NOT NULL;\n",
                    b"ALTER TABLE tk2m_owner_priorities ADD COLUMN a INT, DROP COLUMN due_on;\n",
                    b"TRUNCATE TABLE tk2m_owner_priorities;\n",
                    b"INSERT INTO schema_migrations (migration_name,checksum) VALUES ('x','y');\n"):
            self.write_candidate([probe_descriptor(bad)], {PROBE_FILE: bad})
            with self.assertRaises(RuntimeError, msg=bad):
                manifest.manifest_object(str(self.cand), PROBE_FILE, str(self.prior))

    def test_edited_applied_migration_refused(self):
        self.write_candidate([probe_descriptor()], {PROBE_FILE: PROBE_SQL})
        path = self.cand / "migrations" / "044_owner_priorities.sql"
        path.write_bytes(path.read_bytes() + b"-- edited\n")
        with self.assertRaises(RuntimeError):
            manifest.manifest_object(str(self.cand), PROBE_FILE, str(self.prior))

    def test_two_new_migrations_refused(self):
        second_sql = b"CREATE TABLE tk2m_qa_second_probe (id INT PRIMARY KEY) ENGINE=InnoDB;\n"
        second = probe_descriptor(second_sql, "050_qa_second_probe")
        self.write_candidate([probe_descriptor(), second],
                             {PROBE_FILE: PROBE_SQL, "050_qa_second_probe.sql": second_sql})
        with self.assertRaises(RuntimeError):
            manifest.manifest_object(str(self.cand), "050_qa_second_probe.sql", str(self.prior))

    def test_crlf_drift_and_noncanonical_plan_refused(self):
        self.write_candidate([probe_descriptor()], {PROBE_FILE: PROBE_SQL.replace(b"\n", b"\r\n")})
        with self.assertRaises(RuntimeError):
            manifest.manifest_object(str(self.cand), PROBE_FILE, str(self.prior))
        self.write_candidate([probe_descriptor()], {PROBE_FILE: PROBE_SQL}, canonical=False)
        with self.assertRaises(RuntimeError):
            manifest.manifest_object(str(self.cand), PROBE_FILE, str(self.prior))

    def test_real_044_prefix_reproduces_pr464_digests(self):
        doc = real_plan()
        prefix = dict(doc, migrations=[m for m in doc["migrations"] if int(m["id"][:3]) <= 44])
        self.assertEqual(plan.digest(manifest.canonical(prefix)),
                         "bbe661ec08d2a38c72e70ffcbe8fef1d1cce8dc826ee8e14f289b2a2fdf0ee98")
        self.assertEqual(plan.digest((ROOT / "migrations/044_owner_priorities.sql").read_bytes()),
                         "fd2f0767a8e4f2fa6fa7debeb9c4f1c51311be99f50e591145212118eb2e856c")

    def test_real_045_is_append_only_after_live_044(self):
        doc = real_plan()
        ids = [m["id"] for m in doc["migrations"]]
        self.assertEqual(ids[ids.index("044_owner_priorities") + 1], "045_owner_priority_note_important")
        upto = ids.index("045_owner_priority_note_important") + 1
        prefix = dict(doc, migrations=doc["migrations"][:upto - 1])
        through = dict(doc, migrations=doc["migrations"][:upto])
        (self.prior / "migrations" / "plan.json").write_bytes(manifest.canonical(prefix))
        for later in doc["migrations"][upto - 1:]:
            (self.prior / later["file"]).unlink()
        (self.cand / "migrations" / "plan.json").write_bytes(manifest.canonical(through))
        for later in doc["migrations"][upto:]:
            (self.cand / later["file"]).unlink()
        obj = manifest.manifest_object(str(self.cand), "045_owner_priority_note_important.sql", str(self.prior))
        self.assertEqual(obj["plan_sha256"], plan.digest(manifest.canonical(through)))
        loaded = plan.load_plan(manifest.canonical(through), plan.repository_reader(str(self.cand)))
        created, changed = load_recovery_helper().reviewed_migration_inventory(
            plan, loaded[-1], {"tk2m_owner_priorities": 3, "schema_migrations": 7}, set())
        self.assertEqual((created, changed), (set(), {"tk2m_owner_priorities"}))

    def test_real_046_cellbase_history_is_append_only_after_045(self):
        doc = real_plan()
        ids = [m["id"] for m in doc["migrations"]]
        upto = ids.index("046_cellbase_history") + 1
        prefix = dict(doc, migrations=doc["migrations"][:upto - 1])
        through = dict(doc, migrations=doc["migrations"][:upto])
        (self.prior / "migrations" / "plan.json").write_bytes(manifest.canonical(prefix))
        for later in doc["migrations"][upto - 1:]:
            (self.prior / later["file"]).unlink()
        (self.cand / "migrations" / "plan.json").write_bytes(manifest.canonical(through))
        for later in doc["migrations"][upto:]:
            (self.cand / later["file"]).unlink()
        obj = manifest.manifest_object(str(self.cand), "046_cellbase_history.sql", str(self.prior))
        self.assertEqual(obj["plan_sha256"], plan.digest(manifest.canonical(through)))
        loaded = plan.load_plan(manifest.canonical(through), plan.repository_reader(str(self.cand)))
        baseline = {"clients": 5, "customer_accounts": 3, "tk2m_owner_priorities": 3, "schema_migrations": 8}
        created, changed = load_recovery_helper().reviewed_migration_inventory(plan, loaded[-1], baseline, set())
        self.assertEqual(changed, set())
        self.assertEqual(created, {"tk2m_cb_import_runs", "tk2m_cb_customers", "tk2m_cb_imeis", "tk2m_cb_repairs",
                                   "tk2m_cb_orders", "tk2m_cb_invoices", "tk2m_cb_invoice_lines", "tk2m_cb_devices",
                                   "tk2m_cb_claims", "tk2m_cb_customer_links"})

    def test_real_047_repairs_is_append_only_after_046(self):
        doc = real_plan()
        ids = [m["id"] for m in doc["migrations"]]
        upto = ids.index("047_repairs") + 1
        prefix = dict(doc, migrations=doc["migrations"][:upto - 1])
        through = dict(doc, migrations=doc["migrations"][:upto])
        (self.prior / "migrations" / "plan.json").write_bytes(manifest.canonical(prefix))
        for later in doc["migrations"][upto - 1:]:
            (self.prior / later["file"]).unlink()
        (self.cand / "migrations" / "plan.json").write_bytes(manifest.canonical(through))
        for later in doc["migrations"][upto:]:
            (self.cand / later["file"]).unlink()
        obj = manifest.manifest_object(str(self.cand), "047_repairs.sql", str(self.prior))
        self.assertEqual(obj["plan_sha256"], plan.digest(manifest.canonical(through)))
        loaded = plan.load_plan(manifest.canonical(through), plan.repository_reader(str(self.cand)))
        baseline = {"clients": 5, "customer_accounts": 3, "tk2m_cb_repairs": 4, "tk2m_cb_customer_links": 4,
                    "schema_migrations": 9}
        created, changed = load_recovery_helper().reviewed_migration_inventory(plan, loaded[-1], baseline, set())
        self.assertEqual(changed, set())
        self.assertEqual(created, {"tk2m_repair_suppliers", "tk2m_loan_devices", "tk2m_repairs", "tk2m_repair_events"})

    def test_real_048_repair_cellbase_links_is_append_only_after_047(self):
        doc = real_plan()
        self.assertEqual(doc["migrations"][-1]["id"], "048_repair_cellbase_links")
        prefix = dict(doc, migrations=doc["migrations"][:-1])
        (self.prior / "migrations" / "plan.json").write_bytes(manifest.canonical(prefix))
        (self.prior / "migrations" / "048_repair_cellbase_links.sql").unlink()
        obj = manifest.manifest_object(str(ROOT), "048_repair_cellbase_links.sql", str(self.prior))
        self.assertEqual(obj["plan_sha256"], plan.digest((ROOT / "migrations/plan.json").read_bytes()))
        loaded = plan.load_plan((ROOT / "migrations/plan.json").read_bytes(), plan.repository_reader(str(ROOT)))
        baseline = {"clients": 5, "customer_accounts": 3, "tk2m_cb_repairs": 4, "tk2m_cb_customer_links": 4,
                    "tk2m_repairs": 2, "tk2m_repair_events": 3, "tk2m_repair_suppliers": 1, "tk2m_loan_devices": 1,
                    "schema_migrations": 10}
        created, changed = load_recovery_helper().reviewed_migration_inventory(plan, loaded[-1], baseline, set())
        self.assertEqual(changed, set())
        self.assertEqual(created, {"tk2m_repair_cellbase_links"})


if __name__ == "__main__":
    result = unittest.main(exit=False, verbosity=2).result
    if not result.wasSuccessful():
        sys.exit(1)
    print("TK2M_NEXT_MIGRATION_ADMISSION_AND_RECOVERY_DIALECT_PASS")
