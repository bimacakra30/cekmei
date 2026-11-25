use std::time::Duration;
use reqwest::Client;
use serde_json::json;

use crate::config::AppConfig;
use crate::error::{AppError, AppResult};

pub struct CeiridClient {
    client: Client,
    base_url: String,
    api_key: String,
}

impl CeiridClient {
    pub fn new(config: &AppConfig) -> Self {
        let client = Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .expect("Failed to build HTTP client");

        Self {
            client,
            base_url: config.ceirid_api_url.clone(),
            api_key: config.ceirid_api_key.clone(),
        }
    }

    async fn fetch(&self, method: &str, path: &str, body: Option<serde_json::Value>) -> AppResult<serde_json::Value> {
        let url = format!("{}{}", self.base_url.trim_end_matches('/'), path);
        let max_retries = if method == "GET" { 2 } else { 0 };

        for attempt in 0..=max_retries {
            let mut req = match method {
                "POST" => self.client.post(&url),
                _ => self.client.get(&url),
            };

            req = req.header("X-Api-Key", &self.api_key);

            if let Some(ref b) = body {
                req = req
                    .header("Content-Type", "application/json")
                    .json(b);
            }

            let res = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    if method == "GET" && attempt < max_retries {
                        tokio::time::sleep(Duration::from_millis(1000 * (1 << attempt))).await;
                        continue;
                    }
                    return Err(AppError::Reqwest(e));
                }
            };

            let status = res.status();
            let raw_text = res.text().await.unwrap_or_default();
            let json_body: serde_json::Value = serde_json::from_str(&raw_text).unwrap_or_else(|_| json!({}));

            let has_error_code = json_body
                .get("error_code")
                .and_then(|v| v.as_str())
                .map(|s| !s.is_empty())
                .unwrap_or(false);
            let explicit_fail = json_body.get("success") == Some(&serde_json::Value::Bool(false))
                || json_body.get("status") == Some(&serde_json::Value::Bool(false));

            if !status.is_success() || has_error_code || explicit_fail {
                let retryable = status.as_u16() == 500 || status.as_u16() == 503;
                if method == "GET" && retryable && attempt < max_retries {
                    tokio::time::sleep(Duration::from_millis(1000 * (1 << attempt))).await;
                    continue;
                }

                let error_code = json_body
                    .get("error_code")
                    .and_then(|v| v.as_str())
                    .unwrap_or("CEIRID_ERROR");
                let message = json_body
                    .get("message")
                    .or_else(|| json_body.get("error"))
                    .and_then(|v| v.as_str())
                    .unwrap_or_else(|| if raw_text.is_empty() { "CEIRID API error" } else { &raw_text });

                tracing::error!(
                    "[CEIRID] {} {} failed (HTTP {}, code={}): {}",
                    method, path, status, error_code, message
                );
                return Err(AppError::Internal(format!("[{}] {}", error_code, message)));
            }

            if let Some(inner) = json_body.get("data") {
                return Ok(inner.clone());
            }

