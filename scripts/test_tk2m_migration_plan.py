"""Offline migration-admission regression; no database or network access."""
import copy
import json
import pathlib
import unittest

import tk2m_migration_plan as plan

ROOT = pathlib.Path(__file__).resolve().parent.parent
# Exact PR383 source snapshot for parser/contract testing only. It is not
# installed or discovered as a migration in this branch.
FIRST = "-- Additive permission grants only; no default grants, no role or customer changes.\n-- Requires separate guarded production migration/recovery approval.\nCREATE TABLE IF NOT EXISTS tk2m_staff_delegations (\n  staff_id BIGINT UNSIGNED NOT NULL,\n  capability VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,\n  granted_role VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,\n  starts_on DATE NOT NULL,\n  ends_on DATE NULL,\n  granted_by BIGINT UNSIGNED NULL,\n  granted_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  invalidated_at DATETIME(6) NULL,\n  PRIMARY KEY (staff_id, capability),\n  KEY idx_tk2m_delegation_grantor (granted_by),\n  CONSTRAINT fk_tk2m_delegation_staff FOREIGN KEY (staff_id) REFERENCES staff_users(id) ON DELETE CASCADE,\n  CONSTRAINT fk_tk2m_delegation_grantor FOREIGN KEY (granted_by) REFERENCES staff_users(id) ON DELETE SET NULL,\n  CONSTRAINT ck_tk2m_delegation_dates CHECK (ends_on IS NULL OR ends_on >= starts_on)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;\n\n-- Single-statement triggers avoid delimiter/split ambiguity. Explicitly verify\n-- trigger definitions and restore behavior in the separately approved migration.\n-- A deactivation, deletion marker or role change must never allow an old grant\n-- to revive on later reactivation. Owner eligibility loss invalidates grants issued.\nCREATE TRIGGER IF NOT EXISTS tk2m_delegations_invalidate_staff\nAFTER UPDATE ON staff_users FOR EACH ROW\nUPDATE tk2m_staff_delegations\nSET invalidated_at=UTC_TIMESTAMP(6)\nWHERE invalidated_at IS NULL\n  AND (staff_id=NEW.id OR granted_by=NEW.id)\n  AND (NOT (OLD.role <=> NEW.role)\n       OR NOT (OLD.is_active <=> NEW.is_active)\n       OR NOT (OLD.deleted_at <=> NEW.deleted_at));\n".encode("utf-8")
SECOND = b"ALTER TABLE tk2m_staff_delegations ADD COLUMN qa_revision INT NOT NULL DEFAULT 0;\n"
FIRST_ID = "041_staff_delegations"
SECOND_ID = "042_fixture_revision"
FILES = {"migrations/" + FIRST_ID + ".sql": FIRST, "migrations/" + SECOND_ID + ".sql": SECOND}
TRIGGER = next(s for s in plan.statements(FIRST.decode()) if plan.words(s)[:2] == ["CREATE", "TRIGGER"])


def read_file(name):
    if name in FILES:
        return FILES[name]
    return (ROOT / name).read_bytes()


def descriptor(name, data, triggers):
    check = {"sql": "SELECT 1;", "sha256": plan.digest(b"1\n")}
    return {"id": name, "file": "migrations/" + name + ".sql", "sha256": plan.digest(data),
            "before": [check], "after": [check],
            "preserve": ["SELECT id,role FROM staff_users ORDER BY id;"], "triggers": triggers}


def document():
    trigger = {"name": "tk2m_delegations_invalidate_staff", "table": "staff_users",
               "target": "tk2m_staff_delegations", "timing": "AFTER", "event": "UPDATE",
               "sha256": plan.digest(TRIGGER.encode())}
    return {"version": 1, "engine": "MariaDB",
            "baseline": [{"file": n, "sha256": s} for n, s in plan.BASELINE],
            "migrations": [descriptor(FIRST_ID, FIRST, [trigger])]}


def raw(doc):
    return json.dumps(doc, sort_keys=True).encode("utf-8")


def admit(old, new, changes, old_reader=read_file, new_reader=read_file, expected=None):
    payload = raw(new)
    return plan.admit_release(None if old is None else raw(old), payload,
                              old_reader, new_reader, changes,
                              plan.digest(payload) if expected is None else expected)


def changes(name, first=False):
    return [("A" if first else "M", plan.PLAN_PATH), ("A", "migrations/" + name + ".sql")]


