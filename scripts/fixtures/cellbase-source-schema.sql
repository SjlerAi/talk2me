-- Cellbase source table definitions (no data). Test fixture for scripts/qa-tk2m-cellbase-history-mariadb.js.
-- Every table keeps Cellbase's own record ID as cellbase_id and the values as captured in raw_json.

CREATE TABLE IF NOT EXISTS imeis (
  cellbase_id INT UNSIGNED NOT NULL,
  sale_date DATE NULL,
  invoice_nr VARCHAR(80) NULL,
  device_description VARCHAR(255) NULL,
  imei VARCHAR(80) NOT NULL,
  is_imei TINYINT(1) NOT NULL DEFAULT 0,
  price DECIMAL(12,2) NULL,
  allocated_to VARCHAR(160) NULL,
  msisdn VARCHAR(40) NULL,
  customer_name VARCHAR(160) NULL,
  number_original VARCHAR(120) NULL,
  msisdn_normalised VARCHAR(20) NULL,
  deal_sheet_number VARCHAR(120) NULL,
  claim_status VARCHAR(20) NULL,
  stock_code VARCHAR(120) NULL,
  activation_date DATE NULL,
  upgrade_contract VARCHAR(120) NULL,
  account_number_id VARCHAR(40) NULL,
  raw_json LONGTEXT NULL,
  edit_json LONGTEXT NULL,
  PRIMARY KEY (cellbase_id),
  KEY ix_imei (imei), KEY ix_invoice (invoice_nr), KEY ix_phone (msisdn_normalised),
  KEY ix_deal (deal_sheet_number), KEY ix_date (sale_date), KEY ix_name (customer_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customers (
  cellbase_id INT UNSIGNED NOT NULL,
  account_id VARCHAR(80) NULL,
  name VARCHAR(160) NULL,
  surname VARCHAR(160) NULL,
  company_name VARCHAR(200) NULL,
  email VARCHAR(200) NULL,
  cell VARCHAR(60) NULL,
  cell_normalised VARCHAR(20) NULL,
  tel VARCHAR(60) NULL,
  id_nr VARCHAR(40) NULL,
  date_of_birth VARCHAR(40) NULL,
  handset_preference VARCHAR(160) NULL,
  source VARCHAR(80) NULL,
  status VARCHAR(40) NULL,
  detail_text MEDIUMTEXT NULL,
  raw_json LONGTEXT NULL,
  PRIMARY KEY (cellbase_id),
  KEY ix_cell (cell_normalised), KEY ix_name (surname, name), KEY ix_idnr (id_nr)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS repairs (
  cellbase_id INT UNSIGNED NOT NULL,
  customer_id INT UNSIGNED NULL,
  customer_name VARCHAR(200) NULL,
  phone VARCHAR(255) NULL,
  imei VARCHAR(80) NULL,
  cell_nr VARCHAR(60) NULL,
  contact_nr VARCHAR(60) NULL,
  cell_normalised VARCHAR(20) NULL,
  allocated_to VARCHAR(160) NULL,
  loan_device VARCHAR(160) NULL,
  fault_description TEXT NULL,
  ticket_status VARCHAR(40) NULL,
  date_booked DATETIME NULL,
  detail_text MEDIUMTEXT NULL,
  raw_json LONGTEXT NULL,
  PRIMARY KEY (cellbase_id),
  KEY ix_customer (customer_id), KEY ix_imei (imei), KEY ix_cell (cell_normalised), KEY ix_status (ticket_status), KEY ix_date (date_booked)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orders (
  cellbase_id INT UNSIGNED NOT NULL,
  customer_id INT UNSIGNED NULL,
  customer_name VARCHAR(200) NULL,
  product_code VARCHAR(60) NULL,
  device_description VARCHAR(255) NULL,
  cell_nr VARCHAR(60) NULL,
  cell_normalised VARCHAR(20) NULL,
  note TEXT NULL,
  status VARCHAR(40) NULL,
  placed_by VARCHAR(160) NULL,
  created_at DATETIME NULL,
  raw_json LONGTEXT NULL,
  PRIMARY KEY (cellbase_id),
  KEY ix_customer (customer_id), KEY ix_cell (cell_normalised), KEY ix_status (status), KEY ix_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS invoices (
  cellbase_id INT UNSIGNED NOT NULL,
  invoice_nr VARCHAR(80) NULL,
  invoice_date DATE NULL,
  total_excl DECIMAL(14,2) NULL,
  line_count INT NULL,
  status VARCHAR(40) NULL,
  created_at DATE NULL,
  detail_text MEDIUMTEXT NULL,
  raw_json LONGTEXT NULL,
  PRIMARY KEY (cellbase_id),
  KEY ix_nr (invoice_nr), KEY ix_date (invoice_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS invoice_lines (
  invoice_id INT UNSIGNED NOT NULL,
  line_no INT NOT NULL,
  device_description VARCHAR(255) NULL,
  product_code VARCHAR(60) NULL,
  imei_serial VARCHAR(80) NULL,
  is_imei TINYINT(1) NULL,
  price DECIMAL(12,2) NULL,
  PRIMARY KEY (invoice_id, line_no),
  KEY ix_imei (imei_serial), KEY ix_code (product_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS devices (
  row_no INT UNSIGNED NOT NULL,
  product_code VARCHAR(60) NULL,
  bar_code VARCHAR(80) NULL,
  manufacturer VARCHAR(120) NULL,
  model VARCHAR(255) NULL,
  status VARCHAR(40) NULL,
  cost_excl DECIMAL(12,2) NULL,
  cost_incl DECIMAL(12,2) NULL,
  rsp_excl DECIMAL(12,2) NULL,
  rsp_incl DECIMAL(12,2) NULL,
  created_at DATE NULL,
  raw_json LONGTEXT NULL,
  PRIMARY KEY (row_no),
  KEY ix_code (product_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS unresolved_claims (
  cellbase_id INT UNSIGNED NOT NULL,
  imei VARCHAR(80) NULL,
  customer VARCHAR(200) NULL,
  phone VARCHAR(60) NULL,
  deal_sheet VARCHAR(120) NULL,
  activation VARCHAR(40) NULL,
  reason TEXT NULL,
  created_at DATETIME NULL,
  raw_json LONGTEXT NULL,
  PRIMARY KEY (cellbase_id),
  KEY ix_imei (imei)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