            return Ok(json_body);
        }

        Err(AppError::Internal("CEIRID API retry exhausted".into()))
    }

    pub async fn validate_api_key(&self) -> AppResult<serde_json::Value> {
        self.fetch("POST", "/auth", None).await
    }

    pub async fn get_balance(&self) -> AppResult<serde_json::Value> {
        self.fetch("POST", "/balance", None).await
    }

    pub async fn fetch_service_list(&self) -> AppResult<serde_json::Value> {
        self.fetch("POST", "/services", None).await
    }

    pub async fn create_order(&self, service_id: &str, imeis: &[String]) -> AppResult<serde_json::Value> {
        let body = json!({
            "service_id": service_id.parse::<i64>().unwrap_or(0),
            "imeis": imeis,
        });
        self.fetch("POST", "/order", Some(body)).await
    }

    pub async fn get_order_status(&self, order_id: &str) -> AppResult<serde_json::Value> {
        self.fetch("GET", &format!("/status?order_id={}", order_id), None).await
    }

    pub async fn add_roamer(
        &self,
        imeis: &[String],
        service_id: i64,
        months: i32,
        expected_price: f64,
    ) -> AppResult<serde_json::Value> {
        let mut body = if imeis.len() <= 1 {
            json!({
                "imei": imeis.first().cloned().unwrap_or_default(),
                "service_id": service_id,
                "expected_price": expected_price.round() as i64,
            })
        } else {
            json!({
                "imeis": imeis,
                "service_id": service_id,
                "expected_price": expected_price.round() as i64,
            })
        };
        if months > 0 {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("months".to_string(), json!(months));
            }
        }
        self.fetch("POST", "/roamer/add", Some(body)).await
    }

    pub async fn get_roamer_status(&self, order_id: &str) -> AppResult<serde_json::Value> {
        self.fetch("GET", &format!("/roamer/status?order_id={}", order_id), None).await
    }

    #[allow(dead_code)]
    pub async fn get_roamer_orders(
        &self,
        page: u32,
        limit: u32,
        service_id: Option<i64>,
        status: Option<&str>,
    ) -> AppResult<serde_json::Value> {
        let mut path = format!("/roamer/orders?page={}&limit={}", page, limit);
        if let Some(sid) = service_id {
            path.push_str(&format!("&service_id={}", sid));
        }
        if let Some(st) = status {
            if !st.is_empty() {
                path.push_str(&format!("&status={}", st));
            }
        }
        self.fetch("GET", &path, None).await
    }
}

// Flat service struct for sync
pub struct FlatService {
    pub service_id: String,
    pub service_name: String,
    pub group_name: String,
    pub buy_price: f64,
    pub time_info: String,
    pub min_qty: Option<i32>,
    pub max_qty: Option<String>,
    pub custom_field_name: Option<String>,
    pub custom_field_regex: Option<String>,
    pub custom_field_maxlen: Option<i32>,
    pub allow_bulk: Option<bool>,
    pub api_type: String,
}

pub fn flatten_services(data: &serde_json::Value) -> Vec<FlatService> {
    let mut result = Vec::new();

    // CEIR API returns { success: true, data: [...services] }
    // Each service: { service_id, name, cost, type: "ceir"|"roamer", months?, process_time? }
    let services = match data.get("data").and_then(|d| d.as_array()) {
        Some(arr) => arr,
        None => match data.as_array() {
            Some(arr) => arr,
            None => return result,
        },
    };

    for svc in services {
        let service_id = svc.get("service_id")
            .and_then(|v| v.as_i64())
            .map(|v| v.to_string())
            .unwrap_or_default();

        let service_name = svc.get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let buy_price = svc.get("cost")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);

        let api_type = svc.get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("ceir")
            .to_string();

        let is_roamer = api_type == "roamer";

        let group_name = if is_roamer { "Unblock IMEI" } else { "CEIR Services" }.to_string();

        let time_info = if is_roamer {
            svc.get("process_time")
                .and_then(|v| v.as_str())
                .unwrap_or("Proses manual")
                .to_string()
        } else {
            "Instan".to_string()
        };

        if !service_id.is_empty() {
            result.push(FlatService {
                service_id,
                service_name,
                group_name,
                buy_price,
                time_info,
                min_qty: Some(1),
                max_qty: Some(if is_roamer { "5" } else { "10" }.to_string()),
                custom_field_name: Some("IMEI".to_string()),
                custom_field_regex: Some(r"^\d{15}$".to_string()),
                custom_field_maxlen: Some(15),
                allow_bulk: Some(!is_roamer),
                api_type,
            });
        }
    }

    result
}

/// Extract the credit balance from CEIRID `/balance` responses (`data.credit` or top-level `credit`).
pub fn extract_credit(balance: &serde_json::Value) -> Option<f64> {
    let val = balance
        .get("data")
        .and_then(|d| d.get("credit"))
        .or_else(|| balance.get("credit"))?;
    val.as_f64()
        .or_else(|| val.as_str().and_then(|s| s.parse::<f64>().ok()))
}
