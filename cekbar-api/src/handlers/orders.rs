use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use axum::{
    extract::{Path, Query, State},
    response::{sse::{Event, KeepAlive}, Sse},
    routing::get,
    Extension, Json, Router,
};
use chrono::{DateTime, Utc};
use futures_util::stream::Stream;
use serde::Deserialize;
use serde_json::json;

use crate::error::{AppError, AppResult};
use crate::middleware::auth::CurrentUser;
use crate::AppState;

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/", get(list).post(create))
        .route("/history", get(history))
        .route("/stream", get(stream_order_updates))
        .route("/{order_id}/refresh-status", get(refresh_status))
}

// ── Create Order ───────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateOrderRequest {
    service_id: String,
    service_name: String,
    imei_list: Vec<String>,
    payment_method: Option<String>,
}

async fn create(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Json(body): Json<CreateOrderRequest>,
) -> AppResult<Json<serde_json::Value>> {
    if body.service_id.is_empty() || body.service_name.is_empty() || body.imei_list.is_empty() {
        return Err(AppError::BadRequest("Data order tidak lengkap".into()));
    }

    if body.imei_list.len() > 10 {
        return Err(AppError::BadRequest("Maksimal 10 IMEI per order".into()));
    }

    let imei_regex = regex_lite::Regex::new(r"^\d{15}$").unwrap();
    let invalid: Vec<&String> = body.imei_list.iter().filter(|i| !imei_regex.is_match(i.trim())).collect();
    if !invalid.is_empty() {
        let preview: Vec<&str> = invalid.iter().take(3).map(|s| s.as_str()).collect();
        return Err(AppError::BadRequest(format!(
            "Format IMEI tidak valid (harus 15 digit angka): {}{}",
            preview.join(", "),
            if invalid.len() > 3 { "..." } else { "" }
        )));
    }

    // Normalize & deduplicate IMEI list (per CEIRID API spec §7)
    let mut unique_imeis: Vec<String> = Vec::new();
    for raw in &body.imei_list {
        let trimmed = raw.trim().to_string();
        if !unique_imeis.contains(&trimmed) {
            unique_imeis.push(trimmed);
        }
    }

    // Fetch service
    let service: Option<ServiceRow> = sqlx::query_as(
        "SELECT service_id, service_name, category, sell_price::text as sell_price, reseller_price::text as reseller_price, buy_price::text as buy_price, warranty_days, max_qty, is_active, api_provider, api_type FROM services WHERE service_id = $1 LIMIT 1"
    )
    .bind(&body.service_id)
    .fetch_optional(&state.db)
    .await?;

    let service = service.ok_or_else(|| AppError::NotFound("Layanan tidak ditemukan".into()))?;

    if !service.is_active {
        return Err(AppError::BadRequest("Layanan sedang tidak tersedia".into()));
    }

    let max_imeis: usize = if service.api_provider == "ceirgo" {
        if service.api_type.as_deref() == Some("ceirgo_imei") {
            1
        } else {
            service.max_qty.trim().parse::<usize>().ok().filter(|&n| n >= 1 && n <= 10).unwrap_or(10)
        }
    } else if service.api_type.as_deref() == Some("roamer") {
        5
    } else {
        10
    };
    if unique_imeis.len() > max_imeis {
        return Err(AppError::BadRequest(format!(
            "Maksimal {} IMEI per order untuk layanan ini",
            max_imeis
        )));
    }

    let sell_price: f64 = service.sell_price.parse().unwrap_or(0.0);
    let reseller_price: Option<f64> = service.reseller_price
        .as_deref()
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|&v| v > 0.0);
    let buy_price: f64 = service.buy_price.parse().unwrap_or(0.0);

    // Cross-check caller role from DB for accurate tier pricing
    let db_role: Option<(String,)> = sqlx::query_as("SELECT role FROM users WHERE id = $1 LIMIT 1")
        .bind(user.id)
        .fetch_optional(&state.db)
        .await?;
    let effective_role = db_role
        .map(|(r,)| r)
        .unwrap_or_else(|| format!("{:?}", user.role).to_lowercase());

    let unit_price = if effective_role == "reseller" {
        reseller_price.unwrap_or(sell_price)
    } else {
        sell_price
    };

    if unit_price <= 0.0 {
        return Err(AppError::BadRequest("Harga layanan belum diatur oleh admin".into()));
    }

    let imei_count = unique_imeis.len() as f64;

    // CEIRID balance check
    if service.api_provider == "ceir" {
        let total_buy = imei_count * buy_price;
        match state.ceirid.get_balance().await {
            Ok(balance) => {
                let credit = crate::services::ceirid_client::extract_credit(&balance).unwrap_or(0.0);
                if credit < total_buy {
                    return Err(AppError::BadRequest(
                        "Layanan sedang tidak tersedia untuk saat ini. Silakan hubungi admin.".into(),
                    ));
                }
            }
            Err(_) => {
                return Err(AppError::BadRequest(
                    "Tidak dapat memverifikasi ketersediaan layanan. Silakan coba beberapa saat lagi.".into(),
                ));
            }
        }
    }

    // CeirGO balance check
    if service.api_provider == "ceirgo" {
        if !state.ceirgo.is_configured() {
            return Err(AppError::BadRequest(
                "Layanan CeirGO sedang tidak tersedia untuk saat ini. Silakan hubungi admin.".into(),
            ));
        }
        let total_buy = imei_count * buy_price;
        match state.ceirgo.get_balance().await {
            Ok(bal) => {
                if bal.balance < total_buy {
                    return Err(AppError::BadRequest(
                        "Layanan sedang tidak tersedia untuk saat ini. Silakan hubungi admin.".into(),
                    ));
                }
            }
            Err(_) => {
                return Err(AppError::BadRequest(
                    "Tidak dapat memverifikasi ketersediaan layanan. Silakan coba beberapa saat lagi.".into(),
                ));
            }
        }
    }

    let order_id = crate::utils::id_generator::generate_order_id();
    let imei_json = serde_json::to_string(&unique_imeis).unwrap_or_default();
    let total_price = imei_count * unit_price;
    let pay_method = body
        .payment_method
        .as_deref()
        .unwrap_or("QRIS")
        .trim()
        .to_uppercase();

    if pay_method != "QRIS" && pay_method != "BALANCE" {
        return Err(AppError::BadRequest("Metode pembayaran tidak valid (gunakan BALANCE atau QRIS)".into()));
    }

    // ── Payment via Wallet Balance (Atomic deduction + instant processing + auto-refund) ──
    if pay_method == "BALANCE" {
        let amount_idr = total_price.round() as i64;
        let svc_cat = crate::services::wallet_service::map_service_category(
            service.category.as_deref(),
            service.api_type.as_deref(),
        );
        let desc: String = format!("{} · IMEI {}", order_id, unique_imeis.join(", "))
            .chars()
            .take(255)
            .collect();
        let title: String = service.service_name.chars().take(150).collect();

        let mut tx = state.db.begin().await?;

        crate::services::wallet_service::debit_for_order_in_tx(
            &mut tx,
            user.id,
            amount_idr,
            &order_id,
            svc_cat,
            &title,
            &desc,
        )
        .await?;

        sqlx::query(
            "INSERT INTO orders (order_id, user_id, service_id, service_name, imei_list, total_price, payment_method, status, is_direct_order, unit_price, warranty_days) VALUES ($1, $2, $3, $4, ($5::text)::jsonb, ($6::float8)::numeric, 'BALANCE', 'PENDING', true, ($7::float8)::numeric, $8)"
        )
        .bind(&order_id)
        .bind(user.id)
        .bind(&service.service_id)
        .bind(&service.service_name)
        .bind(&imei_json)
        .bind(total_price)
        .bind(unit_price)
        .bind(service.warranty_days.max(0))
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;

        let mut refunded = false;
        let mut process_err: Option<String> = None;

        if let Err(e) = crate::services::order_processor::process_order_after_payment(&state, &order_id).await {
            let msg = e.to_string();
            tracing::error!("Balance order {} processing failed: {}", order_id, msg);
            let note: String = format!("Gagal proses otomatis: {}", msg).chars().take(255).collect();
            let _ = sqlx::query("UPDATE orders SET status = 'FAILED', status_note = $1 WHERE order_id = $2")
                .bind(&note)
                .bind(&order_id)
                .execute(&state.db)
                .await;
            process_err = Some(msg);
        }

        let row: Option<(String, Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT status, results::text, ceir_order_id, status_note FROM orders WHERE order_id = $1"
        )
        .bind(&order_id)
        .fetch_optional(&state.db)
        .await?;

        let (status, results, ceir_order_id, status_note) =
            row.unwrap_or(("PENDING".into(), None, None, None));

        if status == "FAILED" {
            let reason = status_note.as_deref().or(process_err.as_deref());
            if let Ok(did_refund) =
                crate::services::wallet_service::refund_order_if_needed(&state, &order_id, reason).await
            {
                refunded = did_refund;
            }
        }

        let (balance_after,): (i64,) = sqlx::query_as("SELECT balance FROM users WHERE id = $1")
            .bind(user.id)
            .fetch_one(&state.db)
            .await
            .unwrap_or((0,));

        let results_val: serde_json::Value = results
            .and_then(|r| serde_json::from_str(&r).ok())
            .unwrap_or(serde_json::Value::Null);

        return Ok(Json(json!({
            "orderId": order_id,
            "status": status,
            "statusNote": status_note,
            "results": results_val,
            "ceirOrderId": ceir_order_id,
            "totalPrice": total_price,
            "serviceName": service.service_name,
            "paymentMethod": "BALANCE",
            "isDirectOrder": true,
            "balance": balance_after,
            "refunded": refunded,
            "error": process_err,
        })));
    }

    // ── Payment via QRIS ───────────────────────────────────────────────
    let payment_id = crate::utils::id_generator::generate_payment_id();
    let expires_at = Utc::now() + chrono::Duration::seconds(600);

    let mut tx = state.db.begin().await?;

    sqlx::query(
        "INSERT INTO orders (order_id, user_id, service_id, service_name, imei_list, total_price, payment_method, status, unit_price, warranty_days) VALUES ($1, $2, $3, $4, ($5::text)::jsonb, ($6::float8)::numeric, 'QRIS', 'PENDING_PAYMENT', ($7::float8)::numeric, $8)"
    )
    .bind(&order_id)
    .bind(user.id)
    .bind(&service.service_id)
    .bind(&service.service_name)
    .bind(&imei_json)
    .bind(total_price)
    .bind(unit_price)
    .bind(service.warranty_days.max(0))
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO payments (payment_id, order_id, amount, fee, total_amount, status, expires_at) VALUES ($1, $2, ($3::float8)::numeric, 0, ($4::float8)::numeric, 'MENUNGGU', $5)"
    )
    .bind(&payment_id)
    .bind(&order_id)
    .bind(total_price)
    .bind(total_price)
    .bind(expires_at)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    // Create QRIS payment
    let callback_url = format!("{}/api/webhooks/gopay", state.config.app_url.trim_end_matches('/'));
    let mut qris_id = String::new();
    let mut trx_id = String::new();
    let mut qr_image = String::new();
    let mut qris_url = String::new();

    match state.gopay.create_qris_payment(total_price, &callback_url, 600).await {
        Ok(result) => {
            qris_id = result.qris_id.clone();
            trx_id = result.trx_id.clone();
            qr_image = result.qr_image.clone().unwrap_or_default();
            qris_url = result.qris_url.clone().unwrap_or_default();

            sqlx::query("UPDATE payments SET qris_id = $1, trx_id = $2, qr_image = $3, qris_url = $4 WHERE payment_id = $5")
                .bind(&qris_id)
                .bind(&trx_id)
                .bind(&qr_image)
                .bind(&qris_url)
                .bind(&payment_id)
                .execute(&state.db)
                .await?;
        }
        Err(e) => {
            tracing::error!("GoPay QRIS creation failed: {e}");
        }
    }

    Ok(Json(json!({
        "orderId": order_id,
        "paymentId": payment_id,
        "totalPrice": total_price,
        "fee": 0,
        "totalAmount": total_price,
        "qrisId": qris_id,
        "trxId": trx_id,
        "qrImage": qr_image,
        "qrisUrl": qris_url,
        "gopayApiUrl": state.config.gopay_api_url,
        "expiresAt": expires_at.to_rfc3339(),
        "serviceName": service.service_name,
    })))
}

