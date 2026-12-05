use serde::Serialize;
use sqlx::FromRow;
use chrono::{DateTime, Utc};
use rust_decimal::Decimal;

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Service {
    pub id: i32,
    pub service_id: String,
    pub service_name: String,
    pub group_name: String,
    pub category: Option<String>,
    pub api_provider: String,
    pub api_service_id: Option<String>,
    pub api_type: Option<String>,
    pub buy_price: Decimal,
    pub sell_price: Decimal,
    pub reseller_price: Option<Decimal>,
    pub warranty_days: i32,
    pub time_info: String,
    pub info: Option<String>,
    pub min_qty: i32,
    pub max_qty: String,
    pub custom_field_name: String,
    pub custom_field_regex: String,
    pub custom_field_maxlen: String,
    pub allow_bulk: bool,
    pub is_active: bool,
    pub last_synced_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}
