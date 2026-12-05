use std::sync::Arc;
use axum::{
    Router,
    routing::{get, post, patch},
    extract::{State, Path, Query},
    Json,
};
use serde::Deserialize;
use serde_json::json;

use crate::error::{AppError, AppResult};
use crate::middleware::auth::CurrentUser;
use crate::models::user::UserRole;
use crate::AppState;

fn is_admin(user: &CurrentUser) -> bool {
    user.role == UserRole::Admin || user.role == UserRole::Superadmin
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/stats", get(get_stats))
        .route("/orders", get(get_orders))
        .route("/orders/manual", get(get_manual_orders))
        .route("/orders/backfill-warranty", post(backfill_orders_warranty))
        .route("/orders/{orderId}/process", patch(process_order))
        .route("/orders/{orderId}/warranty", patch(update_order_warranty))
        .route("/services", get(get_services).post(create_service))
        .route("/services/{id}", patch(update_service).delete(delete_service))
        .route("/services/sync", post(sync_services))
        .route("/services/sync-ceirgo", post(sync_ceirgo_services))
        .route("/services/sync-status", get(sync_status))
        .route("/services/batch", patch(batch_update_services).delete(batch_delete_services))
        .route("/users", get(get_users).post(create_user))
        .route("/users/{id}", patch(update_user).delete(delete_user))
        .route("/users/{id}/balance", post(adjust_user_balance))
        .route("/wallet/topups", get(get_wallet_topups))
        .route("/wallet/transactions", get(get_wallet_transactions))
        .route("/transactions", get(get_transactions))
        .route("/info", get(get_info))
}

// ── Helpers ────────────────────────────────────────────────────────────

fn date_filter(range: &str, col: &str) -> String {
    match range {
        "week" => format!("AND {} >= NOW() - INTERVAL '7 days'", col),
        "month" => format!("AND {} >= NOW() - INTERVAL '30 days'", col),
        _ => format!("AND ({} AT TIME ZONE 'Asia/Jakarta')::date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date", col),
    }
}

// ── GET /admin/stats ───────────────────────────────────────────────────

#[derive(Deserialize)]
struct StatsQuery {
    range: Option<String>,
}

async fn get_stats(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Query(q): Query<StatsQuery>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let range = q.range.as_deref().unwrap_or("today");
    let order_df = date_filter(range, "o.created_at");
    let pay_df = date_filter(range, "p.confirmed_at");
    let topup_df = date_filter(range, "COALESCE(t.confirmed_at, t.created_at)");

    // Revenue (QRIS LUNAS + BALANCE paid orders; top-ups are NOT order revenue)
    let rev_qris: (String,) = sqlx::query_as(&format!(
        "SELECT COALESCE(SUM(total_amount), 0)::text AS total FROM payments p WHERE p.status = 'LUNAS' {}", pay_df
    )).fetch_one(&state.db).await?;
    let rev_bal: (String,) = sqlx::query_as(&format!(
        "SELECT COALESCE(SUM(o.total_price), 0)::text AS total FROM orders o \
         WHERE o.payment_method = 'BALANCE' AND o.status IN ('PENDING', 'PROCESSING', 'SUCCESS') {}", order_df
    )).fetch_one(&state.db).await?;
    let total_revenue: f64 = rev_qris.0.parse::<f64>().unwrap_or(0.0) + rev_bal.0.parse::<f64>().unwrap_or(0.0);

    // Seller cost (QRIS LUNAS + BALANCE paid orders)
    let seller_qris: (String,) = sqlx::query_as(&format!(
        "SELECT COALESCE(SUM(s.buy_price * CASE WHEN jsonb_typeof(o.imei_list) = 'array' THEN jsonb_array_length(o.imei_list) ELSE 0 END), 0)::text AS total \
         FROM orders o JOIN payments p ON p.order_id = o.order_id JOIN services s ON s.service_id = o.service_id \
         WHERE p.status = 'LUNAS' {}", pay_df
    )).fetch_one(&state.db).await?;
    let seller_bal: (String,) = sqlx::query_as(&format!(
        "SELECT COALESCE(SUM(s.buy_price * CASE WHEN jsonb_typeof(o.imei_list) = 'array' THEN jsonb_array_length(o.imei_list) ELSE 0 END), 0)::text AS total \
         FROM orders o JOIN services s ON s.service_id = o.service_id \
         WHERE o.payment_method = 'BALANCE' AND o.status IN ('PENDING', 'PROCESSING', 'SUCCESS') {}", order_df
    )).fetch_one(&state.db).await?;
    let total_seller: f64 = seller_qris.0.parse::<f64>().unwrap_or(0.0) + seller_bal.0.parse::<f64>().unwrap_or(0.0);

    // Order count
    let oc: (i64,) = sqlx::query_as(&format!(
        "SELECT COUNT(*) FROM orders o WHERE 1=1 {}", order_df
    )).fetch_one(&state.db).await?;

    // Failed
    let fc: (i64,) = sqlx::query_as(&format!(
        "SELECT COUNT(*) FROM orders o WHERE o.status = 'FAILED' {}", order_df
    )).fetch_one(&state.db).await?;

    // Active users
    let au: (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM users WHERE status = 'active' AND role = 'user'"
    ).fetch_one(&state.db).await?;

    // Orders today
    let ot: (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM orders WHERE (created_at AT TIME ZONE 'Asia/Jakarta')::date = (NOW() AT TIME ZONE 'Asia/Jakarta')::date"
    ).fetch_one(&state.db).await?;

    // Pending
    let po: (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM orders WHERE status IN ('PENDING_PAYMENT', 'PENDING')"
    ).fetch_one(&state.db).await?;

    // Success
    let sc: (i64,) = sqlx::query_as(&format!(
        "SELECT COUNT(*) FROM orders o WHERE o.status = 'SUCCESS' {}", order_df
    )).fetch_one(&state.db).await?;

    // Revenue chart (last 7 days — QRIS LUNAS + BALANCE paid orders)
    let chart_rows: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT day, COALESCE(SUM(amt), 0)::text, SUM(cnt)::bigint \
         FROM ( \
           SELECT TO_CHAR((confirmed_at AT TIME ZONE 'Asia/Jakarta')::date, 'YYYY-MM-DD') AS day, total_amount AS amt, 1 AS cnt \
           FROM payments WHERE status = 'LUNAS' AND (confirmed_at AT TIME ZONE 'Asia/Jakarta')::date >= (NOW() AT TIME ZONE 'Asia/Jakarta')::date - INTERVAL '6 days' \
           UNION ALL \
           SELECT TO_CHAR((created_at AT TIME ZONE 'Asia/Jakarta')::date, 'YYYY-MM-DD') AS day, total_price AS amt, 1 AS cnt \
           FROM orders WHERE payment_method = 'BALANCE' AND status IN ('PENDING', 'PROCESSING', 'SUCCESS') \
           AND (created_at AT TIME ZONE 'Asia/Jakarta')::date >= (NOW() AT TIME ZONE 'Asia/Jakarta')::date - INTERVAL '6 days' \
         ) combined \
         GROUP BY day ORDER BY day ASC"
    ).fetch_all(&state.db).await?;

    let mut daily_revenue = Vec::new();
    let today = (chrono::Utc::now() + chrono::Duration::hours(7)).date_naive();
    for i in (0..7).rev() {
        let day = today - chrono::Duration::days(i);
        let day_str = day.format("%Y-%m-%d").to_string();
        let found = chart_rows.iter().find(|r| r.0 == day_str);
        daily_revenue.push(json!({
            "day": day_str,
            "revenue": found.map(|r| r.1.parse::<f64>().unwrap_or(0.0)).unwrap_or(0.0),
            "count": found.map(|r| r.2).unwrap_or(0),
        }));
    }

    // Status chart
    let status_rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT status, COUNT(*) FROM orders GROUP BY status"
    ).fetch_all(&state.db).await?;
    let status_chart: Vec<serde_json::Value> = status_rows.iter().map(|(s, t)| json!({"status": s, "total": t})).collect();

    // Top services
    let top_rows: Vec<(String, i64, String)> = sqlx::query_as(
        "SELECT service_name, COUNT(*) as cnt, COALESCE(SUM(total_price), 0)::text \
         FROM orders GROUP BY service_name ORDER BY cnt DESC LIMIT 5"
    ).fetch_all(&state.db).await?;
    let top_services: Vec<serde_json::Value> = top_rows.iter().map(|(n, t, r)| json!({
        "name": n, "orders": t, "revenue": r.parse::<f64>().unwrap_or(0.0)
    })).collect();

    // Recent orders
    let recent_rows: Vec<(String, String, String, String, String, chrono::DateTime<chrono::Utc>, Option<String>, String)> = sqlx::query_as(&format!(
        "SELECT o.order_id, u.username, o.service_name, o.total_price::text, o.status, o.created_at, p.payment_type, o.payment_method \
         FROM orders o JOIN users u ON u.id = o.user_id LEFT JOIN payments p ON p.order_id = o.order_id \
         WHERE 1=1 {} ORDER BY o.created_at DESC LIMIT 20", order_df
    )).fetch_all(&state.db).await?;

    let recent_orders: Vec<serde_json::Value> = recent_rows.iter().map(|(oid, uname, sname, price, status, created, ptype, pmethod)| {
        let effective_ptype = ptype.clone().or_else(|| {
            if pmethod == "BALANCE" { Some("SALDO".to_string()) } else { None }
        });
        json!({
            "id": oid, "user": uname, "service": sname,
            "amount": price.parse::<f64>().unwrap_or(0.0),
            "status": status, "paymentType": effective_ptype, "date": created.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        })
    }).collect();

    // Wallet totals (liability & top-up volume, separate from order revenue)
    let (total_user_balance,): (i64,) = sqlx::query_as(
        "SELECT COALESCE(SUM(balance), 0)::bigint FROM users"
    ).fetch_one(&state.db).await?;

    let (total_topup,): (i64,) = sqlx::query_as(&format!(
        "SELECT COALESCE(SUM(t.amount), 0)::bigint FROM topups t WHERE t.status = 'LUNAS' {}", topup_df
    )).fetch_one(&state.db).await?;

    // CEIRID balance
    let ceir_balance: Option<f64> = match state.ceirid.get_balance().await {
        Ok(b) => b.get("data").and_then(|d| d.get("credit")).and_then(|v| v.as_f64())
            .or_else(|| b.get("credit").and_then(|v| v.as_f64())),
        Err(e) => { tracing::error!("Gagal fetch saldo CEIRID: {}", e); None }
    };

    // CeirGO balance (side-by-side)
    let ceirgo_configured = state.ceirgo.is_configured();
    let ceirgo_balance: Option<f64> = if ceirgo_configured {
        match state.ceirgo.get_balance().await {
            Ok(b) => Some(b.balance),
            Err(e) => { tracing::error!("Gagal fetch saldo CeirGO: {}", e); None }
        }
    } else {
        None
    };

    Ok(Json(json!({
        "stats": {
            "totalRevenue": total_revenue,
            "totalSeller": total_seller,
            "netRevenue": total_revenue - total_seller,
            "totalOrders": oc.0,
            "totalSuccess": sc.0,
            "totalFailed": fc.0,
            "activeUsers": au.0,
            "ordersToday": ot.0,
            "pendingOrders": po.0,
            "ceirBalance": ceir_balance,
            "ceirgoBalance": ceirgo_balance,
            "ceirgoConfigured": ceirgo_configured,
            "totalUserBalance": total_user_balance,
            "totalTopup": total_topup,
        },
        "charts": {
            "dailyRevenue": daily_revenue,
            "statusChart": status_chart,
            "topServices": top_services,
        },
        "recentOrders": recent_orders,
        "range": range,
    })))
}

