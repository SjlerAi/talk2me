-- Additive permission grants only; no default grants, no role or customer changes.
-- Requires separate guarded production migration/recovery approval.
CREATE TABLE IF NOT EXISTS tk2m_staff_delegations (
  staff_id BIGINT UNSIGNED NOT NULL,
  capability VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  granted_role VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  starts_on DATE NOT NULL,
  ends_on DATE NULL,
  granted_by BIGINT UNSIGNED NOT NULL,
  granted_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (staff_id, capability),
  KEY idx_tk2m_delegation_grantor (granted_by),
  CONSTRAINT fk_tk2m_delegation_staff FOREIGN KEY (staff_id) REFERENCES staff_users(id) ON DELETE CASCADE,
  CONSTRAINT fk_tk2m_delegation_grantor FOREIGN KEY (granted_by) REFERENCES staff_users(id),
  CONSTRAINT ck_tk2m_delegation_dates CHECK (ends_on IS NULL OR ends_on >= starts_on)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
