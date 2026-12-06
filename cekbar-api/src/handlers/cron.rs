use std::sync::Arc;
use std::time::Duration;
use crate::AppState;

pub fn spawn_cron_tasks(state: Arc<AppState>) {
    // Sync active QRIS payments & topups server-side every 15 seconds (0 HTTP calls when none pending)
    let s = state.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(10)).await;
        let mut interval = tokio::time::interval(Duration::from_secs(15));
        loop {
            interval.tick().await;
            if let Err(e) = sync_pending_qris(&s).await {
                tracing::error!("Cron sync_pending_qris error: {}", e);
            }
        }
    });

    // Expire payments: every 2 minutes (only rows past grace period)
    let s = state.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        let mut interval = tokio::time::interval(Duration::from_secs(120));
        loop {
            interval.tick().await;
            if let Err(e) = expire_payments(&s).await {
                tracing::error!("Cron expire_payments error: {}", e);
            }
        }
    });

    // Process pending orders: every 5 minutes
    let s = state.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(60)).await;
        let mut interval = tokio::time::interval(Duration::from_secs(300));
        loop {
            interval.tick().await;
            if let Err(e) = process_pending(&s).await {
                tracing::error!("Cron process_pending error: {}", e);
            }
        }
    });

    tracing::info!("Cron tasks spawned: sync_pending_qris (15s), expire_payments (2min), process_pending (5min)");
}

/// Server-side fallback poller for active QRIS topups & payments.
/// Ensures payments succeed even if the user closes their browser immediately
/// after paying AND even if the GoPay webhook callback fails to arrive.
async fn sync_pending_qris(state: &Arc<AppState>) -> Result<(), sqlx::Error> {
    let now = chrono::Utc::now();

    // 1. Pending QRIS topups
    let pending_topups: Vec<(String, String, Option<chrono::DateTime<chrono::Utc>>)> = sqlx::query_as(
        "SELECT topup_id, qris_id, expires_at FROM topups \
         WHERE status = 'MENUNGGU' AND qris_id IS NOT NULL AND qris_id != '' \
         ORDER BY created_at ASC LIMIT 25",
    )
    .fetch_all(&state.db)
    .await?;

    for (topup_id, qris_id, expires_at) in pending_topups {
        match state.gopay.check_qr_status(&qris_id).await {
            Ok(qr_result) => {
                let qr_status = qr_result.get("status").and_then(|v| v.as_str()).unwrap_or("");
                let paid = qr_result.get("paid").and_then(|v| v.as_bool()).unwrap_or(false);

                if paid && qr_status == "PAID" {
                    let (txn_id, issuer) =
                        crate::services::gopay_client::extract_qr_status_meta(&qr_result);
                    match crate::services::wallet_service::confirm_topup_payment(
                        state,
                        &topup_id,
                        chrono::Utc::now(),
                        txn_id.as_deref(),
                        issuer.as_deref(),
                    )
                    .await
                    {
                        Ok(true) => tracing::info!(
                            "Cron sync_pending_qris: topup {} confirmed LUNAS via server poll",
                            topup_id
                        ),
                        Ok(false) => {}
                        Err(e) => tracing::error!(
                            "Cron sync_pending_qris: failed to credit topup {}: {}",
                            topup_id, e
                        ),
                    }
                } else if qr_status == "EXPIRED"
                    || expires_at
                        .map(|exp| now > exp + chrono::Duration::seconds(30))
                        .unwrap_or(false)
                {
                    let _ = sqlx::query(
                        "UPDATE topups SET status = 'KADALUARSA' WHERE topup_id = $1 AND status = 'MENUNGGU'",
                    )
                    .bind(&topup_id)
                    .execute(&state.db)
                    .await;
                }
            }
            Err(e) => {
                tracing::warn!(
                    "Cron sync_pending_qris: GoPay check failed for topup {} (qris_id={}): {}",
                    topup_id, qris_id, e
                );
            }
        }
    }

    // 2. Pending QRIS order payments
    let pending_payments: Vec<(String, String, String, Option<chrono::DateTime<chrono::Utc>>)> =
        sqlx::query_as(
            "SELECT payment_id, order_id, qris_id, expires_at FROM payments \
             WHERE status = 'MENUNGGU' AND qris_id IS NOT NULL AND qris_id != '' \
             ORDER BY created_at ASC LIMIT 25",
        )
        .fetch_all(&state.db)
        .await?;

    for (payment_id, order_id, qris_id, expires_at) in pending_payments {
        match state.gopay.check_qr_status(&qris_id).await {
            Ok(qr_result) => {
                let qr_status = qr_result.get("status").and_then(|v| v.as_str()).unwrap_or("");
                let paid = qr_result.get("paid").and_then(|v| v.as_bool()).unwrap_or(false);

                if paid && qr_status == "PAID" {
                    let (txn_id, issuer) =
                        crate::services::gopay_client::extract_qr_status_meta(&qr_result);
                    let upd = sqlx::query(
                        "UPDATE payments SET status = 'LUNAS', confirmed_at = NOW(), payment_type = 'QRIS', \
                         gopay_transaction_id = COALESCE($1, gopay_transaction_id), \
                         payer_issuer = COALESCE($2, payer_issuer) \
                         WHERE payment_id = $3 AND status = 'MENUNGGU'",
                    )
                    .bind(txn_id.as_deref())
                    .bind(issuer.as_deref())
                    .bind(&payment_id)
                    .execute(&state.db)
                    .await?;

                    if upd.rows_affected() > 0 {
                        let _ = sqlx::query(
                            "UPDATE orders SET status = 'PENDING' WHERE order_id = $1 AND status = 'PENDING_PAYMENT'",
                        )
                        .bind(&order_id)
                        .execute(&state.db)
                        .await;
                        state.broadcast_order_by_id(&order_id, false).await;
                        tracing::info!(
                            "Cron sync_pending_qris: payment {} (order {}) confirmed LUNAS via server poll",
                            payment_id, order_id
                        );
                        crate::services::order_processor::spawn_process_order_after_payment(
                            state.clone(),
                            order_id,
                        );
                    }
                } else if qr_status == "EXPIRED"
                    || expires_at
                        .map(|exp| now > exp + chrono::Duration::seconds(30))
                        .unwrap_or(false)
                {
                    let _ = sqlx::query(
                        "UPDATE payments SET status = 'KADALUARSA' WHERE payment_id = $1 AND status = 'MENUNGGU'",
                    )
                    .bind(&payment_id)
                    .execute(&state.db)
                    .await;
                    let _ = sqlx::query(
                        "UPDATE orders SET status = 'EXPIRED', status_note = 'Pembayaran kedaluwarsa' \
                         WHERE order_id = $1 AND status = 'PENDING_PAYMENT'",
                    )
                    .bind(&order_id)
                    .execute(&state.db)
                    .await;
                }
            }
            Err(e) => {
                tracing::warn!(
                    "Cron sync_pending_qris: GoPay check failed for payment {} (qris_id={}): {}",
                    payment_id, qris_id, e
                );
            }
        }
    }

    Ok(())
}

