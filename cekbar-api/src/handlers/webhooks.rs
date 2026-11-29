use std::sync::Arc;
use axum::{
    body::Bytes,
    extract::State,
    http::HeaderMap,
    routing::post,
    Json, Router,
};
use serde_json::json;

use crate::error::{AppError, AppResult};
use crate::utils::crypto::verify_hmac_sha256;
use crate::AppState;

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/gopay", post(gopay))
        .route("/ceir", post(ceir))
        .route("/telegram", post(telegram_webhook))
}

// ── GoPay Webhook ──────────────────────────────────────────────────────

async fn gopay(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> AppResult<Json<serde_json::Value>> {
    let payload = String::from_utf8_lossy(&body);
    let data: serde_json::Value = serde_json::from_str(&payload)
        .map_err(|_| AppError::BadRequest("Invalid JSON".into()))?;

    let event = data.get("event").and_then(|v| v.as_str()).unwrap_or("");
    let trx_id = data.get("trx_id").and_then(|v| v.as_str()).unwrap_or("");
    let amount = data.get("amount");

    if event.is_empty() || trx_id.is_empty() || amount.is_none() {
        return Err(AppError::BadRequest("Missing required fields".into()));
    }

    // Verify HMAC signature
    let signature = headers.get("x-webhook-signature")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    if !verify_hmac_sha256(state.config.gopay_api_key.as_bytes(), &body, signature) {
        tracing::error!("GoPay webhook: invalid signature for trx_id={}", trx_id);
        return Err(AppError::Unauthorized);
    }

    // Find payment first; if not found, check wallet topups
    let payment: Option<(String, String, String, String)> = sqlx::query_as(
        "SELECT payment_id, order_id, CAST(total_amount AS CHAR) as total_amount, status FROM payments WHERE trx_id = ? LIMIT 1"
    )
    .bind(trx_id)
    .fetch_optional(&state.db)
    .await?;

    let (payment_id, order_id, _total, status) = match payment {
        Some(p) => p,
        None => {
            // Check wallet topups table
            let topup: Option<(String, String)> = sqlx::query_as(
                "SELECT topup_id, status FROM topups WHERE trx_id = ? LIMIT 1"
            )
            .bind(trx_id)
            .fetch_optional(&state.db)
            .await?;

            match topup {
                Some((topup_id, topup_status)) => {
                    if event != "payment.success" {
                        return Ok(Json(json!({ "received": true })));
                    }
                    if topup_status != "MENUNGGU" {
                        return Ok(Json(json!({ "received": true, "message": "Already processed" })));
                    }

                    let transaction = data.get("transaction");
                    let confirmed_at = transaction
                        .and_then(|t| t.get("transaction_time"))
                        .and_then(|v| v.as_str())
                        .and_then(|s| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.fZ").ok())
                        .unwrap_or_else(|| chrono::Utc::now().naive_utc());
                    let gopay_txn_id = transaction.and_then(|t| t.get("transaction_id")).and_then(|v| v.as_str());
                    let payer_issuer = transaction.and_then(|t| t.get("payer_issuer")).and_then(|v| v.as_str());

                    let credited = crate::services::wallet_service::confirm_topup_payment(
                        &state,
                        &topup_id,
                        confirmed_at,
                        gopay_txn_id,
                        payer_issuer,
                    )
                    .await?;

                    return Ok(Json(json!({
                        "received": true,
                        "topupId": topup_id,
                        "credited": credited,
                    })));
                }
                None => {
                    tracing::error!("GoPay webhook: payment/topup not found for trx_id={}", trx_id);
                    return Ok(Json(json!({ "status": "error", "message": "Payment not found" })));
                }
            }
        }
    };

    if event != "payment.success" {
        return Ok(Json(json!({ "received": true })));
    }

    // Idempotent: only update if MENUNGGU
    if status != "MENUNGGU" {
        return Ok(Json(json!({ "received": true, "message": "Already processed" })));
    }

    let transaction = data.get("transaction");
    let confirmed_at = transaction
        .and_then(|t| t.get("transaction_time"))
        .and_then(|v| v.as_str())
        .and_then(|s| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.fZ").ok())
        .unwrap_or_else(|| chrono::Utc::now().naive_utc());

    let gopay_txn_id = transaction.and_then(|t| t.get("transaction_id")).and_then(|v| v.as_str());
    let payer_issuer = transaction.and_then(|t| t.get("payer_issuer")).and_then(|v| v.as_str());
    let payment_type = transaction.and_then(|t| t.get("payment_type")).and_then(|v| v.as_str()).unwrap_or("QRIS");

    let update_result = sqlx::query(
        "UPDATE payments SET status = 'LUNAS', confirmed_at = ?, gopay_transaction_id = ?, payer_issuer = ?, payment_type = ? WHERE payment_id = ? AND status = 'MENUNGGU'"
    )
    .bind(confirmed_at)
    .bind(gopay_txn_id)
    .bind(payer_issuer)
    .bind(payment_type)
    .bind(&payment_id)
    .execute(&state.db)
    .await?;

    if update_result.rows_affected() == 0 {
        return Ok(Json(json!({ "received": true, "message": "Already processed" })));
    }

    tracing::info!("GoPay webhook: payment {} LUNAS via QRIS", payment_id);

    sqlx::query("UPDATE orders SET status = 'PENDING' WHERE order_id = ? AND status = 'PENDING_PAYMENT'")
        .bind(&order_id)
        .execute(&state.db)
        .await?;

    state.broadcast_order_by_id(&order_id, false).await;

    // Process order
    if let Err(e) = crate::services::order_processor::process_order_after_payment(&state, &order_id).await {
        tracing::error!("GoPay webhook: process order {} failed: {}", order_id, e);
        let msg: String = format!("Gagal proses otomatis: {}", e).chars().take(255).collect();
        let _ = sqlx::query("UPDATE orders SET status = 'FAILED', status_note = ? WHERE order_id = ?")
            .bind(&msg)
            .bind(&order_id)
            .execute(&state.db)
            .await;
        state.broadcast_order_by_id(&order_id, false).await;
    }

    Ok(Json(json!({ "received": true })))
}

// ── CEIR Webhook ───────────────────────────────────────────────────────

async fn ceir(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> AppResult<Json<serde_json::Value>> {
    let payload = String::from_utf8_lossy(&body);

    // Verify HMAC
    let signature = headers.get("x-ceirid-hmac-signature")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    if !verify_hmac_sha256(state.config.ceirid_webhook_secret.as_bytes(), &body, signature) {
        tracing::error!("CEIR webhook: invalid HMAC signature");
        return Err(AppError::Unauthorized);
    }

    let data: serde_json::Value = serde_json::from_str(&payload)
        .map_err(|_| AppError::BadRequest("Invalid JSON".into()))?;

    let event = data.get("event").and_then(|v| v.as_str()).unwrap_or("");
    let webhook_data = data.get("data");

    tracing::info!("CEIR webhook: event={}", event);

    if event != "roamer_order_status_changed" {
        return Ok(Json(json!({ "ok": true })));
    }

    let d = match webhook_data {
        Some(d) => d,
        None => return Err(AppError::BadRequest("Missing data".into())),
    };

    let order_id_val = d.get("order_id");
    let numeric_id_str = d
        .get("numeric_id")
        .map(|v| v.to_string().trim_matches('"').to_string())
        .unwrap_or_default();
    let status_val = d.get("status").and_then(|v| v.as_str()).unwrap_or("");

    if order_id_val.is_none() || status_val.is_empty() {
        return Err(AppError::BadRequest("Missing order_id or status".into()));
    }

    // Test webhook
    let order_id_str = order_id_val.map(|v| v.to_string().trim_matches('"').to_string()).unwrap_or_default();
    if order_id_str == "0" || order_id_str == "CEIRID-MR-0" || numeric_id_str == "0" {
        return Ok(Json(json!({ "ok": true, "message": "Test acknowledged" })));
    }

    let status_map = |s: &str| -> &str {
        match s {
            "pending" => "PENDING",
            "processing" => "PROCESSING",
            "success" => "SUCCESS",
            "failed" => "FAILED",
            _ => "PROCESSING",
        }
    };

    fn note_for_status(s: &str) -> &'static str {
        match s {
            "pending" => "Menunggu proses...",
            "processing" => "Pesanan sedang diproses...",
            "success" => "Add Roamer berhasil",
            "failed" => "Add Roamer gagal. Hubungi admin untuk pemeriksaan refund.",
            _ => "Processing...",
        }
    }

    let db_status = status_map(status_val);
    let admin_note = d.get("admin_note").and_then(|v| v.as_str()).unwrap_or("");
    let status_note = if !admin_note.is_empty() {
        admin_note.to_string()
    } else {
        note_for_status(status_val).to_string()
    };

    // Find order by ceir_order_id (exact, suffix, or numeric_id)
    let existing: Option<(String, String)> = sqlx::query_as(
        "SELECT order_id, status FROM orders WHERE ceir_order_id = ? OR ceir_order_id LIKE ? OR (? != '' AND (ceir_order_id = ? OR ceir_order_id LIKE ?)) LIMIT 1"
    )
    .bind(&order_id_str)
    .bind(format!("%-{}", order_id_str))
    .bind(&numeric_id_str)
    .bind(&numeric_id_str)
    .bind(format!("%-{}", numeric_id_str))
    .fetch_optional(&state.db)
    .await?;

    let (local_order_id, current_status) = match existing {
        Some(e) => e,
        None => {
            tracing::warn!("CEIR webhook: order not found for ceir_order_id={}", order_id_str);
            return Ok(Json(json!({ "ok": true, "message": "Order not found but acknowledged" })));
        }
    };

    // Skip if already final (§5 rule 7: never downgrade terminal status)
    if current_status == "SUCCESS" || current_status == "FAILED" {
        return Ok(Json(json!({ "ok": true, "message": "Already processed" })));
    }

    let admin_note_opt = if admin_note.is_empty() { None } else { Some(admin_note) };

    // Build result data from webhook payload (§5)
    let results = json!({
        "ceir_order_id": order_id_str,
        "numeric_id": d.get("numeric_id"),
        "service_id": d.get("service_id"),
        "imei": d.get("imei"),
        "status": status_val,
        "admin_note": d.get("admin_note"),
        "result": d.get("result"),
        "charged_amount": d.get("charged_amount"),
        "refunded_amount": d.get("refunded_amount"),
    });

    let completed = if status_val == "success" { "NOW()" } else { "NULL" };

    sqlx::query(&format!(
        "UPDATE orders SET status = ?, status_note = ?, admin_note = COALESCE(?, admin_note), results = ?, completed_at = {} WHERE order_id = ?",
        completed
    ))
    .bind(db_status)
    .bind(&status_note)
    .bind(admin_note_opt)
    .bind(serde_json::to_string(&results).unwrap_or_default())
    .bind(&local_order_id)
    .execute(&state.db)
    .await?;

    tracing::info!("CEIR webhook: order {} updated to {} — {}", local_order_id, db_status, status_note);

    let refunded = if db_status == "FAILED" {
        match crate::services::wallet_service::refund_order_if_needed(
            &state,
            &local_order_id,
            Some(&status_note),
        )
        .await
        {
            Ok(r) => r,
            Err(e) => {
                tracing::error!("CEIR webhook: auto-refund failed for order {}: {}", local_order_id, e);
                false
            }
        }
    } else {
        false
    };

    state.broadcast_order_by_id(&local_order_id, refunded).await;

    Ok(Json(json!({ "ok": true })))
}

// ── Telegram Webhook ───────────────────────────────────────────────────

async fn telegram_webhook(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(update): Json<crate::services::telegram::TelegramUpdate>,
) -> AppResult<Json<serde_json::Value>> {
    // Verify secret token from Telegram
    let expected_secret = &state.config.telegram_webhook_secret;
    if !expected_secret.is_empty() {
        let header_secret = headers
            .get("x-telegram-bot-api-secret-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if header_secret != expected_secret {
            tracing::warn!("Telegram webhook: invalid secret token");
            return Ok(Json(json!({ "ok": true })));
        }
    }

    let cb = match update.callback_query {
        Some(cb) => cb,
        None => return Ok(Json(json!({ "ok": true }))),
    };

    // Verify sender is authorized admin
    let allowed_chat_id: i64 = state.config.telegram_chat_id.parse().unwrap_or(0);
    if let Some(ref msg) = cb.message {
        if msg.chat.id != allowed_chat_id {
            tracing::warn!("Telegram webhook: unauthorized chat_id {}", msg.chat.id);
            let _ = state.telegram.answer_callback(&cb.id, "⛔ Tidak diizinkan").await;
            return Ok(Json(json!({ "ok": true })));
        }
    }

    let data = cb.data.unwrap_or_default();
    let msg = cb.message.as_ref();

    let parts: Vec<&str> = data.splitn(2, ':').collect();
    if parts.len() != 2 {
        let _ = state.telegram.answer_callback(&cb.id, "Data tidak valid").await;
        return Ok(Json(json!({ "ok": true })));
    }

    let action = parts[0];
    let order_id = parts[1];

    // Verify order exists and is manual
    let row: Option<(String, String, bool, String, String)> = sqlx::query_as(
        "SELECT o.order_id, o.status, o.is_manual_order, o.service_name, u.username \
         FROM orders o JOIN users u ON u.id = o.user_id WHERE o.order_id = ? LIMIT 1"
    )
    .bind(order_id)
    .fetch_optional(&state.db)
    .await?;

    let (oid, current_status, is_manual, service_name, username) = match row {
        Some(r) => r,
        None => {
            let _ = state.telegram.answer_callback(&cb.id, "Order tidak ditemukan").await;
            return Ok(Json(json!({ "ok": true })));
        }
    };

    if !is_manual {
        let _ = state.telegram.answer_callback(&cb.id, "Bukan order manual").await;
        return Ok(Json(json!({ "ok": true })));
    }

    let now = chrono::Utc::now().naive_utc();

    match action {
        "process" => {
            if current_status != "PENDING" {
                let _ = state.telegram.answer_callback(&cb.id, &format!("Status sudah {}", current_status)).await;
                return Ok(Json(json!({ "ok": true })));
            }

            sqlx::query(
                "UPDATE orders SET status = 'PROCESSING', status_note = 'Sedang diproses oleh admin', processed_at = ? WHERE order_id = ?"
            )
            .bind(now)
            .bind(&oid)
            .execute(&state.db)
            .await?;

            state.broadcast_order_by_id(&oid, false).await;

            let _ = state.telegram.answer_callback(&cb.id, "✅ Order diproses").await;

            // Update message with new buttons
            if let Some(m) = msg {
                let text = format!(
                    "🔄 <b>Order Sedang Diproses</b>\n\n\
                     📋 Order ID: <code>{}</code>\n\
                     👤 User: <b>{}</b>\n\
                     🛠 Layanan: {}\n\n\
                     ⚙️ Status: <b>PROCESSING</b>",
                    oid, username, service_name
                );

                let buttons = vec![vec![
                    crate::services::telegram::InlineButton {
                        text: "✅ Selesai".into(),
                        callback_data: format!("success:{}", oid),
                    },
                    crate::services::telegram::InlineButton {
                        text: "❌ Gagal".into(),
                        callback_data: format!("fail:{}", oid),
                    },
                ]];

                let _ = state.telegram.edit_message(
                    m.chat.id, m.message_id, &text, Some(buttons)
                ).await;
            }
        }
        "success" => {
            if current_status != "PROCESSING" {
                let _ = state.telegram.answer_callback(&cb.id, &format!("Status sudah {}", current_status)).await;
                return Ok(Json(json!({ "ok": true })));
            }

            sqlx::query(
                "UPDATE orders SET status = 'SUCCESS', status_note = 'Pesanan selesai diproses', completed_at = ? WHERE order_id = ?"
            )
            .bind(now)
            .bind(&oid)
            .execute(&state.db)
            .await?;

            state.broadcast_order_by_id(&oid, false).await;

            let _ = state.telegram.answer_callback(&cb.id, "✅ Order selesai").await;

            if let Some(m) = msg {
                let text = format!(
                    "✅ <b>Order Selesai</b>\n\n\
                     📋 Order ID: <code>{}</code>\n\
                     👤 User: <b>{}</b>\n\
                     🛠 Layanan: {}\n\n\
                     🎉 Status: <b>SUCCESS</b>",
                    oid, username, service_name
                );
                let _ = state.telegram.edit_message(m.chat.id, m.message_id, &text, None).await;
            }
        }
        "fail" => {
            if current_status == "SUCCESS" || current_status == "FAILED" {
                let _ = state.telegram.answer_callback(&cb.id, &format!("Status sudah {}", current_status)).await;
                return Ok(Json(json!({ "ok": true })));
            }

            sqlx::query(
                "UPDATE orders SET status = 'FAILED', status_note = 'Pesanan gagal diproses', completed_at = ? WHERE order_id = ?"
            )
            .bind(now)
            .bind(&oid)
            .execute(&state.db)
            .await?;

            let refunded = match crate::services::wallet_service::refund_order_if_needed(
                &state,
                &oid,
                Some("Pesanan gagal diproses"),
            )
            .await
            {
                Ok(r) => r,
                Err(e) => {
                    tracing::error!("Telegram fail: auto-refund failed for order {}: {}", oid, e);
                    false
                }
            };

            state.broadcast_order_by_id(&oid, refunded).await;

            let _ = state.telegram.answer_callback(&cb.id, "❌ Order ditandai gagal").await;

            if let Some(m) = msg {
                let text = format!(
                    "❌ <b>Order Gagal</b>\n\n\
                     📋 Order ID: <code>{}</code>\n\
                     👤 User: <b>{}</b>\n\
                     🛠 Layanan: {}\n\n\
                     💔 Status: <b>FAILED</b>",
                    oid, username, service_name
                );
                let _ = state.telegram.edit_message(m.chat.id, m.message_id, &text, None).await;
            }
        }
        _ => {
            let _ = state.telegram.answer_callback(&cb.id, "Aksi tidak dikenal").await;
        }
    }

    Ok(Json(json!({ "ok": true })))
}
