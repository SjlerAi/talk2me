# Staff responsibilities — initial bounded candidate (issue #382)

Owner approved priority on 10 December 2026. Baseline a5bef748e4335c6ece2946f3c347fb29ba364a37. Preserve all existing roles. No default grants. Only the Owner can grant/revoke a named extra capability for an eligible other individual. Never simulate a different role or substitute broad role guards.

## Owner priority extension (10 December 2026)

The owner approved the combined permission and multi-period upgrade allocation candidate, followed by the 90-day Future rule, before the wider audit resumes. Merged PR385's exact source and both compact-admin browser regression hunks into this branch. The existing staff profile exposes a top-level in-document Permissions & Responsibilities section, preserving the separate existing identity/documents form and its unsaved input. The Upgrade Centre selects a recipient and multiple periods in one form, canonicalizes overlapping windows as a union by actual CRM record ID, preserves existing This month and Next 7 days definitions, and bounds Future to tomorrow through SAST day 90. All upgrades remains a distinct explicit uncapped option. Both internal worklist and optional Excel preview, exports and report share the same period parser. Compact multi identifiers fit existing worklist history; no additional schema migration for periods. Legacy unbounded Future worklists retain an explicit historical label. Candidate remains draft; current tests must be rerun at the new exact head. Four individually grantable capabilities remain the current implemented slice; remaining catalogue and scoped 041 recovery approval still outstanding.

## Actual capability coverage

| Capability | Existing inherited roles | Reviewed route coverage | Candidate |
|---|---|---|---|
| Daily Screen Usage and CSV | Owner, Manager | GET /backoffice/staff-usage/daily and /backoffice/staff-usage/daily.csv | Explicit extra grant |
| Weekly Detailed Staff Audit and CSV | Owner, Manager | GET /backoffice/staff-usage and /backoffice/staff-usage.csv | Explicit extra grant |
| Customer Contact Lists: all records, view/copy/export only | Owner | GET /backoffice/contact-lists and /backoffice/contact-lists/export.csv | Explicit extra grant; all email import/send endpoints remain Owner-only |
| Upgrade Centre: all actionable lines, report exports and internal CRM worklist allocation | Owner, Manager, Admin | Upgrade Centre GET and CSV/XLSX, worklist preview GET/POST and confirm POST; fresh grant inside allocation transaction | Explicit extra grant; recipient scope and assignment checks unchanged, no team oversight, reconciliation, or optional Excel dispatch |
| Other operational functions | Existing rules unchanged | Separate route/service/record-scope audit required | Not grantable yet |
| Protected identity, role, passwords, delegation itself, destructive actions, protected approval/self-approval, owner mail/Zippy/external send | Existing rules unchanged | No role spoofing or generic bypass | Not grantable |

This is a first functional slice, NOT full permissions acceptance. The contact-list route bundle is mounted by src/routes.js from server.js. Its two preparation GETs are individually grantable; the four existing import/clear/test/send POSTs keep the Owner-only guard, and campaign controls are absent for delegated readers. The permission explicitly includes access to all matching contact records, copy and export. Managers already inherit both staff report capabilities; the contact-list preparation grant is an additional Owner-only responsibility that can be delegated individually. Internal CRM worklist allocation is now separately grantable for Staff. The service rechecks the grant within the actual allocation transaction while locking staff; no role spoofing or bypass of assignment verification. The recipient retains their normal private worklist and the issuer receives a server-generated confirmation instead of additional team oversight. Full remaining operational coverage is still required. The active workspace router (os-productivity) and fallback os router both resolve grants; the simplified shell receives only authorised tools and rebuilds links, and destination guards still check current grants.

