-- Owner Priorities follow-up (owner-approved 17 Dec 2026): optional staff note when
-- marking 'Action taken - waiting', and an Owner 'Important' flag shown first.
-- Additive only: two nullable/defaulted columns; no existing rows change.
ALTER TABLE tk2m_owner_priorities ADD COLUMN waiting_note VARCHAR(500) NULL, ADD COLUMN important TINYINT(1) NOT NULL DEFAULT 0;
