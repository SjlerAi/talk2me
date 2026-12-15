# TK2M database integrity and authority register — phase 1

15 December 2026, Lenovo workstream, issue #457. Production/integration observed: `3cdb3b22ea2c40af01328b21828431460fee10ed`; authenticated owner release receipt 15:02 SAST, acknowledged HOLD `560404c07a2bc187e77de08dcd74a9fd4baff472`. The original 712-line customer redistribution is complete. This register concerns the whole operational CRM, not a second redistribution. HP is developing Staff Client Portfolio and is the exclusive production release operator.

## First verified findings

Read-only consistent snapshots on the authoritative production database `talk_crm_stage` (historical name), exact deployed source; aggregate outputs only. 3,208 active CRM client rows. The deployed ownership preview's 937 missing direct assignments across 358 account groups and exact fingerprint `df5a8bdb665a649719dfb0f6c09673bfc593e75d2f962dc32b18933d4f8b4388` are unchanged.

| Preview category | Missing rows | Current sibling fallback matches recorded canonical owner | Different | No canonical owner | 90-day next upgrade date |
|---|---:|---:|---:|---:|---:|
| Proposed insert only | 331 | 331 | 0 | 0 | 25 |
| Canonical consistent, master corroboration needed | 294 | 294 | 0 | 0 | 47 |
| Technical follow-up | 197 | 197 | 0 | 0 | 21 |
| Exception | 115 | 104 | 7 | 4 | 14 |
| Total | 937 | 926 | 7 | 4 | 107 |

Both legacy most-recent sibling and scope-guarded sibling lookups gave the same aggregate result in this snapshot; no original-cohort line-scope marker among the 937. One of the seven different-owner lines has a next upgrade date within 90 days; one has a populated birthday field (possibly the same line). No inference about birthday due dates or real UI access failures. Matching a canonical owner does not establish that the owner is correct or prove that all consumers use the same policy. No inserts, updates, migrations or release control changes performed.

| Referential check | Exceptions |
|---|---:|
| Active client with non-null canonical account reference missing target | 0 |
| Active assignment missing client | 0 |
| Fixed account non-null canonical reference missing target | 0 |
| Fixed service missing fixed-account target | 0 |
| Active assignment pointing to unavailable staff | 4 |
| Active canonical account pointing to unavailable staff | 1 |
| Active assignment linked to inactive client | 3 |

The four unavailable-owner assignments all refer to active lines; zero have next upgrade dates within 90 days or open upgrade items. The one unavailable canonical owner has one active mobile line, zero active fixed accounts. Of three inactive lines with active assignment rows, two have next upgrade dates in 90 days, zero have open upgrade items; preserve their lifecycle and dates, investigate provenance. Counts may overlap.

| Work scope | Total | Null recipient | Unavailable recipient | Missing referenced customer | Inactive customer |
|---|---:|---:|---:|---:|---:|
| Tasks unread/seen/in_progress | 261 | 0 | 4 | 0 | 3 |
| Followups open | 1 | 0 | 0 | 0 | 0 |
| Upgrade items not upgraded/declined | 738 | 0 | 0 | 0 | 0 |

These checks are bounded by the exact statuses and joins. They do not constitute a full database integrity certification. Unavailable staff means referenced staff missing, inactive or deleted. Preserve all valid customer/service records, history and work. The prior four legacy-profile customer records must not be deleted or deactivated as test data without specific proof.

## Core data dictionary — working authority map

Field authority must be proven from live schema, existing write paths, supplier provenance and owner business rules. This is the initial register, not a migration specification.

| Entity | Role and key fields | Authority / caveat |
|---|---|---|
| clients | id, account_id, account_number, is_active, lifecycle_status, line_status, cell_number(_normalised), package_name, previous/next_upgrade_date, contract_term_months, source_system | Operational mobile CRM record; retain individual contract and service lifecycle. Never merge by phone/name alone. Supplier evidence can disagree. |
| customer_accounts | id, account_number(_normalised), assigned_staff_id, assignment_confirmed_at, account_status | Canonical customer/account grouping and account ownership evidence; not universal authority over explicitly allocated individual lines. |
| client_assignments | client_id, account_number, assigned_staff_id, is_active, updated_at | Exact mobile assignment evidence; existing unique client key and historical rows must be preserved. Missing row does not mean customer has no owner. |
| fixed_accounts | id, account_id, linked_client_id, linked_mobile_account_number, account_status, assigned_staff_id | Fixed-service account identity and ownership; preserve distinct verified links. |
| fixed_services | id, fixed_account_id, service_status, solution_id, package_name | Individual fixed service. Do not count fixed accounts as services. |
| staff_users | id, role, is_active, deleted_at | Staff availability and role; not proof of ownership. |
| crm_master_active / crm_master_runs | current run pointer and readiness | Published master snapshot selector; retain provenance. |
| crm_master_customers / crm_master_services / crm_master_service_sources | customer_key/service_key and CRM/supplier/fixed references, link_state and verification_state | Evidence and cross-source link register; absence is not a proven contradiction, conflicting links must remain reviewable. |
| mobile_base_current | supplier phone and account core, CRM references | Supplier evidence, not permission to transfer ownership. |
| crm_v_master_clients / crm_v_master_actionable_upgrades | CRM fields plus master links | Derived operational read models, not independent records to edit. |
| data_change_requests | request type, target scope, decision/status | Approval history and pending ownership evidence. |
| audit_log | action_type, entity_type, entity_id, before/after evidence, timestamp | Preserve history, explicit allocation scope and chronology. Not every historical consultant event establishes current ownership. |
| staff_tasks / customer_followups | assigned_to, related client, status | Work responsibility independent of account ownership; do not silently transfer. |
| tk2m_upgrade_worklists / tk2m_upgrade_worklist_items | recipient_staff_id and per-client outcome | Upgrade work responsibility and completion history; protected transactional handover only. |

