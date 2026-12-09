'use strict';

// MariaDB returns JSON as text on some schemas, while mysql2 decodes native
// JSON columns to objects. Both the queue and the locked decision must use
// exactly the same interpretation. Malformed data is never an approval.
function decodeProposal(value) {
  if (value == null || value === '') return {};
  try {
    const parsed = Buffer.isBuffer(value) ? JSON.parse(value.toString('utf8'))
      : typeof value === 'string' ? JSON.parse(value) : value;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (_) { return null; }
}

function ownershipConflict(proposal) {
  const flag=proposal?.ownership_conflict;
  return flag === true || flag === 1 || flag === 'true' || flag === '1';
}

function requiresOwner(request, proposal) {
  return request?.status === 'pending_owner' ||
    String(request?.required_approval_role || '').toLowerCase() === 'owner' ||
    ownershipConflict(proposal);
}

module.exports={decodeProposal,ownershipConflict,requiresOwner};
