use std::sync::Arc;
use chrono::{DateTime, Utc};
use serde_json::json;
use sqlx::{Postgres, Transaction};

use crate::error::{AppError, AppResult};
use crate::utils::id_generator::{generate_adjust_id, generate_invoice_number, generate_topup_id};
use crate::AppState;

pub const MIN_TOPUP_AMOUNT: i64 = 5_000;
pub const MAX_TOPUP_AMOUNT: i64 = 10_000_000;
pub const TOPUP_AMOUNT_STEP: i64 = 100;
pub const TOPUP_FEE: i64 = 0;

pub fn map_service_category(category: Option<&str>, api_type: Option<&str>) -> &'static str {
    if api_type == Some("roamer") || category == Some("unblock-imei") {
        "UNLOCK_IMEI"
    } else if category == Some("gsm-service") {
        "GSM"
    } else {
        "CEIR"
    }
}

/// Atomically deduct balance from `users` inside an existing DB transaction
/// and record a matching `ORDER_DEBIT` row in `wallet_transactions`.
pub async fn debit_for_order_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: i32,
    amount: i64,
    order_id: &str,
    service_category: &str,
    title: &str,
    description: &str,
) -> AppResult<(i64, i64)> {
    if amount <= 0 {
        return Err(AppError::BadRequest("Nominal pemotongan saldo tidak valid".into()));
    }

    let row: Option<(i64,)> = sqlx::query_as("SELECT balance FROM users WHERE id = $1 FOR UPDATE")
        .bind(user_id)
        .fetch_optional(&mut **tx)
        .await?;

    let (balance_before,) = row.ok_or_else(|| AppError::NotFound("User tidak ditemukan".into()))?;
    if balance_before < amount {
        return Err(AppError::BadRequest(format!(
            "Saldo tidak mencukupi (Saldo Anda: Rp {}, dibutuhkan: Rp {}). Silakan top up terlebih dahulu.",
            balance_before, amount
        )));
    }

    let upd = sqlx::query("UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $3")
        .bind(amount)
        .bind(user_id)
        .bind(amount)
        .execute(&mut **tx)
        .await?;

    if upd.rows_affected() != 1 {
        return Err(AppError::BadRequest("Saldo tidak mencukupi".into()));
    }

    let balance_after = balance_before - amount;

    sqlx::query(
        r#"INSERT INTO wallet_transactions
           (user_id, type, direction, service_category, amount, balance_before, balance_after, reference_id, title, description)
           VALUES ($1, 'ORDER_DEBIT', 'DEBIT', $2, $3, $4, $5, $6, $7, $8)"#,
    )
    .bind(user_id)
    .bind(service_category)
    .bind(amount)
    .bind(balance_before)
    .bind(balance_after)
    .bind(order_id)
    .bind(title)
    .bind(description)
    .execute(&mut **tx)
    .await?;

    Ok((balance_before, balance_after))
}