## Consumer matrix — first source review

| Consumer | Current source behavior | Investigation |
|---|---|---|
| Account Assignments / ownership preview | Grouped ownership evidence via customer-ownership-evidence; canonical, exact line, fixed and pending evidence | Reference verified group scope and exception classification. |
| Master customer search | master-customer-search; canonical account owner, exact scoped lines, sibling evidence and management policy | Compare visibility/search/detail by role with synthetic mixed, conflict and canonical-only examples; never widen access. |
| Customer 360 / note default | customer-360-safe; exact assignment first, otherwise most recent matching-account assignment; canonical account queried separately | Reproduce conflicting default and displayed ownership; do not choose a winner solely by recency. |
| Zippy owner queries | zippy-owner-queries; scope-guarded matching-account fallback for birthdays and staff-filtered upgrades | Compare reporting results and ambiguity handling. Preserve owner-only bridge. |
| Upgrade reporting/worklists | master-derived operational views plus current staff ownership and worklist recipients | Complete exact query-path review; date eligibility is not a work assignment. |
| Staff Client Portfolio (HP) | New separate read-only implementation | Share canonical-only, exact direct, mixed scope and conflict distinctions, without changing HP files. |
| Tasks/reminders/communications and other CRM routes | Not fully audited yet | Map all actual ownership consumers, then test role-specific behavior. |

Source reviewed at exact baseline in `src/services/customer-ownership-evidence.js`, `src/services/tk2m-cohort-line-scope.js`, `src/services/master-customer-search.js`, `src/routes/customer-360-safe.js`, `src/services/zippy-owner-queries.js`, `src/routes/client-assignment-centre.js`, and initial upgrade reporting paths. This is not a claim of completed source-wide coverage.

## Next execution order

1. Reproduce actual consumer discrepancies on synthetic data; prioritize seven different-owner cases and unavailable staff/work. Confirm required policy with owner only where evidence cannot establish authority.
2. Define common, conservative ownership resolution states (verified exact, verified account-level, intentional line-scoped, missing, conflicting, unavailable). Do not flatten mixed ownership, widen access, or silently route work to a guessed owner.
3. Add targeted regression tests to the affected existing readers and writers, then reconcile exact focused code with HP under V4.2. No redundant cleanup centre.
4. Decide which of the 331, 110 and further records genuinely need direct assignment creation only after consumer requirements are proven. Any actual production correction requires separate explicit approval, fresh locked scope, verified backup/recovery, transactional proof and preservation checks.
5. Continue duplicate/inactive cleanup under #421/#416, permanent reassignment and work handover under #445, search/performance and role-specific QA. Retire temporary facilities only through separately reviewed change.

No production correction, release or role modification is authorised by this document.

## Phase 2 — prioritize true ownership integrity exceptions (15 December)

Exact PR456 production baseline 2e4cd31e38fcc370bf31cb1bba71972a3554b92a; secure 15:26 SAST receipt verified HOLD dbfa087004c5721e5c7414b1b9cfab6680c925d8. The full 3,208 active-row ownership inventory is: 2,252 direct + canonical agree, 933 canonical-only, 16 direct-only, four neither, three unmarked direct/canonical disagreements. The narrower previously observed seven different sibling lookups and four no-canonical missing-direct rows fall in five verified account groups covering 18 active lines. No exact audit ownership proof for any of these 11 in examined action types. Three groups have competing evidence (two mobile, one mobile/fixed), one has no evidence and one has sole sibling evidence; all have open work (six upgrade items and 15 tasks combined). Existing protected work handover is required before any changes that affect that work. No selection of an owner by recency.

The 13 disputed groups comprise 113 linked active mobile rows; four active direct assignments have unavailable owners and no active canonical alternative. Four open tasks have unavailable recipient (three with no linked customer, one with active customer; all creators available but not automatically responsible). Three active assignments to inactive records require protected lifecycle review, not automatic reactivation. These scopes overlap.

