-- Fase 1: Wallet (balance, topups, wallet_transactions) & Reseller Pricing

-- 1. Tambah saldo pada tabel users (satuan Rupiah integer)
ALTER TABLE `users`
    ADD COLUMN `balance` BIGINT NOT NULL DEFAULT 0 AFTER `role`;

-- 2. Tambah harga reseller pada tabel services (nullable: fallback ke sell_price jika NULL)
ALTER TABLE `services`
    ADD COLUMN `reseller_price` DECIMAL(12, 2) NULL DEFAULT NULL AFTER `sell_price`;

-- 3. Tambah payment_method pada tabel orders
ALTER TABLE `orders`
    ADD COLUMN `payment_method` ENUM('QRIS', 'BALANCE') NOT NULL DEFAULT 'QRIS' AFTER `total_price`;

-- 4. Tabel topups (terpisah dari payments karena payments.order_id berelasi FK ke orders)
CREATE TABLE IF NOT EXISTS `topups` (
    `id` INT NOT NULL AUTO_INCREMENT,
    `topup_id` VARCHAR(50) NOT NULL,
    `invoice_number` VARCHAR(30) NOT NULL,
    `user_id` INT NOT NULL,
    `method` ENUM('QRIS', 'MANUAL_ADMIN') NOT NULL DEFAULT 'QRIS',
    `amount` BIGINT NOT NULL,
    `fee` BIGINT NOT NULL DEFAULT 0,
    `total_amount` BIGINT NOT NULL,
    `qris_id` VARCHAR(100) NULL,
    `trx_id` VARCHAR(100) NULL,
    `qr_image` TEXT NULL,
    `qris_url` TEXT NULL,
    `gopay_transaction_id` VARCHAR(100) NULL,
    `payer_issuer` VARCHAR(50) NULL,
    `status` ENUM('MENUNGGU', 'LUNAS', 'KADALUARSA', 'GAGAL') NOT NULL DEFAULT 'MENUNGGU',
    `note` VARCHAR(255) NULL,
    `created_by` INT NULL,
    `confirmed_at` DATETIME NULL,
    `expires_at` DATETIME NULL,
    `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    UNIQUE KEY `topups_topup_id_key` (`topup_id`),
    UNIQUE KEY `topups_invoice_number_key` (`invoice_number`),
    UNIQUE KEY `topups_trx_id_key` (`trx_id`),
    INDEX `idx_topups_user_created` (`user_id`, `created_at`),
    INDEX `idx_topups_status_expires` (`status`, `expires_at`),
    CONSTRAINT `topups_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT `topups_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 5. Tabel wallet_transactions (buku besar mutasi saldo untuk audit & riwayat)
CREATE TABLE IF NOT EXISTS `wallet_transactions` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `user_id` INT NOT NULL,
    `type` ENUM('TOPUP', 'ORDER_DEBIT', 'REFUND', 'ADMIN_CREDIT', 'ADMIN_DEBIT') NOT NULL,
    `direction` ENUM('CREDIT', 'DEBIT') NOT NULL,
    `service_category` VARCHAR(30) NOT NULL DEFAULT 'TOPUP',
    `amount` BIGINT NOT NULL,
    `balance_before` BIGINT NOT NULL,
    `balance_after` BIGINT NOT NULL,
    `reference_id` VARCHAR(60) NOT NULL,
    `title` VARCHAR(150) NOT NULL,
    `description` VARCHAR(255) NULL,
    `created_by` INT NULL,
    `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uniq_wallet_tx_type_ref` (`type`, `reference_id`),
    INDEX `idx_wallet_tx_user_created` (`user_id`, `created_at`),
    INDEX `idx_wallet_tx_category` (`service_category`),
    INDEX `idx_wallet_tx_ref` (`reference_id`),
    CONSTRAINT `wallet_tx_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT `wallet_tx_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`) ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
