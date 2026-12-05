use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use chrono::{DateTime, Utc};
use rust_decimal::Decimal;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::Type, PartialEq)]
#[sqlx(type_name = "text")]
pub enum OrderStatus {
    PENDING_PAYMENT,
    PENDING,
    PROCESSING,
    SUCCESS,
    FAILED,
    EXPIRED,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Order {
    pub id: i32,
    pub order_id: String,
    pub user_id: i32,
    pub service_id: String,
    pub service_name: String,
    pub imei_list: serde_json::Value,
    pub total_price: Decimal,
    pub payment_method: String,
    pub status: OrderStatus,
    pub dhru_order_id: Option<String>,
    pub ceir_order_id: Option<String>,
    pub roamer_months: Option<i16>,
    pub warranty_days: i32,
    pub status_note: Option<String>,
    pub unit_price: Decimal,
    pub results: Option<serde_json::Value>,
    pub is_direct_order: bool,
    pub is_manual_order: bool,
    pub admin_note: Option<String>,
    pub processed_by: Option<i32>,
    pub processed_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
    pub warranty_expires_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}