async fn expire_payments(state: &Arc<AppState>) -> Result<(), sqlx::Error> {
    // 2-minute grace period so `sync_pending_qris` always verifies with GoPay before mass expiry
    let pay_result = sqlx::query(
        "UPDATE payments SET status = 'KADALUARSA' \
         WHERE status = 'MENUNGGU' AND expires_at IS NOT NULL AND expires_at < NOW() - INTERVAL '2 minutes'"
    )
    .execute(&state.db)
    .await?;

    if pay_result.rows_affected() > 0 {
        let ord_result = sqlx::query(
            "UPDATE orders SET status = 'EXPIRED', status_note = 'Pembayaran kedaluwarsa' \
             WHERE status = 'PENDING_PAYMENT' \
             AND order_id IN (SELECT order_id FROM payments WHERE status = 'KADALUARSA')"
        )
        .execute(&state.db)
        .await?;

        tracing::info!(
            "Cron: expired {} payments, {} orders",
            pay_result.rows_affected(),
            ord_result.rows_affected()
        );
    }

    let topup_result = sqlx::query(
        "UPDATE topups SET status = 'KADALUARSA' \
         WHERE status = 'MENUNGGU' AND expires_at IS NOT NULL AND expires_at < NOW() - INTERVAL '2 minutes'"
    )
    .execute(&state.db)
    .await?;

    if topup_result.rows_affected() > 0 {
        tracing::info!("Cron: expired {} topups", topup_result.rows_affected());
    }

    Ok(())
}