The additive 041 schema needs verified live staff_users/audit_log shape, strict scoped migration runner, isolated backup/recovery rehearsal and independently reviewed installed driver/recovery capability. No production migration or rollout is approved. Existing original guards remain intact when the table is absent. New owner UI reports unavailable; no implicit grants. Test actual routes, stale session and stale form, malformed inputs, role/deactivation/reactivation transitions, revocation/expiry, durable audit and concurrent changes. Candidate includes a single-statement lifecycle invalidation trigger: role, active flag or deletion-marker changes invalidate affected grants; reactivation must not revive them. Trigger definitions, privileges, idempotency and actual backup/restore must be independently verified before deployment. Audit grant/revoke/change plus authorised delegated requests (not a claim of successful business action); lifecycle invalidation timestamp is retained on the grant row until an audited replacement or withdrawal. Existing role security inconsistencies need separately reviewed reconciliation rather than broad expansion. No production data or credentials in tests.


## Second staff responsibilities workspace — owner direction 10 December

The owner prioritised individual permissions ahead of the outstanding Merge Planner (#379 / draft PR390). The intention is to cover **every routine operational function**, per individual, irrespective of their normal Staff / Admin / Manager role. Preserve inherited permissions, identity, audit actor, record linkage, and security constraints. A normal role is not changed or impersonated. New grants start immediately, with no expiry; untick and save to withdraw. Existing valid dated grants are preserved, with optional dates collapsed. A separate My Responsibilities screen lists current grants only, with canonical links and no generic alternate screen.

| Capability | Existing roles | Exact extra scope in this candidate |
|---|---|---|
| Manage conflicts — ownership.resolve | Owner/Manager | Existing /approvals?tab=client_claims only: actual ownership conflicts; POST /approvals/client-claims/resolve; no unrelated approvals, no self-benefiting or own-case decision; recheck permission inside assignment transaction and audit actual actor. |
| Upgrade Work Management — upgrades.oversight | Owner/Manager/Admin | GET /upgrade-worklists, dated daily activity, GET /upgrade-worklists/:id and /upgrade-worklists/task/:taskId. Team progress, customer line evidence and history. No allocation unless separately granted; no ability to record another recipient's outcomes or access unrelated tasks. |
| Four previously deployed capabilities | Existing inherited roles | Unchanged except optional date entry, persistent by default. |

### Remaining functional catalogue: map each actual route and operation before enabling

- Customers: general assignment and bulk reassignment; customer/account details; fixed service and source evidence; claim approval; new prospect and inquiry management.
- Data Review: review/resolve identity/import discrepancies, selective merge proposals and distinct independent approval (not actual destructive merge).
- Commercial: upgrade reconciliation, Excel dispatch, deals and Black Friday, master account/grouped reports.
- Administration: attendance and team task oversight/dispatch; Library document management; supplier and monthly imports; safe preview, review and publication as separate named grants; master register; office tools and reporting.
- Distinguish restricted security administration (identity, roles, passwords, delegation, credentials, irreversible archive, protected approval and private/external communications). Do not silently treat those as ordinary operational grants. Review protected workflows separately with the Owner.

This is an expansion of the established six capability contracts, not the complete catalogue. Do not expose checkboxes for unimplemented routes, replace role values, allow inherited roles to be withdrawn through this add-only form, or treat menu visibility as permission enforcement. No migration or production grant required for this source-only release. No production activation without explicit exact release approval. PR390 remains separate.

## Monthly import reporting — additional bounded responsibility

`imports.report` is a separately grantable read-only capability for eligible Staff/Admin; existing Owner/Manager access is preserved. Actual mounted router is `server.js` → `os-launcher-settings` → `monthly-import-management`. The three GETs (management results, safe/evidence preview, CSV) use the exact capability guard and existing read-only services. The management and bulk-preview templates suppress mutation controls and unrelated management links for delegated users; all exception-decision, retry and finalisation POSTs and exception editor GET keep their original guards. No change to monthly upload/matching, existing business roles, or database schema. Tests exercise actual route gates against disposable MariaDB grants and render both management and delegated HTML variants. Full import operation delegation and full browser acceptance remain outstanding; no production approval implied.

## Attendance route collision correction

The real `server.js` mounts the attendance-administration router through `os-launcher-settings` before `src/routes/index.js`. The original report GET at `/backoffice/attendance` was therefore shadowed by the administration screen. Keep that existing management screen and all five mutation endpoints unchanged. `attendance.report` now opens `/backoffice/attendance/login-report`, with the existing guarded `/backoffice/attendance.csv` export. The management screen links to the distinct report for its inherited Owner/Manager roles. The browser harness mounts both real routers in production order for the attendance paths and checks exact permission, actual login evidence, export, denied administration and all five POSTs, and immediate withdrawal. The report retains its existing automatic expired-session housekeeping; it grants no ability to adjust hours, settings or leave. No additional migration.

## Supplier reconciliation delegation

`upgrades.reconcile` independently grants the existing read-only supplier comparison upload and discrepancy workbook generation. The same Upgrade Centre renders a focused reconciliation view at `/upgrade-centre?view=reconciliation` if requested or the actor has no allocation permission; it does not load or render the upgrade report, exports or worklist/delivery controls. The actual multipart POST `/upgrade-centre/reconcile` enforces the grant, existing CSRF and size limits, and rechecks permission after parsing, before the read-only snapshot. The allocation and optional internal Excel delivery endpoints retain separate guards. Existing inherited Owner/Manager/Admin rights remain. Browser proof uses actual CRM snapshot, real CSV upload and workbook readback, negative route tests and revocation. No schema or production changes.

## Attendance operational duties

Two distinct extra capabilities `attendance.leave` and `attendance.time` reuse the existing Attendance Register and route handlers. The first allows capture/cancellation of leave for other active non-owner staff; the second allows manual time capture and corrections with original-time audit. Neither grants system configuration, own/Owner record changes, unrelated login-report export or the other mutation capability. Delegated requests require a session-bound form token and current exact grant under the transaction lock, lock and validate target staff, check overlapping approved leave/time, and record actual actor business audit in the same transaction. Existing Owner/Manager/Admin baseline routes retain access. Browser and MariaDB readback prove independent grant, actual changes, audit, scope/CSRF, overlap and revocation. The original automatic login/clock-in middleware remains unchanged. No schema changes.

## Monthly import staging upload

`imports.upload` uses the existing multipart parser and staging transaction, with an upload-only view sharing the original form. It exposes no historical batches, matching, decisions or finalisation. The extra grant is checked again under the staging transaction, the session-bound CSRF token is checked after parsing, and the actual actor is recorded in each staged batch and a transactional audit entry. Existing Owner/Manager/Admin access remains. Synthetic browser acceptance checks a real XLSX upload, duplicate prevention, no customer changes, denied other routes, audit and withdrawal. No schema change.

## Customer account details

`customers.account_details` opens a focused active-customer lookup and the existing Customer Details form. It grants only the extra account-number, lifecycle and line-status fields normally inherited by Owner/Manager/Admin. Ordinary staff edit access remains separate. Existing account-link conflict rules, duplicate checks and record readback apply; no archive, merge or linked-account reassignment. A delegated save requires a session CSRF token, full original-row fingerprint, active non-archived record and fresh transaction-level grant. The actual actor and before/after account/status values are audited atomically. No additional schema change.

## Monthly import processing

`imports.process` is independent from upload, report and manual exception/finalisation authority. It reuses the canonical matching engine and deterministic exact-match auto-approval, with a focused confirmation screen. For a delegated actor, legacy staging confirmation, matching, exact-match approval and actual-actor audit commit atomically under the existing permission lock. The original management flow is preserved. Manual decisions, retry and finalisation remain under their original guards; no customer record is finalised. No schema change.

## Staging exception correction and review

`imports.correct` and `imports.review` independently reuse the existing exception queue and actions. Delegated users see only eligible pending rows and their permitted forms. A session token, original-row revision, locked fresh grant and eligibility checks protect every write. Ordinary correction does not reset previously decided or completed rows or protected identity/historical evidence. Review can link a stored existing candidate or defer/reject another staff member's row; it cannot approve fixed creation, review its own uploaded/corrected row, retry live writes, or finalise. Existing Owner/Manager workflow remains unchanged. Actual actor audit and matching safety checks remain transactional. No schema change.

### Grouped upgrade reporting and exception hardening

`upgrades.grouped_report` provides the existing grouped-account report and review CSV without correction, account creation or master-register navigation. Owner/Manager baseline is unchanged. Delegated import correction and review revalidate unresolved evidence in the existing locked transaction; the queue suppresses a user's own corrected rows for independent review, and search follows the per-row review entitlement.

## Team task coordination

`tasks.coordinate` is independent of task completion review and private communications. It provides a focused view of ordinary active team tasks, with explicit reason for priority/deadline changes or cancellation. No reassignment, staff impersonation, false read/progress/completion, attachments, ownership claim decisions or upgrade worklist changes. Fresh locked exact grant, original-row revision and CSRF protect transactional task, notification, comment and actual-actor audit writes. Owner/Manager/Admin inherit the new narrowly scoped coordination screen; previous management actions remain unchanged.

## Office documents

`office.documents` grants only private Word/Excel generation, listing and own-file download through the established Office screen. The exact live-environment guard remains; owner mailbox, email and inbox routes retain their previous management and identity restrictions. The private artifact store rechecks the grant inside the file-metadata/audit transaction, cleans failed writes, records actual staff ID and document hash, and preserves ownership. Actual browser tests use the same store in a private synthetic directory and isolated MariaDB (not the production root or mailbox).
## Optional upgrade Excel delivery

`upgrades.dispatch_excel` grants the existing report/export and explicit preview/confirm for a private single-recipient Excel reminder, independent of worklist allocation, team oversight and reconciliation. The delegated confirmation consumes a session-bound token, rechecks the exact grant and active recipient under transaction lock, re-reads the current report fingerprint, and creates the workbook file, notification, dispatch, attachment and actual-actor audit together. No external communication or operational line/worklist changes. Existing management delivery remains compatible. The browser fixture uses the actual private attachment store and verifies real workbook download, withdrawal and one-time confirmation.

## Grouped telephone-line verification

`upgrades.grouped_verify` independently opens the canonical grouped review list and line screen without granting CSV export, account/customer changes, merge, reopening or broader management access. The same evidence is locked and fingerprinted on display and save. Only a single verified, unambiguous active mobile relationship or a non-mobile service with no conflicting customer/supplier evidence can be recorded; a missing official account remains pending. Existing links cannot be replaced by a differently linked candidate. Explicit source confirmation, reason, CSRF, actual actor, fresh exact grant and existing review history/audit are required. No group-wide mutation, creation, ownership move, or existing work dispatch alteration. All other identity corrections remain separately restricted.

## Source evidence and Base Details preparation

`imports.source_evidence` restores raw source evidence exclusively from an identical existing file, with exact grant under the original transaction, CSRF and original hash/row-fingerprint checks. `base_details.report` is read-only. `base_details.reconcile` matches only pending/unmatched confirmed rows of a selected VODACOM_BASE batch; reviewed/applied decisions are untouched. `base_details.rematch` independently rechecks only current pending not-applied mobile import proposals. Delegated mutations require explicit confirmation, CSRF, current exact grant and same-transaction actor audit. No delegated staging/publication of the current mobile base, account creation/unification, event sync or protected identity decision. All three use the existing Base Details Centre and hide controls not actually granted.

## Account Intelligence responsibilities

Independent `billing.report` (internal report and original PDFs), `billing.upload` (original supplier evidence only; no customer or account write), `billing.investigate` (internal investigation of independently uploaded source evidence for both months, current locked evidence and actual actor audit). Same canonical Account Intelligence screen. Upload-only staff cannot browse the document register. Billing investigation cannot create a verified customer explanation, overwrite another reviewer's decision, self-review, change identity, or approve an external communication. Existing owner/manager paths retained.

## Fixed account and service maintenance

`fixed.contact_details` and `fixed.service_details` independently expose a bounded search within the existing Fixed Services Centre and its canonical account/service edit forms. Exact server allowlists, fresh locked permissions, complete original-row revision, verification reason and transactional audit. Fixed customer identity, account link, authority, assigned staff, service identifiers, contract dates and status cannot change through these responsibilities. No creation or cancellation. Existing management and ordinary staff change-request workflow retained.

## Team inquiry coordination and resolution

`work.inquiries_coordinate` and `work.inquiries_resolve` share the existing Work Centre and Case screen. Coordinate open non-owner inquiries (active category/staff, priority, deadline, open status); independently resolve with verified result, action, reason and actual employee. Fresh transactional grant, CSRF, exact original-record revision, canonical notes and bounded audit without exposing private owner reminders. No cancellation, reopening, protected owner work or customer ownership changes. The legacy direct closure now retains management and own-responsible staff access while denying closure of another employee's inquiry.

## Black Friday current campaign responsibilities

`campaign.report` is internal team campaign reporting (read-only, no linked private task or inquiry descriptions). `campaign.allocate` is bounded allocation of exact existing active due mobile lines to the already uniquely verified active non-owner staff owner, through the canonical Black Friday screen. One original source row and a unique exact CRM line, verified current account, matching group evidence, no existing task or open work, current campaign pointer, exact preview token, transactional permission and actual actor/audit are required. Up to 25 selected rows commit atomically or none. No new import, unassigned or conflicting ownership, customer/contract changes, outcome overrides or external messages; ordinary own campaign view and original manager workflow remain.


## Independent Library and Deals publication (candidate; tests required)

`library.publish` and `deals.publish` are distinct, scoped grants for eligible non-management staff on the existing canonical Library publishing screen and batch endpoint. New all-staff documents only: standard Library categories exclude Deals and Manuals, while Deals has its own exact category grant. Original management access and existing separately granted Manuals publisher flow remain unchanged. No management-only files, company favourite changes, metadata/version changes, archive, deletion, snapshot/export, or publisher administration is newly delegated. The actual grant is checked under the actor lock after multipart parsing; session-bound one-use publication receipt, actual actor, document/version IDs and audit commit together. Existing private storage cleanup handles rejected uploads. Real browser/MariaDB test exercises actual file publication, category separation, audit, file readback, stale/replay/revoked forms and denied protected endpoints. No schema change or production release.


## 11 December — priority correction: designated Manager may allocate operational duties

The Owner expressly prioritised Gerda’s actual ability to hand over management responsibilities. `staff.delegate_operational` is a separately named Owner-issued entitlement available only to an eligible Manager. It does not grant any new role, identity administration, password access, security functions, or onward delegation. The designated Manager uses the existing My Responsibilities workspace and shared Permissions & Responsibilities form to select eligible active Staff/Admin recipients (only roles with an additional Manager capability). Only catalogued capabilities already inherited by Managers, excluding allocation authority itself, can be issued. The Manager can change/withdraw only their own grants; other grantors’ existing rows remain locked. Server verifies current actor, target, Manager authority under the transaction lock, grant ownership, stale revisions and CSRF, and records the actual grantor. Owner can still withdraw all grants. Issued duties are indefinite until explicitly withdrawn; removing designation blocks further allocation, while the existing 041 trigger invalidates issued grants if the grantor is deactivated or changes role. No new schema or production grants. Real MariaDB and browser tests cover grant, action, withdrawal, protected grants, role eligibility, stale forms, and authority removal. Routine approvals and remaining staff task dispatch still require separate exact workflow coverage.


## Scoped routine Approval Centre responsibilities

`approvals.account` and `approvals.customer` are separate Manager-delegable responsibilities. They use the canonical Approval Centre filtered to exact manager-level provisional mobile/fixed account-number approvals or ordinary customer-details proposals, respectively. No generic staff role or protected approval is granted. Scoped writes use fresh transaction authority, actual active independent grantor/actor and requester checks, CSRF, exact request fingerprint, reason, confirmation, locked affected rows, ownership conflict checks, existing provisional approval service and transactional audit. Captured official number conflicts and duplicate mobile lines are refused. Owner-protected, own-request and arbitrary/unknown request types remain inaccessible. The existing management endpoints and normal permissions remain unchanged. Ordinary staff-task approval queue and additional routine new-service/claim request handlers still require explicit review. Browser and MariaDB tests exercise synthetic records only.
