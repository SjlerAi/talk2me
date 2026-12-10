# Staff responsibilities — initial bounded candidate (issue #382)

Owner approved priority on 10 December 2026. Baseline a5bef748e4335c6ece2946f3c347fb29ba364a37. Preserve all existing roles. No default grants. Only the Owner can grant/revoke a named extra capability for an eligible other individual. Never simulate a different role or substitute broad role guards.

## Actual capability coverage

| Capability | Existing inherited roles | Reviewed route coverage | Candidate |
|---|---|---|---|
| Daily Screen Usage and CSV | Owner, Manager | GET /backoffice/staff-usage/daily and /backoffice/staff-usage/daily.csv | Explicit extra grant |
| Weekly Detailed Staff Audit and CSV | Owner, Manager | GET /backoffice/staff-usage and /backoffice/staff-usage.csv | Explicit extra grant |
| Other operational functions | Existing rules unchanged | Separate route/service/record-scope audit required | Not grantable yet |
| Protected identity, role, passwords, delegation itself, destructive actions, protected approval/self-approval, owner mail/Zippy/external send | Existing rules unchanged | No role spoofing or generic bypass | Not grantable |

This is a first functional slice, NOT full permissions acceptance. The owner-only contact-list preparation initially proposed in #382 is not enabled: its live mount and sending boundary must first be verified. Managers already inherit both report capabilities; this slice demonstrates individually delegating them to otherwise ineligible staff, not additional owner-only authority to managers. Full coverage including safe manager delegation remains required.

The additive 041 schema needs verified live staff_users/audit_log shape, strict scoped migration runner, isolated backup/recovery rehearsal and independently reviewed installed driver/recovery capability. No production migration or rollout is approved. Existing original guards remain intact when the table is absent. New owner UI reports unavailable; no implicit grants. Test actual routes, stale session and stale form, malformed inputs, role/deactivation/reactivation transitions, revocation/expiry, durable audit and concurrent changes. Candidate includes a single-statement lifecycle invalidation trigger: role, active flag or deletion-marker changes invalidate affected grants; reactivation must not revive them. Trigger definitions, privileges, idempotency and actual backup/restore must be independently verified before deployment. Audit grant/revoke/change plus authorised delegated requests (not a claim of successful business action); lifecycle invalidation timestamp is retained on the grant row until an audited replacement or withdrawal. Existing role security inconsistencies need separately reviewed reconciliation rather than broad expansion. No production data or credentials in tests.
