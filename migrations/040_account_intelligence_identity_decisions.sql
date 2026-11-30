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
