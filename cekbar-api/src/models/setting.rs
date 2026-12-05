use serde::Serialize;
use sqlx::FromRow;
use chrono::{DateTime, Utc};

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct SystemSetting {
    pub key_name: String,
    pub value: String,
    pub updated_at: DateTime<Utc>,
}

