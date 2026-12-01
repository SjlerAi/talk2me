# TK2M Phase One: isolated Kloka database technology transfer

Reference: accepted Kloka PR28, merge 067ab6bf04172547b9db4fcaf343abb697d0d7ea; hosted proof issue 21 comment 7301994173.
Based on native TK2M release 18a7017e88508f3a0ae551b7092cf858a39b9fb6.
The Python proof is the accepted Kloka UAPI/MariaDB lifecycle port with fixed synthetic-only identities and expanded column-definition/type checks. CI runs the actual port with disposable MariaDB.

**Draft test branch only. No production commissioning.** The normal production branch YAML, installed release agent/driver, application, control and existing credentials remain unchanged. The test branch's single native cPanel YAML task preserves the existing account/path/endpoint guards and uses the existing poller/deploy/migration locks plus exact production HOLD. It invokes only the isolated proof, not release activation. No separate gateway, scheduler, agent or terminal provisioning.
The exact test branch, CI, existing V3 safeguards and host authority must be reviewed before hosted execution. Verify clean native checkout, exact remote ref, account inventory, protected metadata grants, actual production worker and health. Reserve a new private evidence directory; refuse reuse or drift. Preserve existing grants and worker. No production SQL, backup, credential reads, or application writes. The former production recovery provisioning request is not retried. Retain only the test resources/evidence on success or ambiguity; do not automatically delete or repeat.
Return native checkout to original branch after terminal result. Do not merge this test-only branch into production. CI is not hosted acceptance.