// ── GET /admin/orders ──────────────────────────────────────────────────

#[derive(Deserialize)]
struct AdminOrdersQuery {
    #[serde(rename = "paymentStatus")]
    payment_status: Option<String>,
    #[serde(rename = "orderStatus")]
    order_status: Option<String>,
    warranty: Option<String>,
    search: Option<String>,
    page: Option<u32>,
    limit: Option<u32>,
}

fn push_warranty_condition(conditions: &mut Vec<String>, warranty: Option<&str>) {
    match warranty.unwrap_or("ALL") {
        "ACTIVE" => conditions.push(
            "o.status = 'SUCCESS' AND o.warranty_expires_at IS NOT NULL AND o.warranty_expires_at > NOW()".to_string()
        ),
        "EXPIRING" => conditions.push(
            "o.status = 'SUCCESS' AND o.warranty_expires_at IS NOT NULL AND o.warranty_expires_at > NOW() AND o.warranty_expires_at <= NOW() + INTERVAL '7 days'".to_string()
        ),
        "EXPIRED" => conditions.push(
            "o.status = 'SUCCESS' AND o.warranty_expires_at IS NOT NULL AND o.warranty_expires_at <= NOW()".to_string()
        ),
        "NONE" => conditions.push("o.warranty_expires_at IS NULL".to_string()),
        _ => {}
    }
}

async fn get_orders(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Query(q): Query<AdminOrdersQuery>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(10).min(100);
    let offset = (page - 1) * limit;

    let mut conditions = Vec::new();
    let mut params: Vec<String> = Vec::new();
    let mut param_idx = 1usize;

    if let Some(ref ps) = q.payment_status {
        if ps == "LUNAS" {
            conditions.push("(p.status = 'LUNAS' OR o.payment_method = 'BALANCE')".to_string());
        } else if !ps.is_empty() && ps != "ALL" {
            conditions.push(format!("p.status = ${}", param_idx));
            param_idx += 1;
            params.push(ps.clone());
        }
    }
    if let Some(ref os) = q.order_status {
        if os != "ALL" {
            conditions.push(format!("o.status = ${}", param_idx));
            param_idx += 1;
            params.push(os.clone());
        }
    }
    push_warranty_condition(&mut conditions, q.warranty.as_deref());
    if let Some(ref s) = q.search {
        if !s.is_empty() {
            let p1 = param_idx;
            let p2 = param_idx + 1;
            let p3 = param_idx + 2;
            let p4 = param_idx + 3;
            let p5 = param_idx + 4;
            let p6 = param_idx + 5;
            param_idx += 6;
            conditions.push(format!("(o.order_id ILIKE ${p1} OR o.service_name ILIKE ${p2} OR u.username ILIKE ${p3} OR u.email ILIKE ${p4} OR o.ceir_order_id ILIKE ${p5} OR o.imei_list::text ILIKE ${p6})"));
            let pat = format!("%{}%", s);
            for _ in 0..6 {
                params.push(pat.clone());
            }
        }
    }

    let where_clause = if conditions.is_empty() { String::new() } else { format!("WHERE {}", conditions.join(" AND ")) };

    // Count total
    let count_sql = format!(
        "SELECT COUNT(*) FROM orders o JOIN users u ON u.id = o.user_id LEFT JOIN payments p ON p.order_id = o.order_id {}",
        where_clause
    );
    let mut count_q = sqlx::query_as::<_, (i64,)>(&count_sql);
    for p in &params { count_q = count_q.bind(p); }
    let (total,) = count_q.fetch_one(&state.db).await?;

    let limit_p = param_idx;
    let offset_p = param_idx + 1;
    let sql = format!(
        "SELECT o.order_id, o.service_name, o.imei_list::text as imei_list, o.total_price::text as total_price, \
         o.payment_method, o.status AS order_status, o.ceir_order_id, o.status_note, o.roamer_months, o.warranty_days, o.results::text as results, \
         o.admin_note, o.is_manual_order, o.created_at, o.updated_at, o.completed_at, o.warranty_expires_at, \
         u.username, u.email, u.nama, \
         p.payment_id, p.total_amount::text as total_amount, p.status AS payment_status, \
         p.confirmed_at, p.payment_type, p.gopay_transaction_id \
         FROM orders o JOIN users u ON u.id = o.user_id LEFT JOIN payments p ON p.order_id = o.order_id \
         {} ORDER BY o.created_at DESC LIMIT ${} OFFSET ${}", where_clause, limit_p, offset_p
    );

    let mut query = sqlx::query_as::<_, AdminOrderRow>(&sql);
    for p in &params { query = query.bind(p); }
    query = query.bind(limit as i64).bind(offset as i64);
    let rows: Vec<AdminOrderRow> = query.fetch_all(&state.db).await?;

    let orders: Vec<serde_json::Value> = rows.iter().map(|r| {
        let imei_list = parse_json_or_null(&r.imei_list);
        let results = r.results.as_deref().and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok());
        let effective_payment_status = r.payment_status.clone().or_else(|| {
            if r.payment_method == "BALANCE" { Some("LUNAS".to_string()) } else { None }
        });
        let effective_payment_type = r.payment_type.clone().or_else(|| {
            if r.payment_method == "BALANCE" { Some("SALDO".to_string()) } else { None }
        });
        let total_price_f64 = r.total_price.parse::<f64>().unwrap_or(0.0);
        let effective_total_amount = r.total_amount.as_deref()
            .map(|s| s.parse::<f64>().unwrap_or(0.0))
            .or_else(|| if r.payment_method == "BALANCE" { Some(total_price_f64) } else { None });
        json!({
            "orderId": r.order_id, "serviceName": r.service_name,
            "imeiList": imei_list, "totalPrice": total_price_f64,
            "paymentMethod": r.payment_method,
            "orderStatus": r.order_status, "ceirOrderId": r.ceir_order_id,
            "statusNote": r.status_note, "roamerMonths": r.roamer_months,
            "warrantyDays": r.warranty_days,
            "warrantyExpiresAt": r.warranty_expires_at.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
            "results": results, "paymentId": r.payment_id,
            "paymentStatus": effective_payment_status,
            "paymentType": effective_payment_type,
            "totalAmount": effective_total_amount,
            "username": r.username, "email": r.email, "nama": r.nama,
            "confirmedAt": r.confirmed_at.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
            "completedAt": r.completed_at.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
            "createdAt": r.created_at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        })
    }).collect();

    // Stats (unfiltered)
    let stats_total: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM orders").fetch_one(&state.db).await?;
    let stats_success: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM orders WHERE status = 'SUCCESS'").fetch_one(&state.db).await?;
    let stats_pending: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM orders WHERE status IN ('PENDING','PROCESSING','PENDING_PAYMENT')").fetch_one(&state.db).await?;
    let stats_failed: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM orders WHERE status = 'FAILED'").fetch_one(&state.db).await?;

    let total_pages = ((total as f64) / (limit as f64)).ceil() as u32;

    Ok(Json(json!({
        "orders": orders,
        "stats": { "total": stats_total.0, "success": stats_success.0, "pending": stats_pending.0, "failed": stats_failed.0 },
        "pagination": { "total": total, "page": page, "limit": limit, "totalPages": total_pages },
    })))
}

#[derive(sqlx::FromRow)]
struct AdminOrderRow {
    order_id: String,
    service_name: String,
    imei_list: Option<String>,
    total_price: String,
    payment_method: String,
    order_status: String,
    ceir_order_id: Option<String>,
    status_note: Option<String>,
    roamer_months: Option<i16>,
    warranty_days: i32,
    results: Option<String>,
    admin_note: Option<String>,
    is_manual_order: bool,
    created_at: chrono::DateTime<chrono::Utc>,
    updated_at: chrono::DateTime<chrono::Utc>,
    completed_at: Option<chrono::DateTime<chrono::Utc>>,
    warranty_expires_at: Option<chrono::DateTime<chrono::Utc>>,
    username: String,
    email: String,
    nama: String,
    payment_id: Option<String>,
    total_amount: Option<String>,
    payment_status: Option<String>,
    confirmed_at: Option<chrono::DateTime<chrono::Utc>>,
    payment_type: Option<String>,
    gopay_transaction_id: Option<String>,
}

fn parse_json_or_null(s: &Option<String>) -> serde_json::Value {
    s.as_deref()
        .and_then(|v| serde_json::from_str(v).ok())
        .unwrap_or(serde_json::Value::Null)
}

// ── PATCH /admin/orders/:orderId/process ───────────────────────────────

#[derive(Deserialize)]
struct ProcessOrderBody {
    action: String,
    admin_note: Option<String>,
}

async fn process_order(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Path(order_id): Path<String>,
    Json(body): Json<ProcessOrderBody>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    if body.action.is_empty() {
        return Err(AppError::BadRequest("Action wajib diisi".into()));
    }

    let row: Option<(String, String, bool, Option<String>)> = sqlx::query_as(
        "SELECT order_id, status, is_manual_order, admin_note FROM orders WHERE order_id = $1 LIMIT 1"
    ).bind(&order_id).fetch_optional(&state.db).await?;

    let (_, current_status, is_manual, _) = row.ok_or_else(|| AppError::NotFound("Order tidak ditemukan".into()))?;

    if !is_manual {
        return Err(AppError::BadRequest("Order ini bukan order manual".into()));
    }

    let target = body.action.to_uppercase();
    let allowed: &[&str] = match current_status.as_str() {
        "PENDING" => &["PROCESSING", "FAILED"],
        "PROCESSING" => &["SUCCESS", "FAILED"],
        _ => &[],
    };

    if !allowed.contains(&target.as_str()) {
        return Err(AppError::BadRequest(format!("Tidak bisa ubah status dari {} ke {}", current_status, target)));
    }

    let now = chrono::Utc::now();
    let status_note = match target.as_str() {
        "PROCESSING" => body.admin_note.as_deref().unwrap_or("Sedang diproses oleh admin").to_string(),
        "SUCCESS" => body.admin_note.as_deref().unwrap_or("Pesanan selesai diproses").to_string(),
        "FAILED" => body.admin_note.as_deref().unwrap_or("Pesanan gagal diproses").to_string(),
        _ => String::new(),
    };

    let mut refunded = false;
    match target.as_str() {
        "PROCESSING" => {
            sqlx::query(
                "UPDATE orders SET status = $1, status_note = $2, processed_by = $3, processed_at = $4, admin_note = COALESCE($5, admin_note) WHERE order_id = $6"
            )
            .bind(&target).bind(&status_note).bind(user.id).bind(now).bind(&body.admin_note).bind(&order_id)
            .execute(&state.db).await?;
        }
        "SUCCESS" | "FAILED" => {
            sqlx::query(
                "UPDATE orders SET status = $1, status_note = $2, completed_at = $3, admin_note = COALESCE($4, admin_note) WHERE order_id = $5"
            )
            .bind(&target).bind(&status_note).bind(now).bind(&body.admin_note).bind(&order_id)
            .execute(&state.db).await?;

            if target == "SUCCESS" {
                if let Err(e) = crate::services::order_processor::apply_warranty_on_success(&state.db, &order_id).await {
                    tracing::error!("Admin complete: apply warranty failed for order {}: {}", order_id, e);
                }
            }

            if target == "FAILED" {
                match crate::services::wallet_service::refund_order_if_needed(
                    &state,
                    &order_id,
                    Some(&status_note),
                )
                .await
                {
                    Ok(r) => refunded = r,
                    Err(e) => tracing::error!("Admin reject: auto-refund failed for order {}: {}", order_id, e),
                }
            }
        }
        _ => {}
    }

    state.broadcast_order_by_id(&order_id, refunded).await;

    Ok(Json(json!({ "success": true, "status": target, "refunded": refunded })))
}

