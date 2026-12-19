CREATE TABLE tk2m_repair_cellbase_links (
  repair_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  cb_repair_id INT UNSIGNED NOT NULL,
  cb_status VARCHAR(40) NULL,
  linked_by BIGINT UNSIGNED NOT NULL,
  linked_at DATETIME NOT NULL,
  UNIQUE KEY uq_tk2m_repair_cb_links_cb (cb_repair_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