async fn process_pending(state: &Arc<AppState>) -> Result<(), String> {
    // 1. Retry orders that have been paid (status = 'PENDING') but never submitted to provider yet
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT order_id FROM orders \
         WHERE status = 'PENDING' AND is_manual_order = false \
         AND (ceir_order_id IS NULL OR ceir_order_id = '') \
         AND updated_at < NOW() - INTERVAL '5 minutes' \
         LIMIT 10"
    )
    .fetch_all(&state.db)
    .await
    .map_err(|e| e.to_string())?;

    if !rows.is_empty() {
        tracing::info!("Cron: retrying {} unsubmitted pending orders", rows.len());

        for (order_id,) in &rows {
            tracing::info!("Re-processing pending order: {}", order_id);
            match crate::services::order_processor::process_order_after_payment(state, order_id).await {
                Ok(_) => tracing::info!("Re-processed order {} OK", order_id),
                Err(e) => {
                    tracing::error!("Re-process order {} failed: {}", order_id, e);
                    let msg: String = format!("Retry gagal: {}", e).chars().take(255).collect();
                    let _ = sqlx::query(
                        "UPDATE orders SET status = 'FAILED', status_note = $1 WHERE order_id = $2 AND status = 'PENDING' AND (ceir_order_id IS NULL OR ceir_order_id = '')"
                    )
                    .bind(&msg)
                    .bind(order_id)
                    .execute(&state.db)
                    .await;
                    let refunded = crate::services::wallet_service::refund_order_if_needed(
                        state,
                        order_id,
                        Some(&msg),
                    )
                    .await
                    .unwrap_or(false);
                    state.broadcast_order_by_id(order_id, refunded).await;
                }
            }
        }
    }

    // 2. Poll active CeirGO orders (fallback for missed webhooks)
    if state.ceirgo.is_configured() {
        let ceirgo_rows: Vec<(String, String, String, String)> = sqlx::query_as(
            "SELECT o.order_id, o.ceir_order_id, o.status, o.service_id \
             FROM orders o \
             WHERE o.status IN ('PENDING', 'PROCESSING') AND o.is_manual_order = false \
             AND o.ceir_order_id LIKE 'CEIRGO-%' \
             AND o.updated_at < NOW() - INTERVAL '1 minute' \
             LIMIT 20"
        )
        .fetch_all(&state.db)
        .await
        .map_err(|e| e.to_string())?;

        for (order_id, stored_id, current_status, service_id) in &ceirgo_rows {
            let remote_id = stored_id.strip_prefix("CEIRGO-").unwrap_or(stored_id);
            if remote_id.is_empty() {
                continue;
            }
            if let Ok(remote) = state.ceirgo.get_order(remote_id).await {
                let remote_status = remote
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("processing");
                let new_status = crate::services::ceirgo_client::map_ceirgo_status_to_local(remote_status);
                let has_result = remote.get("result_payload").map(|v| !v.is_null()).unwrap_or(false);

                if new_status != current_status.as_str() || (new_status == "SUCCESS" && has_result) {
                    let note_opt = remote
                        .get("error_message")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| remote.get("note").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()));
                    let status_note = note_opt.unwrap_or(match new_status {
                        "SUCCESS" => "Pesanan selesai diproses",
                        "FAILED" => "Pesanan gagal diproses di CeirGO",
                        _ => "Sedang diproses di server...",
                    });
                    let envelope = serde_json::json!({
                        "provider": "ceirgo",
                        "service_code": service_id.strip_prefix("ceirgo-").unwrap_or(service_id),
                        "ceirgo_order_id": remote.get("id"),
                        "reference_id": remote.get("reference_id"),
                        "status": remote_status,
                        "result": remote.get("result_payload").cloned().unwrap_or(serde_json::Value::Null),
                        "error_message": remote.get("error_message"),
                    });

                    let completed = if new_status == "SUCCESS" { "NOW()" } else { "NULL" };
                    let _ = sqlx::query(&format!(
                        "UPDATE orders SET status = $1, status_note = $2, results = ($3::text)::jsonb, completed_at = COALESCE(completed_at, {}) WHERE order_id = $4",
                        completed
                    ))
                    .bind(new_status)
                    .bind(status_note)
                    .bind(serde_json::to_string(&envelope).unwrap_or_default())
                    .bind(order_id)
                    .execute(&state.db)
                    .await;

                    if new_status == "SUCCESS" {
                        let _ = crate::services::order_processor::apply_warranty_on_success(&state.db, order_id).await;
                    }
                    let refunded = if new_status == "FAILED" {
                        crate::services::wallet_service::refund_order_if_needed(
                            state,
                            order_id,
                            Some(status_note),
                        )
                        .await
                        .unwrap_or(false)
                    } else {
                        false
                    };
                    state.broadcast_order_by_id(order_id, refunded).await;
                    tracing::info!("Cron: synced CeirGO order {} ({}) -> {}", order_id, stored_id, new_status);
                }
            }
        }
    }

    Ok(())
}
