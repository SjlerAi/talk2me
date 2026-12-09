-- Additive operational upgrade allocation ledger. Apply only after backup/restore and schema rehearsal.
CREATE TABLE IF NOT EXISTS tk2m_upgrade_worklists (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  created_by BIGINT UNSIGNED NOT NULL,
  recipient_staff_id BIGINT UNSIGNED NOT NULL,
  task_id BIGINT UNSIGNED NULL,
  request_key CHAR(64) NOT NULL,
  report_date DATE NOT NULL,
  window_filter VARCHAR(30) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_upgrade_worklist_request (request_key),
  UNIQUE KEY uq_upgrade_worklist_task (task_id),
  KEY idx_upgrade_worklist_recipient (recipient_staff_id,created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tk2m_upgrade_worklist_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  worklist_id BIGINT UNSIGNED NOT NULL,
  client_id BIGINT UNSIGNED NOT NULL,
  opportunity_date DATE NOT NULL,
  original_previous_date DATE NULL,
  original_next_date DATE NULL,
  account_key VARCHAR(255) NOT NULL,
  account_name VARCHAR(255) NOT NULL,
  account_reference VARCHAR(120) NULL,
  contact_name VARCHAR(255) NULL,
  contact_phone VARCHAR(80) NULL,
  contact_email VARCHAR(255) NULL,
  contact_evidence VARCHAR(255) NULL,
  status ENUM('pending','contacted','no_answer','follow_up','declined','upgraded') NOT NULL DEFAULT 'pending',
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  last_note TEXT NULL,
  follow_up_date DATE NULL,
  actual_upgrade_date DATE NULL,
  new_next_date DATE NULL,
  new_term_months SMALLINT UNSIGNED NULL,
  completed_by BIGINT UNSIGNED NULL,
  completed_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_upgrade_opportunity (client_id,opportunity_date),
  KEY idx_upgrade_worklist_status (worklist_id,status),
  KEY idx_upgrade_completed (completed_at,completed_by),
  CONSTRAINT fk_tk2m_upgrade_item_worklist FOREIGN KEY (worklist_id) REFERENCES tk2m_upgrade_worklists(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tk2m_upgrade_worklist_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  item_id BIGINT UNSIGNED NOT NULL,
  actor_staff_id BIGINT UNSIGNED NOT NULL,
  revision INT UNSIGNED NOT NULL,
  outcome VARCHAR(30) NOT NULL,
  note TEXT NOT NULL,
  follow_up_date DATE NULL,
  actual_upgrade_date DATE NULL,
  next_upgrade_date DATE NULL,
  term_months SMALLINT UNSIGNED NULL,
  recorded_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_upgrade_event_revision (item_id,revision),
  KEY idx_upgrade_event_actor (actor_staff_id,recorded_at),
  CONSTRAINT fk_tk2m_upgrade_event_item FOREIGN KEY (item_id) REFERENCES tk2m_upgrade_worklist_items(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
