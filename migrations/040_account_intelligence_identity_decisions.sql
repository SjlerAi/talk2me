-- Additive, pending reviewed TK2M production migration approval.
-- Original supplier documents, customer data, existing audit/draft history untouched.
CREATE TABLE IF NOT EXISTS account_intelligence_identity_decisions (
 decision_key CHAR(64) NOT NULL PRIMARY KEY,
 source_account VARCHAR(40) NOT NULL,
 crm_account_id BIGINT UNSIGNED NOT NULL,
 source_document_id BIGINT UNSIGNED NOT NULL,
 decision ENUM('accepted','rejected') NOT NULL,
 current_identity_json JSON NOT NULL,
 supplier_identity_json JSON NOT NULL,
 result_identity_json JSON NULL,
 reason VARCHAR(400) NOT NULL,
 decided_by BIGINT UNSIGNED NOT NULL,
 decided_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY idx_ai_identity_decision_account (crm_account_id,decided_at),
 KEY idx_ai_identity_decision_source (source_account,decided_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Dedicated, append-only management verification evidence. Import protection is
-- independent of ordinary audit-log retention. No source or customer rewrite.
CREATE TABLE IF NOT EXISTS account_intelligence_identity_history (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 account_id BIGINT UNSIGNED NOT NULL,
 entity_type ENUM('customer_accounts','clients','fixed_accounts') NOT NULL,
 entity_id BIGINT UNSIGNED NOT NULL,
 source_reference VARCHAR(120) NOT NULL,
 verified_by BIGINT UNSIGNED NOT NULL,
 before_json JSON NOT NULL,
 after_json JSON NOT NULL,
 old_phone VARCHAR(20) NULL,
 new_phone VARCHAR(20) NULL,
 verified_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY idx_ai_history_entity (entity_type,entity_id,id),
 KEY idx_ai_history_account (account_id,id),
 KEY idx_ai_history_source (source_reference,id),
 KEY idx_ai_history_old_phone (old_phone,entity_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Reviewable supplier discrepancies from confirmed spreadsheet rows.
-- Same material discrepancy is one durable proposal, not one per upload.
CREATE TABLE IF NOT EXISTS account_intelligence_identity_import_proposals (
 proposal_key CHAR(64) NOT NULL PRIMARY KEY,
 account_id BIGINT UNSIGNED NOT NULL,
 client_id BIGINT UNSIGNED NULL,
 original_source_row_id BIGINT UNSIGNED NOT NULL,
 latest_source_row_id BIGINT UNSIGNED NOT NULL,
 source_signature CHAR(64) NOT NULL,
 current_json JSON NOT NULL,
 proposed_json JSON NOT NULL,
 decision ENUM('pending','accepted','rejected') NOT NULL DEFAULT 'pending',
 reason VARCHAR(400) NULL,
 decided_by BIGINT UNSIGNED NULL,
 decided_at DATETIME NULL,
 result_json JSON NULL,
 first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 KEY idx_ai_import_review_queue (decision,last_seen),
 KEY idx_ai_import_review_account (account_id,decision)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A corrected account's historical billing period and external draft must be
-- re-verified against the exact current CRM/source revision. Old approvals are
-- retained; original statements and previously saved drafts are not rewritten.
CREATE TABLE IF NOT EXISTS account_intelligence_communication_reviews (
 source_account VARCHAR(40) NOT NULL,
 billing_month CHAR(7) NOT NULL,
 identity_revision CHAR(64) NOT NULL,
 approved_by BIGINT UNSIGNED NOT NULL,
 reason VARCHAR(400) NOT NULL,
 approved_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 draft_saved_at DATETIME NULL,
 PRIMARY KEY (source_account,billing_month,identity_revision)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