/// Idempotently mark a QRIS topup as `LUNAS` and credit the user's balance.
/// Returns `Ok(true)` if newly credited, or `Ok(false)` if already processed.
pub async fn confirm_topup_payment(
    state: &Arc<AppState>,
    topup_id: &str,
    confirmed_at: DateTime<Utc>,
    gopay_txn_id: Option<&str>,
    payer_issuer: Option<&str>,
) -> AppResult<bool> {
    let mut tx = state.db.begin().await?;

    let upd = sqlx::query(
        r#"UPDATE topups
           SET status = 'LUNAS',
               confirmed_at = $1,
               gopay_transaction_id = COALESCE($2, gopay_transaction_id),
               payer_issuer = COALESCE($3, payer_issuer)
           WHERE topup_id = $4 AND status IN ('MENUNGGU', 'KADALUARSA')"#,
    )
    .bind(confirmed_at)
    .bind(gopay_txn_id)
    .bind(payer_issuer)
    .bind(topup_id)
    .execute(&mut *tx)
    .await?;

    if upd.rows_affected() == 0 {
        tx.rollback().await.ok();
        return Ok(false);
    }

    let topup_row: Option<(i32, i64, String)> = sqlx::query_as(
        "SELECT user_id, amount, invoice_number FROM topups WHERE topup_id = $1 LIMIT 1",
    )
    .bind(topup_id)
    .fetch_optional(&mut *tx)
    .await?;

    let (user_id, amount, invoice_number) = match topup_row {
        Some(r) => r,
        None => {
            tx.rollback().await.ok();
            return Ok(false);
        }
    };

    let user_row: Option<(String, i64)> = sqlx::query_as("SELECT username, balance FROM users WHERE id = $1 FOR UPDATE")
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?;

    let (username, balance_before) = user_row.ok_or_else(|| AppError::NotFound("User topup tidak ditemukan".into()))?;
    let balance_after = balance_before + amount;

    sqlx::query("UPDATE users SET balance = balance + $1 WHERE id = $2")
        .bind(amount)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;

    let desc = format!("{} · {}", topup_id, invoice_number);
    sqlx::query(
        r#"INSERT INTO wallet_transactions
           (user_id, type, direction, service_category, amount, balance_before, balance_after, reference_id, title, description)
           VALUES ($1, 'TOPUP', 'CREDIT', 'TOPUP', $2, $3, $4, $5, 'Top Up Otomatis QRIS', $6)"#,
    )
    .bind(user_id)
    .bind(amount)
    .bind(balance_before)
    .bind(balance_after)
    .bind(topup_id)
    .bind(&desc)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    tracing::info!(
        "Wallet topup {} LUNAS: credited Rp {} to user {} ({} -> {})",
        topup_id,
        amount,
        user_id,
        balance_before,
        balance_after
    );

    let tg = state.telegram.clone();
    let tg_user = username.clone();
    let tg_inv = invoice_number.clone();
    let tg_issuer = payer_issuer.map(|s| s.to_string());
    tokio::spawn(async move {
        tg.notify_topup_qris_paid(&tg_user, amount, balance_after, &tg_inv, tg_issuer.as_deref()).await;
    });

    Ok(true)
}

/// Pure eligibility check for auto-refunding a failed order into the user's wallet.
fn is_order_eligible_for_refund(
    payment_method: &str,
    order_status: &str,
    has_lunas_qris_payment: bool,
) -> bool {
    if order_status != "FAILED" {
        return false;
    }
    match payment_method {
        "BALANCE" => true,
        "QRIS" => has_lunas_qris_payment,
        _ => false,
    }
}

/// Idempotently refund a failed paid order (`BALANCE` or `LUNAS` `QRIS`) back to the user's wallet.
/// Safe to call from multiple failure sites (order_processor, webhooks, cron, admin).
pub async fn refund_order_if_needed(
    state: &Arc<AppState>,
    order_id: &str,
    reason: Option<&str>,
) -> AppResult<bool> {
    let mut tx = state.db.begin().await?;

    let order_row: Option<(i32, String, String, String, String, Option<String>, Option<String>)> =
        sqlx::query_as(
            r#"SELECT o.user_id, o.total_price::text, o.payment_method, o.status, o.service_name,
                      s.category, s.api_type
               FROM orders o
               LEFT JOIN services s ON s.service_id = o.service_id
               WHERE o.order_id = $1
               FOR UPDATE OF o"#,
        )
        .bind(order_id)
        .fetch_optional(&mut *tx)
        .await?;

    let (user_id, total_price_str, payment_method, status, service_name, cat, api_type) = match order_row {
        Some(r) => r,
        None => {
            tx.rollback().await.ok();
            return Ok(false);
        }
    };

    let has_lunas_qris = if payment_method == "QRIS" && status == "FAILED" {
        let paid_cnt: (i64,) = sqlx::query_as(
            "SELECT COUNT(*) FROM payments WHERE order_id = $1 AND status = 'LUNAS'",
        )
        .bind(order_id)
        .fetch_one(&mut *tx)
        .await?;
        paid_cnt.0 > 0
    } else {
        false
    };

    if !is_order_eligible_for_refund(&payment_method, &status, has_lunas_qris) {
        tx.rollback().await.ok();
        return Ok(false);
    }

    let already: (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM wallet_transactions WHERE type = 'REFUND' AND reference_id = $1",
    )
    .bind(order_id)
    .fetch_one(&mut *tx)
    .await?;

    if already.0 > 0 {
        tx.rollback().await.ok();
        return Ok(false);
    }

    let amount = total_price_str.parse::<f64>().unwrap_or(0.0).round() as i64;
    if amount <= 0 {
        tx.rollback().await.ok();
        return Ok(false);
    }

    let user_row: Option<(i64,)> = sqlx::query_as("SELECT balance FROM users WHERE id = $1 FOR UPDATE")
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?;

    let (balance_before,) = match user_row {
        Some(r) => r,
        None => {
            tx.rollback().await.ok();
            return Ok(false);
        }
    };

    let balance_after = balance_before + amount;
    let service_category = map_service_category(cat.as_deref(), api_type.as_deref());

    sqlx::query("UPDATE users SET balance = balance + $1 WHERE id = $2")
        .bind(amount)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;

    let title: String = format!("Refund Gagal Order · {}", service_name)
        .chars()
        .take(150)
        .collect();
    let source_suffix = if payment_method == "QRIS" {
        " (dana QRIS dikembalikan ke saldo)"
    } else {
        ""
    };
    let desc: String = match reason {
        Some(r) if !r.trim().is_empty() => format!("{} — {}{}", order_id, r.trim(), source_suffix),
        _ => format!(
            "{} — Pengembalian otomatis karena pesanan gagal{}",
            order_id, source_suffix
        ),
    }
    .chars()
    .take(255)
    .collect();

    sqlx::query(
        r#"INSERT INTO wallet_transactions
           (user_id, type, direction, service_category, amount, balance_before, balance_after, reference_id, title, description)
           VALUES ($1, 'REFUND', 'CREDIT', $2, $3, $4, $5, $6, $7, $8)"#,
    )
    .bind(user_id)
    .bind(service_category)
    .bind(amount)
    .bind(balance_before)
    .bind(balance_after)
    .bind(order_id)
    .bind(&title)
    .bind(&desc)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    tracing::info!(
        "Wallet auto-refund for order {}: +Rp {} to user {} ({} -> {})",
        order_id,
        amount,
        user_id,
        balance_before,
        balance_after
    );

    Ok(true)
}

