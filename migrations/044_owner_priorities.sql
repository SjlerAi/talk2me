CREATE TABLE tk2m_owner_priorities (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  sender_id BIGINT UNSIGNED NOT NULL,
  request_id CHAR(36) CHARACTER SET ascii NOT NULL,
  staff_id BIGINT UNSIGNED NOT NULL,
  instruction VARCHAR(500) NOT NULL,
  due_on DATE NOT NULL,
  assigned_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  read_at DATETIME(6) NULL,
  acknowledged_at DATETIME(6) NULL,
  started_at DATETIME(6) NULL,
  completed_at DATETIME(6) NULL,
  UNIQUE KEY assignment (sender_id,request_id,staff_id),
  KEY inbox (staff_id,completed_at,due_on),
  KEY tracking (completed_at,due_on)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