// ── List Orders ────────────────────────────────────────────────────────

async fn list(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
) -> AppResult<Json<serde_json::Value>> {
    let rows: Vec<OrderListRow> = sqlx::query_as(
        r#"SELECT o.order_id, o.service_id, o.service_name, o.imei_list::text as imei_list, o.total_price::text as total_price,
                  o.payment_method, o.status, o.ceir_order_id, o.results::text as results, o.is_direct_order, o.created_at, o.completed_at,
                  p.payment_id, p.status AS payment_status, p.payment_type, p.qris_id
           FROM orders o
           LEFT JOIN payments p ON p.order_id = o.order_id
           WHERE o.user_id = $1
           ORDER BY o.created_at DESC
           LIMIT 50"#,
    )
    .bind(user.id)
    .fetch_all(&state.db)
    .await?;

    let orders: Vec<serde_json::Value> = rows.iter().map(|o| {
        let imei_list: serde_json::Value = serde_json::from_str(&o.imei_list).unwrap_or(json!([]));
        let results: serde_json::Value = o.results.as_deref()
            .and_then(|r| serde_json::from_str(r).ok())
            .unwrap_or(serde_json::Value::Null);
        let payment_status = o.payment_status.clone().or_else(|| {
            if o.payment_method == "BALANCE" { Some("LUNAS".to_string()) } else { None }
        });
        let payment_type = o.payment_type.clone().or_else(|| {
            if o.payment_method == "BALANCE" { Some("Saldo".to_string()) } else { None }
        });

        json!({
            "orderId": o.order_id,
            "serviceId": o.service_id,
            "serviceName": o.service_name,
            "imeiList": imei_list,
            "totalPrice": o.total_price.parse::<f64>().unwrap_or(0.0),
            "paymentMethod": o.payment_method,
            "status": o.status,
            "ceirOrderId": o.ceir_order_id,
            "paymentId": o.payment_id,
            "paymentStatus": payment_status,
            "paymentType": payment_type,
            "qrisId": o.qris_id,
            "results": results,
            "isDirectOrder": o.is_direct_order,
            "createdAt": o.created_at.to_rfc3339(),
            "completedAt": o.completed_at.map(|d| d.to_rfc3339()),
        })
    }).collect();

    Ok(Json(json!({ "orders": orders })))
}

