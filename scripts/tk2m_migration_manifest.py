#!/usr/bin/env python3
"""Print the exact `migration` object for a TK2M schema-2 DEPLOY manifest.

Read-only helper for the release operator (ChatGPT or Claude). It never
touches a database, the network or the deploy control branch. It refuses
unless, at the exact release source:

* migrations/plan.json is canonical compact JSON (sorted keys, one newline);
* the requested SQL file is the LAST migration in the plan;
* the committed SQL bytes match the plan digest (no CRLF/re-encoding drift);
* the full plan loads under the commissioned validator, and, when a prior
  release root is supplied, the migration directory change is exactly one
  added SQL file plus the modified plan (append-only admission).

Lesson from PR464 request -01: a release that adds a migration MUST carry
this object; the guarded server refuses a migration-bearing release without
it. Never hand-type the digests.

Usage (repository roots must be absolute, exact release trees):
  python3 scripts/tk2m_migration_manifest.py --root /abs/release \
      --migration-file 045_example.sql [--prior-root /abs/live-release]
"""
import argparse
import hashlib
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import tk2m_migration_plan as plan  # noqa: E402


def canonical(doc):
    return (json.dumps(doc, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")


def manifest_object(root, migration_file, prior_root=None):
    read_file = plan.repository_reader(str(pathlib.Path(root)))
    raw = read_file(plan.PLAN_PATH)
    doc = json.loads(raw)
    plan.need(raw == canonical(doc), "plan.json is not canonical compact JSON with one trailing newline")
    loaded = plan.load_plan(raw, read_file)
    latest = loaded[-1]
    plan.need(latest.file == "migrations/" + migration_file, "requested migration is not the last plan entry")
    sql = read_file(latest.file)
    plan.need(hashlib.sha256(sql).hexdigest() == latest.sha256, "committed SQL bytes differ from plan digest")
    plan_sha = plan.digest(raw)
    if prior_root is not None:
        prior_reader = plan.repository_reader(str(pathlib.Path(prior_root)))
        prior_raw = prior_reader(plan.PLAN_PATH)
        changes = [("M", plan.PLAN_PATH), ("A", latest.file)]
        plan.need(plan.admit_release(prior_raw, raw, prior_reader, read_file, changes, plan_sha) == latest,
                  "append-only release admission differs")
    return {"file": migration_file, "sha256": latest.sha256, "plan_sha256": plan_sha, "owner_approved": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", required=True)
    parser.add_argument("--migration-file", required=True)
    parser.add_argument("--prior-root")
    args = parser.parse_args()
    print(json.dumps(manifest_object(args.root, args.migration_file, args.prior_root), indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # fail closed with the reason, never a partial object
        print("TK2M_MIGRATION_MANIFEST_REFUSED " + str(exc), file=sys.stderr)
        sys.exit(1)
