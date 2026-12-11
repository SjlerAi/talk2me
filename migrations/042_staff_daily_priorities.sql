-- Additive staff-owned daily planning and append-only interaction evidence.
-- Apply only through the reviewed production migration plan.
CREATE TABLE IF NOT EXISTS tk2m_staff_priorities (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  staff_id BIGINT UNSIGNED NOT NULL,
  planned_for DATE NOT NULL,
  priority_rank TINYINT UNSIGNED NOT NULL,
  source_kind ENUM('manual','task','upgrade','reminder','followup','callback','inquiry') NOT NULL,
  source_id BIGINT UNSIGNED NULL,
  title VARCHAR(255) NOT NULL,
  state ENUM('open','completed','cancelled') NOT NULL DEFAULT 'open',
  outcome_note VARCHAR(1000) NULL,
  resolved_by BIGINT UNSIGNED NULL,
  resolved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_tk2m_priority_day_rank (staff_id,planned_for,priority_rank),
  UNIQUE KEY uq_tk2m_priority_source (staff_id,source_kind,source_id),
  KEY idx_tk2m_priority_staff_state (staff_id,state,planned_for),
  CONSTRAINT ck_tk2m_priority_rank CHECK (priority_rank BETWEEN 1 AND 3),
  CONSTRAINT ck_tk2m_priority_source CHECK ((source_kind='manual' AND source_id IS NULL) OR (source_kind<>'manual' AND source_id IS NOT NULL AND source_id>0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tk2m_priority_audit (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  staff_id BIGINT UNSIGNED NOT NULL,
  actor_staff_id BIGINT UNSIGNED NOT NULL,
  business_day DATE NOT NULL,
  context_kind ENUM('morning','afternoon','my_day') NOT NULL,
  view_id CHAR(36) NOT NULL,
  event_type ENUM('displayed','item_opened','list_scrolled','dismissed','submitted','completed','cancelled') NOT NULL,
  priority_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  elapsed_ms INT UNSIGNED NULL,
  detail VARCHAR(1000) NULL,
  recorded_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_tk2m_priority_view_event (staff_id,view_id,event_type,priority_id),
  KEY idx_tk2m_priority_audit_staff_day (staff_id,business_day,recorded_at),
  KEY idx_tk2m_priority_audit_item (priority_id,recorded_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
