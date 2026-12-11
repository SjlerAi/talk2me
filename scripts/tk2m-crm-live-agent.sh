#!/bin/bash
# Dedicated TK2M PRODUCTION release poller (one-time commissioned under Bible V2.1).
# Reads only deploy/tk2m-crm-live-control.json on the existing dedicated GitHub
# control branch. Does not read, re-enable or modify the retired staging poller.
set -Eeuo pipefail
umask 077
export PATH="/opt/alt/alt-nodejs20/root/usr/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

CONTROL=/home/talk/tk2m-crm-deploy-control
STATE=/home/talk/crm-live/ops
DRIVER=/home/talk/crm-live/ops/deploy-tk2m-live
APP=/home/talk/repositories/talk2me-crm-stage
MANIFEST="$CONTROL/deploy/tk2m-crm-live-control.json"
CONTROL_REF=refs/heads/deploy/tk2m-crm-control
CONTROL_ORIGIN=https://github.com/SjlerAi/talk2me.git
RELEASE_URL=https://crm.tk2m.co.za/api/release
HEALTH_URL=https://crm.tk2m.co.za/api/health

fail(){ printf 'TK2M_PROD_POLLER_REFUSED: %s\n' "$*" >&2; exit 1; }
# A manual request is not a competing deployment route. It must identify the
# exact current GitHub manual approval and acquire this same transaction lock.
invocation=automatic
manual_request=
if [[ $# -ne 0 ]]; then
  [[ $# -eq 2 && "$1" == --manual && "$2" =~ ^tk2m-[A-Za-z0-9_-]{8,80}$ ]] || fail "invalid invocation"
  invocation=manual
  manual_request="$2"
fi
export TK2M_INVOKE_ROUTE="$invocation"
[[ -f /home/talk/crm-live/PRODUCTION_ACTIVE ]] || fail "production marker absent"
[[ -d "$CONTROL/.git" && -x "$DRIVER" && -d "$APP/.git" ]] || fail "installed production control/driver missing"
[[ -f "$STATE/production-poller.lock" && ! -L "$STATE/production-poller.lock" ]] || fail "poller lock identity"
exec 8>>"$STATE/production-poller.lock"
if ! flock -n 8; then
  printf 'TK2M_PRODUCTION_POLLER_BUSY\n'
  exit 0
fi

[[ "$(git -C "$CONTROL" remote get-url --all origin)" == "$CONTROL_ORIGIN" ]] || fail "unexpected control origin"
[[ "$(git -C "$CONTROL" status --porcelain --untracked-files=all)" == "" ]] || fail "dirty release control checkout"
head="$(timeout -k 5s 30s git -C "$CONTROL" ls-remote "$CONTROL_ORIGIN" "$CONTROL_REF" | cut -f1)"
[[ "$head" =~ ^[a-f0-9]{40}$ ]] || fail "GitHub control ref unavailable"
if [[ "$(git -C "$CONTROL" rev-parse HEAD)" != "$head" ]]; then
  timeout -k 5s 30s git -C "$CONTROL" fetch --quiet --no-tags "$CONTROL_ORIGIN" "$CONTROL_REF"
  [[ "$(git -C "$CONTROL" rev-parse FETCH_HEAD)" == "$head" ]] || fail "control SHA mismatch"
  git -C "$CONTROL" checkout --quiet --detach "$head"
fi
[[ -f "$MANIFEST" && ! -L "$MANIFEST" && "$(realpath "$MANIFEST")" == "$MANIFEST" && "$(stat -c %h "$MANIFEST")" == 1 ]] || fail "no separately approved production manifest"
[[ "$(git -C "$CONTROL" status --porcelain --untracked-files=all)" == "" ]] || fail "dirty release control checkout"
blob="$(git -C "$CONTROL" rev-parse "$head:deploy/tk2m-crm-live-control.json")"
[[ "$blob" =~ ^[a-f0-9]{40}$ && "$(git -C "$CONTROL" hash-object --no-filters "$MANIFEST")" == "$blob" ]] ||
  fail "control manifest differs from approved blob"
canonical="$(git -C "$CONTROL" show "$head:deploy/tk2m-crm-live-control.json" | python3 -c 'import sys,json
def pairs(values):
 d={}
 for k,v in values:
  if k in d: raise ValueError("duplicate")
  d[k]=v
 return d
def bad(x): raise ValueError("nonfinite")
print(json.dumps(json.load(sys.stdin,object_pairs_hook=pairs,parse_constant=bad)))')"
parsed="$(node - "$canonical" <<'JS'
const m=JSON.parse(process.argv[2]);
const fail=t=>{console.error('Invalid TK2M production manifest: '+t);process.exit(2)};
if(!m||Object.getPrototypeOf(m)!==Object.prototype||![1,2].includes(m.schema)||m.environment!=='tk2m-production'||m.production_cutover!==true)
  fail('production identity');
const fields=['schema','environment','production_cutover','action','owner_approved','request_id','release_sha','release_branch','expected_previous_sha'];
if(!fields.every(k=>Object.hasOwn(m,k))||Object.keys(m).some(k=>!fields.includes(k)&&!['route','migration','adoption'].includes(k)))fail('manifest fields');
if(m.schema===1&&(m.action!=='hold'||m.route!==undefined||m.adoption!==undefined||m.migration!==undefined))fail('legacy control is HOLD only');
if(m.schema===2&&((m.action==='hold'&&m.route!=='none')||(m.action==='deploy'&&!['automatic','manual'].includes(m.route))))fail('release route');
if(!['hold','deploy'].includes(m.action))fail('action');
if(typeof m.request_id!=='string'||!/^tk2m-[a-zA-Z0-9_-]{8,80}$/.test(m.request_id))fail('request id');
const releaseBranch=typeof m.release_branch==='string'&&/^release\/tk2m-[a-zA-Z0-9._-]+$/.test(m.release_branch)&&!m.release_branch.includes('..')&&!m.release_branch.endsWith('.lock');
if(!releaseBranch&&!(m.action==='hold'&&m.release_branch==='prep/crm-tk2m-subdomain-20261027'))
  fail('release branch');
if(typeof m.release_sha!=='string'||!/^[a-f0-9]{40}$/.test(m.release_sha))fail('release SHA');
if(m.action==='deploy' && m.owner_approved!==true)fail('owner approval');
if(m.action==='hold' && m.owner_approved!==false)fail('HOLD owner approval');
if(m.action==='deploy' && (typeof m.expected_previous_sha!=='string' ||
    !/^[a-f0-9]{40}$/.test(m.expected_previous_sha)))fail('previous SHA guard');
console.log([m.action,m.release_branch,m.release_sha,m.request_id,
  m.expected_previous_sha||'none',m.route||'none'].join(' '));
JS
)"
read -r action branch sha request expected_previous route <<< "$parsed"
[[ "$(git -C "$CONTROL" remote get-url --all origin)" == "$CONTROL_ORIGIN" ]] || fail "unexpected control origin"
[[ "$(timeout -k 5s 30s git -C "$CONTROL" ls-remote "$CONTROL_ORIGIN" "$CONTROL_REF" | cut -f1)" == "$head" ]] || fail "release control changed during approval read"
# Optional reporting capability: no release authority, no new trigger.
# Missing/unavailable reporting must not change the existing transaction.
publish_receipt(){
  local helper="$STATE/tk2m-release-receipt-v1.js"
  [[ -f "$helper" && ! -L "$helper" && "$(realpath "$helper")" == "$helper" &&
     "$(stat -c '%u:%a:%h' "$helper")" == "$(id -u):700:1" &&
     "$(git -C "$CONTROL" hash-object --no-filters "$helper")" == "efc9f3c5a28f65a6dd5bbcfbbc7a14666221e082" ]] || {
    printf 'TK2M_RELEASE_REPORT_UNAVAILABLE\n' >&2; return 0; }
  timeout -k 2s 35s node "$helper" "$@" >/dev/null 2>&1 ||
    printf 'TK2M_RELEASE_REPORT_UNAVAILABLE\n' >&2
  return 0
}
# Invalidate previous current-status projection when the control enters DEPLOY.
# Reports are observational, not a new gate or an activation mechanism.
if [[ "$action" != hold ]]; then publish_receipt invalidate; fi
if [[ "$invocation" == manual ]]; then
  [[ "$action" == deploy && "$route" == manual && "$manual_request" == "$request" ]] || fail "manual approval or request differs"
elif [[ "$action" == deploy && "$route" == manual ]]; then
  printf 'TK2M_PRODUCTION_MANUAL_PENDING request=%s\n' "$request"
  exit 0
fi
if [[ "$action" == hold ]]; then
  # Explicitly distinguish a validated current HOLD from a busy/no-op.
  # This receipt confirms control acknowledgement, not hosted release proof.
  printf 'TK2M_PRODUCTION_HOLD_ACK control=%s request=%s\n' "$head" "$request"
  publish_receipt hold "$head" "$request" "$sha" "$branch"
  exit 0
fi


# V2 PAIRING CONTRACT: the existing private driver must be upgraded and tested
# alongside this poller. Never install this candidate independently.
# contract-v2/status/dry-run are non-activating; status is backed by a durable
# journal, not by the current checkout. run prepares/activates, preserves the
# previous receipt and rollback artifacts, and journals the attempt. finalize
# independently rechecks the exact live worker and writes the verified receipt
# only after the poller proves it; rollback restores source/dependencies/metadata
# and the previous receipt. No automatic destructive database restore.
# No automatic replay of failed, interrupted or indeterminate operations.
current="$(git -C "$APP" rev-parse HEAD)"
last="$(cat "$STATE/last-verified-release" 2>/dev/null)" ||
  fail "verified baseline receipt unavailable"
read -r last_request last_sha last_branch extra <<< "$last"
[[ "$last_request" =~ ^tk2m-[a-zA-Z0-9_-]{8,80}$ &&
   "$last_sha" =~ ^[a-f0-9]{40}$ &&
   ( "$last_branch" =~ ^release/tk2m-[a-zA-Z0-9._-]+$ || "$last_branch" == prep/crm-tk2m-subdomain-20261027 ) &&
   -z "${extra:-}" ]] || fail "invalid verified baseline receipt"

prove_live(){
  local sha="$1" expected_branch="$2" after="${3:-}" release health
  release="$(curl -fsS --max-time 7 "$RELEASE_URL")" || return 1
  health="$(curl -fsS --max-time 7 "$HEALTH_URL")" || return 1
  node - "$sha" "$expected_branch" "$after" "$release" "$health" <<'JS'
const [,,sha,branch,after,releaseText,healthText]=process.argv;
try {
 const release=JSON.parse(releaseText),health=JSON.parse(healthText);
 if(release.commit!==sha || release.workerBootCommit!==sha ||
    release.sourceBranch!==branch ||
    typeof release.workerBootTime!=='string' ||
    !Number.isFinite(Date.parse(release.workerBootTime)) ||
    (after && (!Number.isFinite(Date.parse(after)) ||
      Date.parse(release.workerBootTime)<=Date.parse(after))) ||
    release.environment!=='production' ||
    release.productionCutover!==true || release.stagingOnly!==false ||
    health.environment!=='production' || health.status!=='ok' ||
    health.database!=='connected') process.exit(1);
 console.error('TK2M_PRODUCTION_SHA_HEALTH_PASS '+sha);
 console.log(release.workerBootTime);
} catch(_) {process.exit(1)}
JS
}
contract="$("$DRIVER" "$branch" "$sha" "$request" contract-v2)" ||
  fail "paired v2 driver not commissioned"
[[ "$contract" == TK2M_DRIVER_V2_ACTIVATION_JOURNAL_AND_RECEIPT ]] ||
  fail "unsupported driver contract"
status="$("$DRIVER" "$branch" "$sha" "$request" status)" ||
  fail "driver request journal unavailable"

# A completed request may be observed again without replaying any writes.
if [[ "$current" == "$sha" && "$last" == "$request $sha $branch" ]]; then
  [[ "$status" == TK2M_DRIVER_V2_COMMITTED ]] ||
    fail "receipt exists but driver finalization not proven"
  prove_live "$sha" "$branch" >/dev/null ||
    fail "previously accepted release does not match hosted production"
  # Refresh the read-only finalization evidence, without replaying any writes.
  publish_receipt committed "$head" "$request" "$sha" "$branch"
  exit 0
fi
[[ "$status" == TK2M_DRIVER_V2_NEW ]] ||
  fail "request previously attempted or unresolved; do not replay"
[[ "$sha" != "$expected_previous" && "$current" == "$expected_previous" &&
   "$last_sha" == "$current" ]] ||
  fail "release drift or same-SHA request; audited reconciliation required"
baseline_boot="$(prove_live "$expected_previous" "$last_branch")" ||
  fail "previous worker, branch and database not proven"

rollback_and_fail(){
  local reason="$1" rollback_status trial
  printf 'TK2M_PRODUCTION_ACTIVATION_FAILED: %s\n' "$reason" >&2
  if ! "$DRIVER" "$branch" "$sha" "$request" rollback; then
    fail "rollback failed; unresolved journal; incident review required"
  fi
  rollback_status="$("$DRIVER" "$branch" "$sha" "$request" status)" ||
    fail "rollback journal unavailable"
  [[ ( "$rollback_status" == TK2M_DRIVER_V2_ROLLED_BACK || "$rollback_status" == TK2M_DRIVER_V2_SOURCE_RESTORED ) &&
     "$(git -C "$APP" rev-parse HEAD)" == "$expected_previous" &&
     "$(cat "$STATE/last-verified-release")" == "$last" ]] ||
    fail "rollback state/receipt not proven; incident review required"
  for trial in 1 2 3; do
    if prove_live "$expected_previous" "$last_branch" >/dev/null; then
      if [[ "$rollback_status" == TK2M_DRIVER_V2_SOURCE_RESTORED ]]; then
        "$DRIVER" "$branch" "$sha" "$request" rollback ||
          fail "restored worker journal verification refused; incident review required"
        [[ "$("$DRIVER" "$branch" "$sha" "$request" status)" == TK2M_DRIVER_V2_ROLLED_BACK ]] ||
          fail "restored source is not terminal; incident review required"
      fi
      fail "activation failed; previous release restored and hosted proof PASS; HOLD required"
    fi
    sleep 5
  done
  timeout -k 5s 60s /usr/sbin/cloudlinux-selector restart --json --interpreter nodejs --user talk --app-root "$APP" ||
    fail "rollback worker restart refused; incident review required"
  for trial in 1 2 3 4 5 6; do
    if prove_live "$expected_previous" "$last_branch" >/dev/null; then
      if [[ "$rollback_status" == TK2M_DRIVER_V2_SOURCE_RESTORED ]]; then
        "$DRIVER" "$branch" "$sha" "$request" rollback ||
          fail "restored worker journal verification refused; incident review required"
        [[ "$("$DRIVER" "$branch" "$sha" "$request" status)" == TK2M_DRIVER_V2_ROLLED_BACK ]] ||
          fail "restored source is not terminal; incident review required"
      fi
      fail "activation failed; previous release restored and hosted proof PASS; HOLD required"
    fi
    sleep 5
  done
  fail "rollback worker proof failed; incident review required"
}

finalize_candidate(){
  [[ "$(git -C "$APP" rev-parse HEAD)" == "$sha" &&
     "$(cat "$STATE/last-verified-release")" == "$last" ]] ||
    rollback_and_fail "source/receipt changed before finalization"
  # An indeterminate finalization must be reconciled, never blindly rolled back
  # or replayed. The durable driver journal must retain the recovery evidence.
  if ! "$DRIVER" "$branch" "$sha" "$request" finalize; then
    local failed_status
    failed_status="$("$DRIVER" "$branch" "$sha" "$request" status)" ||
      fail "finalization journal unavailable; preserve and reconcile"
    # A refusal before FINALIZING and an unchanged prior receipt prove that
    # commit has not started. Recover via the existing guarded rollback only.
    if [[ "$failed_status" == TK2M_DRIVER_V2_ACTIVATED &&
          "$(cat "$STATE/last-verified-release")" == "$last" ]]; then
      rollback_and_fail "finalization refused before receipt write (including withdrawn approval)"
    fi
    fail "finalization indeterminate; preserve journal and reconcile"
  fi
  local committed
  committed="$("$DRIVER" "$branch" "$sha" "$request" status)" ||
    fail "finalization journal unavailable"
  [[ "$committed" == TK2M_DRIVER_V2_COMMITTED &&
     "$(git -C "$APP" rev-parse HEAD)" == "$sha" &&
     "$(cat "$STATE/last-verified-release")" == "$request $sha $branch" ]] ||
    fail "final receipt/status mismatch; reconcile without replay"
  prove_live "$sha" "$branch" "$baseline_boot" >/dev/null ||
    fail "post-finalization worker proof failed; incident review required"
  # Only after durable COMMITTED, exact receipt and new-worker health proof.
  publish_receipt committed "$head" "$request" "$sha" "$branch"
  printf 'TK2M_PRODUCTION_DEPLOY_PROVEN request=%s sha=%s\n' "$request" "$sha"
  printf 'TK2M_PRODUCTION_DEPLOY_REQUIRES_CONTROL_HOLD\n'
}

# Record exactly which CRM Passenger worker was running before this release.
# Never infer it from a generic 'node' PID or touch another app's worker.
crm_worker_pids() {
  ps -eo pid=,args= | awk '$2=="lsnode:/home/talk/repositories/talk2me-crm-stage/" {print $1}'
}
worker_start(){
  python3 -c 'import sys; print(open("/proc/"+sys.argv[1]+"/stat").read().rsplit(")",1)[1].split()[19])' "$1"
}
pre_deploy_pid="$(crm_worker_pids)"
if [[ -n "$pre_deploy_pid" && ! "$pre_deploy_pid" =~ ^[0-9]+$ ]]; then
  fail "multiple or invalid CRM workers; refuse automatic process operation"
fi

pre_deploy_start=""
if [[ -n "$pre_deploy_pid" ]]; then
  pre_deploy_start="$(worker_start "$pre_deploy_pid")" || fail "original worker start identity unavailable"
  [[ "$pre_deploy_start" =~ ^[0-9]+$ ]] || fail "invalid original worker start identity"
fi

# The paired v2 driver must durably record an attempt before any mutation.
# dry-run is non-activating and rejects replay or an unresolved journal.
"$DRIVER" "$branch" "$sha" "$request" dry-run
if ! "$DRIVER" "$branch" "$sha" "$request" run; then
  rollback_and_fail "driver activation failed"
fi
[[ "$(cat "$STATE/last-verified-release")" == "$last" ]] ||
  rollback_and_fail "driver wrote a receipt before worker proof"
[[ "$(git -C "$APP" rev-parse HEAD)" == "$sha" ]] ||
  rollback_and_fail "activated checkout does not match approved SHA"

# First permit Passenger to refresh naturally. A file-based /api/release SHA
# is NOT proof of loaded code; prove_live verifies the worker's boot SHA.
for trial in 1 2 3; do
  if prove_live "$sha" "$branch" "$baseline_boot" >/dev/null; then
    finalize_candidate
    exit 0
  fi
  sleep 5
done

# The application-scoped CloudLinux restart is preferred and never targets
# Zippy, UENT or the whole hosting account.
timeout -k 5s 60s /usr/sbin/cloudlinux-selector restart --json --interpreter nodejs --user talk --app-root "$APP" ||
  rollback_and_fail "scoped CloudLinux CRM restart refused"
for trial in 1 2 3; do
  if prove_live "$sha" "$branch" "$baseline_boot" >/dev/null; then
    finalize_candidate
    exit 0
  fi
  sleep 5
done

# LiteSpeed sometimes ignores its own successful restart response. Kill only
# the SAME pre-release worker after verifying a unique PID, owner, exact cwd,
# and exact lsnode command. If anything moved, fail closed for manual review.
current_pid="$(crm_worker_pids)" || rollback_and_fail "CRM worker enumeration failed"
if [[ -n "$pre_deploy_pid" && "$current_pid" == "$pre_deploy_pid" ]]; then
  owner="$(ps -o user= -p "$current_pid" | tr -d '[:space:]')"
  actual_cwd="$(readlink "/proc/$current_pid/cwd" 2>/dev/null || true)"
  command="$(ps -o args= -p "$current_pid" | sed 's/[[:space:]]*$//')"
  [[ "$owner" == talk && "$actual_cwd" == "$APP" &&
     "$command" == "lsnode:$APP/" && "$(worker_start "$current_pid")" == "$pre_deploy_start" ]] ||
    rollback_and_fail "CRM-only process identity was not proven; no signal sent"
  kill -TERM "$current_pid" || rollback_and_fail "scoped CRM worker restart signal failed"
  echo "TK2M_CRM_SCOPED_WORKER_RESTART old_pid=$current_pid"
elif [[ -n "$current_pid" ]]; then
  rollback_and_fail "CRM worker changed unexpectedly while runtime SHA is stale; no signal sent"
fi

for trial in 1 2 3 4 5 6; do
  if prove_live "$sha" "$branch" "$baseline_boot" >/dev/null; then
    finalize_candidate
    exit 0
  fi
  sleep 5
done
rollback_and_fail "new worker boot SHA/health not proven"
