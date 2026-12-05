use std::sync::Arc;
use std::time::Duration;
use crate::AppState;

pub fn spawn_cron_tasks(state: Arc<AppState>) {
    // Expire payments: every 2 minutes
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

    tracing::info!("Cron tasks spawned: expire_payments (2min), process_pending (5min)");
}

async fn expire_payments(state: &Arc<AppState>) -> Result<(), sqlx::Error> {
    let pay_result = sqlx::query(
        "UPDATE payments SET status = 'KADALUARSA' \
         WHERE status = 'MENUNGGU' AND expires_at IS NOT NULL AND expires_at < UTC_TIMESTAMP()"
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
         WHERE status = 'MENUNGGU' AND expires_at IS NOT NULL AND expires_at < UTC_TIMESTAMP()"
    )
    .execute(&state.db)
    .await?;

    if topup_result.rows_affected() > 0 {
        tracing::info!("Cron: expired {} topups", topup_result.rows_affected());
    }

    Ok(())
}

async fn process_pending(state: &Arc<AppState>) -> Result<(), String> {
    // 1. Retry orders that have been paid (status = 'PENDING') but never submitted to CEIRID yet
    let rows: Vec<(String,)> = sqlx::query_as(
        "SELECT order_id FROM orders \
         WHERE status = 'PENDING' AND is_manual_order = 0 \
         AND (ceir_order_id IS NULL OR ceir_order_id = '') \
         AND updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 MINUTE) \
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
                        "UPDATE orders SET status = 'FAILED', status_note = ? WHERE order_id = ? AND status = 'PENDING' AND (ceir_order_id IS NULL OR ceir_order_id = '')"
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

    // 2. Poll active Add Roamer orders (status IN ('PENDING', 'PROCESSING') with ceir_order_id) as fallback for missed webhooks
    let roamer_rows: Vec<(String, String, String, Option<String>)> = sqlx::query_as(
        "SELECT o.order_id, o.ceir_order_id, o.status, o.status_note \
         FROM orders o \
         LEFT JOIN services s ON s.service_id = o.service_id \
         WHERE o.status IN ('PENDING', 'PROCESSING') AND o.is_manual_order = 0 \
         AND o.ceir_order_id IS NOT NULL AND o.ceir_order_id != '' \
         AND (s.api_type = 'roamer' OR o.roamer_months IS NOT NULL OR o.ceir_order_id LIKE 'CEIRID-MR-%') \
         AND o.updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 2 MINUTE) \
         LIMIT 20"
    )
    .fetch_all(&state.db)
    .await
    .map_err(|e| e.to_string())?;

    for (order_id, ceir_id, current_status, current_note) in &roamer_rows {
        if let Ok(ceir_status) = state.ceirid.get_roamer_status(ceir_id).await {
            let order_status = ceir_status.get("order_status").and_then(|v| v.as_str()).unwrap_or("processing");
            let new_status = match order_status {
                "pending" => "PENDING",
                "processing" => "PROCESSING",
                "success" => "SUCCESS",
                "failed" => "FAILED",
                _ => "PROCESSING",
            };
            let status_note_raw = ceir_status.get("status_note").and_then(|v| v.as_str()).unwrap_or("-");
            let status_note = if status_note_raw == "-" || status_note_raw.is_empty() {
                "Menunggu proses..."
            } else {
                status_note_raw
            };
            let admin_note = ceir_status.get("admin_note").and_then(|v| v.as_str()).filter(|s| !s.is_empty());

            if new_status != current_status.as_str() || current_note.as_deref() != Some(status_note) || admin_note.is_some() {
                let completed = if new_status == "SUCCESS" { "UTC_TIMESTAMP()" } else { "NULL" };
                let _ = sqlx::query(&format!(
                    "UPDATE orders SET status = ?, status_note = ?, admin_note = COALESCE(?, admin_note), completed_at = {} WHERE order_id = ?",
                    completed
                ))
                .bind(new_status)
                .bind(status_note)
                .bind(admin_note)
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
                tracing::info!("Cron: synced Roamer order {} ({}) -> {}", order_id, ceir_id, new_status);
            }
        }
    }

    // 3. Poll active CeirGO orders (fallback for missed webhooks)
    if state.ceirgo.is_configured() {
        let ceirgo_rows: Vec<(String, String, String, String)> = sqlx::query_as(
            "SELECT o.order_id, o.ceir_order_id, o.status, o.service_id \
             FROM orders o \
             WHERE o.status IN ('PENDING', 'PROCESSING') AND o.is_manual_order = 0 \
             AND o.ceir_order_id LIKE 'CEIRGO-%' \
             AND o.updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) \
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

                    let completed = if new_status == "SUCCESS" { "UTC_TIMESTAMP()" } else { "NULL" };
                    let _ = sqlx::query(&format!(
                        "UPDATE orders SET status = ?, status_note = ?, results = ?, completed_at = COALESCE(completed_at, {}) WHERE order_id = ?",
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