/// Admin / Superadmin manual balance adjustment (CREDIT creates topup + invoice + wallet_tx; DEBIT creates wallet_tx).
pub async fn admin_adjust_balance(
    state: &Arc<AppState>,
    target_user_id: i32,
    admin_user_id: i32,
    is_credit: bool,
    amount: i64,
    note: &str,
) -> AppResult<serde_json::Value> {
    admin_adjust_balance_with_source(
        state,
        target_user_id,
        admin_user_id,
        is_credit,
        amount,
        note,
        "Panel Admin",
    )
    .await
}

pub async fn admin_adjust_balance_with_source(
    state: &Arc<AppState>,
    target_user_id: i32,
    admin_user_id: i32,
    is_credit: bool,
    amount: i64,
    note: &str,
    source_label: &str,
) -> AppResult<serde_json::Value> {
    let note_clean = note.trim();
    if amount <= 0 {
        return Err(AppError::BadRequest("Nominal harus lebih dari 0".into()));
    }
    if note_clean.is_empty() {
        return Err(AppError::BadRequest("Catatan penyesuaian saldo wajib diisi".into()));
    }

    let admin_username: String = sqlx::query_scalar("SELECT username FROM users WHERE id = $1 LIMIT 1")
        .bind(admin_user_id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| format!("admin#{}", admin_user_id));

    let mut tx = state.db.begin().await?;

    let user_row: Option<(String, i64)> = sqlx::query_as(
        "SELECT username, balance FROM users WHERE id = $1 FOR UPDATE",
    )
    .bind(target_user_id)
    .fetch_optional(&mut *tx)
    .await?;

    let (username, balance_before) = user_row.ok_or_else(|| AppError::NotFound("User tidak ditemukan".into()))?;
    let now = Utc::now();

    if is_credit {
        let topup_id = generate_topup_id();
        let invoice_number = generate_invoice_number();
        let balance_after = balance_before + amount;

        sqlx::query("UPDATE users SET balance = balance + $1 WHERE id = $2")
            .bind(amount)
            .bind(target_user_id)
            .execute(&mut *tx)
            .await?;

        sqlx::query(
            r#"INSERT INTO topups
               (topup_id, invoice_number, user_id, method, amount, fee, total_amount, status, note, created_by, confirmed_at)
               VALUES ($1, $2, $3, 'MANUAL_ADMIN', $4, 0, $5, 'LUNAS', $6, $7, $8)"#,
        )
        .bind(&topup_id)
        .bind(&invoice_number)
        .bind(target_user_id)
        .bind(amount)
        .bind(amount)
        .bind(note_clean)
        .bind(admin_user_id)
        .bind(now)
        .execute(&mut *tx)
        .await?;

        let desc: String = format!("{} · {} ({})", topup_id, invoice_number, note_clean)
            .chars()
            .take(255)
            .collect();

        sqlx::query(
            r#"INSERT INTO wallet_transactions
               (user_id, type, direction, service_category, amount, balance_before, balance_after, reference_id, title, description, created_by)
               VALUES ($1, 'ADMIN_CREDIT', 'CREDIT', 'ADMIN', $2, $3, $4, $5, 'Top Up Manual Admin', $6, $7)"#,
        )
        .bind(target_user_id)
        .bind(amount)
        .bind(balance_before)
        .bind(balance_after)
        .bind(&topup_id)
        .bind(&desc)
        .bind(admin_user_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;

        tracing::info!(
            "Admin {} credited Rp {} to user {} ({} -> {}), topup={}",
            admin_user_id,
            amount,
            target_user_id,
            balance_before,
            balance_after,
            topup_id
        );

        let tg = state.telegram.clone();
        let tg_admin = admin_username.clone();
        let tg_target = username.clone();
        let tg_ref = invoice_number.clone();
        let tg_note = note_clean.to_string();
        let tg_source = source_label.to_string();
        tokio::spawn(async move {
            tg.notify_admin_balance_adjust(
                true,
                &tg_admin,
                &tg_target,
                amount,
                balance_before,
                balance_after,
                &tg_ref,
                &tg_note,
                &tg_source,
            )
            .await;
        });

        Ok(json!({
            "success": true,
            "action": "CREDIT",
            "userId": target_user_id,
            "username": username,
            "amount": amount,
            "balanceBefore": balance_before,
            "balanceAfter": balance_after,
            "topupId": topup_id,
            "invoiceNumber": invoice_number,
            "note": note_clean,
        }))
    } else {
        if balance_before < amount {
            tx.rollback().await.ok();
            return Err(AppError::BadRequest(format!(
                "Saldo user tidak mencukupi untuk dikurangi (saldo saat ini: Rp {})",
                balance_before
            )));
        }

        let adjust_id = generate_adjust_id();
        let balance_after = balance_before - amount;

        let upd = sqlx::query("UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $3")
            .bind(amount)
            .bind(target_user_id)
            .bind(amount)
            .execute(&mut *tx)
            .await?;

        if upd.rows_affected() != 1 {
            tx.rollback().await.ok();
            return Err(AppError::BadRequest("Saldo user tidak mencukupi".into()));
        }

        let desc: String = format!("{} · {}", adjust_id, note_clean)
            .chars()
            .take(255)
            .collect();

        sqlx::query(
            r#"INSERT INTO wallet_transactions
               (user_id, type, direction, service_category, amount, balance_before, balance_after, reference_id, title, description, created_by)
               VALUES ($1, 'ADMIN_DEBIT', 'DEBIT', 'ADMIN', $2, $3, $4, $5, 'Penyesuaian Saldo Admin', $6, $7)"#,
        )
        .bind(target_user_id)
        .bind(amount)
        .bind(balance_before)
        .bind(balance_after)
        .bind(&adjust_id)
        .bind(&desc)
        .bind(admin_user_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;

        tracing::info!(
            "Admin {} debited Rp {} from user {} ({} -> {}), ref={}",
            admin_user_id,
            amount,
            target_user_id,
            balance_before,
            balance_after,
            adjust_id
        );

        let tg = state.telegram.clone();
        let tg_admin = admin_username.clone();
        let tg_target = username.clone();
        let tg_ref = adjust_id.clone();
        let tg_note = note_clean.to_string();
        let tg_source = source_label.to_string();
        tokio::spawn(async move {
            tg.notify_admin_balance_adjust(
                false,
                &tg_admin,
                &tg_target,
                amount,
                balance_before,
                balance_after,
                &tg_ref,
                &tg_note,
                &tg_source,
            )
            .await;
        });

        Ok(json!({
            "success": true,
            "action": "DEBIT",
            "userId": target_user_id,
            "username": username,
            "amount": amount,
            "balanceBefore": balance_before,
            "balanceAfter": balance_after,
            "referenceId": adjust_id,
            "note": note_clean,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refund_eligibility_covers_balance_and_lunas_qris_only() {
        assert!(is_order_eligible_for_refund("BALANCE", "FAILED", false));
        assert!(is_order_eligible_for_refund("QRIS", "FAILED", true));
        assert!(!is_order_eligible_for_refund("QRIS", "FAILED", false));
        assert!(!is_order_eligible_for_refund("BALANCE", "SUCCESS", false));
        assert!(!is_order_eligible_for_refund("QRIS", "PROCESSING", true));
        assert!(!is_order_eligible_for_refund("MANUAL", "FAILED", true));
    }
}