// ── PATCH /admin/orders/:orderId/warranty ──────────────────────────────

#[derive(Deserialize)]
struct UpdateOrderWarrantyBody {
    extend_days: Option<i32>,
    warranty_expires_at: Option<String>,
    warranty_days: Option<i32>,
    clear: Option<bool>,
}

async fn update_order_warranty(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Path(order_id): Path<String>,
    Json(body): Json<UpdateOrderWarrantyBody>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let row: Option<(String, Option<chrono::DateTime<chrono::Utc>>, i32, Option<chrono::DateTime<chrono::Utc>>)> = sqlx::query_as(
        "SELECT status, completed_at, warranty_days, warranty_expires_at FROM orders WHERE order_id = $1 LIMIT 1",
    )
    .bind(&order_id)
    .fetch_optional(&state.db)
    .await?;

    let (status, completed_at, current_days, current_expires) =
        row.ok_or_else(|| AppError::NotFound("Order tidak ditemukan".into()))?;

    if status != "SUCCESS" {
        return Err(AppError::BadRequest("Garansi hanya dapat diatur pada order berstatus Selesai".into()));
    }

    if body.clear == Some(true) {
        sqlx::query("UPDATE orders SET warranty_days = 0, warranty_expires_at = NULL WHERE order_id = $1")
            .bind(&order_id)
            .execute(&state.db)
            .await?;
        return Ok(Json(json!({
            "success": true,
            "warrantyDays": 0,
            "warrantyExpiresAt": null,
        })));
    }

    let now = chrono::Utc::now();

    let (new_days, new_expires) = if let Some(ext) = body.extend_days {
        if ext == 0 || !(-3650..=3650).contains(&ext) {
            return Err(AppError::BadRequest("Jumlah hari perpanjangan tidak valid".into()));
        }
        let base = match current_expires {
            Some(exp) if exp > now => exp,
            Some(exp) if ext < 0 => exp,
            _ => now,
        };
        let next_exp = base + chrono::Duration::days(ext as i64);
        let computed_days = if let Some(comp) = completed_at {
            (next_exp - comp).num_days().max(0) as i32
        } else {
            (current_days + ext).max(0)
        };
        (computed_days, next_exp)
    } else if let Some(ref raw_date) = body.warranty_expires_at {
        let trimmed = raw_date.trim();
        let parsed = chrono::DateTime::parse_from_rfc3339(trimmed)
            .map(|dt| dt.with_timezone(&chrono::Utc))
            .or_else(|_| chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%dT%H:%M").map(|d| d.and_utc()))
            .or_else(|_| chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S").map(|d| d.and_utc()))
            .or_else(|_| {
                chrono::NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").map(|d| {
                    // End of day WIB (23:59:59 WIB = 16:59:59 UTC) so the selected date is inclusive
                    d.and_hms_opt(16, 59, 59).unwrap().and_utc()
                })
            })
            .map_err(|_| AppError::BadRequest("Format tanggal berakhir garansi tidak valid (gunakan YYYY-MM-DD)".into()))?;
        let computed_days = body.warranty_days.unwrap_or_else(|| {
            if let Some(comp) = completed_at {
                (parsed - comp).num_days().max(1) as i32
            } else {
                current_days.max(1)
            }
        });
        (computed_days.clamp(0, 3650), parsed)
    } else if let Some(days) = body.warranty_days {
        if !(0..=3650).contains(&days) {
            return Err(AppError::BadRequest("Durasi garansi harus antara 0 hingga 3650 hari".into()));
        }
        if days == 0 {
            sqlx::query("UPDATE orders SET warranty_days = 0, warranty_expires_at = NULL WHERE order_id = $1")
                .bind(&order_id)
                .execute(&state.db)
                .await?;
            return Ok(Json(json!({
                "success": true,
                "warrantyDays": 0,
                "warrantyExpiresAt": null,
            })));
        }
        let base = completed_at.unwrap_or(now);
        (days, base + chrono::Duration::days(days as i64))
    } else {
        return Err(AppError::BadRequest("Isi extend_days, warranty_expires_at, warranty_days, atau clear".into()));
    };

    sqlx::query("UPDATE orders SET warranty_days = $1, warranty_expires_at = $2 WHERE order_id = $3")
        .bind(new_days)
        .bind(new_expires)
        .bind(&order_id)
        .execute(&state.db)
        .await?;

    Ok(Json(json!({
        "success": true,
        "warrantyDays": new_days,
        "warrantyExpiresAt": new_expires.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
    })))
}

// ── POST /admin/orders/backfill-warranty ───────────────────────────────

#[derive(Deserialize)]
struct BackfillWarrantyBody {
    overwrite: Option<bool>,
}

async fn backfill_orders_warranty(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    body: Option<Json<BackfillWarrantyBody>>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let overwrite = body.and_then(|Json(b)| b.overwrite).unwrap_or(false);

    let rows_affected = if overwrite {
        // Sync ulang semua order SUCCESS berdasarkan warranty_days layanan saat ini (fallback ke roamer_months / nama layanan jika layanan sudah dihapus)
        let res = sqlx::query(
            "WITH computed AS ( \
               SELECT o.id, \
                 CASE \
                   WHEN s.service_id IS NOT NULL THEN COALESCE(s.warranty_days, 0) \
                   WHEN COALESCE(o.roamer_months, 0) > 0 THEN o.roamer_months::integer * 30 \
                   WHEN o.is_manual_order = true AND LOWER(o.service_name) LIKE '%12 bulan%' THEN 365 \
                   WHEN o.is_manual_order = true AND LOWER(o.service_name) LIKE '%6 bulan%' THEN 180 \
                   WHEN o.is_manual_order = true AND LOWER(o.service_name) LIKE '%3 bulan%' THEN 90 \
                   WHEN o.is_manual_order = true AND LOWER(o.service_name) LIKE '%2 bulan%' THEN 60 \
                   WHEN o.is_manual_order = true AND LOWER(o.service_name) LIKE '%1 bulan%' THEN 30 \
                   ELSE 0 \
                 END AS days, \
                 COALESCE(o.completed_at, o.updated_at, o.created_at) AS base_time \
               FROM orders o \
               LEFT JOIN services s ON s.service_id = o.service_id \
               WHERE o.status = 'SUCCESS' \
             ) \
             UPDATE orders o \
             SET warranty_days = c.days, \
                 warranty_expires_at = CASE WHEN c.days > 0 THEN c.base_time + (c.days * INTERVAL '1 day') ELSE NULL END \
             FROM computed c \
             WHERE o.id = c.id",
        )
        .execute(&state.db)
        .await?;
        res.rows_affected()
    } else {
        // Hanya isi order SUCCESS yang belum memiliki warranty_expires_at
        let res = sqlx::query(
            "WITH computed AS ( \
               SELECT o.id, \
                 CASE \
                   WHEN COALESCE(s.warranty_days, 0) > 0 THEN s.warranty_days \
                   WHEN COALESCE(o.roamer_months, 0) > 0 THEN o.roamer_months::integer * 30 \
                   WHEN o.is_manual_order = true AND LOWER(o.service_name) LIKE '%12 bulan%' THEN 365 \
                   WHEN o.is_manual_order = true AND LOWER(o.service_name) LIKE '%6 bulan%' THEN 180 \
                   WHEN o.is_manual_order = true AND LOWER(o.service_name) LIKE '%3 bulan%' THEN 90 \
                   WHEN o.is_manual_order = true AND LOWER(o.service_name) LIKE '%2 bulan%' THEN 60 \
                   WHEN o.is_manual_order = true AND LOWER(o.service_name) LIKE '%1 bulan%' THEN 30 \
                   ELSE 0 \
                 END AS days, \
                 COALESCE(o.completed_at, o.updated_at, o.created_at) AS base_time \
               FROM orders o \
               LEFT JOIN services s ON s.service_id = o.service_id \
               WHERE o.status = 'SUCCESS' AND o.warranty_expires_at IS NULL \
             ) \
             UPDATE orders o \
             SET warranty_days = c.days, \
                 warranty_expires_at = CASE WHEN c.days > 0 THEN c.base_time + (c.days * INTERVAL '1 day') ELSE NULL END \
             FROM computed c \
             WHERE o.id = c.id",
        )
        .execute(&state.db)
        .await?;
        res.rows_affected()
    };

    Ok(Json(json!({
        "ok": true,
        "updatedOrders": rows_affected,
        "overwrite": overwrite,
        "message": format!("Backfill selesai: {} order diperbarui", rows_affected),
    })))
}

// ── GET /admin/orders/manual ───────────────────────────────────────────

#[derive(Deserialize)]
struct ManualOrdersQuery {
    status: Option<String>,
    warranty: Option<String>,
    search: Option<String>,
    page: Option<u32>,
    limit: Option<u32>,
}

