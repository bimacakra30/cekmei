-- Warranty / Masa Aktif Garansi untuk layanan & pesanan (Admin Panel)

-- 1. Tambah kolom durasi garansi (hari) pada tabel services (0 = tanpa garansi)
ALTER TABLE `services`
    ADD COLUMN `warranty_days` INT NOT NULL DEFAULT 0 AFTER `reseller_price`;

-- 2. Tambah snapshot durasi garansi & tanggal berakhir pada tabel orders
ALTER TABLE `orders`
    ADD COLUMN `warranty_days` INT NOT NULL DEFAULT 0 AFTER `roamer_months`,
    ADD COLUMN `warranty_expires_at` DATETIME NULL DEFAULT NULL AFTER `completed_at`,
    ADD INDEX `idx_orders_warranty_expires` (`warranty_expires_at`);

-- 3. Auto-seed warranty_days awal untuk layanan paket bulanan (non Cek IMEI) yang sudah ada
UPDATE `services`
SET `warranty_days` = CASE
    WHEN LOWER(`service_name`) LIKE '%12 bulan%' THEN 365
    WHEN LOWER(`service_name`) LIKE '%6 bulan%' THEN 180
    WHEN LOWER(`service_name`) LIKE '%3 bulan%' THEN 90
    WHEN LOWER(`service_name`) LIKE '%2 bulan%' THEN 60
    WHEN LOWER(`service_name`) LIKE '%1 bulan%' THEN 30
    ELSE 0
END
WHERE `warranty_days` = 0
  AND COALESCE(`category`, '') != 'cek-imei'
  AND LOWER(`service_name`) NOT LIKE '%cek%';

-- 4. Backfill order lama yang sudah SUCCESS berdasarkan tanggal selesai (fallback updated_at/created_at)
UPDATE `orders` o
LEFT JOIN `services` s ON s.`service_id` = o.`service_id`
SET
    o.`warranty_days` = CASE
        WHEN COALESCE(s.`warranty_days`, 0) > 0 THEN s.`warranty_days`
        WHEN COALESCE(o.`roamer_months`, 0) > 0 THEN o.`roamer_months` * 30
        WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%12 bulan%' THEN 365
        WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%6 bulan%' THEN 180
        WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%3 bulan%' THEN 90
        WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%2 bulan%' THEN 60
        WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%1 bulan%' THEN 30
        ELSE 0
    END,
    o.`warranty_expires_at` = CASE
        WHEN (
            CASE
                WHEN COALESCE(s.`warranty_days`, 0) > 0 THEN s.`warranty_days`
                WHEN COALESCE(o.`roamer_months`, 0) > 0 THEN o.`roamer_months` * 30
                WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%12 bulan%' THEN 365
                WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%6 bulan%' THEN 180
                WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%3 bulan%' THEN 90
                WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%2 bulan%' THEN 60
                WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%1 bulan%' THEN 30
                ELSE 0
            END
        ) > 0
        THEN DATE_ADD(
            COALESCE(o.`completed_at`, o.`updated_at`, o.`created_at`),
            INTERVAL (
                CASE
                    WHEN COALESCE(s.`warranty_days`, 0) > 0 THEN s.`warranty_days`
                    WHEN COALESCE(o.`roamer_months`, 0) > 0 THEN o.`roamer_months` * 30
                    WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%12 bulan%' THEN 365
                    WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%6 bulan%' THEN 180
                    WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%3 bulan%' THEN 90
                    WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%2 bulan%' THEN 60
                    WHEN o.`is_manual_order` = 1 AND LOWER(o.`service_name`) LIKE '%1 bulan%' THEN 30
                    ELSE 0
                END
            ) DAY
        )
        ELSE NULL
    END
WHERE o.`status` = 'SUCCESS'
  AND o.`warranty_expires_at` IS NULL;
