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
        .route("/ceirgo", post(ceirgo))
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
        "SELECT payment_id, order_id, total_amount::text as total_amount, status FROM payments WHERE trx_id = $1 LIMIT 1"
    )
    .bind(trx_id)
    .fetch_optional(&state.db)
    .await?;

    let (payment_id, order_id, _total, status) = match payment {
        Some(p) => p,
        None => {
            // Check wallet topups table
            let topup: Option<(String, String)> = sqlx::query_as(
                "SELECT topup_id, status FROM topups WHERE trx_id = $1 LIMIT 1"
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
                        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok().map(|dt| dt.with_timezone(&chrono::Utc)))
                        .unwrap_or_else(chrono::Utc::now);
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
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok().map(|dt| dt.with_timezone(&chrono::Utc)))
        .unwrap_or_else(chrono::Utc::now);

    let gopay_txn_id = transaction.and_then(|t| t.get("transaction_id")).and_then(|v| v.as_str());
    let payer_issuer = transaction.and_then(|t| t.get("payer_issuer")).and_then(|v| v.as_str());
    let payment_type = transaction.and_then(|t| t.get("payment_type")).and_then(|v| v.as_str()).unwrap_or("QRIS");

    let update_result = sqlx::query(
        "UPDATE payments SET status = 'LUNAS', confirmed_at = $1, gopay_transaction_id = $2, payer_issuer = $3, payment_type = $4 WHERE payment_id = $5 AND status = 'MENUNGGU'"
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

    sqlx::query("UPDATE orders SET status = 'PENDING' WHERE order_id = $1 AND status = 'PENDING_PAYMENT'")
        .bind(&order_id)
        .execute(&state.db)
        .await?;

    state.broadcast_order_by_id(&order_id, false).await;

    // Process order
    if let Err(e) = crate::services::order_processor::process_order_after_payment(&state, &order_id).await {
        tracing::error!("GoPay webhook: process order {} failed: {}", order_id, e);
        let msg: String = format!("Gagal proses otomatis: {}", e).chars().take(255).collect();
        let _ = sqlx::query("UPDATE orders SET status = 'FAILED', status_note = $1 WHERE order_id = $2")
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
            "success" => "Layanan Server berhasil",
            "failed" => "Layanan Server gagal. Hubungi admin untuk pemeriksaan refund.",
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
        "SELECT order_id, status FROM orders WHERE ceir_order_id = $1 OR ceir_order_id LIKE $2 OR ($3 != '' AND (ceir_order_id = $3 OR ceir_order_id LIKE $4)) LIMIT 1"
    )
    .bind(&order_id_str)
    .bind(format!("%-{}", order_id_str))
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
        "UPDATE orders SET status = $1, status_note = $2, admin_note = COALESCE($3, admin_note), results = ($4::text)::jsonb, completed_at = {} WHERE order_id = $5",
        completed
    ))
    .bind(db_status)
    .bind(&status_note)
    .bind(admin_note_opt)
    .bind(serde_json::to_string(&results).unwrap_or_default())
    .bind(&local_order_id)
    .execute(&state.db)
    .await?;

    if db_status == "SUCCESS" {
        let _ = crate::services::order_processor::apply_warranty_on_success(&state.db, &local_order_id).await;
    }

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

// ── CeirGO Webhook ─────────────────────────────────────────────────────