// ── Order History ──────────────────────────────────────────────────────

#[derive(Deserialize)]
struct HistoryQuery {
    category: Option<String>,
    search: Option<String>,
    status: Option<String>,
    page: Option<u32>,
    limit: Option<u32>,
}

async fn history(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<HistoryQuery>,
) -> AppResult<Json<serde_json::Value>> {
    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(20).min(50);
    let offset = (page - 1) * limit;

    let name_cond = match q.category.as_deref() {
        Some("CEIR") => "(s.category = 'cek-imei' OR (s.category IS NULL AND (LOWER(o.service_name) LIKE '%check%' OR LOWER(o.service_name) LIKE '%cek%' OR LOWER(o.service_name) LIKE '%history%' OR LOWER(o.service_name) LIKE '%ceir%' OR LOWER(o.service_name) LIKE '%validity%' OR LOWER(o.service_name) LIKE '%bea cukai%' OR LOWER(o.service_name) LIKE '%imei status%')))",
        Some("UNLOCK_IMEI") => "(s.category = 'unblock-imei' OR (s.category IS NULL AND (LOWER(o.service_name) LIKE '%roamer%' OR LOWER(o.service_name) LIKE '%server%' OR LOWER(o.service_name) LIKE '%unlock%' OR LOWER(o.service_name) LIKE '%unblock%' OR LOWER(o.service_name) LIKE '%bulan%' OR LOWER(o.service_name) LIKE '%tahun%')))",
        Some("GSM") => "(s.category = 'gsm-service' OR (s.category IS NULL AND (LOWER(o.service_name) LIKE '%carrier%' OR LOWER(o.service_name) LIKE '%simlock%' OR LOWER(o.service_name) LIKE '%apple%' OR LOWER(o.service_name) LIKE '%icloud%' OR LOWER(o.service_name) LIKE '%gsm%')))",
        _ => "1=1",
    };

    let mut where_clause = format!("o.user_id = {} AND {}", user.id, name_cond);
    let mut bind_values: Vec<String> = Vec::new();
    let mut param_idx = 1usize;

    if let Some(ref search) = q.search {
        if !search.is_empty() {
            let p1 = param_idx;
            let p2 = param_idx + 1;
            param_idx += 2;
            where_clause.push_str(&format!(" AND (o.order_id ILIKE ${p1} OR o.service_name ILIKE ${p2})"));
            bind_values.push(format!("%{search}%"));
            bind_values.push(format!("%{search}%"));
        }
    }
    if let Some(ref status) = q.status {
        if !status.is_empty() {
            where_clause.push_str(&format!(" AND o.status = ${}", param_idx));
            bind_values.push(status.clone());
        }
    }

    // Count
    let count_sql = format!(
        "SELECT COUNT(*) as cnt FROM orders o LEFT JOIN services s ON s.service_id = o.service_id WHERE {}",
        where_clause
    );
    let mut count_query = sqlx::query_scalar::<_, i64>(&count_sql);
    for v in &bind_values {
        count_query = count_query.bind(v);
    }
    let total = count_query.fetch_one(&state.db).await.unwrap_or(0);

    // Fetch rows
    let data_sql = format!(
        r#"SELECT o.order_id, o.service_id, o.service_name, o.imei_list::text as imei_list, o.total_price::text as total_price,
                  o.payment_method, o.status, o.dhru_order_id, o.ceir_order_id, o.roamer_months, o.status_note,
                  o.unit_price::text as unit_price, o.admin_note, o.is_manual_order, o.is_direct_order,
                  o.created_at, o.updated_at, o.completed_at, o.results::text as results,
                  p.payment_id, p.payment_type, p.status AS payment_status, p.confirmed_at
           FROM orders o
           LEFT JOIN services s ON s.service_id = o.service_id
           LEFT JOIN payments p ON p.order_id = o.order_id
           WHERE {}
           ORDER BY o.created_at DESC
           LIMIT {} OFFSET {}"#,
        where_clause, limit, offset
    );

    let mut data_query = sqlx::query_as::<_, HistoryRow>(&data_sql);
    for v in &bind_values {
        data_query = data_query.bind(v);
    }
    let rows: Vec<HistoryRow> = data_query.fetch_all(&state.db).await?;

    let orders: Vec<serde_json::Value> = rows.iter().map(|r| {
        let imei_list: serde_json::Value = serde_json::from_str(&r.imei_list).unwrap_or(json!([]));
        let results: serde_json::Value = r.results.as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(serde_json::Value::Null);
        let payment_type = r.payment_type.clone().or_else(|| {
            if r.payment_method == "BALANCE" { Some("Saldo".to_string()) } else { None }
        });
        let payment_status = r.payment_status.clone().or_else(|| {
            if r.payment_method == "BALANCE" { Some("LUNAS".to_string()) } else { None }
        });

        json!({
            "orderId": r.order_id,
            "serviceId": r.service_id,
            "serviceName": r.service_name,
            "imeiList": imei_list,
            "totalPrice": r.total_price.parse::<f64>().unwrap_or(0.0),
            "paymentMethod": r.payment_method,
            "status": r.status,
            "dhruOrderId": r.dhru_order_id,
            "ceirOrderId": r.ceir_order_id,
            "roamerMonths": r.roamer_months,
            "statusNote": r.status_note,
            "unitPrice": r.unit_price.as_deref().and_then(|u| u.parse::<f64>().ok()),
            "paymentId": r.payment_id,
            "paymentType": payment_type,
            "paymentStatus": payment_status,
            "confirmedAt": r.confirmed_at.map(|d| d.to_rfc3339()),
            "completedAt": r.completed_at.map(|d| d.to_rfc3339()),
            "createdAt": r.created_at.to_rfc3339(),
            "updatedAt": r.updated_at.to_rfc3339(),
            "results": results,
            "isDirectOrder": r.is_direct_order,
            "adminNote": r.admin_note,
            "isManualOrder": r.is_manual_order,
        })
    }).collect();

    let total_pages = ((total as f64) / (limit as f64)).ceil() as i64;

    Ok(Json(json!({
        "orders": orders,
        "pagination": {
            "total": total,
            "page": page,
            "limit": limit,
            "totalPages": total_pages
        }
    })))
}