PR458 replaces inconsistent Customer 360 display and internal-note recipient defaults with a read-only, conservative ownership context. Exact CI 49551474465 SUCCESS and real MariaDB/Chromium receipt. Existing access permissions and assignment writers unchanged. PR460 adds an owner-only focus within existing Ownership Evidence Review, without changing the 331-insert digest or applying data. Equivalent read-only production classification found 23 distinct priority groups / 126 active linked rows / 125 non-cancelled client lines; four lack both explicit owners, seven groups outside the original review filter. Reasons overlap: 13 disagreements, 11 missing canonical, three with neither, four unavailable-owner groups. This is an actionable management decision population, not an automatic allocation list. HP coordinates release; no production data corrections approved by this documentation. Continue consumer audit (Zippy, reporting/worklist ownership and search), preserve #445/#421/#416 dependencies.

## Permanent architecture decision — Zippy is part of TK2M (owner approved, 15 December 2026)

The owner confirmed that Zippy is an interface to the operational TK2M CRM, not a second CRM or independent analytics engine. One authoritative production database, one set of current CRM business rules, one set of permission and protected write workflows. No separate interpretation of ownership, upgrade eligibility, date windows, customer lifecycle, reporting counts or staff responsibility. No legacy/UAT database or fallback to stale data. The standalone interface/bridge may format responses and authenticate requests but must not independently select customer populations or infer owners. A raw database date and an actionable upgrade are different CRM-defined states; Zippy must report them using the same CRM definitions, never invent its own.

Implementation priority under #457:
- Upgrade Centre already calls `reportFilters`, `snapshot` and `buildReport` from `src/services/tk2m-upgrade-report.js`. Zippy currently has separate raw-client and sibling-assignment SQL in `src/services/zippy-owner-queries.js`. Reuse the authoritative CRM service for upgrades, including the exact shared dates, staff filters and selected line/group totals. Translate only supported natural-language requests into those validated filters. For arbitrary calendar months not represented by the current CRM controls, use a shared validated extension or explicitly explain the supported period; do not add Zippy-only eligibility rules. Distinguish total matches from displayed results (currently Zippy caps lists at 30).
- Correct shared ownership semantics in the CRM service itself, then both screens and Zippy inherit the correction. Never promote an ambiguous owner or unavailable staff member; preserve intentional per-line allocation and existing access restrictions. Birthdays, attendance, tasks/messages, portfolios and staff performance must likewise call their corresponding authoritative CRM read or command services, not parallel SQL or duplicated business logic.
- Verify the actual signed live Zippy-to-TK2M bridge and production identity. The repository still contains historical bridge/UAT naming and validation; do not assume those endpoints are the live integration or activate them. Preserve existing authenticated owner restrictions, confirmations, audit and approved write procedures.
- Acceptance: identical CRM and Zippy counts, record IDs, ownership, date boundaries and eligibility for equivalent filters on the same database snapshot, including conflicting/unverified cases, unknown/deleted staff and list truncation. Changes in CRM reflected on the next authorized request; fail transparently when live CRM evidence is unavailable. No cached/stale answer presented as current. Test each existing function and live integration after controlled release.
- Separate 488 raw-date records from actionable records for evidence review; do not force them into the actionable register merely to make counts agree. Correct records at their authoritative source only after verification and the required approval.

This is an owner-approved architecture and development requirement, not approval to merge, deploy, change live customer data or execute any of the 331 proposed inserts. HP remains exclusive production release operator; PR458/460 heads retained. Implementation and parity acceptance remain outstanding.

## Actual Zippy3 source and upgrade parity implementation (15 December 2026)

Fresh verified hosted Zippy3 source (not historical apps/zippy) at 9cfca66805959547edb9ea1ec2e824ee034585e6, 98 tracked files, clean tracked tree, no configured remote. GitHub SjlerAi/zippy3 main README-only; hosted SHA unavailable, initial source-import draft PR1 incomplete. Read-only Zippy3 CRM database connection independently matches TK2M production. Actual tool uses direct raw SQL with next/legacy upgrade-date fallback and no active/lifecycle restriction. Exact PR461 shared report December 89 actionable lines / 70 account groups; actual Zippy3 raw 108, 19 raw-only: 5 inactive, 11 master conflict, 2 unknown status, 1 no master reference, 0 report-only. This supersedes the older historical Zippy query comparison for actual deployed Zippy3. Existing CRM Future report 318 lines / 228 groups through 2027-03-15. No records modified.

TK2M PR462 (head 53d5c58ac70cf9d58819e7f33026e9166ef1ebaa) reuses the authoritative Upgrade Centre read service for the existing signed lookup, no independent eligibility SQL. Actual isolated MariaDB + signed HTTP regression passed on initial candidate, and historical fixture corrected; final exact validation in progress when recorded. Zippy3 PR3 (head 2c4c35b83fd19b9e9be838195a32ee8a4254299c) independent adapter 5/5 tests passed, rejects unavailable/legacy/mismatched responses, no fallback. Actual host app must first be securely source-imported/reconciled, then wire existing permission-checked tool and signed gateway allowlist, remove old upgrade SQL, full app and live parity tests. No release or production write. Ownership parity follows through corrections to shared CRM report semantics, not separate Zippy calculations. Other tool families remain outstanding. HP sole TK2M release operator.
