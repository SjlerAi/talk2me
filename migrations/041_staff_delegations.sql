-- Additive permission grants only; no default grants, no role or customer changes.
-- Requires separate guarded production migration/recovery approval.
CREATE TABLE IF NOT EXISTS tk2m_staff_delegations (
  staff_id BIGINT UNSIGNED NOT NULL,
  capability VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  granted_role VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  starts_on DATE NOT NULL,
  ends_on DATE NULL,
  granted_by BIGINT UNSIGNED NULL,
  granted_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  invalidated_at DATETIME(6) NULL,
  PRIMARY KEY (staff_id, capability),
  KEY idx_tk2m_delegation_grantor (granted_by),
  CONSTRAINT fk_tk2m_delegation_staff FOREIGN KEY (staff_id) REFERENCES staff_users(id) ON DELETE CASCADE,
  CONSTRAINT fk_tk2m_delegation_grantor FOREIGN KEY (granted_by) REFERENCES staff_users(id) ON DELETE SET NULL,
  CONSTRAINT ck_tk2m_delegation_dates CHECK (ends_on IS NULL OR ends_on >= starts_on)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Single-statement triggers avoid delimiter/split ambiguity. Explicitly verify
-- trigger definitions and restore behavior in the separately approved migration.
-- A deactivation, deletion marker or role change must never allow an old grant
-- to revive on later reactivation. Owner eligibility loss invalidates grants issued.
CREATE TRIGGER IF NOT EXISTS tk2m_delegations_invalidate_staff
AFTER UPDATE ON staff_users FOR EACH ROW
UPDATE tk2m_staff_delegations
SET invalidated_at=UTC_TIMESTAMP(6)
WHERE invalidated_at IS NULL
  AND (staff_id=NEW.id OR granted_by=NEW.id)
  AND (NOT (OLD.role <=> NEW.role)
       OR NOT (OLD.is_active <=> NEW.is_active)
       OR NOT (OLD.deleted_at <=> NEW.deleted_at));