// ── SSE Stream for Realtime Order Updates ──────────────────────────────

async fn stream_order_updates(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let mut rx = state.order_events.subscribe();
    let user_id = user.id;
    let is_admin = user.role == crate::models::user::UserRole::Admin
        || user.role == crate::models::user::UserRole::Superadmin;

    let stream = async_stream::stream! {
        yield Ok(Event::default().event("connected").data("{}"));

        loop {
            match rx.recv().await {
                Ok(ev) => {
                    if ev.user_id == user_id || is_admin {
                        if let Ok(payload) = serde_json::to_string(&ev) {
                            yield Ok(Event::default().event("order_update").data(payload));
                        }
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    yield Ok(Event::default().event("resync").data("{}"));
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    };

    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(20))
            .text("ping"),
    )
}

// ── Refresh Status ─────────────────────────────────────────────────────

async fn refresh_status(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path(order_id): Path<String>,
) -> AppResult<Json<serde_json::Value>> {
    let row: Option<RefreshRow> = sqlx::query_as(
        r#"SELECT o.order_id, o.service_id, o.user_id, o.status, o.ceir_order_id, o.roamer_months, o.status_note, o.admin_note, o.results::text as results,
                  s.api_provider, s.api_type
           FROM orders o
           LEFT JOIN services s ON s.service_id = o.service_id
           WHERE o.order_id = $1 AND o.user_id = $2
           LIMIT 1"#,
    )
    .bind(&order_id)
    .bind(user.id)
    .fetch_optional(&state.db)
    .await?;

    let order = row.ok_or_else(|| AppError::NotFound("Order tidak ditemukan".into()))?;
    let api_provider = order.api_provider.clone().unwrap_or_default();
    let api_type = order.api_type.unwrap_or_default();

    // Final status
    if order.status == "SUCCESS" || order.status == "FAILED" {
        let results: serde_json::Value = order.results.as_deref()
            .and_then(|r| serde_json::from_str(r).ok())
            .unwrap_or(serde_json::Value::Null);
        return Ok(Json(json!({
            "orderId": order.order_id,
            "status": order.status,
            "statusNote": order.status_note,
            "adminNote": order.admin_note,
            "results": results,
            "final": true
        })));
    }

    // CeirGO status poll
    if api_provider == "ceirgo" || order.ceir_order_id.as_deref().map(|s| s.starts_with("CEIRGO-")).unwrap_or(false) {
        if let Some(ref stored_id) = order.ceir_order_id {
            let remote_id = stored_id.strip_prefix("CEIRGO-").unwrap_or(stored_id);
            if !remote_id.is_empty() && state.ceirgo.is_configured() {
                let remote = state.ceirgo.get_order(remote_id).await?;
                let remote_status = remote
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("processing");
                let new_status = crate::services::ceirgo_client::map_ceirgo_status_to_local(remote_status);
                let note_opt = remote
                    .get("error_message")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| remote.get("note").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()));
                let status_note = note_opt.unwrap_or(match new_status {
                    "SUCCESS" => "Pesanan selesai diproses",
                    "FAILED" => "Pesanan gagal diproses",
                    _ => "Sedang diproses di server...",
                });

                let envelope = json!({
                    "provider": "ceirgo",
                    "service_code": order.service_id.strip_prefix("ceirgo-").unwrap_or(&order.service_id),
                    "ceirgo_order_id": remote.get("id"),
                    "reference_id": remote.get("reference_id"),
                    "status": remote_status,
                    "result": remote.get("result_payload").cloned().unwrap_or(serde_json::Value::Null),
                    "error_message": remote.get("error_message"),
                });

                if new_status != order.status || remote.get("result_payload").map(|v| !v.is_null()).unwrap_or(false) {
                    let completed = if new_status == "SUCCESS" { "NOW()" } else { "NULL" };
                    sqlx::query(&format!(
                        "UPDATE orders SET status = $1, status_note = $2, results = ($3::text)::jsonb, completed_at = COALESCE(completed_at, {}) WHERE order_id = $4",
                        completed
                    ))
                    .bind(new_status)
                    .bind(status_note)
                    .bind(serde_json::to_string(&envelope).unwrap_or_default())
                    .bind(&order_id)
                    .execute(&state.db)
                    .await?;

                    if new_status == "SUCCESS" {
                        let _ = crate::services::order_processor::apply_warranty_on_success(&state.db, &order_id).await;
                    }
                    let refunded = if new_status == "FAILED" {
                        crate::services::wallet_service::refund_order_if_needed(&state, &order_id, Some(status_note))
                            .await
                            .unwrap_or(false)
                    } else {
                        false
                    };
                    state.broadcast_order_by_id(&order_id, refunded).await;
                }

                return Ok(Json(json!({
                    "orderId": order.order_id,
                    "status": new_status,
                    "statusNote": status_note,
                    "results": envelope,
                    "final": new_status == "SUCCESS" || new_status == "FAILED"
                })));
            }
        }
    }

    // Roamer status poll
    if api_type == "roamer" {
        if let Some(ref ceir_id) = order.ceir_order_id {
            let ceir_status = state.ceirid.get_roamer_status(ceir_id).await?;
            let order_status = ceir_status.get("order_status").and_then(|v| v.as_str()).unwrap_or("processing");
            let new_status = map_ceirid_status(order_status);
            let status_note_raw = ceir_status.get("status_note").and_then(|v| v.as_str()).unwrap_or("-");
            let status_note = if status_note_raw == "-" || status_note_raw.is_empty() { "Menunggu proses..." } else { status_note_raw };
            let admin_note = ceir_status.get("admin_note").and_then(|v| v.as_str()).filter(|s| !s.is_empty());

            if new_status != order.status || Some(status_note.to_string()) != order.status_note || admin_note.is_some() {
                let completed = if new_status == "SUCCESS" { "NOW()" } else { "NULL" };
                sqlx::query(&format!(
                    "UPDATE orders SET status = $1, status_note = $2, admin_note = COALESCE($3, admin_note), completed_at = {} WHERE order_id = $4",
                    completed
                ))
                .bind(&new_status)
                .bind(status_note)
                .bind(admin_note)
                .bind(&order_id)
                .execute(&state.db)
                .await?;

                if new_status == "SUCCESS" {
                    let _ = crate::services::order_processor::apply_warranty_on_success(&state.db, &order_id).await;
                }

                let refunded = if new_status == "FAILED" {
                    crate::services::wallet_service::refund_order_if_needed(
                        &state,
                        &order_id,
                        Some(status_note),
                    )
                    .await
                    .unwrap_or(false)
                } else {
                    false
                };
                state.broadcast_order_by_id(&order_id, refunded).await;
            }

            return Ok(Json(json!({
                "orderId": order.order_id,
                "status": new_status,
                "statusNote": status_note,
                "adminNote": admin_note.or(order.admin_note.as_deref()),
                "ceirStatus": order_status,
                "final": new_status == "SUCCESS" || new_status == "FAILED"
            })));
        }
    }

    // CEIR check status poll
    if api_type == "ceir" {
        if let Some(ref ceir_id) = order.ceir_order_id {
            let mut ceir_status = state.ceirid.get_order_status(ceir_id).await?;
            let result = ceir_status.get("result").cloned();

            if let Some(obj) = ceir_status.as_object_mut() {
                if !obj.contains_key("service_id") {
                    if let Ok(sid) = order.service_id.parse::<i64>() {
                        obj.insert("service_id".to_string(), json!(sid));
                    }
                }
                if !obj.contains_key("ceir_order_id") {
                    obj.insert("ceir_order_id".to_string(), json!(ceir_id));
                }
            }

            if result.is_some() && order.results.is_none() {
                sqlx::query(
                    "UPDATE orders SET results = ($1::text)::jsonb, status = 'SUCCESS', completed_at = NOW() WHERE order_id = $2"
                )
                .bind(serde_json::to_string(&ceir_status).unwrap_or_default())
                .bind(&order_id)
                .execute(&state.db)
                .await?;
                let _ = crate::services::order_processor::apply_warranty_on_success(&state.db, &order_id).await;
                state.broadcast_order_by_id(&order_id, false).await;
            }

            return Ok(Json(json!({
                "orderId": order.order_id,
                "status": "SUCCESS",
                "ceirOrderStatus": ceir_status.get("status"),
                "result": result,
                "results": ceir_status,
                "final": true
            })));
        }
    }

    Ok(Json(json!({
        "orderId": order.order_id,
        "status": order.status,
        "statusNote": order.status_note,
        "message": "Tidak bisa poll status dari CEIR (ceir_order_id tidak ada)"
    })))
}