async fn get_manual_orders(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Query(q): Query<ManualOrdersQuery>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(20).min(50);
    let offset = (page - 1) * limit;

    let mut conditions = vec!["o.is_manual_order = true".to_string()];
    let mut params: Vec<String> = Vec::new();
    let mut param_idx = 1usize;

    if let Some(ref s) = q.status {
        if s != "ALL" {
            conditions.push(format!("o.status = ${}", param_idx));
            param_idx += 1;
            params.push(s.clone());
        }
    }

    push_warranty_condition(&mut conditions, q.warranty.as_deref());

    if let Some(ref search) = q.search {
        if !search.is_empty() {
            let p1 = param_idx;
            let p2 = param_idx + 1;
            let p3 = param_idx + 2;
            let p4 = param_idx + 3;
            let p5 = param_idx + 4;
            param_idx += 5;
            conditions.push(format!("(o.order_id ILIKE ${p1} OR o.service_name ILIKE ${p2} OR u.username ILIKE ${p3} OR u.email ILIKE ${p4} OR o.imei_list::text ILIKE ${p5})"));
            let pat = format!("%{}%", search);
            for _ in 0..5 {
                params.push(pat.clone());
            }
        }
    }

    let where_clause = conditions.join(" AND ");

    // Count
    let count_sql = format!(
        "SELECT COUNT(*) FROM orders o JOIN users u ON u.id = o.user_id WHERE {}", where_clause
    );
    let mut count_q = sqlx::query_as::<_, (i64,)>(&count_sql);
    for p in &params { count_q = count_q.bind(p); }
    let (total,) = count_q.fetch_one(&state.db).await?;

    // Data
    let limit_p = param_idx;
    let offset_p = param_idx + 1;
    let data_sql = format!(
        "SELECT o.order_id, o.service_id, o.service_name, o.imei_list::text as imei_list, o.total_price::text as total_price, \
         o.payment_method, o.status AS order_status, o.ceir_order_id, o.status_note, o.roamer_months, o.warranty_days, o.results::text as results, o.admin_note, \
         o.processed_by, o.processed_at, o.is_direct_order, o.created_at, o.updated_at, o.completed_at, o.warranty_expires_at, \
         u.id, u.username, u.email, u.nama, \
         p.payment_id, p.total_amount::text as total_amount, p.status AS payment_status, p.confirmed_at, p.payment_type \
         FROM orders o JOIN users u ON u.id = o.user_id LEFT JOIN payments p ON p.order_id = o.order_id \
         WHERE {} \
         ORDER BY CASE o.status WHEN 'PENDING' THEN 1 WHEN 'PROCESSING' THEN 2 WHEN 'SUCCESS' THEN 3 WHEN 'FAILED' THEN 4 ELSE 5 END, \
         o.created_at DESC LIMIT ${} OFFSET ${}", where_clause, limit_p, offset_p
    );
    let mut data_q = sqlx::query_as::<_, ManualOrderRow>(&data_sql);
    for p in &params { data_q = data_q.bind(p); }
    data_q = data_q.bind(limit as i64).bind(offset as i64);
    let rows: Vec<ManualOrderRow> = data_q.fetch_all(&state.db).await?;

    let orders: Vec<serde_json::Value> = rows.iter().map(|r| {
        let total_price_f64 = r.total_price.parse::<f64>().unwrap_or(0.0);
        let effective_payment_status = r.payment_status.clone().or_else(|| {
            if r.payment_method == "BALANCE" { Some("LUNAS".to_string()) } else { None }
        });
        let effective_payment_type = r.payment_type.clone().or_else(|| {
            if r.payment_method == "BALANCE" { Some("SALDO".to_string()) } else { None }
        });
        let effective_total_amount = r.total_amount.as_deref()
            .map(|s| s.parse::<f64>().unwrap_or(0.0))
            .or_else(|| if r.payment_method == "BALANCE" { Some(total_price_f64) } else { None });
        json!({
            "orderId": r.order_id, "serviceId": r.service_id, "serviceName": r.service_name,
            "imeiList": parse_json_or_null(&r.imei_list),
            "totalPrice": total_price_f64,
            "paymentMethod": r.payment_method,
            "orderStatus": r.order_status, "ceirOrderId": r.ceir_order_id,
            "statusNote": r.status_note, "roamerMonths": r.roamer_months,
            "warrantyDays": r.warranty_days,
            "warrantyExpiresAt": r.warranty_expires_at.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
            "results": r.results.as_deref().and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok()),
            "adminNote": r.admin_note, "processedBy": r.processed_by,
            "processedAt": r.processed_at.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
            "isDirectOrder": r.is_direct_order,
            "paymentId": r.payment_id, "paymentStatus": effective_payment_status,
            "totalAmount": effective_total_amount,
            "confirmedAt": r.confirmed_at.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
            "paymentType": effective_payment_type,
            "username": r.username, "email": r.email, "nama": r.nama,
            "completedAt": r.completed_at.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
            "createdAt": r.created_at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
            "updatedAt": r.updated_at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        })
    }).collect();

    // Status counts
    let sc_rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT status, COUNT(*) FROM orders WHERE is_manual_order = true GROUP BY status"
    ).fetch_all(&state.db).await?;
    let mut status_counts = serde_json::Map::new();
    for (s, c) in &sc_rows {
        status_counts.insert(s.clone(), json!(c));
    }

    // Warranty summary counts for completed manual orders
    let (w_active, w_expiring, w_expired): (i64, i64, i64) = sqlx::query_as(
        "SELECT \
           COALESCE(SUM(CASE WHEN warranty_expires_at > NOW() THEN 1 ELSE 0 END), 0)::bigint, \
           COALESCE(SUM(CASE WHEN warranty_expires_at > NOW() AND warranty_expires_at <= NOW() + INTERVAL '7 days' THEN 1 ELSE 0 END), 0)::bigint, \
           COALESCE(SUM(CASE WHEN warranty_expires_at <= NOW() THEN 1 ELSE 0 END), 0)::bigint \
         FROM orders WHERE is_manual_order = true AND status = 'SUCCESS' AND warranty_expires_at IS NOT NULL"
    ).fetch_one(&state.db).await?;

    let total_pages = ((total as f64) / (limit as f64)).ceil() as u32;

    Ok(Json(json!({
        "orders": orders,
        "pagination": { "total": total, "page": page, "limit": limit, "totalPages": total_pages },
        "statusCounts": status_counts,
        "warrantyCounts": {
            "active": w_active,
            "expiring": w_expiring,
            "expired": w_expired,
        },
    })))
}

#[derive(sqlx::FromRow)]
struct ManualOrderRow {
    order_id: String,
    service_id: String,
    service_name: String,
    imei_list: Option<String>,
    total_price: String,
    payment_method: String,
    order_status: String,
    ceir_order_id: Option<String>,
    status_note: Option<String>,
    roamer_months: Option<i16>,
    warranty_days: i32,
    results: Option<String>,
    admin_note: Option<String>,
    processed_by: Option<i32>,
    processed_at: Option<chrono::DateTime<chrono::Utc>>,
    is_direct_order: bool,
    created_at: chrono::DateTime<chrono::Utc>,
    updated_at: chrono::DateTime<chrono::Utc>,
    completed_at: Option<chrono::DateTime<chrono::Utc>>,
    warranty_expires_at: Option<chrono::DateTime<chrono::Utc>>,
    #[sqlx(rename = "id")]
    _user_id: i32,
    username: String,
    email: String,
    nama: String,
    payment_id: Option<String>,
    total_amount: Option<String>,
    payment_status: Option<String>,
    confirmed_at: Option<chrono::DateTime<chrono::Utc>>,
    payment_type: Option<String>,
}

// ── GET /admin/services ────────────────────────────────────────────────

#[derive(Deserialize)]
struct ServicesQuery {
    group: Option<String>,
    search: Option<String>,
    page: Option<u32>,
    limit: Option<u32>,
}

async fn get_services(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Query(q): Query<ServicesQuery>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(10).min(100);
    let offset = (page - 1) * limit;

    let mut conditions = Vec::new();
    let mut params: Vec<String> = Vec::new();
    let mut param_idx = 1usize;

    if let Some(ref g) = q.group {
        if g != "ALL" {
            conditions.push(format!("group_name = ${}", param_idx));
            param_idx += 1;
            params.push(g.clone());
        }
    }
    if let Some(ref s) = q.search {
        if !s.is_empty() {
            conditions.push(format!(
                "(service_name ILIKE ${} OR service_id ILIKE ${})",
                param_idx,
                param_idx + 1
            ));
            param_idx += 2;
            let pat = format!("%{}%", s);
            params.push(pat.clone());
            params.push(pat);
        }
    }

    let where_clause = if conditions.is_empty() { String::new() } else { format!("WHERE {}", conditions.join(" AND ")) };

    // Count total
    let count_sql = format!("SELECT COUNT(*) FROM services {}", where_clause);
    let mut count_q = sqlx::query_as::<_, (i64,)>(&count_sql);
    for p in &params { count_q = count_q.bind(p); }
    let (total,) = count_q.fetch_one(&state.db).await?;

    let sql = format!(
        "SELECT id, service_id, service_name, group_name, category, api_provider, api_service_id, \
         buy_price::text AS buy_price, sell_price::text AS sell_price, \
         reseller_price::text AS reseller_price, warranty_days, \
         time_info, info, is_active, min_qty, max_qty, custom_field_name, custom_field_regex, \
         custom_field_maxlen, allow_bulk, api_type, last_synced_at, created_at, updated_at \
         FROM services {} ORDER BY group_name ASC, service_name ASC \
         LIMIT ${} OFFSET ${}",
        where_clause,
        param_idx,
        param_idx + 1
    );

    let mut query = sqlx::query_as::<_, ServiceRow>(&sql);
    for p in &params { query = query.bind(p); }
    query = query.bind(limit as i64).bind(offset as i64);
    let rows: Vec<ServiceRow> = query.fetch_all(&state.db).await?;

    let groups: Vec<(String,)> = sqlx::query_as(
        "SELECT DISTINCT group_name FROM services ORDER BY group_name ASC"
    ).fetch_all(&state.db).await?;

    let services: Vec<serde_json::Value> = rows.iter().map(|r| json!({
        "id": r.id, "service_id": r.service_id, "service_name": r.service_name,
        "group_name": r.group_name, "category": r.category,
        "api_provider": r.api_provider, "api_service_id": r.api_service_id,
        "buy_price": r.buy_price.parse::<f64>().unwrap_or(0.0),
        "sell_price": r.sell_price.parse::<f64>().unwrap_or(0.0),
        "reseller_price": r.reseller_price.as_deref().and_then(|v| v.parse::<f64>().ok()).filter(|&v| v > 0.0),
        "warranty_days": r.warranty_days,
        "time_info": r.time_info, "info": r.info, "is_active": r.is_active,
        "min_qty": r.min_qty, "max_qty": r.max_qty,
        "custom_field_name": r.custom_field_name, "custom_field_regex": r.custom_field_regex,
        "custom_field_maxlen": r.custom_field_maxlen, "allow_bulk": r.allow_bulk,
        "api_type": r.api_type, "last_synced_at": r.last_synced_at,
    })).collect();

    let total_pages = ((total as f64) / (limit as f64)).ceil() as u32;

    // Active/inactive counts (unfiltered)
    let active_count: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM services WHERE is_active = true").fetch_one(&state.db).await?;
    let inactive_count: (i64,) = sqlx::query_as("SELECT COUNT(*) FROM services WHERE is_active = false").fetch_one(&state.db).await?;

    Ok(Json(json!({
        "services": services,
        "groups": groups.iter().map(|g| &g.0).collect::<Vec<_>>(),
        "total": total,
        "activeCount": active_count.0,
        "inactiveCount": inactive_count.0,
        "pagination": { "total": total, "page": page, "limit": limit, "totalPages": total_pages },
    })))
}

#[derive(sqlx::FromRow)]
struct ServiceRow {
    id: i32,
    service_id: String,
    service_name: String,
    group_name: String,
    category: Option<String>,
    api_provider: String,
    api_service_id: Option<String>,
    buy_price: String,
    sell_price: String,
    reseller_price: Option<String>,
    warranty_days: i32,
    time_info: String,
    info: Option<String>,
    is_active: bool,
    min_qty: i32,
    max_qty: String,
    custom_field_name: String,
    custom_field_regex: String,
    custom_field_maxlen: String,
    allow_bulk: bool,
    api_type: Option<String>,
    last_synced_at: Option<chrono::DateTime<chrono::Utc>>,
    #[allow(dead_code)]
    created_at: chrono::DateTime<chrono::Utc>,
    #[allow(dead_code)]
    updated_at: chrono::DateTime<chrono::Utc>,
}

// ── POST /admin/services ───────────────────────────────────────────────

#[derive(Deserialize)]
struct CreateServiceBody {
    service_id: Option<String>,
    service_name: String,
    group_name: String,
    category: Option<String>,
    api_provider: Option<String>,
    api_service_id: Option<String>,
    buy_price: Option<f64>,
    sell_price: Option<f64>,
    reseller_price: Option<f64>,
    warranty_days: Option<i32>,
    time_info: Option<String>,
    info: Option<String>,
    is_active: Option<bool>,
}

