-- Restore the existing review-only Merge Planner storage.
-- No customer, account, service, contract, assignment or permission updates.
-- Existing objects must be absent; partial state requires reconciliation.
CREATE TABLE tk2m_merge_case_locks (
  case_id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY
) ENGINE=InnoDB;

CREATE TABLE tk2m_merge_proposals (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  case_id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind VARCHAR(40) NOT NULL,
  status ENUM('submitted','approved','needs_revision') NOT NULL DEFAULT 'submitted',
  source_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  plan_json LONGTEXT NOT NULL,
  note TEXT NOT NULL,
  proposed_by BIGINT UNSIGNED NOT NULL,
  approved_by BIGINT UNSIGNED NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  proposed_at DATETIME NOT NULL,
  approved_at DATETIME NULL,
  INDEX idx_case_status(case_id,status),
  INDEX idx_proposer(proposed_by,proposed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE tk2m_merge_proposal_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  proposal_id BIGINT UNSIGNED NOT NULL,
  case_id CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  revision INT UNSIGNED NOT NULL,
  action ENUM('submitted','approved','needs_revision') NOT NULL,
  actor_staff_id BIGINT UNSIGNED NOT NULL,
  note TEXT NOT NULL,
  source_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  recorded_at DATETIME NOT NULL,
  INDEX idx_proposal_revision(proposal_id,revision),
  INDEX idx_case_date(case_id,recorded_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