// ── Helper types ───────────────────────────────────────────────────────

#[derive(sqlx::FromRow)]
struct ServiceRow {
    service_id: String,
    service_name: String,
    category: Option<String>,
    sell_price: String,
    reseller_price: Option<String>,
    buy_price: String,
    warranty_days: i32,
    max_qty: String,
    is_active: bool,
    api_provider: String,
    api_type: Option<String>,
}

#[derive(sqlx::FromRow)]
struct OrderListRow {
    order_id: String,
    service_id: String,
    service_name: String,
    imei_list: String,
    total_price: String,
    payment_method: String,
    status: String,
    ceir_order_id: Option<String>,
    results: Option<String>,
    is_direct_order: bool,
    created_at: DateTime<Utc>,
    completed_at: Option<DateTime<Utc>>,
    payment_id: Option<String>,
    payment_status: Option<String>,
    payment_type: Option<String>,
    qris_id: Option<String>,
}

#[derive(sqlx::FromRow)]
struct HistoryRow {
    order_id: String,
    service_id: String,
    service_name: String,
    imei_list: String,
    total_price: String,
    payment_method: String,
    status: String,
    dhru_order_id: Option<String>,
    ceir_order_id: Option<String>,
    roamer_months: Option<i16>,
    status_note: Option<String>,
    unit_price: Option<String>,
    admin_note: Option<String>,
    is_manual_order: bool,
    is_direct_order: bool,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    completed_at: Option<DateTime<Utc>>,
    results: Option<String>,
    payment_id: Option<String>,
    payment_type: Option<String>,
    payment_status: Option<String>,
    confirmed_at: Option<DateTime<Utc>>,
}

#[derive(sqlx::FromRow)]
struct RefreshRow {
    order_id: String,
    service_id: String,
    user_id: i32,
    status: String,
    ceir_order_id: Option<String>,
    roamer_months: Option<i16>,
    status_note: Option<String>,
    admin_note: Option<String>,
    results: Option<String>,
    api_provider: Option<String>,
    api_type: Option<String>,
}

fn map_ceirid_status(status: &str) -> String {
    match status {
        "pending" => "PENDING".into(),
        "processing" => "PROCESSING".into(),
        "success" => "SUCCESS".into(),
        "failed" => "FAILED".into(),
        _ => "PROCESSING".into(),
    }
}