async fn create_service(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Json(body): Json<CreateServiceBody>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let sname = body.service_name.trim();
    if sname.is_empty() {
        return Err(AppError::BadRequest("Nama layanan wajib diisi".into()));
    }
    let gname = body.group_name.trim();
    if gname.is_empty() {
        return Err(AppError::BadRequest("Nama grup wajib diisi".into()));
    }

    let buy_price = body.buy_price.unwrap_or(0.0);
    let sell_price = body.sell_price.unwrap_or(0.0);
    if buy_price < 0.0 || sell_price < 0.0 {
        return Err(AppError::BadRequest("Harga tidak boleh negatif".into()));
    }
    if let Some(rp) = body.reseller_price {
        if rp < 0.0 {
            return Err(AppError::BadRequest("Harga reseller tidak boleh negatif".into()));
        }
    }
    let reseller_price = body.reseller_price.filter(|&v| v > 0.0);
    let warranty_days = body.warranty_days.unwrap_or(0);
    if !(0..=3650).contains(&warranty_days) {
        return Err(AppError::BadRequest("Durasi garansi harus antara 0 hingga 3650 hari".into()));
    }

    let sid = match &body.service_id {
        Some(s) if !s.trim().is_empty() => {
            if s.trim().contains(' ') {
                return Err(AppError::BadRequest("Service ID tidak boleh mengandung spasi".into()));
            }
            s.trim().to_string()
        }
        _ => {
            use std::time::{SystemTime, UNIX_EPOCH};
            let ts = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
            let rand: u32 = (ts & 0xFFFFF) as u32;
            format!("manual-{}-{:05x}", ts, rand)
        }
    };

    let time_info = body.time_info.as_deref().unwrap_or("");
    let info = body.info.as_deref().unwrap_or("");
    let is_active = body.is_active.unwrap_or(true);

    let result = sqlx::query_scalar::<_, i32>(
        "INSERT INTO services (service_id, service_name, group_name, category, api_provider, api_service_id, \
         buy_price, sell_price, reseller_price, warranty_days, time_info, info, is_active) \
         VALUES ($1, $2, $3, $4, $5, $6, ($7::float8)::numeric, ($8::float8)::numeric, ($9::float8)::numeric, $10, $11, $12, $13) \
         RETURNING id"
    )
    .bind(&sid).bind(sname).bind(gname)
    .bind(&body.category)
    .bind(body.api_provider.as_deref().unwrap_or("manual"))
    .bind(&body.api_service_id)
    .bind(buy_price)
    .bind(sell_price)
    .bind(reseller_price)
    .bind(warranty_days)
    .bind(time_info)
    .bind(info)
    .bind(is_active)
    .fetch_one(&state.db).await;

    match result {
        Ok(inserted_id) => Ok(Json(json!({
            "service": {
                "id": inserted_id,
                "service_id": sid,
                "service_name": sname,
                "group_name": gname,
                "category": body.category,
                "buy_price": buy_price,
                "sell_price": sell_price,
                "reseller_price": reseller_price,
                "warranty_days": warranty_days,
                "time_info": time_info,
                "info": info,
                "is_active": if is_active { 1 } else { 0 },
                "last_synced_at": null,
            }
        }))),
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("23505") || msg.contains("duplicate key") || msg.contains("unique") {
                Err(AppError::Conflict("Service ID sudah ada, gunakan ID yang berbeda".into()))
            } else {
                Err(AppError::Internal("Gagal menambahkan layanan".into()))
            }
        }
    }
}

// ── PATCH /admin/services/:id ──────────────────────────────────────────

async fn update_service(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Path(id): Path<i32>,
    Json(body): Json<serde_json::Value>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let mut sets = Vec::new();
    let mut vals: Vec<String> = Vec::new();
    let mut param_idx = 1usize;

    macro_rules! field_str {
        ($name:expr) => {
            if let Some(v) = body.get($name) {
                sets.push(format!("{} = ${}", $name, param_idx));
                param_idx += 1;
                vals.push(v.as_str().unwrap_or("").to_string());
            }
        };
    }
    macro_rules! field_num {
        ($name:expr) => {
            if let Some(v) = body.get($name) {
                let parsed = v
                    .as_f64()
                    .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()));
                match parsed {
                    Some(n) if n.is_finite() && n >= 0.0 => {
                        sets.push(format!("{} = (${}::text)::numeric", $name, param_idx));
                        param_idx += 1;
                        vals.push(n.to_string());
                    }
                    Some(_) => {
                        return Err(AppError::BadRequest("Harga tidak boleh negatif".into()));
                    }
                    None => {
                        return Err(AppError::BadRequest(format!("Format {} tidak valid", $name)));
                    }
                }
            }
        };
    }

    field_str!("service_name");
    field_str!("group_name");
    if let Some(v) = body.get("category") {
        if v.is_null() || v.as_str().map(|s| s.trim().is_empty()).unwrap_or(false) {
            sets.push("category = NULL".to_string());
        } else {
            sets.push(format!("category = ${}", param_idx));
            param_idx += 1;
            vals.push(v.as_str().unwrap_or("").to_string());
        }
    }
    field_str!("api_provider");
    field_str!("api_service_id");
    field_str!("time_info");
    field_str!("info");
    field_num!("buy_price");
    field_num!("sell_price");

    if let Some(v) = body.get("reseller_price") {
        if v.is_null() || v.as_str().map(|s| s.trim().is_empty()).unwrap_or(false) {
            sets.push("reseller_price = NULL".to_string());
        } else {
            let parsed = v.as_f64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()));
            match parsed {
                Some(n) if !n.is_finite() || n < 0.0 => {
                    return Err(AppError::BadRequest("Harga reseller tidak boleh negatif".into()));
                }
                Some(n) if n == 0.0 => {
                    sets.push("reseller_price = NULL".to_string());
                }
                Some(n) => {
                    sets.push(format!("reseller_price = (${}::text)::numeric", param_idx));
                    param_idx += 1;
                    vals.push(n.to_string());
                }
                None => {
                    return Err(AppError::BadRequest("Format harga reseller tidak valid".into()));
                }
            }
        }
    }

    if let Some(v) = body.get("warranty_days") {
        let parsed = if v.is_null() || v.as_str().map(|s| s.trim().is_empty()).unwrap_or(false) {
            Some(0i64)
        } else {
            v.as_i64()
                .or_else(|| v.as_u64().map(|n| n as i64))
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
        };
        match parsed {
            Some(n) if (0..=3650).contains(&n) => {
                sets.push(format!("warranty_days = (${}::text)::integer", param_idx));
                param_idx += 1;
                vals.push(n.to_string());
            }
            Some(_) => {
                return Err(AppError::BadRequest("Durasi garansi harus antara 0 hingga 3650 hari".into()));
            }
            None => {
                return Err(AppError::BadRequest("Format durasi garansi tidak valid".into()));
            }
        }
    }

    if let Some(v) = body.get("is_active") {
        let active = v
            .as_bool()
            .unwrap_or_else(|| v.as_i64().map(|n| n != 0).unwrap_or(false));
        sets.push(format!("is_active = (${}::text)::boolean", param_idx));
        param_idx += 1;
        vals.push(if active { "true".to_string() } else { "false".to_string() });
    }

    if sets.is_empty() {
        return Err(AppError::BadRequest("Tidak ada field yang diupdate".into()));
    }

    let sql = format!("UPDATE services SET {} WHERE id = ${}", sets.join(", "), param_idx);
    let mut q = sqlx::query(&sql);
    for v in &vals { q = q.bind(v); }
    q = q.bind(id);
    let r = q.execute(&state.db).await?;

    if r.rows_affected() == 0 {
        return Err(AppError::NotFound("Layanan tidak ditemukan".into()));
    }

    Ok(Json(json!({ "message": "Layanan berhasil diupdate" })))
}

// ── DELETE /admin/services/:id ─────────────────────────────────────────

async fn delete_service(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Path(id): Path<i32>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let r = sqlx::query("DELETE FROM services WHERE id = $1")
        .bind(id).execute(&state.db).await?;

    if r.rows_affected() == 0 {
        return Err(AppError::NotFound("Layanan tidak ditemukan".into()));
    }

    Ok(Json(json!({ "message": "Layanan berhasil dihapus" })))
}

// ── POST /admin/services/sync ──────────────────────────────────────────

async fn sync_services(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let api_services = state.ceirid.fetch_service_list().await
        .map_err(|e| AppError::Internal(format!("Gagal fetch layanan CEIR: {}", e)))?;

    let flat = crate::services::ceirid_client::flatten_services(&api_services);

    if flat.is_empty() {
        return Err(AppError::BadRequest("Tidak ada layanan dari API".into()));
    }

    let existing_ids: std::collections::HashSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT service_id FROM services"
    )
    .fetch_all(&state.db)
    .await?
    .into_iter()
    .collect();

    let mut inserted = 0usize;
    let mut updated = 0usize;

    for svc in &flat {
        if existing_ids.contains(&svc.service_id) {
            updated += 1;
        } else {
            inserted += 1;
        }
        let default_category = if svc.api_type == "roamer" { "unblock-imei" } else { "cek-imei" };
        let maxlen_str = svc.custom_field_maxlen.map(|v| v.to_string()).unwrap_or_default();
        sqlx::query(
            "INSERT INTO services (service_id, service_name, group_name, category, buy_price, time_info, \
             min_qty, max_qty, custom_field_name, custom_field_regex, custom_field_maxlen, \
             allow_bulk, api_provider, api_service_id, api_type, last_synced_at) \
             VALUES ($1, $2, $3, $4, ($5::float8)::numeric, $6, $7, $8, $9, $10, $11, $12, 'ceir', $13, $14, NOW()) \
             ON CONFLICT (service_id) DO UPDATE SET \
             service_name = EXCLUDED.service_name, group_name = EXCLUDED.group_name, \
             category = COALESCE(services.category, EXCLUDED.category), \
             buy_price = EXCLUDED.buy_price, time_info = EXCLUDED.time_info, \
             min_qty = EXCLUDED.min_qty, max_qty = EXCLUDED.max_qty, \
             custom_field_name = EXCLUDED.custom_field_name, custom_field_regex = EXCLUDED.custom_field_regex, \
             custom_field_maxlen = EXCLUDED.custom_field_maxlen, allow_bulk = EXCLUDED.allow_bulk, \
             api_provider = EXCLUDED.api_provider, api_service_id = EXCLUDED.api_service_id, api_type = EXCLUDED.api_type, \
             last_synced_at = NOW()"
        )
        .bind(&svc.service_id).bind(&svc.service_name).bind(&svc.group_name)
        .bind(default_category)
        .bind(svc.buy_price).bind(&svc.time_info)
        .bind(svc.min_qty.unwrap_or(1)).bind(svc.max_qty.as_deref().unwrap_or(""))
        .bind(svc.custom_field_name.as_deref().unwrap_or(""))
        .bind(svc.custom_field_regex.as_deref().unwrap_or(""))
        .bind(&maxlen_str)
        .bind(svc.allow_bulk.unwrap_or(false))
        .bind(&svc.service_id).bind(&svc.api_type)
        .execute(&state.db).await?;
    }

    let account = match state.ceirid.get_balance().await {
        Ok(b) => {
            let credit = b.get("data").and_then(|d| d.get("credit")).and_then(|v| v.as_f64())
                .or_else(|| b.get("credit").and_then(|v| v.as_f64()))
                .unwrap_or(0.0);
            Some(json!({ "credit": credit.to_string(), "currency": "IDR" }))
        }
        Err(_) => None,
    };

    let count = flat.len();
    Ok(Json(json!({
        "message": "Sinkronisasi CEIRID berhasil",
        "summary": {
            "totalFromApi": count,
            "synced": count,
            "inserted": inserted,
            "updated": updated,
        },
        "account": account,
    })))
}

// ── POST /admin/services/sync-ceirgo ───────────────────────────────────

