use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use chrono::{DateTime, Utc};
use rust_decimal::Decimal;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::Type, PartialEq)]
#[sqlx(type_name = "text")]
pub enum PaymentStatus {
    MENUNGGU,
    LUNAS,
    KADALUARSA,
    GAGAL,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Payment {
    pub id: i32,
    pub payment_id: String,
    pub order_id: String,
    pub amount: Decimal,
    pub fee: Decimal,
    pub total_amount: Decimal,
    pub qris_id: Option<String>,
    pub trx_id: Option<String>,
    pub qr_image: Option<String>,
    pub qris_url: Option<String>,
    pub gopay_transaction_id: Option<String>,
    pub payer_issuer: Option<String>,
    pub payment_type: Option<String>,
    pub status: PaymentStatus,
    pub confirmed_at: Option<DateTime<Utc>>,
    pub expires_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