class MigrationPlanTests(unittest.TestCase):
    def test_two_successive_releases(self):
        first = document()
        second = copy.deepcopy(first)
        second["migrations"].append(descriptor(SECOND_ID, SECOND, []))
        m1 = admit(None, first, changes(FIRST_ID, True))
        m2 = admit(first, second, changes(SECOND_ID))
        self.assertEqual(m1.id, FIRST_ID)
        self.assertEqual(m1.triggers[0].name, "tk2m_delegations_invalidate_staff")
        self.assertEqual(m2.id, SECOND_ID)
        self.assertEqual(m2.triggers, ())
        loaded = plan.load_plan(raw(second), read_file)
        self.assertEqual(plan.pending_from_existing_ledger(loaded, plan.BASELINE), loaded)
        ledger = list(plan.BASELINE) + [(FIRST_ID + ".sql", m1.sha256)]
        self.assertEqual(plan.pending_from_existing_ledger(loaded, ledger), (m2,))
        ledger.append((SECOND_ID + ".sql", m2.sha256))
        self.assertEqual(plan.pending_from_existing_ledger(loaded, ledger), ())

    def test_changed_or_unapproved_plan_refused(self):
        first = document()
        with self.assertRaises(RuntimeError):
            admit(None, first, changes(FIRST_ID, True), expected="0" * 64)
        second = copy.deepcopy(first)
        second["migrations"][0]["preserve"] = ["SELECT id FROM staff_users;"]
        second["migrations"].append(descriptor(SECOND_ID, SECOND, []))
        with self.assertRaises(RuntimeError):
            admit(first, second, changes(SECOND_ID))

    def test_unplanned_and_historical_changes_refused(self):
        first = document()
        for extra in [("M", "migrations/040_account_intelligence_identity_decisions.sql"),
                      ("A", "migrations/043_extra.sql"), ("D", "migrations/001_old.sql")]:
            with self.subTest(extra=extra), self.assertRaises(RuntimeError):
                admit(None, first, changes(FIRST_ID, True) + [extra])
        with self.assertRaises(RuntimeError):
            admit(None, first, [("A", plan.PLAN_PATH)])
        def tampered(name):
            if name.endswith("040_account_intelligence_identity_decisions.sql"):
                return read_file(name) + b" "
            return read_file(name)
        with self.assertRaises(RuntimeError):
            admit(None, first, changes(FIRST_ID, True), new_reader=tampered)

    def test_sql_and_trigger_digests_bound(self):
        for field, value in [("sha256", "0" * 64), ("target", "other_table"),
                             ("timing", "BEFORE"), ("event", "DELETE")]:
            doc = document()
            doc["migrations"][0]["triggers"][0][field] = value
            with self.subTest(field=field), self.assertRaises(RuntimeError):
                admit(None, doc, changes(FIRST_ID, True))
        doc = document()
        doc["migrations"][0]["triggers"] = []
        with self.assertRaises(RuntimeError):
            admit(None, doc, changes(FIRST_ID, True))
        doc = document()
        doc["migrations"][0]["sha256"] = "0" * 64
        with self.assertRaises(RuntimeError):
            admit(None, doc, changes(FIRST_ID, True))

    def test_compound_or_other_executable_objects_refused(self):
        for sql in ("CREATE PROCEDURE p() SELECT 1;", "DROP TABLE staff_users;",
                    "UPDATE schema_migrations SET checksum='x' WHERE id=1;",
                    "CREATE TRIGGER bad AFTER INSERT ON staff_users FOR EACH ROW UPDATE tk2m_staff_delegations SET invalidated_at=NOW() WHERE staff_id=NEW.id;"):
            with self.subTest(sql=sql), self.assertRaises(RuntimeError):
                plan.validate_sql(plan.statements(sql), {})

    def test_missing_assertions_and_preservation_refused(self):
        for field in ("before", "after", "preserve"):
            doc = document()
            doc["migrations"][0][field] = []
            with self.subTest(field=field), self.assertRaises(RuntimeError):
                admit(None, doc, changes(FIRST_ID, True))
        doc = document()
        doc["migrations"][0]["before"][0]["sql"] = "UPDATE staff_users SET role='owner';"
        with self.assertRaises(RuntimeError):
            admit(None, doc, changes(FIRST_ID, True))

    def test_existing_ledger_requires_contiguous_exact_history(self):
        first = document()
        first["migrations"].append(descriptor(SECOND_ID, SECOND, []))
        loaded = plan.load_plan(raw(first), read_file)
        for ledger in (list(plan.BASELINE)[1:],
                       list(plan.BASELINE) + [(FIRST_ID + ".sql", "0" * 64)],
                       list(plan.BASELINE) + [(SECOND_ID + ".sql", loaded[1].sha256)],
                       list(plan.BASELINE) + [("043_unknown.sql", "0" * 64)],
                       list(plan.BASELINE) + [plan.BASELINE[0]]):
            with self.subTest(ledger=ledger), self.assertRaises(RuntimeError):
                plan.pending_from_existing_ledger(loaded, ledger)


if __name__ == "__main__":
    unittest.main(verbosity=2)
