use std::sync::Arc;

use crate::error::{AppError, AppResult};
use crate::AppState;

pub async fn process_order_after_payment(
    state: &Arc<AppState>,
    order_id: &str,
) -> AppResult<()> {
    let order: Option<OrderRow> = sqlx::query_as(
        "SELECT order_id, service_id, service_name, imei_list::text as imei_list, status, ceir_order_id FROM orders WHERE order_id = $1"
    )
    .bind(order_id)
    .fetch_optional(&state.db)
    .await?;

    let order = match order {
        Some(o) => o,
        None => {
            tracing::error!("[ProcessOrder] Order {} not found", order_id);
            return Ok(());
        }
    };

    if order.status != "PENDING" {
        tracing::info!("[ProcessOrder] Order {}: status={}, not PENDING — skip", order_id, order.status);
        return Ok(());
    }

    if order.ceir_order_id.as_deref().map(|s| !s.is_empty()).unwrap_or(false) {
        tracing::info!("[ProcessOrder] Order {}: already submitted to CEIR (ceir_order_id={:?}) — skip", order_id, order.ceir_order_id);
        return Ok(());
    }

    let service: Option<ServiceInfo> = sqlx::query_as(
        "SELECT api_provider, api_service_id, api_type FROM services WHERE service_id = $1 LIMIT 1"
    )
    .bind(&order.service_id)
    .fetch_optional(&state.db)
    .await?;

    let (api_provider, api_service_id, api_type) = match service {
        Some(s) => (s.api_provider, s.api_service_id.unwrap_or_default(), s.api_type.unwrap_or_default()),
        None => (String::new(), String::new(), String::new()),
    };

    // Manual order
    if api_provider == "manual" {
        sqlx::query(
            "UPDATE orders SET status = 'PENDING', is_manual_order = true, status_note = 'Menunggu diproses oleh admin' WHERE order_id = $1"
        )
        .bind(order_id)
        .execute(&state.db)
        .await?;
        state.broadcast_order_by_id(order_id, false).await;
        tracing::info!("[ProcessOrder] Order {}: manual order, queued for admin", order_id);

        // Telegram notification
        let user_info: Option<(String, String, String, String)> = sqlx::query_as(
            "SELECT u.username, u.role, o.payment_method, o.total_price::text \
             FROM orders o JOIN users u ON u.id = o.user_id WHERE o.order_id = $1 LIMIT 1"
        )
        .bind(order_id)
        .fetch_optional(&state.db)
        .await
        .unwrap_or(None);

        let (username, user_role, payment_method, total_price) = match user_info {
            Some((u, r, pm, tp)) => (u, r, pm, tp.parse::<f64>().unwrap_or(0.0)),
            None => ("Unknown".into(), "user".into(), "QRIS".into(), 0.0),
        };
        let imei_list: Vec<String> = serde_json::from_str(&order.imei_list).unwrap_or_default();

        let tg = state.telegram.clone();
        let oid = order_id.to_string();
        let sname = order.service_name.clone();
        tokio::spawn(async move {
            tg.notify_manual_order(
                &oid,
                &username,
                &user_role,
                &sname,
                &payment_method,
                &imei_list,
                total_price,
            )
            .await;
        });

        return Ok(());
    }

    // CeirGO REST API order
    if api_provider == "ceirgo" {
        if api_service_id.is_empty() {
            return Err(AppError::Internal("Kode layanan CeirGO belum diatur".into()));
        }
        if !state.ceirgo.is_configured() {
            return Err(AppError::Internal("CeirGO API belum dikonfigurasi".into()));
        }

        let imei_list: Vec<String> = serde_json::from_str(&order.imei_list).unwrap_or_default();
        if imei_list.is_empty() {
            return Err(AppError::BadRequest("Daftar IMEI kosong".into()));
        }

        let claim = sqlx::query(
            "UPDATE orders SET status = 'PROCESSING' WHERE order_id = $1 AND status = 'PENDING' AND (ceir_order_id IS NULL OR ceir_order_id = '')"
        )
        .bind(order_id)
        .execute(&state.db)
        .await?;

        if claim.rows_affected() == 0 {
            tracing::info!("[ProcessOrder] Order {}: already claimed by another task — skip", order_id);
            return Ok(());
        }

        tracing::info!(
            "[ProcessOrder] Order {}: CeirGO order, code={}, api_type={}, {} IMEI(s)",
            order_id, api_service_id, api_type, imei_list.len()
        );

        let data_payload = crate::services::ceirgo_client::build_order_data(&api_type, &imei_list);

        match state.ceirgo.create_order(&api_service_id, data_payload).await {
            Ok(resp) => {
                let remote_order_id = resp
                    .get("order_id")
                    .map(|v| match v {
                        serde_json::Value::Number(n) => n.to_string(),
                        serde_json::Value::String(s) => s.clone(),
                        _ => String::new(),
                    })
                    .unwrap_or_default();
                let stored_remote_id = if remote_order_id.is_empty() {
                    String::new()
                } else {
                    format!("CEIRGO-{}", remote_order_id)
                };

                let remote_status = resp
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("pending")
                    .to_lowercase();
                let reference_id = resp.get("reference_id").and_then(|v| v.as_str());
                let processed = resp.get("processed").and_then(|v| v.as_i64()).unwrap_or(0);
                let processed_success = resp.get("processed_success").and_then(|v| v.as_i64()).unwrap_or(0);
                let processed_error = resp.get("processed_error").and_then(|v| v.as_i64()).unwrap_or(0);
                let err_msg = resp.get("error_message").and_then(|v| v.as_str());
                let msg = resp.get("message").and_then(|v| v.as_str());

                let envelope = serde_json::json!({
                    "provider": "ceirgo",
                    "service_code": api_service_id,
                    "ceirgo_order_id": resp.get("order_id"),
                    "reference_id": reference_id,
                    "status": remote_status,
                    "processed": processed,
                    "processed_success": processed_success,
                    "processed_error": processed_error,
                    "result": resp.get("result").cloned().unwrap_or(serde_json::Value::Null),
                    "error_message": err_msg,
                });

                match remote_status.as_str() {
                    "success" | "completed" | "partial" => {
                        let status_note = if remote_status == "partial" {
                            Some(format!(
                                "Sebagian berhasil ({}/{} IMEI){}",
                                processed_success,
                                processed.max(imei_list.len() as i64),
                                err_msg.map(|e| format!(" · {}", e)).unwrap_or_default()
                            ))
                        } else {
                            None
                        };
                        sqlx::query(
                            "UPDATE orders SET status = 'SUCCESS', ceir_order_id = $1, results = ($2::text)::jsonb, status_note = COALESCE($3, status_note), completed_at = NOW() WHERE order_id = $4"
                        )
                        .bind(&stored_remote_id)
                        .bind(serde_json::to_string(&envelope).unwrap_or_default())
                        .bind(status_note.as_deref())
                        .bind(order_id)
                        .execute(&state.db)
                        .await?;
                        let _ = apply_warranty_on_success(&state.db, order_id).await;
                        state.broadcast_order_by_id(order_id, false).await;
                        tracing::info!(
                            "[ProcessOrder] Order {}: CeirGO {} (remote_id={})",
                            order_id, remote_status, stored_remote_id
                        );
                        spawn_low_ceirgo_balance_check(state);
                    }
                    "failed" | "cancelled" | "refunded" => {
                        let reason: String = err_msg
                            .or(msg)
                            .unwrap_or("Pesanan gagal diproses di CeirGO")
                            .chars()
                            .take(255)
                            .collect();
                        sqlx::query(
                            "UPDATE orders SET status = 'FAILED', ceir_order_id = NULLIF($1, ''), status_note = $2, results = ($3::text)::jsonb WHERE order_id = $4"
                        )
                        .bind(&stored_remote_id)
                        .bind(&reason)
                        .bind(serde_json::to_string(&envelope).unwrap_or_default())
                        .bind(order_id)
                        .execute(&state.db)
                        .await?;
                        state.broadcast_order_by_id(order_id, false).await;
                        spawn_api_error_alert(state, order_id, &order.service_name, &reason);
                        return Err(AppError::Internal(reason));
                    }
                    _ => {
                        // pending / processing — will be updated via /api/webhooks/ceirgo or polling/cron
                        let note: String = msg
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or("Sedang diproses di server...")
                            .chars()
                            .take(255)
                            .collect();
                        sqlx::query(
                            "UPDATE orders SET status = 'PROCESSING', ceir_order_id = $1, status_note = $2, results = ($3::text)::jsonb WHERE order_id = $4"
                        )
                        .bind(&stored_remote_id)
                        .bind(&note)
                        .bind(serde_json::to_string(&envelope).unwrap_or_default())
                        .bind(order_id)
                        .execute(&state.db)
                        .await?;
                        state.broadcast_order_by_id(order_id, false).await;
                        tracing::info!(
                            "[ProcessOrder] Order {}: CeirGO async {} (remote_id={})",
                            order_id, remote_status, stored_remote_id
                        );
                        spawn_low_ceirgo_balance_check(state);
                    }
                }
            }
            Err(e) => {
                let msg: String = format!("Gagal: {}", e).chars().take(255).collect();
                sqlx::query("UPDATE orders SET status = 'FAILED', status_note = $1, results = ($2::text)::jsonb WHERE order_id = $3")
                    .bind(&msg)
                    .bind(json_err(&e.to_string()))
                    .bind(order_id)
                    .execute(&state.db)
                    .await?;
                state.broadcast_order_by_id(order_id, false).await;
                spawn_api_error_alert(state, order_id, &order.service_name, &e.to_string());
                return Err(e);
            }
        }
        return Ok(());
    }

    if api_provider != "ceir" || api_service_id.is_empty() {
        tracing::info!("[ProcessOrder] Order {}: provider={}, not ceir — skip", order_id, api_provider);
        return Ok(());
    }

    let imei_list: Vec<String> = serde_json::from_str(&order.imei_list).unwrap_or_default();

    // CEIR check
    if api_type == "ceir" {
        let claim = sqlx::query(
            "UPDATE orders SET status = 'PROCESSING' WHERE order_id = $1 AND status = 'PENDING' AND (ceir_order_id IS NULL OR ceir_order_id = '')"
        )
        .bind(order_id)
        .execute(&state.db)
        .await?;

        if claim.rows_affected() == 0 {
            tracing::info!("[ProcessOrder] Order {}: already claimed by another task — skip", order_id);
            return Ok(());
        }

        tracing::info!("[ProcessOrder] Order {}: CEIR check, service_id={}, {} IMEIs", order_id, api_service_id, imei_list.len());

        match state.ceirid.create_order(&api_service_id, &imei_list).await {
            Ok(result) => {
                let ceir_order_id = result
                    .get("order_id")
                    .or_else(|| result.get("ceir_order_id"))
                    .map(|v| match v {
                        serde_json::Value::String(s) => s.clone(),
                        serde_json::Value::Number(n) => n.to_string(),
                        _ => String::new(),
                    })
                    .unwrap_or_default();
                let mut stored = result.clone();
                if let Some(obj) = stored.as_object_mut() {
                    if !obj.contains_key("service_id") {
                        if let Ok(sid) = api_service_id.parse::<i64>() {
                            obj.insert("service_id".to_string(), serde_json::json!(sid));
                        }
                    }
                    if !obj.contains_key("ceir_order_id") && !ceir_order_id.is_empty() {
                        obj.insert("ceir_order_id".to_string(), serde_json::json!(&ceir_order_id));
                    }
                }
                sqlx::query(
                    "UPDATE orders SET status = 'SUCCESS', ceir_order_id = $1, results = ($2::text)::jsonb, completed_at = NOW() WHERE order_id = $3"
                )
                .bind(&ceir_order_id)
                .bind(serde_json::to_string(&stored).unwrap_or_default())
                .bind(order_id)
                .execute(&state.db)
                .await?;
                let _ = apply_warranty_on_success(&state.db, order_id).await;
                state.broadcast_order_by_id(order_id, false).await;
                tracing::info!("[ProcessOrder] Order {}: CEIR success, ceir_order_id={}", order_id, ceir_order_id);
                spawn_low_ceir_balance_check(state);
            }
            Err(e) => {
                let msg: String = format!("Gagal: {}", e).chars().take(255).collect();
                sqlx::query("UPDATE orders SET status = 'FAILED', status_note = $1, results = ($2::text)::jsonb WHERE order_id = $3")
                    .bind(&msg)
                    .bind(json_err(&e.to_string()))
                    .bind(order_id)
                    .execute(&state.db)
                    .await?;
                state.broadcast_order_by_id(order_id, false).await;
                spawn_api_error_alert(state, order_id, &order.service_name, &e.to_string());
                return Err(e);
            }
        }
        return Ok(());
    }

    // Roamer
    if api_type == "roamer" {
        if imei_list.is_empty() {
            return Err(AppError::BadRequest("Daftar IMEI kosong".into()));
        }

        let claim = sqlx::query(
            "UPDATE orders SET status = 'PROCESSING' WHERE order_id = $1 AND status = 'PENDING' AND (ceir_order_id IS NULL OR ceir_order_id = '')"
        )
        .bind(order_id)
        .execute(&state.db)
        .await?;

        if claim.rows_affected() == 0 {
            tracing::info!("[ProcessOrder] Order {}: already claimed by another task — skip", order_id);
            return Ok(());
        }

        tracing::info!(
            "[ProcessOrder] Order {}: Roamer, service_id={}, {} IMEI(s)",
            order_id,
            api_service_id,
            imei_list.len()
        );

        // Fetch service list to get latest months/cost (per CEIRID API spec §2.6 & §4.7)
        let service_list = match state.ceirid.fetch_service_list().await {
            Ok(list) => list,
            Err(e) => {
                let msg = format!("Gagal cek Layanan Server: {}", e);
                sqlx::query("UPDATE orders SET status = 'FAILED', status_note = $1 WHERE order_id = $2")
                    .bind(&msg[..msg.len().min(255)])
                    .bind(order_id)
                    .execute(&state.db)
                    .await?;
                return Err(e);
            }
        };
        let target_id: i64 = api_service_id.parse().unwrap_or(0);

        let services_arr = service_list
            .get("data")
            .and_then(|d| d.as_array())
            .or_else(|| service_list.as_array());

        let roamer_service = services_arr.and_then(|arr| {
            arr.iter().find(|s| {
                s.get("service_id")
                    .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|st| st.parse().ok())))
                    == Some(target_id)
            })
        });

        let (months, cost) = match roamer_service {
            Some(s) => (
                s.get("months")
                    .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|st| st.parse().ok())))
                    .unwrap_or_else(|| if order.service_name.contains('3') { 3 } else { 1 }) as i32,
                s.get("cost")
                    .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|st| st.parse().ok())))
                    .unwrap_or(0.0),
            ),
            None => {
                sqlx::query("UPDATE orders SET status = 'FAILED', status_note = 'Layanan Server sedang tidak tersedia di provider' WHERE order_id = $1")
                    .bind(order_id)
                    .execute(&state.db)
                    .await?;
                return Err(AppError::Internal("Roamer service not found".into()));
            }
        };

        // Keep local buy_price in sync if provider price changed
        if cost > 0.0 {
            let _ = sqlx::query("UPDATE services SET buy_price = ($1::float8)::numeric, last_synced_at = NOW() WHERE service_id = $2")
                .bind(cost)
                .bind(&order.service_id)
                .execute(&state.db)
                .await;
        }

        match state.ceirid.add_roamer(&imei_list, target_id, months, cost).await {
            Ok(result) => {
                // Verify per-IMEI creation if orders[] array is present
                if let Some(orders_arr) = result.get("orders").and_then(|v| v.as_array()) {
                    let any_ok = orders_arr.iter().any(|item| item.get("ok").and_then(|v| v.as_bool()).unwrap_or(true));
                    if !any_ok {
                        let first_err = orders_arr
                            .first()
                            .and_then(|item| item.get("message").or_else(|| item.get("error")).or_else(|| item.get("status_note")))
                            .and_then(|v| v.as_str())
                            .unwrap_or("Gagal membuat order Layanan Server di provider");
                        let msg = format!("Gagal: {}", first_err);
                        sqlx::query("UPDATE orders SET status = 'FAILED', status_note = $1 WHERE order_id = $2")
                            .bind(&msg[..msg.len().min(255)])
                            .bind(order_id)
                            .execute(&state.db)
                            .await?;
                        return Err(AppError::Internal(first_err.to_string()));
                    }
                }

                let ceir_order_id = result
                    .get("order_id")
                    .or_else(|| result.get("ceir_order_id"))
                    .map(|v| match v {
                        serde_json::Value::String(s) => s.clone(),
                        serde_json::Value::Number(n) => n.to_string(),
                        _ => String::new(),
                    })
                    .unwrap_or_default();

                let status_note = result.get("status_note").and_then(|v| v.as_str()).unwrap_or("-");
                let note = if status_note == "-" || status_note.is_empty() {
                    "Menunggu proses..."
                } else {
                    status_note
                };

                sqlx::query(
                    "UPDATE orders SET ceir_order_id = $1, roamer_months = $2, unit_price = ($3::float8)::numeric, status = 'PENDING', status_note = $4 WHERE order_id = $5"
                )
                .bind(&ceir_order_id)
                .bind(months as i16)
                .bind(cost)
                .bind(note)
                .bind(order_id)
                .execute(&state.db)
                .await?;
                state.broadcast_order_by_id(order_id, false).await;

                tracing::info!("[ProcessOrder] Order {}: Roamer submitted, ceir_order_id={}", order_id, ceir_order_id);
                spawn_low_ceir_balance_check(state);
            }
            Err(e) => {
                let msg: String = format!("Gagal: {}", e).chars().take(255).collect();
                sqlx::query("UPDATE orders SET status = 'FAILED', status_note = $1 WHERE order_id = $2")
                    .bind(&msg)
                    .bind(order_id)
                    .execute(&state.db)
                    .await?;
                state.broadcast_order_by_id(order_id, false).await;
                spawn_api_error_alert(state, order_id, &order.service_name, &e.to_string());
                return Err(e);
            }
        }
        return Ok(());
    }

    tracing::info!("[ProcessOrder] Order {}: CEIR api_type={} not recognized — skip", order_id, api_type);
    Ok(())
}