async fn sync_ceirgo_services(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    if !state.ceirgo.is_configured() {
        return Err(AppError::BadRequest(
            "CEIRGO_API_KEY belum diisi di .env server".into(),
        ));
    }

    let raw_items = state
        .ceirgo
        .fetch_all_services()
        .await
        .map_err(|e| AppError::Internal(format!("Gagal fetch layanan CeirGO: {}", e)))?;

    let flat = crate::services::ceirgo_client::flatten_services(&raw_items);

    if flat.is_empty() {
        return Err(AppError::BadRequest("Tidak ada layanan dari API CeirGO".into()));
    }

    let existing_ids: std::collections::HashSet<String> =
        sqlx::query_scalar::<_, String>("SELECT service_id FROM services")
            .fetch_all(&state.db)
            .await?
            .into_iter()
            .collect();

    let mut inserted = 0usize;
    let mut updated = 0usize;

    for svc in &flat {
        if existing_ids.contains(&svc.service_id) {
            updated += 1;
        } else {
            inserted += 1;
        }
        // New CeirGO services default to is_active = false until admin sets sell_price & activates
        sqlx::query(
            "INSERT INTO services (service_id, service_name, group_name, category, buy_price, time_info, info, \
             min_qty, max_qty, custom_field_name, custom_field_regex, custom_field_maxlen, \
             allow_bulk, is_active, api_provider, api_service_id, api_type, last_synced_at) \
             VALUES ($1, $2, $3, $4, ($5::float8)::numeric, $6, $7, $8, $9, 'IMEI', '^\\d{15}$', '15', $10, false, 'ceirgo', $11, $12, NOW()) \
             ON CONFLICT (service_id) DO UPDATE SET \
             service_name = EXCLUDED.service_name, \
             category = COALESCE(services.category, EXCLUDED.category), \
             buy_price = EXCLUDED.buy_price, time_info = EXCLUDED.time_info, \
             info = CASE WHEN COALESCE(services.info, '') = '' THEN EXCLUDED.info ELSE services.info END, \
             min_qty = EXCLUDED.min_qty, max_qty = EXCLUDED.max_qty, \
             allow_bulk = EXCLUDED.allow_bulk, \
             api_provider = EXCLUDED.api_provider, api_service_id = EXCLUDED.api_service_id, api_type = EXCLUDED.api_type, \
             last_synced_at = NOW()"
        )
        .bind(&svc.service_id)
        .bind(&svc.service_name)
        .bind(&svc.group_name)
        .bind(&svc.default_category)
        .bind(svc.buy_price)
        .bind(&svc.time_info)
        .bind(&svc.info)
        .bind(svc.min_qty)
        .bind(&svc.max_qty)
        .bind(svc.allow_bulk)
        .bind(&svc.api_service_id)
        .bind(&svc.api_type)
        .execute(&state.db)
        .await?;
    }

    let account = match state.ceirgo.get_balance().await {
        Ok(b) => Some(json!({
            "balance": b.balance,
            "reserved": b.reserved,
            "currency": "IDR",
        })),
        Err(_) => None,
    };

    let count = flat.len();
    Ok(Json(json!({
        "message": "Sinkronisasi CeirGO berhasil",
        "summary": {
            "totalFromApi": count,
            "synced": count,
            "inserted": inserted,
            "updated": updated,
        },
        "account": account,
    })))
}

// ── GET /admin/services/sync-status (FIXED: added auth) ───────────────

async fn sync_status(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let row: Option<(Option<chrono::DateTime<chrono::Utc>>, i64)> = sqlx::query_as(
        "SELECT MAX(last_synced_at), COUNT(*) FROM services"
    ).fetch_optional(&state.db).await?;

    let (last_synced, total) = row.unwrap_or((None, 0));
    let (is_stale, minutes_ago) = match last_synced {
        Some(ls) => {
            let diff = chrono::Utc::now() - ls;
            let mins = diff.num_minutes();
            (diff.num_hours() >= 1 || total == 0, Some(mins))
        }
        None => (true, None),
    };

    Ok(Json(json!({
        "lastSynced": last_synced.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
        "total": total,
        "isStale": is_stale,
        "minutesAgo": minutes_ago,
    })))
}

// ── PATCH /admin/services/batch (FIXED: added auth) ────────────────────

#[derive(Deserialize)]
struct BatchUpdateBody {
    ids: Vec<i32>,
    is_active: bool,
}

async fn batch_update_services(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Json(body): Json<BatchUpdateBody>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    if body.ids.is_empty() {
        return Err(AppError::BadRequest("ids harus berupa array dan tidak boleh kosong".into()));
    }

    let r = sqlx::query("UPDATE services SET is_active = $1 WHERE id = ANY($2)")
        .bind(body.is_active)
        .bind(&body.ids)
        .execute(&state.db)
        .await?;

    Ok(Json(json!({ "ok": true, "affectedRows": r.rows_affected() })))
}

// ── DELETE /admin/services/batch (FIXED: added auth) ───────────────────

#[derive(Deserialize)]
struct BatchDeleteBody {
    ids: Vec<i32>,
}

async fn batch_delete_services(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Json(body): Json<BatchDeleteBody>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    if body.ids.is_empty() {
        return Err(AppError::BadRequest("ids harus berupa array dan tidak boleh kosong".into()));
    }

    let r = sqlx::query("DELETE FROM services WHERE id = ANY($1)")
        .bind(&body.ids)
        .execute(&state.db)
        .await?;

    Ok(Json(json!({ "ok": true, "affectedRows": r.rows_affected() })))
}

// ── GET /admin/users ───────────────────────────────────────────────────

#[derive(Deserialize)]
struct UsersQuery {
    role: Option<String>,
    search: Option<String>,
    page: Option<u32>,
    limit: Option<u32>,
}

async fn get_users(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Query(q): Query<UsersQuery>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(10).min(100);
    let offset = (page - 1) * limit;

    let mut conditions = Vec::new();
    let mut params: Vec<String> = Vec::new();
    let mut param_idx = 1usize;

    if let Some(ref r) = q.role {
        if r != "ALL" {
            conditions.push(format!("role = ${}", param_idx));
            param_idx += 1;
            params.push(r.clone());
        }
    }
    if let Some(ref s) = q.search {
        if !s.is_empty() {
            conditions.push(format!(
                "(username ILIKE ${} OR email ILIKE ${})",
                param_idx,
                param_idx + 1
            ));
            param_idx += 2;
            let pat = format!("%{}%", s);
            params.push(pat.clone());
            params.push(pat);
        }
    }

    let where_clause = if conditions.is_empty() { String::new() } else { format!("WHERE {}", conditions.join(" AND ")) };

    // Count total
    let count_sql = format!("SELECT COUNT(*) FROM users {}", where_clause);
    let mut count_q = sqlx::query_as::<_, (i64,)>(&count_sql);
    for p in &params { count_q = count_q.bind(p); }
    let (total,) = count_q.fetch_one(&state.db).await?;

    let sql = format!(
        "SELECT id, nama, username, email, no_hp, role, balance, status, last_login_at, created_at, updated_at \
         FROM users {} \
         ORDER BY CASE role WHEN 'superadmin' THEN 1 WHEN 'admin' THEN 2 WHEN 'reseller' THEN 3 WHEN 'user' THEN 4 ELSE 5 END, created_at DESC \
         LIMIT ${} OFFSET ${}",
        where_clause,
        param_idx,
        param_idx + 1
    );

    let mut query = sqlx::query_as::<_, UserRow>(&sql);
    for p in &params { query = query.bind(p); }
    query = query.bind(limit as i64).bind(offset as i64);
    let rows: Vec<UserRow> = query.fetch_all(&state.db).await?;

    let users: Vec<serde_json::Value> = rows.iter().map(|r| json!({
        "id": r.id, "nama": r.nama, "username": r.username, "email": r.email,
        "no_hp": r.no_hp, "role": r.role, "balance": r.balance, "status": r.status,
        "last_login_at": r.last_login_at.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
        "created_at": r.created_at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        "updated_at": r.updated_at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
    })).collect();

    let total_pages = ((total as f64) / (limit as f64)).ceil() as u32;

    Ok(Json(json!({
        "users": users,
        "total": total,
        "pagination": { "total": total, "page": page, "limit": limit, "totalPages": total_pages }
    })))
}

#[derive(sqlx::FromRow)]
struct UserRow {
    id: i32,
    nama: String,
    username: String,
    email: String,
    no_hp: String,
    role: String,
    balance: i64,
    status: String,
    last_login_at: Option<chrono::DateTime<chrono::Utc>>,
    created_at: chrono::DateTime<chrono::Utc>,
    updated_at: chrono::DateTime<chrono::Utc>,
}

// ── POST /admin/users ──────────────────────────────────────────────────

#[derive(Deserialize)]
struct CreateUserBody {
    username: String,
    email: String,
    password: String,
    role: Option<String>,
    status: Option<String>,
    no_hp: Option<String>,
}

async fn create_user(
    State(state): State<Arc<AppState>>,
    caller: CurrentUser,
    Json(body): Json<CreateUserBody>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&caller) {
        return Err(AppError::Forbidden);
    }

    if body.username.is_empty() || body.email.is_empty() || body.password.is_empty() {
        return Err(AppError::BadRequest("Username, email, dan password wajib diisi".into()));
    }
    if body.password.len() < 6 {
        return Err(AppError::BadRequest("Password minimal 6 karakter".into()));
    }

    let requested_role = body.role.as_deref().unwrap_or("user");
    if requested_role == "superadmin" {
        return Err(AppError::Forbidden);
    }
    if caller.role == UserRole::Admin && requested_role != "user" {
        return Err(AppError::BadRequest("Admin hanya dapat menambahkan pengguna dengan role user".into()));
    }

    let phone = body.no_hp.as_deref().unwrap_or("").to_string();
    let phone = if phone.is_empty() {
        format!("0{}", &chrono::Utc::now().timestamp_millis().to_string()[..11])
    } else {
        phone
    };

    // Check duplicates
    let dup: Option<(i32, String, String)> = sqlx::query_as(
        "SELECT id, email, username FROM users WHERE LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($2) OR no_hp = $3 LIMIT 1"
    ).bind(&body.email).bind(&body.username).bind(&phone).fetch_optional(&state.db).await?;

    if let Some((_, dup_email, dup_username)) = dup {
        if dup_email.eq_ignore_ascii_case(&body.email) {
            return Err(AppError::Conflict("Email sudah terdaftar".into()));
        }
        if dup_username.eq_ignore_ascii_case(&body.username) {
            return Err(AppError::Conflict("Username sudah terdaftar".into()));
        }
        return Err(AppError::Conflict("Nomor HP sudah terdaftar".into()));
    }

    let hashed = crate::middleware::auth::hash_password(&body.password)?;
    let user_status = body.status.as_deref().unwrap_or("active");

    sqlx::query(
        "INSERT INTO users (nama, username, email, no_hp, password, role, status, email_verified) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, true)"
    )
    .bind(&body.username).bind(&body.username).bind(&body.email)
    .bind(&phone).bind(&hashed).bind(requested_role).bind(user_status)
    .execute(&state.db).await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("23505") || msg.contains("duplicate key") || msg.contains("unique") {
            AppError::Conflict("Email, username, atau nomor HP sudah terdaftar".into())
        } else {
            AppError::Internal("Gagal menambahkan pengguna".into())
        }
    })?;

    Ok(Json(json!({
        "message": "Pengguna berhasil ditambahkan",
        "user": { "username": body.username, "email": body.email, "role": requested_role, "status": user_status },
    })))
}

// ── PATCH /admin/users/:id ─────────────────────────────────────────────

