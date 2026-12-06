use std::convert::Infallible;
use std::sync::Arc;
use axum::{
    extract::{Path, Query, State},
    response::{sse::Event, Sse},
    routing::{get, post},
    Extension, Json, Router,
};
use chrono::{DateTime, Utc};
use futures_util::stream::Stream;
use serde::Deserialize;
use serde_json::json;

use crate::error::{AppError, AppResult};
use crate::middleware::auth::CurrentUser;
use crate::models::user::UserRole;
use crate::services::wallet_service::{
    self, MAX_TOPUP_AMOUNT, MIN_TOPUP_AMOUNT, TOPUP_AMOUNT_STEP, TOPUP_FEE,
};
use crate::utils::id_generator::{generate_invoice_number, generate_topup_id};
use crate::AppState;

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/summary", get(get_summary))
        .route("/topups", get(list_topups).post(create_topup))
        .route("/topups/{topup_id}", get(get_topup))
        .route("/topups/{topup_id}/sse", get(sse_topup))
        .route("/topups/{topup_id}/sync", post(sync_topup))
        .route("/transactions", get(list_transactions))
}

async fn can_access_topup(db: &sqlx::PgPool, user: &CurrentUser, owner_id: i32) -> bool {
    if user.id == owner_id {
        return true;
    }
    if user.role != UserRole::Superadmin {
        return false;
    }
    let db_role: Option<(String,)> = sqlx::query_as("SELECT role FROM users WHERE id = $1 LIMIT 1")
        .bind(user.id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    db_role.map(|(r,)| r == "superadmin").unwrap_or(false)
}

// ── GET /api/wallet/summary ────────────────────────────────────────────

async fn get_summary(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
) -> AppResult<Json<serde_json::Value>> {
    let row: Option<(i64,)> = sqlx::query_as("SELECT balance FROM users WHERE id = $1 LIMIT 1")
        .bind(user.id)
        .fetch_optional(&state.db)
        .await?;

    let (balance,) = row.ok_or_else(|| AppError::NotFound("User tidak ditemukan".into()))?;

    Ok(Json(json!({
        "balance": balance,
        "minTopup": MIN_TOPUP_AMOUNT,
        "maxTopup": MAX_TOPUP_AMOUNT,
        "topupStep": TOPUP_AMOUNT_STEP,
        "topupFee": TOPUP_FEE,
    })))
}

// ── POST /api/wallet/topups ────────────────────────────────────────────

#[derive(Deserialize)]
struct CreateTopupRequest {
    amount: i64,
}

async fn create_topup(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Json(body): Json<CreateTopupRequest>,
) -> AppResult<Json<serde_json::Value>> {
    if !state.topup_limiter.check(&user.id.to_string()) {
        return Err(AppError::RateLimited);
    }

    if body.amount < MIN_TOPUP_AMOUNT {
        return Err(AppError::BadRequest(format!(
            "Minimal top up saldo adalah Rp {}",
            MIN_TOPUP_AMOUNT
        )));
    }
    if body.amount > MAX_TOPUP_AMOUNT {
        return Err(AppError::BadRequest(format!(
            "Maksimal top up saldo adalah Rp {}",
            MAX_TOPUP_AMOUNT
        )));
    }
    if body.amount % TOPUP_AMOUNT_STEP != 0 {
        return Err(AppError::BadRequest(format!(
            "Nominal top up harus kelipatan Rp {}",
            TOPUP_AMOUNT_STEP
        )));
    }

    // Expire any stale pending topups for this user (with 2-min grace so server QRIS poller checks GoPay first)
    let _ = sqlx::query(
        "UPDATE topups SET status = 'KADALUARSA' WHERE user_id = $1 AND status = 'MENUNGGU' AND expires_at IS NOT NULL AND expires_at < NOW() - INTERVAL '2 minutes'",
    )
    .bind(user.id)
    .execute(&state.db)
    .await;

    // Limit concurrent active pending topups per user to prevent QRIS spam
    let (active_pending,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM topups WHERE user_id = $1 AND status = 'MENUNGGU'",
    )
    .bind(user.id)
    .fetch_one(&state.db)
    .await?;

    if active_pending >= 2 {
        return Err(AppError::BadRequest(
            "Anda masih memiliki 2 transaksi top up yang menunggu pembayaran. Selesaikan atau tunggu kadaluarsa terlebih dahulu.".into(),
        ));
    }

    let fee = TOPUP_FEE;
    let total_amount = body.amount + fee;
    let topup_id = generate_topup_id();
    let invoice_number = generate_invoice_number();
    let expires_at = Utc::now() + chrono::Duration::seconds(600);
    let callback_url = format!("{}/api/webhooks/gopay", state.config.app_url.trim_end_matches('/'));

    let qris = state
        .gopay
        .create_qris_payment(total_amount as f64, &callback_url, 600)
        .await?;

    let qr_image = qris.qr_image.clone().unwrap_or_default();
    let qris_url = qris.qris_url.clone().unwrap_or_default();

    sqlx::query(
        r#"INSERT INTO topups
           (topup_id, invoice_number, user_id, method, amount, fee, total_amount, qris_id, trx_id, qr_image, qris_url, status, expires_at)
           VALUES ($1, $2, $3, 'QRIS', $4, $5, $6, $7, $8, $9, $10, 'MENUNGGU', $11)"#,
    )
    .bind(&topup_id)
    .bind(&invoice_number)
    .bind(user.id)
    .bind(body.amount)
    .bind(fee)
    .bind(total_amount)
    .bind(&qris.qris_id)
    .bind(&qris.trx_id)
    .bind(&qr_image)
    .bind(&qris_url)
    .bind(expires_at)
    .execute(&state.db)
    .await?;

    Ok(Json(json!({
        "topupId": topup_id,
        "invoiceNumber": invoice_number,
        "method": "QRIS",
        "amount": body.amount,
        "fee": fee,
        "totalAmount": total_amount,
        "status": "MENUNGGU",
        "qrisId": qris.qris_id,
        "trxId": qris.trx_id,
        "qrImage": qr_image,
        "qrisUrl": qris_url,
        "expiresAt": expires_at.to_rfc3339(),
    })))
}

// ── GET /api/wallet/topups ─────────────────────────────────────────────

#[derive(Deserialize)]
struct TopupListQuery {
    page: Option<u32>,
    limit: Option<u32>,
    status: Option<String>,
    search: Option<String>,
}

async fn list_topups(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<TopupListQuery>,
) -> AppResult<Json<serde_json::Value>> {
    // Auto-expire stale topups for this user (2-min grace window for server QRIS poller)
    let _ = sqlx::query(
        "UPDATE topups SET status = 'KADALUARSA' WHERE user_id = $1 AND status = 'MENUNGGU' AND expires_at IS NOT NULL AND expires_at < NOW() - INTERVAL '2 minutes'",
    )
    .bind(user.id)
    .execute(&state.db)
    .await;

    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(15).min(50);
    let offset = (page - 1) * limit;

    let mut conditions = vec!["user_id = $1".to_string()];
    let mut extra_binds: Vec<String> = Vec::new();
    let mut param_idx = 2usize;

    if let Some(ref status) = q.status {
        if !status.is_empty() && status != "ALL" {
            conditions.push(format!("status = ${}", param_idx));
            param_idx += 1;
            extra_binds.push(status.clone());
        }
    }
    if let Some(ref search) = q.search {
        let s = search.trim();
        if !s.is_empty() {
            let p1 = param_idx;
            let p2 = param_idx + 1;
            let p3 = param_idx + 2;
            param_idx += 3;
            conditions.push(format!("(topup_id ILIKE ${p1} OR invoice_number ILIKE ${p2} OR trx_id ILIKE ${p3})"));
            let pat = format!("%{}%", s);
            extra_binds.push(pat.clone());
            extra_binds.push(pat.clone());
            extra_binds.push(pat);
        }
    }

    let where_clause = conditions.join(" AND ");

    let count_sql = format!("SELECT COUNT(*) FROM topups WHERE {}", where_clause);
    let mut count_q = sqlx::query_as::<_, (i64,)>(&count_sql).bind(user.id);
    for b in &extra_binds {
        count_q = count_q.bind(b);
    }
    let (total,) = count_q.fetch_one(&state.db).await?;

    let limit_param = param_idx;
    let offset_param = param_idx + 1;
    let data_sql = format!(
        r#"SELECT topup_id, invoice_number, user_id, method, amount, fee, total_amount,
                  qris_id, trx_id, qr_image, qris_url, gopay_transaction_id, payer_issuer,
                  status, note, confirmed_at, expires_at, created_at
           FROM topups
           WHERE {}
           ORDER BY created_at DESC
           LIMIT ${} OFFSET ${}"#,
        where_clause, limit_param, offset_param
    );
    let mut data_q = sqlx::query_as::<_, TopupRow>(&data_sql).bind(user.id);
    for b in &extra_binds {
        data_q = data_q.bind(b);
    }
    data_q = data_q.bind(limit as i64).bind(offset as i64);
    let rows = data_q.fetch_all(&state.db).await?;

    let (balance,): (i64,) = sqlx::query_as("SELECT balance FROM users WHERE id = $1")
        .bind(user.id)
        .fetch_one(&state.db)
        .await
        .unwrap_or((0,));

    let items: Vec<serde_json::Value> = rows.iter().map(serialize_topup).collect();
    let total_pages = ((total as f64) / (limit as f64)).ceil() as u32;

    Ok(Json(json!({
        "balance": balance,
        "topups": items,
        "pagination": {
            "total": total,
            "page": page,
            "limit": limit,
            "totalPages": total_pages,
        }
    })))
}

// ── GET /api/wallet/topups/{topup_id} ──────────────────────────────────

async fn get_topup(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path(topup_id): Path<String>,
) -> AppResult<Json<serde_json::Value>> {
    let row: Option<TopupDetailRow> = sqlx::query_as(
        r#"SELECT t.topup_id, t.invoice_number, t.user_id, t.method, t.amount, t.fee, t.total_amount,
                  t.qris_id, t.trx_id, t.qr_image, t.qris_url, t.gopay_transaction_id, t.payer_issuer,
                  t.status, t.note, t.confirmed_at, t.expires_at, t.created_at,
                  u.username AS owner_username, u.email AS owner_email
           FROM topups t
           JOIN users u ON u.id = t.user_id
           WHERE t.topup_id = $1 LIMIT 1"#,
    )
    .bind(&topup_id)
    .fetch_optional(&state.db)
    .await?;

    let mut t = row.ok_or_else(|| AppError::NotFound("Transaksi top up tidak ditemukan".into()))?;

    if !can_access_topup(&state.db, &user, t.user_id).await {
        return Err(AppError::Forbidden);
    }

    if t.status == "MENUNGGU" {
        if let Some(expires) = t.expires_at {
            if Utc::now() > expires {
                // Verify with GoPay before ever marking KADALUARSA
                let mut paid_now = false;
                if let Some(ref qid) = t.qris_id {
                    if !qid.is_empty() {
                        if let Ok(qr_result) = state.gopay.check_qr_status(qid).await {
                            let qr_status = qr_result.get("status").and_then(|v| v.as_str()).unwrap_or("");
                            let paid = qr_result.get("paid").and_then(|v| v.as_bool()).unwrap_or(false);
                            if paid && qr_status == "PAID" {
                                let (txn_id, issuer) = crate::services::gopay_client::extract_qr_status_meta(&qr_result);
                                let _ = wallet_service::confirm_topup_payment(
                                    &state,
                                    &topup_id,
                                    Utc::now(),
                                    txn_id.as_deref(),
                                    issuer.as_deref(),
                                )
                                .await;
                                t.status = "LUNAS".into();
                                t.confirmed_at = Some(Utc::now());
                                paid_now = true;
                            }
                        }
                    }
                }
                if !paid_now {
                    sqlx::query("UPDATE topups SET status = 'KADALUARSA' WHERE topup_id = $1 AND status = 'MENUNGGU'")
                        .bind(&topup_id)
                        .execute(&state.db)
                        .await?;
                    t.status = "KADALUARSA".into();
                }
            }
        }
    }

    let is_owner = user.id == t.user_id;
    Ok(Json(json!({
        "topupId": t.topup_id,
        "invoiceNumber": t.invoice_number,
        "method": t.method,
        "amount": t.amount,
        "fee": t.fee,
        "totalAmount": t.total_amount,
        "status": t.status,
        "note": t.note,
        "qrisId": t.qris_id.as_deref().unwrap_or(""),
        "trxId": t.trx_id.as_deref().unwrap_or(""),
        "qrImage": t.qr_image.as_deref().unwrap_or(""),
        "qrisUrl": t.qris_url.as_deref().unwrap_or(""),
        "gopayTransactionId": t.gopay_transaction_id.as_deref().unwrap_or(""),
        "payerIssuer": t.payer_issuer.as_deref().unwrap_or(""),
        "confirmedAt": t.confirmed_at.map(|dt| dt.to_rfc3339()),
        "expiresAt": t.expires_at.map(|dt| dt.to_rfc3339()),
        "createdAt": t.created_at.to_rfc3339(),
        "ownerUsername": t.owner_username,
        "ownerEmail": t.owner_email,
        "isOwner": is_owner,
    })))
}

// ── GET /api/wallet/topups/{topup_id}/sse ──────────────────────────────

async fn sse_topup(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path(topup_id): Path<String>,
) -> AppResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    let row: Option<(Option<String>, String, i32)> = sqlx::query_as(
        "SELECT qris_id, status, user_id FROM topups WHERE topup_id = $1 LIMIT 1",
    )
    .bind(&topup_id)
    .fetch_optional(&state.db)
    .await?;

    let (qris_id, status, owner_id) = row.ok_or_else(|| AppError::NotFound("Not found".into()))?;

    if !can_access_topup(&state.db, &user, owner_id).await {
        return Err(AppError::Forbidden);
    }

    let qris_id = match qris_id {
        Some(id) if status == "MENUNGGU" && !id.is_empty() => id,
        _ => return Err(AppError::BadRequest("No active QRIS".into())),
    };

    let upstream_url = format!("{}/api/qr-events/{}", state.config.gopay_api_url, qris_id);

    let stream = async_stream::stream! {
        match reqwest::Client::new()
            .get(&upstream_url)
            .header("Accept", "text/event-stream")
            .send()
            .await
        {
            Ok(resp) => {
                use futures_util::StreamExt;
                let mut byte_stream = resp.bytes_stream();
                while let Some(chunk) = byte_stream.next().await {
                    match chunk {
                        Ok(bytes) => {
                            let text = String::from_utf8_lossy(&bytes);
                            yield Ok::<_, Infallible>(Event::default().data(text.to_string()));
                            if text.contains("\"PAID\"") && text.contains("\"paid\":true") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
            Err(e) => {
                tracing::error!("Topup SSE proxy error: {e}");
                yield Ok::<_, Infallible>(Event::default().data(
                    json!({"status": "ERROR", "paid": false}).to_string()
                ));
            }
        }
    };

    Ok(Sse::new(stream))
}

// ── POST /api/wallet/topups/{topup_id}/sync ────────────────────────────

async fn sync_topup(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Path(topup_id): Path<String>,
) -> AppResult<Json<serde_json::Value>> {
    let row: Option<(String, Option<String>, String, i32)> = sqlx::query_as(
        "SELECT topup_id, qris_id, status, user_id FROM topups WHERE topup_id = $1 LIMIT 1",
    )
    .bind(&topup_id)
    .fetch_optional(&state.db)
    .await?;

    let (_, qris_id, status, owner_id) =
        row.ok_or_else(|| AppError::NotFound("Transaksi top up tidak ditemukan".into()))?;

    if !can_access_topup(&state.db, &user, owner_id).await {
        return Err(AppError::Forbidden);
    }

    if status != "MENUNGGU" {
        let (balance,): (i64,) = sqlx::query_as("SELECT balance FROM users WHERE id = $1")
            .bind(owner_id)
            .fetch_one(&state.db)
            .await
            .unwrap_or((0,));
        return Ok(Json(json!({
            "status": status,
            "synced": false,
            "balance": balance,
            "message": "Status sudah final",
        })));
    }

    let qris_id = match qris_id {
        Some(id) if !id.is_empty() => id,
        _ => {
            return Ok(Json(json!({
                "status": status,
                "synced": false,
                "message": "Data QRIS belum tersedia",
            })));
        }
    };

    let (gopay_txn_id, payer_issuer) = match state.gopay.check_qr_status(&qris_id).await {
        Ok(qr_result) => {
            let qr_status = qr_result.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let paid = qr_result.get("paid").and_then(|v| v.as_bool()).unwrap_or(false);

            if qr_status == "EXPIRED" {
                sqlx::query("UPDATE topups SET status = 'KADALUARSA' WHERE topup_id = $1 AND status = 'MENUNGGU'")
                    .bind(&topup_id)
                    .execute(&state.db)
                    .await?;
                return Ok(Json(json!({
                    "status": "KADALUARSA",
                    "synced": true,
                    "message": "QRIS sudah kadaluarsa",
                })));
            }

            if !paid || qr_status != "PAID" {
                return Ok(Json(json!({
                    "status": status,
                    "synced": false,
                    "message": "Masih menunggu pembayaran",
                })));
            }
            crate::services::gopay_client::extract_qr_status_meta(&qr_result)
        }
        Err(e) => {
            tracing::error!("Topup QR status check failed: {e}");
            return Ok(Json(json!({
                "status": status,
                "synced": false,
                "message": "Gagal cek status QRIS",
            })));
        }
    };

    let newly_credited = wallet_service::confirm_topup_payment(
        &state,
        &topup_id,
        Utc::now(),
        gopay_txn_id.as_deref(),
        payer_issuer.as_deref(),
    )
    .await?;

    let (balance,): (i64,) = sqlx::query_as("SELECT balance FROM users WHERE id = $1")
        .bind(owner_id)
        .fetch_one(&state.db)
        .await
        .unwrap_or((0,));

    Ok(Json(json!({
        "status": "LUNAS",
        "synced": newly_credited,
        "balance": balance,
        "message": "Pembayaran berhasil terverifikasi dan saldo sudah ditambahkan",
    })))
}

// ── GET /api/wallet/transactions ───────────────────────────────────────

#[derive(Deserialize)]
struct TxListQuery {
    page: Option<u32>,
    limit: Option<u32>,
    search: Option<String>,
    #[serde(rename = "type")]
    tx_type: Option<String>,
    direction: Option<String>,
    category: Option<String>,
}

async fn list_transactions(
    State(state): State<Arc<AppState>>,
    Extension(user): Extension<CurrentUser>,
    Query(q): Query<TxListQuery>,
) -> AppResult<Json<serde_json::Value>> {
    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(20).min(50);
    let offset = (page - 1) * limit;

    let mut conditions = vec!["user_id = $1".to_string()];
    let mut extra_binds: Vec<String> = Vec::new();
    let mut param_idx = 2usize;

    if let Some(ref t) = q.tx_type {
        if !t.is_empty() && t != "ALL" {
            conditions.push(format!("type = ${}", param_idx));
            param_idx += 1;
            extra_binds.push(t.clone());
        }
    }
    if let Some(ref d) = q.direction {
        if !d.is_empty() && d != "ALL" {
            conditions.push(format!("direction = ${}", param_idx));
            param_idx += 1;
            extra_binds.push(d.clone());
        }
    }
    if let Some(ref c) = q.category {
        if !c.is_empty() && c != "ALL" {
            conditions.push(format!("service_category = ${}", param_idx));
            param_idx += 1;
            extra_binds.push(c.clone());
        }
    }
    if let Some(ref search) = q.search {
        let s = search.trim();
        if !s.is_empty() {
            let p1 = param_idx;
            let p2 = param_idx + 1;
            let p3 = param_idx + 2;
            param_idx += 3;
            conditions.push(format!("(reference_id ILIKE ${p1} OR title ILIKE ${p2} OR description ILIKE ${p3})"));
            let pat = format!("%{}%", s);
            extra_binds.push(pat.clone());
            extra_binds.push(pat.clone());
            extra_binds.push(pat);
        }
    }

    let where_clause = conditions.join(" AND ");

    let count_sql = format!("SELECT COUNT(*) FROM wallet_transactions WHERE {}", where_clause);
    let mut count_q = sqlx::query_as::<_, (i64,)>(&count_sql).bind(user.id);
    for b in &extra_binds {
        count_q = count_q.bind(b);
    }
    let (total,) = count_q.fetch_one(&state.db).await?;

    let limit_param = param_idx;
    let offset_param = param_idx + 1;
    let data_sql = format!(
        r#"SELECT id, user_id, type, direction, service_category, amount, balance_before, balance_after,
                  reference_id, title, description, created_at
           FROM wallet_transactions
           WHERE {}
           ORDER BY created_at DESC, id DESC
           LIMIT ${} OFFSET ${}"#,
        where_clause, limit_param, offset_param
    );
    let mut data_q = sqlx::query_as::<_, WalletTxRow>(&data_sql).bind(user.id);
    for b in &extra_binds {
        data_q = data_q.bind(b);
    }
    data_q = data_q.bind(limit as i64).bind(offset as i64);
    let rows = data_q.fetch_all(&state.db).await?;

    let (balance,): (i64,) = sqlx::query_as("SELECT balance FROM users WHERE id = $1")
        .bind(user.id)
        .fetch_one(&state.db)
        .await
        .unwrap_or((0,));

    let items: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.id,
                "type": r.tx_type,
                "direction": r.direction,
                "serviceCategory": r.service_category,
                "amount": r.amount,
                "balanceBefore": r.balance_before,
                "balanceAfter": r.balance_after,
                "referenceId": r.reference_id,
                "title": r.title,
                "description": r.description,
                "createdAt": r.created_at.to_rfc3339(),
            })
        })
        .collect();

    let total_pages = ((total as f64) / (limit as f64)).ceil() as u32;

    Ok(Json(json!({
        "balance": balance,
        "transactions": items,
        "pagination": {
            "total": total,
            "page": page,
            "limit": limit,
            "totalPages": total_pages,
        }
    })))
}