fn json_err(msg: &str) -> String {
    serde_json::json!({"error": msg}).to_string()
}

/// Hitung & simpan masa garansi dari tanggal selesai order (`completed_at`).
/// Memakai snapshot `orders.warranty_days` jika > 0, fallback ke `services.warranty_days`.
pub async fn apply_warranty_on_success(db: &sqlx::PgPool, order_id: &str) -> Result<(), sqlx::Error> {
    let row: Option<(i32, Option<i32>, Option<chrono::DateTime<chrono::Utc>>)> = sqlx::query_as(
        "SELECT o.warranty_days, s.warranty_days, o.completed_at \
         FROM orders o \
         LEFT JOIN services s ON s.service_id = o.service_id \
         WHERE o.order_id = $1 AND o.status = 'SUCCESS' LIMIT 1",
    )
    .bind(order_id)
    .fetch_optional(db)
    .await?;

    let Some((order_wd, svc_wd, completed_at)) = row else {
        return Ok(());
    };

    let effective_days = if order_wd > 0 {
        order_wd
    } else {
        svc_wd.unwrap_or(0).max(0)
    };

    if effective_days > 0 {
        let base_time = completed_at.unwrap_or_else(chrono::Utc::now);
        let expires_at = base_time + chrono::Duration::days(effective_days as i64);
        sqlx::query(
            "UPDATE orders SET warranty_days = $1, warranty_expires_at = $2 WHERE order_id = $3 AND status = 'SUCCESS'",
        )
        .bind(effective_days)
        .bind(expires_at)
        .bind(order_id)
        .execute(db)
        .await?;
    }

    Ok(())
}

