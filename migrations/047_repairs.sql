CREATE TABLE tk2m_repair_suppliers (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_by BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  UNIQUE KEY uq_tk2m_repair_suppliers_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE tk2m_loan_devices (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  phone VARCHAR(160) NOT NULL,
  imei VARCHAR(80) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_by BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  KEY idx_tk2m_loan_devices_active (is_active,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE tk2m_repairs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  client_id BIGINT UNSIGNED NULL,
  customer_name VARCHAR(200) NOT NULL,
  phone VARCHAR(160) NULL,
  imei VARCHAR(80) NULL,
  cell_nr VARCHAR(60) NULL,
  contact_nr VARCHAR(60) NULL,
  phone9 CHAR(9) NULL,
  supplier_id INT UNSIGNED NULL,
  loan_device_id INT UNSIGNED NULL,
  fault_description TEXT NOT NULL,
  lock_code VARCHAR(80) NULL,
  status VARCHAR(20) NOT NULL,
  booked_by BIGINT UNSIGNED NOT NULL,
  booked_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  collected_at DATETIME NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  KEY idx_tk2m_repairs_status (status,booked_at),
  KEY idx_tk2m_repairs_imei (imei),
  KEY idx_tk2m_repairs_phone (phone9),
  KEY idx_tk2m_repairs_client (client_id),
  KEY idx_tk2m_repairs_loan (loan_device_id,status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE tk2m_repair_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  repair_id BIGINT UNSIGNED NOT NULL,
  kind VARCHAR(20) NOT NULL,
  from_status VARCHAR(20) NULL,
  to_status VARCHAR(20) NULL,
  supplier_name VARCHAR(160) NULL,
  note TEXT NULL,
  staff_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL,
  KEY idx_tk2m_repair_events_repair (repair_id,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