// ── Row types & Serializer ─────────────────────────────────────────────

#[derive(sqlx::FromRow)]
struct TopupDetailRow {
    topup_id: String,
    invoice_number: String,
    user_id: i32,
    method: String,
    amount: i64,
    fee: i64,
    total_amount: i64,
    qris_id: Option<String>,
    trx_id: Option<String>,
    qr_image: Option<String>,
    qris_url: Option<String>,
    gopay_transaction_id: Option<String>,
    payer_issuer: Option<String>,
    status: String,
    note: Option<String>,
    confirmed_at: Option<DateTime<Utc>>,
    expires_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
    owner_username: String,
    owner_email: String,
}

#[derive(sqlx::FromRow)]
struct TopupRow {
    topup_id: String,
    invoice_number: String,
    user_id: i32,
    method: String,
    amount: i64,
    fee: i64,
    total_amount: i64,
    qris_id: Option<String>,
    trx_id: Option<String>,
    qr_image: Option<String>,
    qris_url: Option<String>,
    gopay_transaction_id: Option<String>,
    payer_issuer: Option<String>,
    status: String,
    note: Option<String>,
    confirmed_at: Option<DateTime<Utc>>,
    expires_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow)]
struct WalletTxRow {
    id: i64,
    #[allow(dead_code)]
    user_id: i32,
    #[sqlx(rename = "type")]
    tx_type: String,
    direction: String,
    service_category: String,
    amount: i64,
    balance_before: i64,
    balance_after: i64,
    reference_id: String,
    title: String,
    description: Option<String>,
    created_at: DateTime<Utc>,
}

fn serialize_topup(t: &TopupRow) -> serde_json::Value {
    json!({
        "topupId": t.topup_id,
        "invoiceNumber": t.invoice_number,
        "method": t.method,
        "amount": t.amount,
        "fee": t.fee,
        "totalAmount": t.total_amount,
        "status": t.status,
        "note": t.note,
        "qrisId": t.qris_id.as_deref().unwrap_or(""),
        "trxId": t.trx_id.as_deref().unwrap_or(""),
        "qrImage": t.qr_image.as_deref().unwrap_or(""),
        "qrisUrl": t.qris_url.as_deref().unwrap_or(""),
        "gopayTransactionId": t.gopay_transaction_id.as_deref().unwrap_or(""),
        "payerIssuer": t.payer_issuer.as_deref().unwrap_or(""),
        "confirmedAt": t.confirmed_at.map(|dt| dt.to_rfc3339()),
        "expiresAt": t.expires_at.map(|dt| dt.to_rfc3339()),
        "createdAt": t.created_at.to_rfc3339(),
    })
}
