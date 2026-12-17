# TK2M database changes through GitHub — verified procedure

Shared operating record for **every** authorised TK2M development agent (ChatGPT and Claude). GitHub is the single source of truth. This document grants **no** production, migration or data-correction authority; those remain owner decisions under the V4.2 standard.

- Source: ChatGPT handover "TK2M database changes through GitHub — exact working method" (17 Dec 2026), **independently verified by Claude on 17 Dec 2026** against the repository at integration/live `738fcbbecdbae550a3a1ca3d44ba6be5e1c127ab`, the control branch history, CI runs and PR evidence.
- Labels: **VERIFIED** (proved, evidence named), **BELIEVED** (reasoned, not proved in production), **UNKNOWN**.
- Companion records (docs branch `docs/tk2m-direct-chat-v4.2-20261211`): `DEVELOPMENT_BIBLE.md` (V4.2), `DEVELOPMENT_JOURNAL.md`, `DATABASE_INTEGRITY_AND_AUTHORITY.md`, `parallel-development-exclusive-release-20261215.md`.

## 1. What can change the live database

| Route | Status |
|---|---|
| Additive schema migration through the guarded GitHub release (DEPLOY + `migration` object) | **VERIFIED**: 041, 042, 043, 044 applied automatically ([PR383](https://github.com/SjlerAi/talk2me/pull/383#issuecomment-7585897018), [PR398](https://github.com/SjlerAi/talk2me/pull/398#issuecomment-7615047474), [PR402](https://github.com/SjlerAi/talk2me/pull/402#issuecomment-7618872092), [PR464](https://github.com/SjlerAi/talk2me/pull/464#issuecomment-7773343843)). Migration 040 predates the route and was a one-time owner-authorised manual exception ([PR356](https://github.com/SjlerAi/talk2me/pull/356#issuecomment-7271251120)). |
| Business-data changes through reviewed CRM application functions (approvals, transfers, reassignment, identity correction) by an authorised user | **VERIFIED** (CI real-MariaDB transaction suites, e.g. run [50022523348](https://github.com/SjlerAi/talk2me/actions/runs/50022523348): 114 protected-transaction markers in `identity-correction-qa`). Releasing the function ≠ executing a correction. |
| Arbitrary one-off production SQL / data fix through GitHub | **VERIFIED: does not exist.** The server agent accepts only schema-2 `deploy` (route `automatic` or `manual`) and `hold` (`scripts/tk2m-crm-live-agent.sh` lines 69–79); no workflow in `.github/workflows/` references any secret; the historical `apply-base-details-foundation-db.yml` workflow was retired in `5e274a4`. |
| Restore of the production database from backup | **VERIFIED: not provided by the release engine.** Backups are restored only into the isolated recovery database. Engine `rollback` restores code/receipt only and retains additive schema (`scripts/tk2m-crm-live-driver-v2.sh` `mode==='rollback'`; `docs/tk2m-native-driver-v2.md`). A production restore would be separately authorised maintenance; no tested procedure is recorded (**UNKNOWN**). |
| Manual route (`route:"manual"`) | **VERIFIED** exists: the agent prints `TK2M_PRODUCTION_MANUAL_PENDING` and waits for a matching owner-authorised manual invocation (V4.1 fallback). Not for routine use. |

## 2. Schema migration rules (all VERIFIED in source)

- Files: `migrations/NNN_name.sql` matching `[0-9]{3,8}_[a-z][a-z0-9_]*`. The next number is **045**. Legacy files in `migrations/` (`20260719_001_…`, `20261017_001_…`, `ROLLBACK_001.sql`) are outside the plan and must never be edited, reused or run.
- `migrations/plan.json`: canonical compact JSON (sorted keys, `,`/`:` separators, one trailing newline). Baseline anchors 039/040 are immutable; each release **appends exactly one** descriptor `{id,file,sha256,before,after,preserve,triggers}`.
- Plan parser (`scripts/tk2m_migration_plan.py`) accepts `CREATE TABLE`, `CREATE [UNIQUE] INDEX`, `ALTER TABLE … ADD` (every clause ADD), reviewed single-statement `AFTER UPDATE` triggers, and also parses invoker views, `INSERT INTO` and `UPDATE … SET … WHERE`. It forbids DROP, TRUNCATE, RENAME, CHANGE, MODIFY, GRANT, DEFINER, procedures/functions/events and any write to `schema_migrations`.
- **The production recovery helper is stricter** (`reviewed_migration_inventory` in `scripts/tk2m-crm-recovery-rehearsal-v2.py`): only new tables, ADD and indexes (+ reviewed triggers) are admitted, and after rehearsal **every pre-existing table must keep its exact row count**. Data-changing and new-view migrations are therefore impossible on the current route, even though the parser accepts them. Proven by `test_data_changing_sql_passes_parser_but_recovery_refuses`.
- Assertion hashes are SHA-256 of the exact `mariadb --batch --skip-column-names --raw` result bytes (`0\n` = `9a271f2a…86aa`, `1\n` = `4355a46b…d865`). Preserve queries must be deterministic (`ORDER BY`).
- Ledger: `schema_migrations(id, migration_name UNIQUE, checksum CHAR(64), application_version, applied_at)` (`scripts/migrate.js`); the reviewed runner writes `application_version='tk2m-plan-v1'` and reads it back. A post-baseline ledger entry not in the plan fails closed.
- Never run production `npm run db:migrate`, a bootstrap, manual SQL, cPanel Terminal or a second trigger.

## 3. Releasing a migration — exact steps

1. Owner approval that **explicitly covers the schema change** (separate from code approval), recorded on the PR.
2. Author SQL + append descriptor; commit with LF line endings. Run locally:
   - `python3 scripts/test_tk2m_migration_plan.py` and `python3 scripts/test_tk2m_next_migration_admission.py`
   - `python3 scripts/tk2m_migration_manifest.py --root "$PWD" --migration-file 045_name.sql --prior-root /abs/path/of/live/release/tree`
3. Candidate CI 3/3 and exact integrated CI 3/3 on the merge SHA (the `deployment-contract-qa` job runs the real 041→044 chain plus the next-migration rehearsal on disposable MariaDB 10.11).
4. Pin `release/tk2m-…` at the exact merge SHA. Fresh pre-flight Owner receipt (`verified_at_observation`, matching HOLD, no unresolved transactions).
5. One unique DEPLOY on `deploy/tk2m-crm-control:deploy/tk2m-crm-live-control.json` **including** the `migration` object printed by the helper (`file` without `migrations/`, `sha256`, `plan_sha256`, `owner_approved:true`). Read back the commit and blob. Historical example: control [`1911a423`](https://github.com/SjlerAi/talk2me/blob/1911a423e9d4f53b0f288da3f47b5630f52bb4d0/deploy/tk2m-crm-live-control.json). Never resubmit a historical request.
6. Server sequence: admission → protected backup (sha/size/integrity) → isolated restore → rehearsal + assertions + preservation + row counts → cleanup → source preflight → production apply → ledger readback → activation/finalise.
7. Require fresh `committed_awaiting_hold` with `migration.status: applied_and_rehearsed` (code-only releases show `not_required`); then compare-and-swap HOLD and wait for natural `verified_at_observation` + `hold.acknowledged:true`. A 503 is not success.
8. If anything fails or is uncertain: **do not repeat**. Reconcile from journal, ledger, receipt and control state; a new attempt needs a new unique request id (PR464 `-01` → `-02`). `reconcile-preparing` exists only for the proven interrupted-preparation case (PR400).

## 4. Business-data corrections (VERIFIED pattern)

Preview → authoritative evidence → authorised decision → revalidate exact scope (fingerprint, stale/replay rejection) → single transaction → readback → preserve splits, unrelated records and audit history. Implemented and CI-proven for identity correction (`src/services/account-intelligence-correction.js`), transfers/handover (PR389, PR435, PR439, PR440, PR442) and approvals. Real customer data is never used in tests.

## 5. Investigations — resolved 17 Dec 2026 (Claude)

1. **One-off data-fix route via GitHub — VERIFIED none exists** (section 1). Any future need goes through a reviewed application function with owner approval, or a separately designed and commissioned mechanism; never ad-hoc SQL.
2. **331 proposed inserts — VERIFIED still read-only.** The ownership preview services (`customer-ownership-evidence.js`, `tk2m-cohort-line-scope.js`) contain no write statements; assignment inserts exist only in individual, permission-checked CRM write paths. Executing the 331 requires a new protected bulk transaction (BELIEVED design in the integrity register) and explicit owner approval.
3. **Production restore — VERIFIED not in the release engine**; procedure UNKNOWN; never test restore over production.
4. **Documentation — VERIFIED partial mirror.** V4.2 Bible, journal and integrity register exist only on the docs branch; the journal stops at PR464 (16 Dec) and is being appended with PR465–PR470. Portfolio Bible V4.0/V4.1 remains ChatGPT-only.
5. **Future data changes — BELIEVED recommendation:** keep business-data changes in protected application transactions. Extending the recovery engine for data migrations would be a separate, owner-approved engine change with its own rehearsal tests.

## 6. Shared ChatGPT + Claude operating rules (owner directive, 17 Dec 2026)

- Both agents are permanent partners; neither replaces the other. Shared continuity is GitHub only (PRs, issues, journal, this document). No agent claims to read the other's private chat.
- Start every task by reading current integration SHA, live receipt/HOLD, open PRs and coordination issue #472. Work on separate focused branches; record scope before coding.
- **One release operator at a time.** The current operator and handovers are recorded in the coordination issue [#472](https://github.com/SjlerAi/talk2me/issues/472). Handover = outgoing relinquishment + incoming acknowledgement + reconciled HOLD. No competing DEPLOY, migration or data operation.
- Every build: candidate CI → owner-directed merge → integrated CI → guarded release → live test with the owner watching (Stephan's standing rule) → journal entry.

## 7. Claude commissioning evidence (17 Dec 2026)

- Recomputed 044 SQL `fd2f0767…856c` and plan `bbe661ec…ee98`; validator CLI passes; manifests `1911a423` (DEPLOY with migration) and `78a552e3` (HOLD) read from GitHub and match.
- Local: `test_tk2m_migration_plan.py` 7/7, `test_tk2m_next_migration_admission.py` 8/8, `qa-tk2m-poller-transaction.js`, `qa-tk2m-real-driver-v2.js` (45 scenarios), `qa-tk2m-release-receipt.js` all PASS.
- CI (disposable MariaDB 10.11), PR471 run [50029477803](https://github.com/SjlerAi/talk2me/actions/runs/50029477803) 3/3: real 041→044 chain replayed release-by-release (044 step reproduced the production plan digest `bbe661ec08d2…`), synthetic 045 rehearsed, applied, preserved and ledgered; replay refused with source unchanged.
- Production: code-only releases PR466–PR470 operated by Claude on 17 Dec under Stephan's direction, each with fresh backup, isolated recovery (144 tables / 8 views / 1 trigger) and natural HOLD. No migration or business-data change performed by Claude.