async fn load_low_ceir_balance_threshold(db: &sqlx::PgPool) -> f64 {
    sqlx::query_scalar::<_, String>(
        "SELECT value FROM system_settings WHERE key_name = 'low_ceir_balance_threshold' LIMIT 1",
    )
    .fetch_optional(db)
    .await
    .ok()
    .flatten()
    .and_then(|v| v.trim().parse::<f64>().ok())
    .unwrap_or(crate::services::telegram::DEFAULT_LOW_CEIR_BALANCE_THRESHOLD)
}

fn spawn_low_ceir_balance_check(state: &Arc<AppState>) {
    let st = state.clone();
    tokio::spawn(async move {
        let threshold = load_low_ceir_balance_threshold(&st.db).await;
        if threshold <= 0.0 {
            return;
        }

        if let Ok(b) = st.ceirid.get_balance().await {
            let credit = b
                .get("data")
                .and_then(|d| d.get("credit"))
                .and_then(|v| v.as_f64())
                .or_else(|| b.get("credit").and_then(|v| v.as_f64()));
            if let Some(bal) = credit {
                st.telegram.notify_low_ceir_balance_if_needed(bal, threshold).await;
            }
        }
    });
}

fn spawn_low_ceirgo_balance_check(state: &Arc<AppState>) {
    if !state.ceirgo.is_configured() {
        return;
    }
    let st = state.clone();
    tokio::spawn(async move {
        let threshold = load_low_ceir_balance_threshold(&st.db).await;
        if threshold <= 0.0 {
            return;
        }

        if let Ok(wallet) = st.ceirgo.get_balance().await {
            st.telegram
                .notify_low_ceirgo_balance_if_needed(wallet.balance, threshold)
                .await;
        }
    });
}

fn spawn_api_error_alert(state: &Arc<AppState>, order_id: &str, service_name: &str, error_msg: &str) {
    let st = state.clone();
    let oid = order_id.to_string();
    let sname = service_name.to_string();
    let err = error_msg.to_string();
    tokio::spawn(async move {
        let row: Option<(String, String)> = sqlx::query_as(
            "SELECT u.username, o.payment_method FROM orders o JOIN users u ON u.id = o.user_id WHERE o.order_id = $1 LIMIT 1",
        )
        .bind(&oid)
        .fetch_optional(&st.db)
        .await
        .ok()
        .flatten();
        let (username, payment_method) = row.unwrap_or_else(|| ("Unknown".into(), "QRIS".into()));
        let refunded = payment_method == "BALANCE";
        st.telegram
            .notify_order_api_error(&oid, &username, &sname, &err, refunded)
            .await;
    });
}

#[derive(sqlx::FromRow)]
struct OrderRow {
    order_id: String,
    service_id: String,
    service_name: String,
    imei_list: String,
    status: String,
    ceir_order_id: Option<String>,
}

#[derive(sqlx::FromRow)]
struct ServiceInfo {
    api_provider: String,
    api_service_id: Option<String>,
    api_type: Option<String>,
}