async fn update_user(
    State(state): State<Arc<AppState>>,
    caller: CurrentUser,
    Path(id): Path<i32>,
    Json(body): Json<serde_json::Value>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&caller) {
        return Err(AppError::Forbidden);
    }

    let _is_superadmin = caller.role == UserRole::Superadmin;
    let is_admin_role = caller.role == UserRole::Admin;

    let target: Option<(i32, String)> = sqlx::query_as(
        "SELECT id, role FROM users WHERE id = $1 LIMIT 1"
    ).bind(id).fetch_optional(&state.db).await?;

    let (_, target_role) = target.ok_or_else(|| AppError::NotFound("Pengguna tidak ditemukan".into()))?;

    if target_role == "superadmin" && caller.id != id {
        return Err(AppError::Forbidden);
    }

    let mut sets = Vec::new();
    let mut vals: Vec<String> = Vec::new();
    let mut param_idx = 1usize;

    if let Some(role) = body.get("role").and_then(|v| v.as_str()) {
        let valid = ["user", "reseller", "admin"];
        if !valid.contains(&role) {
            return Err(AppError::BadRequest("Role tidak valid".into()));
        }
        if is_admin_role {
            return Err(AppError::BadRequest("Admin tidak memiliki izin untuk mengubah role".into()));
        }
        if role == "superadmin" {
            return Err(AppError::BadRequest("Tidak dapat menetapkan role superadmin".into()));
        }
        sets.push(format!("role = ${}", param_idx));
        param_idx += 1;
        vals.push(role.to_string());
    }

    if let Some(status) = body.get("status").and_then(|v| v.as_str()) {
        let valid = ["active", "inactive"];
        if !valid.contains(&status) {
            return Err(AppError::BadRequest("Status tidak valid".into()));
        }
        if is_admin_role && target_role != "user" {
            return Err(AppError::BadRequest("Admin hanya dapat mengubah status pengguna biasa".into()));
        }
        sets.push(format!("status = ${}", param_idx));
        param_idx += 1;
        vals.push(status.to_string());
    }

    if let Some(username) = body.get("username").and_then(|v| v.as_str()) {
        let dup: Option<(i32,)> = sqlx::query_as(
            "SELECT id FROM users WHERE LOWER(username) = LOWER($1) AND id != $2 LIMIT 1"
        ).bind(username).bind(id).fetch_optional(&state.db).await?;
        if dup.is_some() {
            return Err(AppError::Conflict("Username sudah digunakan".into()));
        }
        sets.push(format!("username = ${}", param_idx));
        param_idx += 1;
        vals.push(username.to_string());
    }

    if let Some(email) = body.get("email").and_then(|v| v.as_str()) {
        let email_re = regex_lite::Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").unwrap();
        if !email_re.is_match(email) {
            return Err(AppError::BadRequest("Format email tidak valid".into()));
        }
        let dup: Option<(i32,)> = sqlx::query_as(
            "SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id != $2 LIMIT 1"
        ).bind(email).bind(id).fetch_optional(&state.db).await?;
        if dup.is_some() {
            return Err(AppError::Conflict("Email sudah digunakan".into()));
        }
        sets.push(format!("email = ${}", param_idx));
        param_idx += 1;
        vals.push(email.to_string());
    }

    if sets.is_empty() {
        return Err(AppError::BadRequest("Tidak ada field yang diupdate".into()));
    }

    let sql = format!("UPDATE users SET {} WHERE id = ${}", sets.join(", "), param_idx);
    let mut q = sqlx::query(&sql);
    for v in &vals { q = q.bind(v); }
    q = q.bind(id);
    q.execute(&state.db).await?;

    Ok(Json(json!({ "message": "Pengguna berhasil diupdate" })))
}

// ── DELETE /admin/users/:id ────────────────────────────────────────────

async fn delete_user(
    State(state): State<Arc<AppState>>,
    caller: CurrentUser,
    Path(id): Path<i32>,
) -> AppResult<Json<serde_json::Value>> {
    if caller.role != UserRole::Superadmin {
        return Err(AppError::BadRequest("Hanya superadmin yang dapat menghapus pengguna".into()));
    }

    let target: Option<(String,)> = sqlx::query_as(
        "SELECT role FROM users WHERE id = $1 LIMIT 1"
    ).bind(id).fetch_optional(&state.db).await?;

    let (target_role,) = target.ok_or_else(|| AppError::NotFound("Pengguna tidak ditemukan".into()))?;

    if target_role == "superadmin" {
        return Err(AppError::BadRequest("Tidak dapat menghapus akun superadmin".into()));
    }

    sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(id).execute(&state.db).await?;

    Ok(Json(json!({ "message": "Pengguna berhasil dihapus" })))
}

// ── GET /admin/transactions ────────────────────────────────────────────

#[derive(Deserialize)]
struct TransactionsQuery {
    page: Option<u32>,
    limit: Option<u32>,
    search: Option<String>,
    #[serde(rename = "type")]
    tx_type: Option<String>,
}

async fn get_transactions(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Query(q): Query<TransactionsQuery>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    // Fetch all LUNAS QRIS payments + paid BALANCE orders for summary calculation
    let rows: Vec<TransactionRow> = sqlx::query_as(
        "SELECT * FROM ( \
           SELECT p.payment_id, p.order_id, p.total_amount::text AS total_amount, \
                  COALESCE(p.payment_type, 'QRIS') AS payment_type, \
                  p.confirmed_at, p.created_at, o.service_name, \
                  o.imei_list::text AS imei_list, s.buy_price::text AS buy_price \
           FROM payments p JOIN orders o ON o.order_id = p.order_id \
           JOIN services s ON s.service_id = o.service_id \
           WHERE p.status = 'LUNAS' \
           UNION ALL \
           SELECT CONCAT('BAL-', o.order_id) AS payment_id, o.order_id, \
                  o.total_price::text AS total_amount, \
                  'SALDO' AS payment_type, \
                  o.created_at AS confirmed_at, o.created_at, o.service_name, \
                  o.imei_list::text AS imei_list, s.buy_price::text AS buy_price \
           FROM orders o JOIN services s ON s.service_id = o.service_id \
           WHERE o.payment_method = 'BALANCE' AND o.status IN ('PENDING', 'PROCESSING', 'SUCCESS') \
         ) tx \
         ORDER BY COALESCE(tx.confirmed_at, tx.created_at) DESC"
    ).fetch_all(&state.db).await?;

    // Build all transactions with stable IDs based on payment_id
    let mut all_transactions = Vec::new();

    for r in &rows {
        let imei_count = r.imei_list.as_deref()
            .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
            .map(|v| v.len())
            .unwrap_or(1);

        let payment_type = r.payment_type.as_deref().unwrap_or("QRIS");
        let date = r.confirmed_at.unwrap_or(r.created_at);
        let date_str = date.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
        let total_amount: f64 = r.total_amount.parse().unwrap_or(0.0);
        let buy_price: f64 = r.buy_price.parse().unwrap_or(0.0);

        let imei_suffix = if imei_count > 1 { format!(" ({} IMEI)", imei_count) } else { String::new() };

        all_transactions.push(json!({
            "id": format!("{}-IN", r.payment_id),
            "type": "IN",
            "description": format!("Pembayaran {} — {}{}", payment_type, r.service_name, imei_suffix),
            "relatedOrder": r.order_id,
            "amount": total_amount,
            "date": date_str,
        }));

        let seller_cost = buy_price * imei_count as f64;
        if seller_cost > 0.0 {
            let cost_suffix = if imei_count > 1 {
                format!(" ({} IMEI × {})", imei_count, buy_price as i64)
            } else { String::new() };
            all_transactions.push(json!({
                "id": format!("{}-OUT", r.payment_id),
                "type": "OUT",
                "description": format!("Setoran ke Seller — {}{}", r.service_name, cost_suffix),
                "relatedOrder": r.order_id,
                "amount": seller_cost,
                "date": date_str,
            }));
        }
    }

    // Summary from all data
    let total_in: f64 = all_transactions.iter().filter(|t| t["type"] == "IN").map(|t| t["amount"].as_f64().unwrap_or(0.0)).sum();
    let total_out: f64 = all_transactions.iter().filter(|t| t["type"] == "OUT").map(|t| t["amount"].as_f64().unwrap_or(0.0)).sum();

    // Filter
    let filtered: Vec<&serde_json::Value> = all_transactions.iter().filter(|t| {
        let match_type = match q.tx_type.as_deref() {
            Some("IN") => t["type"] == "IN",
            Some("OUT") => t["type"] == "OUT",
            _ => true,
        };
        let match_search = match q.search.as_deref() {
            Some(s) if !s.is_empty() => {
                let sl = s.to_lowercase();
                t["id"].as_str().map(|v| v.to_lowercase().contains(&sl)).unwrap_or(false)
                    || t["description"].as_str().map(|v| v.to_lowercase().contains(&sl)).unwrap_or(false)
                    || t["relatedOrder"].as_str().map(|v| v.to_lowercase().contains(&sl)).unwrap_or(false)
            }
            _ => true,
        };
        match_type && match_search
    }).collect();

    // Paginate
    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(20).min(100);
    let total = filtered.len() as u32;
    let total_pages = ((total as f64) / (limit as f64)).ceil() as u32;
    let offset = ((page - 1) * limit) as usize;
    let paged: Vec<&serde_json::Value> = filtered.into_iter().skip(offset).take(limit as usize).collect();

    Ok(Json(json!({
        "transactions": paged,
        "summary": { "totalIn": total_in, "totalOut": total_out, "profit": total_in - total_out },
        "pagination": { "total": total, "page": page, "limit": limit, "totalPages": total_pages },
    })))
}

#[derive(sqlx::FromRow)]
struct TransactionRow {
    payment_id: String,
    order_id: String,
    total_amount: String,
    payment_type: Option<String>,
    confirmed_at: Option<chrono::DateTime<chrono::Utc>>,
    created_at: chrono::DateTime<chrono::Utc>,
    service_name: String,
    imei_list: Option<String>,
    buy_price: String,
}

// ── GET /admin/info (reseller only) ────────────────────────────────────

async fn get_info(
    State(state): State<Arc<AppState>>,
    caller: CurrentUser,
) -> AppResult<Json<serde_json::Value>> {
    // Verify from DB — reseller only
    let row: Option<(String, String)> = sqlx::query_as(
        "SELECT role, status FROM users WHERE id = $1 LIMIT 1"
    ).bind(caller.id).fetch_optional(&state.db).await?;

    let (role, status) = row.ok_or(AppError::Unauthorized)?;
    if status != "active" || role != "reseller" {
        return Err(AppError::Forbidden);
    }

    let (active_users,): (i64,) = sqlx::query_as(
        "SELECT COUNT(*) FROM users WHERE status = 'active' AND role = 'user'"
    ).fetch_one(&state.db).await?;

    let ceir_balance: Option<f64> = match state.ceirid.get_balance().await {
        Ok(b) => b.get("data").and_then(|d| d.get("credit")).and_then(|v| v.as_f64())
            .or_else(|| b.get("credit").and_then(|v| v.as_f64())),
        Err(e) => { tracing::error!("getBalance failed: {}", e); None }
    };

    Ok(Json(json!({ "activeUsers": active_users, "ceirBalance": ceir_balance })))
}

// ── POST /admin/users/{id}/balance ────────────────────────────────────

#[derive(Deserialize)]
struct AdjustBalanceBody {
    action: String,
    amount: i64,
    note: String,
}