async fn ceirgo(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> AppResult<Json<serde_json::Value>> {
    if !state.ceirgo.is_configured() {
        return Err(AppError::Internal("CeirGO belum dikonfigurasi".into()));
    }

    let payload_str = String::from_utf8_lossy(&body);
    let data: serde_json::Value = serde_json::from_str(&payload_str)
        .map_err(|_| AppError::BadRequest("Invalid JSON".into()))?;

    let order_id_num = data
        .get("order_id")
        .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok())))
        .ok_or_else(|| AppError::BadRequest("Missing order_id".into()))?;

    let status_val = data
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();
    if status_val.is_empty() {
        return Err(AppError::BadRequest("Missing status".into()));
    }

    let signature = headers
        .get("x-signature")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();

    if !state.ceirgo.verify_webhook_signature(
        order_id_num,
        &status_val,
        data.get("total_price"),
        data.get("charged_amount"),
        signature,
    ) {
        tracing::error!("CeirGO webhook: invalid X-Signature for order_id={}", order_id_num);
        return Err(AppError::Unauthorized);
    }

    let stored_remote_id = format!("CEIRGO-{}", order_id_num);
    let existing: Option<(String, String, String)> = sqlx::query_as(
        "SELECT order_id, status, service_id FROM orders WHERE ceir_order_id = $1 LIMIT 1",
    )
    .bind(&stored_remote_id)
    .fetch_optional(&state.db)
    .await?;

    let (local_order_id, current_status, local_service_id) = match existing {
        Some(e) => e,
        None => {
            tracing::warn!("CeirGO webhook: order not found for {}", stored_remote_id);
            return Ok(Json(json!({ "ok": true, "message": "Order not found but acknowledged" })));
        }
    };

    if current_status == "SUCCESS" || current_status == "FAILED" {
        return Ok(Json(json!({ "ok": true, "message": "Already processed" })));
    }

    let db_status = crate::services::ceirgo_client::map_ceirgo_status_to_local(&status_val);

    // If webhook doesn't carry `result`, fetch full order detail from CeirGO when completed/partial
    let mut result_payload = data
        .get("result")
        .or_else(|| data.get("result_payload"))
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    if db_status == "SUCCESS" && result_payload.is_null() {
        if let Ok(detail) = state.ceirgo.get_order(&order_id_num.to_string()).await {
            if let Some(rp) = detail.get("result_payload") {
                result_payload = rp.clone();
            }
        }
    }

    let err_msg = data
        .get("error_message")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty());
    let processed = data.get("processed").and_then(|v| v.as_i64()).unwrap_or(0);
    let processed_success = data.get("processed_success").and_then(|v| v.as_i64()).unwrap_or(0);
    let processed_error = data.get("processed_error").and_then(|v| v.as_i64()).unwrap_or(0);
    let service_code = data
        .get("service_code")
        .and_then(|v| v.as_str())
        .unwrap_or_else(|| local_service_id.strip_prefix("ceirgo-").unwrap_or(&local_service_id));

    let status_note = match status_val.as_str() {
        "partial" => format!(
            "Sebagian berhasil ({}/{} IMEI){}",
            processed_success,
            processed.max(1),
            err_msg.map(|e| format!(" · {}", e)).unwrap_or_default()
        ),
        "success" | "completed" => "Pesanan selesai diproses".to_string(),
        "failed" | "cancelled" | "refunded" => err_msg
            .unwrap_or("Pesanan gagal diproses di CeirGO")
            .chars()
            .take(255)
            .collect(),
        _ => "Sedang diproses di server...".to_string(),
    };

    let envelope = json!({
        "provider": "ceirgo",
        "service_code": service_code,
        "ceirgo_order_id": order_id_num,
        "reference_id": data.get("reference_id"),
        "status": status_val,
        "processed": processed,
        "processed_success": processed_success,
        "processed_error": processed_error,
        "result": result_payload,
        "error_message": err_msg,
    });

    let completed = if db_status == "SUCCESS" { "NOW()" } else { "NULL" };
    sqlx::query(&format!(
        "UPDATE orders SET status = $1, status_note = $2, results = ($3::text)::jsonb, completed_at = COALESCE(completed_at, {}) WHERE order_id = $4",
        completed
    ))
    .bind(db_status)
    .bind(&status_note)
    .bind(serde_json::to_string(&envelope).unwrap_or_default())
    .bind(&local_order_id)
    .execute(&state.db)
    .await?;

    if db_status == "SUCCESS" {
        let _ = crate::services::order_processor::apply_warranty_on_success(&state.db, &local_order_id).await;
    }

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
                tracing::error!("CeirGO webhook: auto-refund failed for order {}: {}", local_order_id, e);
                false
            }
        }
    } else {
        false
    };

    tracing::info!(
        "CeirGO webhook: order {} ({}) -> {}",
        local_order_id, stored_remote_id, db_status
    );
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

    let allowed_chat_id: i64 = state.config.telegram_chat_id.parse().unwrap_or(0);

    // 1. Handle slash commands from authorized admin chat
    if let Some(msg) = update.message {
        if msg.chat.id != allowed_chat_id {
            tracing::warn!("Telegram webhook: unauthorized message chat_id {}", msg.chat.id);
            return Ok(Json(json!({ "ok": true })));
        }
        if let Some(text) = msg.text {
            let trimmed = text.trim();
            if trimmed.starts_with('/') {
                handle_telegram_command(&state, msg.chat.id, trimmed).await;
            }
        }
        return Ok(Json(json!({ "ok": true })));
    }

    // 2. Handle inline button callbacks
    let cb = match update.callback_query {
        Some(cb) => cb,
        None => return Ok(Json(json!({ "ok": true }))),
    };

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

    // Fetch full order details so IMEI, method, role, and total stay visible across edits
    let row: Option<(String, String, bool, String, String, String, String, String, String)> = sqlx::query_as(
        "SELECT o.order_id, o.status, o.is_manual_order, o.service_name, o.payment_method, \
         o.imei_list::text, o.total_price::text, u.username, u.role \
         FROM orders o JOIN users u ON u.id = o.user_id WHERE o.order_id = $1 LIMIT 1"
    )
    .bind(order_id)
    .fetch_optional(&state.db)
    .await?;

    let (oid, current_status, is_manual, service_name, payment_method, imei_json, total_price_str, username, user_role) = match row {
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

    let imei_list: Vec<String> = serde_json::from_str(&imei_json).unwrap_or_default();
    let total_price: f64 = total_price_str.parse().unwrap_or(0.0);
    let now = chrono::Utc::now();

    use crate::services::telegram::{
        format_manual_order_message, format_price, InlineButton,
    };

    match action {
        "process" => {
            if current_status != "PENDING" {
                let _ = state.telegram.answer_callback(&cb.id, &format!("Status sudah {}", current_status)).await;
                return Ok(Json(json!({ "ok": true })));
            }

            sqlx::query(
                "UPDATE orders SET status = 'PROCESSING', status_note = 'Sedang diproses oleh admin', processed_at = $1 WHERE order_id = $2"
            )
            .bind(now)
            .bind(&oid)
            .execute(&state.db)
            .await?;

            state.broadcast_order_by_id(&oid, false).await;

            let _ = state.telegram.answer_callback(&cb.id, "✅ Order diproses").await;

            if let Some(m) = msg {
                let text = format_manual_order_message(
                    "🔄 <b>Order Sedang Diproses</b>",
                    "⚙️ Status: <b>PROCESSING</b>",
                    &oid,
                    &username,
                    &user_role,
                    &service_name,
                    &payment_method,
                    &imei_list,
                    total_price,
                    None,
                );

                let buttons = vec![vec![
                    InlineButton {
                        text: "✅ Selesai".into(),
                        callback_data: format!("success:{}", oid),
                    },
                    InlineButton {
                        text: "❌ Gagal".into(),
                        callback_data: format!("confirm_fail:{}", oid),
                    },
                ]];

                let _ = state.telegram.edit_message(m.chat.id, m.message_id, &text, Some(buttons)).await;
            }
        }
        "success" => {
            if current_status != "PROCESSING" {
                let _ = state.telegram.answer_callback(&cb.id, &format!("Status sudah {}", current_status)).await;
                return Ok(Json(json!({ "ok": true })));
            }

            sqlx::query(
                "UPDATE orders SET status = 'SUCCESS', status_note = 'Pesanan selesai diproses', completed_at = $1 WHERE order_id = $2"
            )
            .bind(now)
            .bind(&oid)
            .execute(&state.db)
            .await?;

            let _ = crate::services::order_processor::apply_warranty_on_success(&state.db, &oid).await;

            state.broadcast_order_by_id(&oid, false).await;

            let _ = state.telegram.answer_callback(&cb.id, "✅ Order selesai").await;

            if let Some(m) = msg {
                let text = format_manual_order_message(
                    "✅ <b>Order Selesai</b>",
                    "🎉 Status: <b>SUCCESS</b>",
                    &oid,
                    &username,
                    &user_role,
                    &service_name,
                    &payment_method,
                    &imei_list,
                    total_price,
                    None,
                );
                let _ = state.telegram.edit_message(m.chat.id, m.message_id, &text, None).await;
            }
        }
        "confirm_fail" => {
            if current_status == "SUCCESS" || current_status == "FAILED" {
                let _ = state.telegram.answer_callback(&cb.id, &format!("Status sudah {}", current_status)).await;
                return Ok(Json(json!({ "ok": true })));
            }

            let _ = state.telegram.answer_callback(&cb.id, "Konfirmasi pembatalan order").await;

            if let Some(m) = msg {
                let refund_warn = if payment_method == "BALANCE" {
                    format!(
                        "⚠️ <b>Konfirmasi:</b> Yakin tandai <b>GAGAL</b>?\n💸 Saldo <b>{}</b> akan otomatis dikembalikan ke akun user.",
                        format_price(total_price)
                    )
                } else {
                    "⚠️ <b>Konfirmasi:</b> Yakin tandai order ini sebagai <b>GAGAL</b>?".to_string()
                };

                let status_line = if current_status == "PROCESSING" {
                    "⚙️ Status saat ini: <b>PROCESSING</b>"
                } else {
                    "⏳ Status saat ini: <b>PENDING</b>"
                };

                let text = format_manual_order_message(
                    "⚠️ <b>Konfirmasi Order Gagal</b>",
                    status_line,
                    &oid,
                    &username,
                    &user_role,
                    &service_name,
                    &payment_method,
                    &imei_list,
                    total_price,
                    Some(&refund_warn),
                );

                let buttons = vec![vec![
                    InlineButton {
                        text: "✅ Ya, Tandai Gagal".into(),
                        callback_data: format!("fail:{}", oid),
                    },
                    InlineButton {
                        text: "↩️ Batal".into(),
                        callback_data: format!("cancel_fail:{}", oid),
                    },
                ]];

                let _ = state.telegram.edit_message(m.chat.id, m.message_id, &text, Some(buttons)).await;
            }
        }
        "cancel_fail" => {
            let _ = state.telegram.answer_callback(&cb.id, "Dibatalkan").await;

            if let Some(m) = msg {
                let (header, status_line, buttons) = if current_status == "PROCESSING" {
                    (
                        "🔄 <b>Order Sedang Diproses</b>",
                        "⚙️ Status: <b>PROCESSING</b>",
                        Some(vec![vec![
                            InlineButton {
                                text: "✅ Selesai".into(),
                                callback_data: format!("success:{}", oid),
                            },
                            InlineButton {
                                text: "❌ Gagal".into(),
                                callback_data: format!("confirm_fail:{}", oid),
                            },
                        ]]),
                    )
                } else if current_status == "PENDING" {
                    (
                        "🔔 <b>Order Manual Baru</b>",
                        "⏳ Status: <b>PENDING</b>",
                        Some(vec![vec![
                            InlineButton {
                                text: "▶️ Mulai Proses".into(),
                                callback_data: format!("process:{}", oid),
                            },
                            InlineButton {
                                text: "❌ Gagal".into(),
                                callback_data: format!("confirm_fail:{}", oid),
                            },
                        ]]),
                    )
                } else {
                    (
                        "ℹ️ <b>Status Order</b>",
                        if current_status == "SUCCESS" { "🎉 Status: <b>SUCCESS</b>" } else { "💔 Status: <b>FAILED</b>" },
                        None,
                    )
                };

                let text = format_manual_order_message(
                    header,
                    status_line,
                    &oid,
                    &username,
                    &user_role,
                    &service_name,
                    &payment_method,
                    &imei_list,
                    total_price,
                    None,
                );
                let _ = state.telegram.edit_message(m.chat.id, m.message_id, &text, buttons).await;
            }
        }
        "fail" => {
            if current_status == "SUCCESS" || current_status == "FAILED" {
                let _ = state.telegram.answer_callback(&cb.id, &format!("Status sudah {}", current_status)).await;
                return Ok(Json(json!({ "ok": true })));
            }

            sqlx::query(
                "UPDATE orders SET status = 'FAILED', status_note = 'Pesanan gagal diproses', completed_at = $1 WHERE order_id = $2"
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

            let _ = state.telegram.answer_callback(
                &cb.id,
                if refunded { "❌ Order gagal & saldo dikembalikan" } else { "❌ Order ditandai gagal" },
            ).await;

            if let Some(m) = msg {
                let refund_footer = if refunded {
                    Some(format!(
                        "💸 <i>Saldo <b>{}</b> otomatis dikembalikan ke akun user.</i>",
                        format_price(total_price)
                    ))
                } else {
                    None
                };
                let text = format_manual_order_message(
                    "❌ <b>Order Gagal</b>",
                    "💔 Status: <b>FAILED</b>",
                    &oid,
                    &username,
                    &user_role,
                    &service_name,
                    &payment_method,
                    &imei_list,
                    total_price,
                    refund_footer.as_deref(),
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

// ── Telegram Admin Slash Commands ──────────────────────────────────────

async fn handle_telegram_command(state: &Arc<AppState>, chat_id: i64, raw_text: &str) {
    use crate::services::telegram::{
        escape_html, format_manual_order_message, format_price, format_rupiah_i64, InlineButton,
    };

    let mut split = raw_text.splitn(2, char::is_whitespace);
    let cmd_raw = split.next().unwrap_or("");
    let cmd = cmd_raw.split('@').next().unwrap_or("").to_lowercase();
    let rest = split.next().unwrap_or("").trim();

    match cmd.as_str() {
        "/start" | "/help" => {
            let help = "🤖 <b>Cekbar Admin Bot</b>\n\n\
                Perintah yang tersedia:\n\
                • <code>/stats</code> — Ringkasan omzet, order, top up & saldo hari ini\n\
                • <code>/pending</code> — Daftar order manual yang belum selesai\n\
                • <code>/saldo username</code> — Cek saldo & profil user\n\
                • <code>/topup username nominal catatan</code> — Top up saldo manual\n\
                <i>Contoh:</i> <code>/topup bimacakra30 50000 Transfer BCA</code>";
            let _ = state.telegram.send_message_to(chat_id, help, None).await;
        }
        "/stats" => {
            let rev_qris: (String,) = sqlx::query_as(
                "SELECT COALESCE(SUM(total_amount), 0)::text FROM payments WHERE status = 'LUNAS' AND (confirmed_at AT TIME ZONE 'Asia/Jakarta')::date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date",
            )
            .fetch_one(&state.db)
            .await
            .unwrap_or(("0".into(),));
            let rev_bal: (String,) = sqlx::query_as(
                "SELECT COALESCE(SUM(total_price), 0)::text FROM orders WHERE payment_method = 'BALANCE' AND status IN ('PENDING','PROCESSING','SUCCESS') AND (created_at AT TIME ZONE 'Asia/Jakarta')::date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date",
            )
            .fetch_one(&state.db)
            .await
            .unwrap_or(("0".into(),));
            let total_rev = rev_qris.0.parse::<f64>().unwrap_or(0.0) + rev_bal.0.parse::<f64>().unwrap_or(0.0);

            let seller_qris: (String,) = sqlx::query_as(
                "SELECT COALESCE(SUM(s.buy_price * CASE WHEN jsonb_typeof(o.imei_list) = 'array' THEN jsonb_array_length(o.imei_list) ELSE 0 END), 0)::text \
                 FROM orders o JOIN payments p ON p.order_id = o.order_id JOIN services s ON s.service_id = o.service_id \
                 WHERE p.status = 'LUNAS' AND (p.confirmed_at AT TIME ZONE 'Asia/Jakarta')::date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date",
            )
            .fetch_one(&state.db)
            .await
            .unwrap_or(("0".into(),));
            let seller_bal: (String,) = sqlx::query_as(
                "SELECT COALESCE(SUM(s.buy_price * CASE WHEN jsonb_typeof(o.imei_list) = 'array' THEN jsonb_array_length(o.imei_list) ELSE 0 END), 0)::text \
                 FROM orders o JOIN services s ON s.service_id = o.service_id \
                 WHERE o.payment_method = 'BALANCE' AND o.status IN ('PENDING','PROCESSING','SUCCESS') AND (o.created_at AT TIME ZONE 'Asia/Jakarta')::date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date",
            )
            .fetch_one(&state.db)
            .await
            .unwrap_or(("0".into(),));
            let total_seller = seller_qris.0.parse::<f64>().unwrap_or(0.0) + seller_bal.0.parse::<f64>().unwrap_or(0.0);
            let net_rev = total_rev - total_seller;

            let (ord_total, ord_success, ord_failed): (i64, i64, i64) = sqlx::query_as(
                "SELECT COUNT(*), \
                 COALESCE(SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END), 0)::bigint, \
                 COALESCE(SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END), 0)::bigint \
                 FROM orders WHERE (created_at AT TIME ZONE 'Asia/Jakarta')::date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date",
            )
            .fetch_one(&state.db)
            .await
            .unwrap_or((0, 0, 0));

            let (manual_pending,): (i64,) = sqlx::query_as(
                "SELECT COUNT(*) FROM orders WHERE is_manual_order = true AND status IN ('PENDING', 'PROCESSING')",
            )
            .fetch_one(&state.db)
            .await
            .unwrap_or((0,));

            let (topup_today,): (i64,) = sqlx::query_as(
                "SELECT COALESCE(SUM(amount), 0)::bigint FROM topups WHERE status = 'LUNAS' AND (COALESCE(confirmed_at, created_at) AT TIME ZONE 'Asia/Jakarta')::date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date",
            )
            .fetch_one(&state.db)
            .await
            .unwrap_or((0,));

            let (total_user_bal,): (i64,) = sqlx::query_as(
                "SELECT COALESCE(SUM(balance), 0)::bigint FROM users",
            )
            .fetch_one(&state.db)
            .await
            .unwrap_or((0,));

            let ceir_bal_text = match state.ceirid.get_balance().await {
                Ok(b) => b
                    .get("data")
                    .and_then(|d| d.get("credit"))
                    .and_then(|v| v.as_f64())
                    .or_else(|| b.get("credit").and_then(|v| v.as_f64()))
                    .map(format_price)
                    .unwrap_or_else(|| "-".into()),
                Err(_) => "Gagal fetch".into(),
            };

            let ceirgo_line = if state.ceirgo.is_configured() {
                let txt = match state.ceirgo.get_balance().await {
                    Ok(b) => format_price(b.balance),
                    Err(_) => "Gagal fetch".into(),
                };
                format!("\n⚡ Saldo CeirGO: <b>{}</b>", txt)
            } else {
                String::new()
            };

            let reply = format!(
                "📊 <b>Statistik Cekbar — Hari Ini</b>\n\n\
                 💰 Omzet Kotor: <b>{}</b>\n\
                 🏭 Biaya Seller: {}\n\
                 📈 Omzet Bersih: <b>{}</b>\n\n\
                 📦 Order Hari Ini: <b>{}</b> (✅ {} | ❌ {})\n\
                 ⏳ Order Manual Aktif: <b>{}</b>\n\n\
                 💳 Top Up Lunas Hari Ini: <b>{}</b>\n\
                 🏦 Total Saldo User: <b>{}</b>\n\
                 🔌 Saldo CEIRID: <b>{}</b>{}",
                format_price(total_rev),
                format_price(total_seller),
                format_price(net_rev),
                ord_total,
                ord_success,
                ord_failed,
                manual_pending,
                format_rupiah_i64(topup_today),
                format_rupiah_i64(total_user_bal),
                ceir_bal_text,
                ceirgo_line,
            );
            let _ = state.telegram.send_message_to(chat_id, &reply, None).await;
        }
        "/pending" => {
            let rows: Vec<(String, String, String, String, String, String, String, String)> = sqlx::query_as(
                "SELECT o.order_id, o.status, o.service_name, o.payment_method, \
                 o.imei_list::text, o.total_price::text, u.username, u.role \
                 FROM orders o JOIN users u ON u.id = o.user_id \
                 WHERE o.is_manual_order = true AND o.status IN ('PENDING', 'PROCESSING') \
                 ORDER BY o.created_at ASC LIMIT 10",
            )
            .fetch_all(&state.db)
            .await
            .unwrap_or_default();

            if rows.is_empty() {
                let _ = state
                    .telegram
                    .send_message_to(chat_id, "✅ Tidak ada order manual yang menunggu saat ini.", None)
                    .await;
                return;
            }

            if rows.len() <= 5 {
                for (oid, st, sname, pmethod, imei_json, price_str, uname, urole) in rows {
                    let imei_list: Vec<String> = serde_json::from_str(&imei_json).unwrap_or_default();
                    let total_price: f64 = price_str.parse().unwrap_or(0.0);
                    let (header, status_line, buttons) = if st == "PROCESSING" {
                        (
                            "🔄 <b>Order Manual (Diproses)</b>",
                            "⚙️ Status: <b>PROCESSING</b>",
                            vec![vec![
                                InlineButton { text: "✅ Selesai".into(), callback_data: format!("success:{}", oid) },
                                InlineButton { text: "❌ Gagal".into(), callback_data: format!("confirm_fail:{}", oid) },
                            ]],
                        )
                    } else {
                        (
                            "🔔 <b>Order Manual (Menunggu)</b>",
                            "⏳ Status: <b>PENDING</b>",
                            vec![vec![
                                InlineButton { text: "▶️ Mulai Proses".into(), callback_data: format!("process:{}", oid) },
                                InlineButton { text: "❌ Gagal".into(), callback_data: format!("confirm_fail:{}", oid) },
                            ]],
                        )
                    };
                    let text = format_manual_order_message(
                        header,
                        status_line,
                        &oid,
                        &uname,
                        &urole,
                        &sname,
                        &pmethod,
                        &imei_list,
                        total_price,
                        None,
                    );
                    let _ = state.telegram.send_message_to(chat_id, &text, Some(buttons)).await;
                }
            } else {
                let mut text = format!("⏳ <b>Order Manual Aktif ({})</b>\n", rows.len());
                for (i, (oid, st, sname, _pmethod, imei_json, price_str, uname, _urole)) in rows.iter().enumerate() {
                    let imei_list: Vec<String> = serde_json::from_str(imei_json).unwrap_or_default();
                    let total_price: f64 = price_str.parse().unwrap_or(0.0);
                    let first_imei = imei_list.first().map(|s| s.as_str()).unwrap_or("-");
                    text.push_str(&format!(
                        "\n{}. [<b>{}</b>] <code>{}</code>\n   👤 @{} · {} ({})\n   📱 <code>{}</code>{}\n",
                        i + 1,
                        escape_html(st),
                        escape_html(oid),
                        escape_html(uname),
                        escape_html(sname),
                        format_price(total_price),
                        escape_html(first_imei),
                        if imei_list.len() > 1 { format!(" (+{})", imei_list.len() - 1) } else { String::new() },
                    ));
                }
                let _ = state.telegram.send_message_to(chat_id, &text, None).await;
            }
        }
        "/saldo" => {
            let target = rest.trim_start_matches('@').trim();
            if target.is_empty() {
                let _ = state
                    .telegram
                    .send_message_to(chat_id, "ℹ️ Format: <code>/saldo username</code>", None)
                    .await;
                return;
            }

            let row: Option<(String, String, String, String, String, i64)> = sqlx::query_as(
                "SELECT username, nama, email, role, status, balance FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1",
            )
            .bind(target)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten();

            match row {
                Some((uname, nama, email, role, status, balance)) => {
                    let reply = format!(
                        "👤 <b>Info Saldo Pengguna</b>\n\n\
                         Username: <b>@{}</b>\n\
                         Nama: {}\n\
                         Email: <code>{}</code>\n\
                         Role: <b>{}</b> · Status: {}\n\
                         💳 Saldo: <b>{}</b>",
                        escape_html(&uname),
                        escape_html(&nama),
                        escape_html(&email),
                        escape_html(&role),
                        escape_html(&status),
                        format_rupiah_i64(balance),
                    );
                    let _ = state.telegram.send_message_to(chat_id, &reply, None).await;
                }
                None => {
                    let _ = state
                        .telegram
                        .send_message_to(
                            chat_id,
                            &format!("❌ Pengguna <code>{}</code> tidak ditemukan.", escape_html(target)),
                            None,
                        )
                        .await;
                }
            }
        }
        "/topup" => {
            let parts: Vec<&str> = rest.splitn(3, char::is_whitespace).collect();
            if parts.len() < 3 {
                let _ = state
                    .telegram
                    .send_message_to(
                        chat_id,
                        "ℹ️ Format: <code>/topup username nominal catatan</code>\n<i>Contoh:</i> <code>/topup bimacakra30 50000 Transfer BCA</code>",
                        None,
                    )
                    .await;
                return;
            }

            let target_username = parts[0].trim().trim_start_matches('@');
            let amount_clean: String = parts[1].chars().filter(|c| c.is_ascii_digit()).collect();
            let amount: i64 = amount_clean.parse().unwrap_or(0);
            let note = parts[2].trim();

            if target_username.is_empty() || amount <= 0 || note.is_empty() {
                let _ = state
                    .telegram
                    .send_message_to(
                        chat_id,
                        "❌ Input tidak valid. Pastikan username, nominal (> 0), dan catatan diisi.",
                        None,
                    )
                    .await;
                return;
            }

            let target_id: Option<i32> = sqlx::query_scalar(
                "SELECT id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1",
            )
            .bind(target_username)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten();

            let target_id = match target_id {
                Some(id) => id,
                None => {
                    let _ = state
                        .telegram
                        .send_message_to(
                            chat_id,
                            &format!("❌ Pengguna <code>{}</code> tidak ditemukan.", escape_html(target_username)),
                            None,
                        )
                        .await;
                    return;
                }
            };

            let admin_id: i32 = sqlx::query_scalar(
                "SELECT id FROM users WHERE role IN ('superadmin', 'admin') ORDER BY CASE role WHEN 'superadmin' THEN 1 WHEN 'admin' THEN 2 ELSE 3 END, id ASC LIMIT 1",
            )
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten()
            .unwrap_or(target_id);

            match crate::services::wallet_service::admin_adjust_balance_with_source(
                state,
                target_id,
                admin_id,
                true,
                amount,
                note,
                "Telegram Bot",
            )
            .await
            {
                Ok(_) => {
                    // Audit notification message is already sent automatically by admin_adjust_balance_with_source
                }
                Err(e) => {
                    let _ = state
                        .telegram
                        .send_message_to(
                            chat_id,
                            &format!("❌ Gagal top up manual: {}", escape_html(&e.to_string())),
                            None,
                        )
                        .await;
                }
            }
        }
        _ => {
            let _ = state
                .telegram
                .send_message_to(chat_id, "❓ Perintah tidak dikenal. Ketik <code>/help</code> untuk melihat daftar perintah.", None)
                .await;
        }
    }
}
