"""Fixed native MariaDB proof; real SQL test uses only the disposable CI service."""
import configparser
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import tk2m_kloka_native_db_proof as driver


class DatabaseProofTests(unittest.TestCase):
    def baseline(self, dbs, users):
        return mock.patch.multiple(driver, DB_PROBE_BASELINE_COUNTS=(len(dbs), len(users)),
                                   DB_PROBE_BASELINE_SHA256=driver.db_inventory_digest(dbs, users))

    def test_only_exact_native_request_enters(self):
        with mock.patch.object(driver.os, "getcwd", return_value="/home/talk") as cwd:
            self.assertFalse(driver.db_probe_requested("ordinary", "release/devtest-normal"))
            cwd.assert_not_called()
            with self.assertRaises(RuntimeError):
                driver.db_probe_requested(driver.DB_PROBE_REQUEST, "release/devtest-normal")
            with self.assertRaises(RuntimeError):
                driver.db_probe_requested(driver.DB_PROBE_REQUEST, driver.DB_PROBE_BRANCH)
        with mock.patch.object(driver.os, "getcwd", return_value=driver.DB_NATIVE_ROOT):
            self.assertTrue(driver.db_probe_requested(driver.DB_PROBE_REQUEST, driver.DB_PROBE_BRANCH))

    def test_uapi_success_not_inferred_from_exit(self):
        def envelope(**changes):
            r = {"status": 1, "data": None, "errors": None, "warnings": None, "messages": None, "metadata": {}}
            r.update(changes)
            return json.dumps({"apiversion": 3, "module": "Mysql",
                               "func": "create_database", "result": r}).encode()
        with mock.patch.object(driver, "db_process", return_value=envelope()) as call:
            self.assertIsNone(driver.db_uapi("create_database", 3, name=driver.DB_SOURCE))
            call.assert_called_once_with([driver.DB_UAPI, "--output=json", "Mysql",
                                          "create_database", "name=" + driver.DB_SOURCE], timeout=3)
        for changes in ({"status": 0}, {"status": True}, {"warnings": ["warning"]},
                        {"errors": ["refused"]}, {"messages": ["unexpected"]}, {"data": {"unknown": "identity"}}):
            with mock.patch.object(driver, "db_process", return_value=envelope(**changes)):
                with self.assertRaises(RuntimeError):
                    driver.db_uapi("create_database", 3, name=driver.DB_SOURCE)

    def test_existing_target_or_user_refuses(self):
        for baseline in (({driver.DB_SOURCE: []}, {}), ({}, {driver.DB_RECOVERY_USER: []})):
            with tempfile.TemporaryDirectory() as d:
                with mock.patch.object(driver, "db_inventory", return_value=baseline), \
                     mock.patch.object(driver, "db_uapi") as call:
                    with self.assertRaises(RuntimeError):
                        driver.mariadb_probe(d)
                    call.assert_not_called()

    def test_ambiguous_create_is_not_replayed(self):
        with tempfile.TemporaryDirectory() as d:
            with self.baseline({}, {}), mock.patch.object(driver, "db_inventory", side_effect=lambda _: ({}, {})), \
                 mock.patch.object(driver, "db_uapi",
                                   side_effect=subprocess.TimeoutExpired("synthetic", 1)) as call:
                with self.assertRaises(subprocess.TimeoutExpired):
                    driver.mariadb_probe(d)
                self.assertEqual(call.call_count, 1)
                self.assertEqual(call.call_args[0][0], "create_database")
            rows = [json.loads(x) for x in (Path(d) / "mariadb-proof.jsonl").read_text().splitlines()]
            self.assertEqual([r["stage"] for r in rows],
                             ["baseline", "create_database_intent", "refused_or_partial"])
            self.assertFalse(rows[-1]["retry"])

    def test_inventory_drift_refuses_before_create(self):
        with tempfile.TemporaryDirectory() as d:
            with self.baseline({}, {}), mock.patch.object(driver, "db_inventory", side_effect=[({}, {}), ({"other": []}, {})]), \
                 mock.patch.object(driver, "db_uapi") as call:
                with self.assertRaises(RuntimeError):
                    driver.mariadb_probe(d)
                call.assert_not_called()

    def test_baseline_mismatch_and_dangling_links_refuse(self):
        for inventory in (({}, {}), ({"other": [driver.DB_SOURCE_USER]}, {})):
            with tempfile.TemporaryDirectory() as d, \
                 mock.patch.object(driver, "db_inventory", return_value=inventory), \
                 mock.patch.object(driver, "db_uapi") as call:
                with self.assertRaisesRegex(RuntimeError, "baseline"):
                    driver.mariadb_probe(d)
                call.assert_not_called()

    def test_post_intent_drift_refuses_before_create(self):
        with tempfile.TemporaryDirectory() as d, self.baseline({}, {}), \
             mock.patch.object(driver, "db_inventory", side_effect=[({}, {}), ({}, {}), ({"other": []}, {})]), \
             mock.patch.object(driver, "db_uapi") as call:
            with self.assertRaises(RuntimeError):
                driver.mariadb_probe(d)
            call.assert_not_called()

    def test_strict_api_allowlist_and_parser(self):
        with mock.patch.object(driver, "db_process") as call:
            for op, params in (
                ("delete_database", {"name": driver.DB_SOURCE}),
                ("create_database", {"name": "existing"}),
                ("create_user", {"name": driver.DB_SOURCE_USER, "password": "invalid"}),
                ("set_privileges_on_database", {"database": driver.DB_RECOVERY,
                  "user": driver.DB_SOURCE_USER, "privileges": ",".join(driver.DB_PRIVILEGES)}),
            ):
                with self.assertRaises(RuntimeError):
                    driver.db_uapi(op, 2, **params)
            call.assert_not_called()
        for raw in (
            b'{"apiversion":3,"apiversion":3}',
            b'{"apiversion":NaN}',
            b'{"apiversion":3.0,"func":"create_database","module":"Mysql","result":{}}',
            b'{"apiversion":3,"func":"create_database","module":"Mysql","result":{"status":1,"data":null}}',
        ):
            with mock.patch.object(driver, "db_process", return_value=raw):
                with self.assertRaises(RuntimeError):
                    driver.db_uapi("create_database", 2, name=driver.DB_SOURCE)

    def test_process_bounds_and_generic_error(self):
        self.assertEqual(driver.db_process([sys.executable, "-c", "import sys; print(sys.stdin.read())"]), b"\n")
        for code, timeout in (
            ("import sys; sys.stderr.write('synthetic_secret_marker'); sys.exit(1)", 2),
            ("print('x' * (1024*1024+1))", 2),
            ("import time; time.sleep(10)", 1),
        ):
            with self.assertRaisesRegex(RuntimeError, "^database operation refused or ambiguous$"):
                driver.db_process([sys.executable, "-c", code], timeout=timeout)

    def test_phase_budget_refuses_late_database_start(self):
        with tempfile.TemporaryDirectory() as d, \
             mock.patch.object(driver, "DB_PHASE_DEADLINE", driver.time.monotonic() + 10), \
             mock.patch.object(driver, "db_inventory") as inventory:
            with self.assertRaisesRegex(RuntimeError, "phase reserve"):
                driver.mariadb_probe(d)
            inventory.assert_not_called()
        with mock.patch.object(driver, "DB_PHASE_DEADLINE", driver.time.monotonic() - 1), \
             mock.patch.object(driver.subprocess, "run") as call:
            with self.assertRaisesRegex(RuntimeError, "phase expired"):
                driver.run(["never-called"])
            call.assert_not_called()

    def test_existing_grants_readonly_allowlist(self):
        envelope = {"apiversion": 3, "module": "Mysql", "func": "get_privileges_on_database",
                    "result": {"status": 1, "data": ["SELECT", "UPDATE"], "errors": None,
                               "warnings": None, "messages": None, "metadata": {}}}
        with mock.patch.object(driver, "db_process", return_value=json.dumps(envelope).encode()) as call:
            self.assertEqual(driver.db_uapi("get_privileges_on_database", 3,
                                            database="talk_crm_prod", user="talk_crmstg"),
                             ["SELECT", "UPDATE"])
            with self.assertRaises(RuntimeError):
                driver.db_uapi("get_privileges_on_database", 3, database="other", user="talk_crmstg")
            with self.assertRaises(RuntimeError):
                driver.db_uapi("set_privileges_on_database", 3, database="talk_crm_prod",
                               user="talk_crmstg", privileges="ALL PRIVILEGES")
            self.assertEqual(call.call_count, 1)

    def test_native_entry_refuses_wrong_account_before_database(self):
        with mock.patch.object(driver.pwd, "getpwuid", return_value=mock.Mock(pw_name="other")), mock.patch.object(driver, "db_inventory") as inventory:
            with self.assertRaisesRegex(RuntimeError, "wrong native hosting account"):
                driver.native_phase_one()
            inventory.assert_not_called()

    def test_hosted_entry_grant_snapshot_comparison(self):
        with mock.patch.object(driver, "db_uapi", return_value=["UPDATE", "SELECT"]) as call:
            result = driver.existing_grants()
            self.assertEqual(len(result), 4)
            self.assertTrue(all(v == ["SELECT", "UPDATE"] for v in result.values()))
            self.assertEqual(call.call_count, 4)
        for bad in (["SELECT", "SELECT"], ["select"], [{}], []):
            with mock.patch.object(driver, "db_uapi", return_value=bad):
                with self.assertRaises(RuntimeError):
                    driver.existing_grants()

    def test_exact_backup_format(self):
        tick = chr(96)
        q = lambda x: tick + x + tick
        dump = (
            "CREATE TABLE " + q("probe_customer") + " (\n"
            + q("id") + " int(11) NOT NULL,\n" + q("label") + " varchar(32) NOT NULL,\n"
            "PRIMARY KEY (" + q("id") + ")\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;\n"
            "INSERT INTO " + q("probe_customer") + " VALUES (1,'synthetic-a');\n"
            "INSERT INTO " + q("probe_customer") + " VALUES (2,'synthetic-b');\n"
            "CREATE TABLE " + q("probe_line") + " (\n"
            + q("id") + " int(11) NOT NULL,\n" + q("customer_id") + " int(11) NOT NULL,\n"
            "PRIMARY KEY (" + q("id") + "), KEY " + q("idx_customer") + " (" + q("customer_id") + "),\n"
            "CONSTRAINT " + q("fk_probe_customer") + " FOREIGN KEY (" + q("customer_id") + ") "
            "REFERENCES " + q("probe_customer") + " (" + q("id") + ")\n"
            ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;\n"
            "INSERT INTO " + q("probe_line") + " VALUES (10,1);\n"
            "INSERT INTO " + q("probe_line") + " VALUES (20,2);\n").encode()
        driver.validate_probe_dump(dump)
        for tampered in (dump[:-5], dump + b"\n/*!50000 DROP TABLE other */;",
                         dump.replace(b"VALUES (10,1);", b"VALUES (10,9);"),
                         b"USE other;\n" + dump):
            with self.assertRaises(RuntimeError):
                driver.validate_probe_dump(tampered)

    @unittest.skipUnless(os.environ.get("QA_DB_CONTAINER"), "disposable MariaDB CI service required")
    def test_real_mariadb_provision_restore_and_correction(self):
        self.assertEqual(os.environ.get("GITHUB_ACTIONS"), "true")
        cid = os.environ["QA_DB_CONTAINER"]
        root_pw = os.environ["QA_DB_PASSWORD"]
        self.assertRegex(cid, r"^[a-f0-9]{12,64}$")
        self.assertEqual(root_pw, "synthetic-ci-only-not-a-production-secret")

        def docker_client(program, argv, password, data=None):
            cmd = ["docker", "exec", "-i", "-e", "MYSQL_PWD=" + password, cid,
                   program, "--no-defaults"] + argv
            p = subprocess.run(cmd, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15)
            if p.returncode or p.stderr.strip():
                raise AssertionError("Disposable MariaDB command failed: " +
                                     p.stderr.decode(errors="replace")[:500])
            return p.stdout

        def root(sql, schema=None):
            argv = ["-uroot", "--batch", "--skip-column-names", "--raw"]
            if schema:
                argv.append("--database=" + schema)
            return docker_client("mariadb", argv, root_pw, sql.encode())

        neighbor = "kloka_ci_neighbor"
        neighbor_user = "kloka_ci_neighbor_user"
        root("CREATE DATABASE " + chr(96) + neighbor + chr(96) + ";")
        root("CREATE USER '" + neighbor_user + "'@'localhost' IDENTIFIED BY 'Synthetic-neighbor-only1!';"
             "GRANT SELECT ON " + chr(96) + neighbor.replace("_", "\\_") + chr(96) +
             ".* TO '" + neighbor_user + "'@'localhost';"
             "CREATE TABLE sentinel(id INT PRIMARY KEY) ENGINE=InnoDB; INSERT INTO sentinel VALUES (77);",
             neighbor)
        dbs = {neighbor: [neighbor_user]}
        users = {neighbor_user: [neighbor]}
        effects = []
        pairs = {driver.DB_SOURCE: driver.DB_SOURCE_USER, driver.DB_RECOVERY: driver.DB_RECOVERY_USER}

        def uapi(op, timeout, **p):
            if op == "list_databases":
                return [{"database": s, "users": list(v), "disk_usage": 0} for s, v in dbs.items()]
            if op == "list_users":
                return [{"user": u, "shortuser": u.split("_", 1)[-1], "databases": list(v)} for u, v in users.items()]
            effects.append(op)
            if op == "create_database":
                self.assertEqual(set(p), {"name"})
                s = p["name"]
                self.assertIn(s, pairs)
                self.assertNotIn(s, dbs)
                root("CREATE DATABASE " + chr(96) + s + chr(96) + ";")
                dbs[s] = []
            elif op == "create_user":
                self.assertEqual(set(p), {"name", "password"})
                u = p["name"]
                self.assertIn(u, pairs.values())
                self.assertNotIn(u, users)
                self.assertRegex(p["password"], r"^[a-f0-9]{48}aA1!$")
                root("CREATE USER '" + u + "'@'localhost' IDENTIFIED BY '" + p["password"] + "';")
                users[u] = []
            elif op == "set_privileges_on_database":
                self.assertEqual(set(p), {"database", "user", "privileges"})
                s, u = p["database"], p["user"]
                self.assertEqual(pairs[s], u)
                self.assertEqual(p["privileges"], ",".join(driver.DB_PRIVILEGES))
                scope = chr(96) + s.replace("_", "\\_") + chr(96) + ".*"
                root("GRANT " + p["privileges"] + " ON " + scope + " TO '" + u + "'@'localhost';")
                dbs[s] = [u]
                users[u] = [s]
            else:
                self.fail("Unexpected mutation " + op)
            return None

        def client(argv, data=None, timeout=8):
            self.assertIn(argv[0], (driver.DB_CLIENT, driver.DB_DUMP))
            self.assertTrue(argv[1].startswith("--defaults-file="))
            config = Path(argv[1].split("=", 1)[1])
            self.assertEqual(stat.S_IMODE(config.stat().st_mode), 0o600)
            cfg = configparser.ConfigParser(interpolation=None)
            cfg.read(config)
            self.assertIn(cfg["client"]["user"], pairs.values())
            program = "mariadb" if argv[0] == driver.DB_CLIENT else "mariadb-dump"
            result = docker_client(program, argv[2:], cfg["client"]["password"], data)
            if program == "mariadb-dump":
                # CI-generated fixed synthetic rows/DDL only, never a host
                # database dump or credential. Diagnose exact client syntax.
                try:
                    driver.validate_probe_dump(result)
                except RuntimeError:
                    print("SYNTHETIC_COMPACT_FORMAT=" + repr(result[:8192]))
                    raise
            return result

        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as retry:
            with self.baseline(dbs, users), mock.patch.object(driver, "db_uapi", side_effect=uapi), \
                 mock.patch.object(driver, "db_process", side_effect=client):
                driver.mariadb_probe(d)
                self.assertEqual(effects, ["create_database", "create_user", "set_privileges_on_database"] * 2)
                for s, u in pairs.items():
                    self.assertEqual(root("SELECT id,label,verified FROM probe_customer ORDER BY id;"
                                          "SELECT id,customer_id FROM probe_line ORDER BY id;", s),
                                     b"1\tsynthetic-a\t1\n2\tsynthetic-b\t0\n10\t1\n20\t2\n")
                    self.assertEqual(root("SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='" + s + "';"),
                                     b"1\n")
                self.assertEqual(root("SELECT id FROM sentinel;", neighbor), b"77\n")
                rows = [json.loads(x) for x in (Path(d) / "mariadb-proof.jsonl").read_text().splitlines()]
                self.assertEqual(rows[-1]["stage"], "complete")
                self.assertEqual(sum(r["stage"] == "column_definition_verified" for r in rows), 2)
                self.assertTrue(rows[-1]["retained"])
                dump = (Path(d) / "mariadb-probe.sql").read_bytes()
                proof = next(x for x in rows if x["stage"] == "backup_verified")
                self.assertEqual(proof["sha256"], hashlib.sha256(dump).hexdigest())
                self.assertEqual(proof["bytes"], len(dump))
                with self.assertRaises(RuntimeError):
                    driver.mariadb_probe(retry)
                self.assertEqual(len(effects), 6)
        print("KLOKA_REAL_MARIADB_FIXTURE_PASS: source/recovery provisioning, restricted grants, backup, restore, additive correction, unchanged neighbor, replay refusal")


if __name__ == "__main__":
    unittest.main()