async fn adjust_user_balance(
    State(state): State<Arc<AppState>>,
    caller: CurrentUser,
    Path(id): Path<i32>,
    Json(body): Json<AdjustBalanceBody>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&caller) {
        return Err(AppError::Forbidden);
    }

    let is_credit = match body.action.trim().to_uppercase().as_str() {
        "CREDIT" => true,
        "DEBIT" => false,
        _ => return Err(AppError::BadRequest("Action harus CREDIT atau DEBIT".into())),
    };

    let result = crate::services::wallet_service::admin_adjust_balance(
        &state,
        id,
        caller.id,
        is_credit,
        body.amount,
        &body.note,
    )
    .await?;

    Ok(Json(result))
}

// ── GET /admin/wallet/topups ──────────────────────────────────────────

#[derive(Deserialize)]
struct AdminTopupsQuery {
    page: Option<u32>,
    limit: Option<u32>,
    status: Option<String>,
    method: Option<String>,
    search: Option<String>,
    #[serde(rename = "userId")]
    user_id: Option<i32>,
}

#[derive(sqlx::FromRow)]
struct AdminTopupRow {
    id: i32,
    topup_id: String,
    invoice_number: String,
    user_id: i32,
    username: String,
    user_email: String,
    user_role: String,
    method: String,
    amount: i64,
    fee: i64,
    total_amount: i64,
    status: String,
    payer_issuer: Option<String>,
    note: Option<String>,
    created_by: Option<i32>,
    created_by_username: Option<String>,
    confirmed_at: Option<chrono::DateTime<chrono::Utc>>,
    expires_at: Option<chrono::DateTime<chrono::Utc>>,
    created_at: chrono::DateTime<chrono::Utc>,
}

async fn get_wallet_topups(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Query(q): Query<AdminTopupsQuery>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(20).clamp(1, 100);
    let offset = (page - 1) * limit;

    let mut conditions: Vec<String> = Vec::new();
    let mut params: Vec<String> = Vec::new();
    let mut param_idx = 1usize;

    if let Some(ref st) = q.status {
        if !st.is_empty() && st != "ALL" {
            conditions.push(format!("t.status = ${}", param_idx));
            param_idx += 1;
            params.push(st.clone());
        }
    }
    if let Some(ref m) = q.method {
        if !m.is_empty() && m != "ALL" {
            conditions.push(format!("t.method = ${}", param_idx));
            param_idx += 1;
            params.push(m.clone());
        }
    }
    if let Some(uid) = q.user_id {
        conditions.push(format!("t.user_id = (${}::text)::integer", param_idx));
        param_idx += 1;
        params.push(uid.to_string());
    }
    if let Some(ref s) = q.search {
        let s = s.trim();
        if !s.is_empty() {
            conditions.push(format!(
                "(t.topup_id ILIKE ${} OR t.invoice_number ILIKE ${} OR u.username ILIKE ${} OR u.email ILIKE ${} OR t.note ILIKE ${})",
                param_idx,
                param_idx + 1,
                param_idx + 2,
                param_idx + 3,
                param_idx + 4
            ));
            param_idx += 5;
            let pat = format!("%{}%", s);
            for _ in 0..5 {
                params.push(pat.clone());
            }
        }
    }

    let where_clause = if conditions.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conditions.join(" AND "))
    };

    let count_sql = format!(
        "SELECT COUNT(*) FROM topups t JOIN users u ON u.id = t.user_id {}",
        where_clause
    );
    let mut count_q = sqlx::query_as::<_, (i64,)>(&count_sql);
    for p in &params {
        count_q = count_q.bind(p);
    }
    let (total,) = count_q.fetch_one(&state.db).await?;

    let list_sql = format!(
        "SELECT t.id, t.topup_id, t.invoice_number, t.user_id, u.username, u.email AS user_email, u.role AS user_role, \
         t.method, t.amount, t.fee, t.total_amount, t.status, t.payer_issuer, t.note, \
         t.created_by, a.username AS created_by_username, t.confirmed_at, t.expires_at, t.created_at \
         FROM topups t \
         JOIN users u ON u.id = t.user_id \
         LEFT JOIN users a ON a.id = t.created_by \
         {} ORDER BY t.created_at DESC LIMIT ${} OFFSET ${}",
        where_clause,
        param_idx,
        param_idx + 1
    );
    let mut list_q = sqlx::query_as::<_, AdminTopupRow>(&list_sql);
    for p in &params {
        list_q = list_q.bind(p);
    }
    list_q = list_q.bind(limit as i64).bind(offset as i64);
    let rows = list_q.fetch_all(&state.db).await?;

    let (total_user_balance,): (i64,) = sqlx::query_as(
        "SELECT COALESCE(SUM(balance), 0)::bigint FROM users"
    )
    .fetch_one(&state.db)
    .await?;

    let (total_topup_lunas, total_topup_count): (i64, i64) = sqlx::query_as(
        "SELECT COALESCE(SUM(amount), 0)::bigint, COUNT(*) FROM topups WHERE status = 'LUNAS'"
    )
    .fetch_one(&state.db)
    .await?;

    let topups: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.id,
                "topupId": r.topup_id,
                "invoiceNumber": r.invoice_number,
                "userId": r.user_id,
                "username": r.username,
                "userEmail": r.user_email,
                "userRole": r.user_role,
                "method": r.method,
                "amount": r.amount,
                "fee": r.fee,
                "totalAmount": r.total_amount,
                "status": r.status,
                "payerIssuer": r.payer_issuer,
                "note": r.note,
                "createdBy": r.created_by,
                "createdByUsername": r.created_by_username,
                "confirmedAt": r.confirmed_at.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
                "expiresAt": r.expires_at.map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
                "createdAt": r.created_at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
            })
        })
        .collect();

    let total_pages = ((total as f64) / (limit as f64)).ceil() as u32;

    Ok(Json(json!({
        "topups": topups,
        "summary": {
            "totalUserBalance": total_user_balance,
            "totalTopupLunas": total_topup_lunas,
            "totalTopupCount": total_topup_count,
        },
        "pagination": {
            "total": total,
            "page": page,
            "limit": limit,
            "totalPages": total_pages,
        }
    })))
}

// ── GET /admin/wallet/transactions ────────────────────────────────────

#[derive(Deserialize)]
struct AdminWalletTxQuery {
    page: Option<u32>,
    limit: Option<u32>,
    #[serde(rename = "type")]
    tx_type: Option<String>,
    direction: Option<String>,
    category: Option<String>,
    search: Option<String>,
    #[serde(rename = "userId")]
    user_id: Option<i32>,
}

#[derive(sqlx::FromRow)]
struct AdminWalletTxRow {
    id: i64,
    user_id: i32,
    username: String,
    user_email: String,
    user_role: String,
    tx_type: String,
    direction: String,
    service_category: String,
    amount: i64,
    balance_before: i64,
    balance_after: i64,
    reference_id: String,
    title: String,
    description: Option<String>,
    created_by: Option<i32>,
    created_by_username: Option<String>,
    created_at: chrono::DateTime<chrono::Utc>,
}

async fn get_wallet_transactions(
    State(state): State<Arc<AppState>>,
    user: CurrentUser,
    Query(q): Query<AdminWalletTxQuery>,
) -> AppResult<Json<serde_json::Value>> {
    if !is_admin(&user) {
        return Err(AppError::Forbidden);
    }

    let page = q.page.unwrap_or(1).max(1);
    let limit = q.limit.unwrap_or(20).clamp(1, 100);
    let offset = (page - 1) * limit;

    let mut conditions: Vec<String> = Vec::new();
    let mut params: Vec<String> = Vec::new();
    let mut param_idx = 1usize;

    if let Some(ref t) = q.tx_type {
        if !t.is_empty() && t != "ALL" {
            conditions.push(format!("wt.type = ${}", param_idx));
            param_idx += 1;
            params.push(t.clone());
        }
    }
    if let Some(ref d) = q.direction {
        if !d.is_empty() && d != "ALL" {
            conditions.push(format!("wt.direction = ${}", param_idx));
            param_idx += 1;
            params.push(d.clone());
        }
    }
    if let Some(ref c) = q.category {
        if !c.is_empty() && c != "ALL" {
            conditions.push(format!("wt.service_category = ${}", param_idx));
            param_idx += 1;
            params.push(c.clone());
        }
    }
    if let Some(uid) = q.user_id {
        conditions.push(format!("wt.user_id = (${}::text)::integer", param_idx));
        param_idx += 1;
        params.push(uid.to_string());
    }
    if let Some(ref s) = q.search {
        let s = s.trim();
        if !s.is_empty() {
            conditions.push(format!(
                "(wt.reference_id ILIKE ${} OR wt.title ILIKE ${} OR wt.description ILIKE ${} OR u.username ILIKE ${} OR u.email ILIKE ${})",
                param_idx,
                param_idx + 1,
                param_idx + 2,
                param_idx + 3,
                param_idx + 4
            ));
            param_idx += 5;
            let pat = format!("%{}%", s);
            for _ in 0..5 {
                params.push(pat.clone());
            }
        }
    }

    let where_clause = if conditions.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conditions.join(" AND "))
    };

    let count_sql = format!(
        "SELECT COUNT(*) FROM wallet_transactions wt JOIN users u ON u.id = wt.user_id {}",
        where_clause
    );
    let mut count_q = sqlx::query_as::<_, (i64,)>(&count_sql);
    for p in &params {
        count_q = count_q.bind(p);
    }
    let (total,) = count_q.fetch_one(&state.db).await?;

    let list_sql = format!(
        "SELECT wt.id, wt.user_id, u.username, u.email AS user_email, u.role AS user_role, \
         wt.type AS tx_type, wt.direction, wt.service_category, wt.amount, \
         wt.balance_before, wt.balance_after, wt.reference_id, wt.title, wt.description, \
         wt.created_by, a.username AS created_by_username, wt.created_at \
         FROM wallet_transactions wt \
         JOIN users u ON u.id = wt.user_id \
         LEFT JOIN users a ON a.id = wt.created_by \
         {} ORDER BY wt.created_at DESC, wt.id DESC LIMIT ${} OFFSET ${}",
        where_clause,
        param_idx,
        param_idx + 1
    );
    let mut list_q = sqlx::query_as::<_, AdminWalletTxRow>(&list_sql);
    for p in &params {
        list_q = list_q.bind(p);
    }
    list_q = list_q.bind(limit as i64).bind(offset as i64);
    let rows = list_q.fetch_all(&state.db).await?;

    let (total_user_balance,): (i64,) = sqlx::query_as(
        "SELECT COALESCE(SUM(balance), 0)::bigint FROM users"
    )
    .fetch_one(&state.db)
    .await?;

    let transactions: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.id,
                "userId": r.user_id,
                "username": r.username,
                "userEmail": r.user_email,
                "userRole": r.user_role,
                "type": r.tx_type,
                "direction": r.direction,
                "serviceCategory": r.service_category,
                "amount": r.amount,
                "balanceBefore": r.balance_before,
                "balanceAfter": r.balance_after,
                "referenceId": r.reference_id,
                "title": r.title,
                "description": r.description,
                "createdBy": r.created_by,
                "createdByUsername": r.created_by_username,
                "createdAt": r.created_at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
            })
        })
        .collect();

    let total_pages = ((total as f64) / (limit as f64)).ceil() as u32;

    Ok(Json(json!({
        "transactions": transactions,
        "summary": {
            "totalUserBalance": total_user_balance,
        },
        "pagination": {
            "total": total,
            "page": page,
            "limit": limit,
            "totalPages": total_pages,
        }
    })))
}
