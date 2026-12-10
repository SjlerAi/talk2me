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
