use std::time::Duration;
use reqwest::Client;
use serde_json::json;

use crate::config::AppConfig;
use crate::error::{AppError, AppResult};
use crate::utils::crypto::verify_hmac_sha256;

pub struct CeirgoClient {
    client: Client,
    base_url: String,
    api_key: String,
    webhook_secret: String,
}

#[derive(Debug, Clone)]
pub struct CeirgoBalance {
    pub balance: f64,
    pub reserved: f64,
    pub wallet_id: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct CeirgoFlatService {
    pub service_id: String,       // prefixed: ceirgo-<code>
    pub api_service_id: String,   // raw CeirGO service code
    pub service_name: String,
    pub group_name: String,
    pub default_category: String, // cek-imei | unblock-imei | gsm-service
    pub buy_price: f64,
    pub time_info: String,
    pub info: String,
    pub min_qty: i32,
    pub max_qty: String,
    pub allow_bulk: bool,
    pub api_type: String,         // ceirgo_imeis | ceirgo_imei | ceirgo
    pub custom_field_name: String,
    pub custom_field_regex: String,
    pub custom_field_maxlen: String,
}

impl CeirgoClient {
    pub fn new(config: &AppConfig) -> Self {
        let client = Client::builder()
            .timeout(Duration::from_secs(90))
            .build()
            .expect("Failed to build HTTP client");

        Self {
            client,
            base_url: config.ceirgo_api_url.trim().trim_end_matches('/').to_string(),
            api_key: config.ceirgo_api_key.trim().to_string(),
            webhook_secret: config.ceirgo_webhook_secret.trim().to_string(),
        }
    }

    pub fn is_configured(&self) -> bool {
        !self.api_key.is_empty()
    }

    /// Secret used to verify CeirGO webhook `X-Signature`.
    /// Per docs: use only the secret part of the API key (after `.`), unless `CEIRGO_WEBHOOK_SECRET` overrides it.
    pub fn effective_webhook_secret(&self) -> &str {
        if !self.webhook_secret.is_empty() {
            return &self.webhook_secret;
        }
        if let Some((_, secret_part)) = self.api_key.rsplit_once('.') {
            if !secret_part.is_empty() {
                return secret_part;
            }
        }
        &self.api_key
    }

    async fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> AppResult<(reqwest::StatusCode, serde_json::Value)> {
        if !self.is_configured() {
            return Err(AppError::Internal("CeirGO API belum dikonfigurasi (CEIRGO_API_KEY kosong)".into()));
        }

        let url = format!("{}{}", self.base_url, path);
        let max_retries = if method == "GET" { 2 } else { 0 };

        for attempt in 0..=max_retries {
            let mut req = match method {
                "POST" => self.client.post(&url),
                _ => self.client.get(&url),
            };

            req = req
                .header("Authorization", format!("Bearer {}", self.api_key))
                .header("Accept", "application/json");

            if let Some(ref b) = body {
                req = req.header("Content-Type", "application/json").json(b);
            }

            let res = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    if method == "GET" && attempt < max_retries {
                        tokio::time::sleep(Duration::from_millis(800 * (1 << attempt))).await;
                        continue;
                    }
                    return Err(AppError::Reqwest(e));
                }
            };

            let status = res.status();
            let raw_text = res.text().await.unwrap_or_default();
            let json_body: serde_json::Value =
                serde_json::from_str(&raw_text).unwrap_or_else(|_| json!({ "raw": raw_text }));

            let is_retryable = status.as_u16() == 429 || status.as_u16() == 503 || status.as_u16() == 500;
            if method == "GET" && is_retryable && attempt < max_retries {
                tokio::time::sleep(Duration::from_millis(800 * (1 << attempt))).await;
                continue;
            }

            // POST /api/order may return 200 (success), 201 (pending), 207 (partial), or 503 (failed order payload).
            let is_order_failed_payload = method == "POST"
                && path == "/api/order"
                && status.as_u16() == 503
                && json_body.get("order_id").is_some();

            if !status.is_success() && !is_order_failed_payload {
                let code = json_body
                    .get("code")
                    .and_then(|v| v.as_str())
                    .unwrap_or("CEIRGO_ERROR");
                let message = json_body
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or_else(|| if raw_text.is_empty() { "CeirGO API error" } else { &raw_text });
                let trace_id = json_body
                    .get("traceId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("-");

                tracing::error!(
                    "[CeirGO] {} {} failed (HTTP {}, code={}, traceId={}): {}",
                    method, path, status, code, trace_id, message
                );
                return Err(AppError::Internal(format!("[{}] {}", code, message)));
            }

            return Ok((status, json_body));
        }

        Err(AppError::Internal("CeirGO API retry exhausted".into()))
    }

    #[allow(dead_code)]
    pub async fn verify_access(&self) -> AppResult<serde_json::Value> {
        let (_, json) = self.request("GET", "/api/me", None).await?;
        Ok(json)
    }

    pub async fn get_balance(&self) -> AppResult<CeirgoBalance> {
        let (_, json) = self.request("GET", "/api/wallet/snap", None).await?;
        let data = json.get("data").unwrap_or(&json);
        let balance = extract_number(data.get("balance")).unwrap_or(0.0);
        let reserved = extract_number(data.get("reserved")).unwrap_or(0.0);
        let wallet_id = data.get("wallet_id").and_then(|v| v.as_i64());
        Ok(CeirgoBalance {
            balance,
            reserved,
            wallet_id,
        })
    }

    /// Fetch all services using cursor pagination (`GET /api/services?limit=50`).
    pub async fn fetch_all_services(&self) -> AppResult<Vec<serde_json::Value>> {
        let mut all_items: Vec<serde_json::Value> = Vec::new();
        let mut cursor: Option<i64> = None;

        for _ in 0..20 {
            let path = match cursor {
                Some(c) => format!("/api/services?limit=50&cursor={}", c),
                None => "/api/services?limit=50".to_string(),
            };
            let (_, json) = self.request("GET", &path, None).await?;
            let page = json
                .get("data")
                .and_then(|d| d.get("page"))
                .or_else(|| json.get("page"));

            let items = page
                .and_then(|p| p.get("items"))
                .and_then(|i| i.as_array())
                .cloned()
                .unwrap_or_default();

            all_items.extend(items);

            let next_cursor = page
                .and_then(|p| p.get("next_cursor"))
                .and_then(|v| v.as_i64());

            match next_cursor {
                Some(nc) if Some(nc) != cursor => cursor = Some(nc),
                _ => break,
            }
        }

        Ok(all_items)
    }

    #[allow(dead_code)]
    pub async fn get_service_detail(&self, id_or_code: &str) -> AppResult<serde_json::Value> {
        let (_, json) = self
            .request("GET", &format!("/api/services/{}", id_or_code), None)
            .await?;
        Ok(json.get("data").cloned().unwrap_or(json))
    }

    pub async fn create_order(
        &self,
        service_code: &str,
        data: serde_json::Value,
    ) -> AppResult<serde_json::Value> {
        let payload = json!({
            "code": service_code,
            "data": data,
        });
        let (_, json) = self.request("POST", "/api/order", Some(payload)).await?;
        Ok(json)
    }

    pub async fn get_order(&self, order_id: &str) -> AppResult<serde_json::Value> {
        let (_, json) = self
            .request("GET", &format!("/api/order/{}", order_id), None)
            .await?;
        Ok(json.get("data").cloned().unwrap_or(json))
    }

    /// Verify CeirGO `X-Signature` header:
    /// `HMAC_SHA256(JSON.stringify({ orderId, amount }), api_key_secret)`
    pub fn verify_webhook_signature(
        &self,
        order_id: i64,
        status: &str,
        total_price_val: Option<&serde_json::Value>,
        charged_amount_val: Option<&serde_json::Value>,
        signature: &str,
    ) -> bool {
        let secret = self.effective_webhook_secret();
        if secret.is_empty() || signature.is_empty() {
            return false;
        }
        let amount_str = compute_webhook_signed_amount(status, total_price_val, charged_amount_val);
        let signed_payload = format!("{{\"orderId\":{},\"amount\":\"{}\"}}", order_id, amount_str);
        verify_hmac_sha256(secret.as_bytes(), signed_payload.as_bytes(), signature)
    }
}

pub fn compute_webhook_signed_amount(
    status: &str,
    total_price_val: Option<&serde_json::Value>,
    charged_amount_val: Option<&serde_json::Value>,
) -> String {
    match status {
        "pending" => json_number_as_js_string(total_price_val),
        "failed" | "cancelled" => "0".to_string(),
        _ => json_number_as_js_string(charged_amount_val),
    }
}

fn json_number_as_js_string(val: Option<&serde_json::Value>) -> String {
    match val {
        Some(serde_json::Value::String(s)) => s.trim().to_string(),
        Some(serde_json::Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else if let Some(f) = n.as_f64() {
                if f.fract() == 0.0 {
                    (f as i64).to_string()
                } else {
                    f.to_string()
                }
            } else {
                n.to_string()
            }
        }
        _ => "0".to_string(),
    }
}

fn extract_number(val: Option<&serde_json::Value>) -> Option<f64> {
    let v = val?;
    v.as_f64()
        .or_else(|| v.as_i64().map(|n| n as f64))
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
}

pub fn build_order_data(api_type: &str, imeis: &[String]) -> serde_json::Value {
    match api_type {
        "ceirgo_imei" => json!({
            "imei": imeis.first().cloned().unwrap_or_default(),
        }),
        _ => json!({
            "imeis": imeis,
        }),
    }
}

pub fn map_ceirgo_status_to_local(status: &str) -> &'static str {
    match status.to_lowercase().as_str() {
        "success" | "completed" | "partial" => "SUCCESS",
        "failed" | "cancelled" | "refunded" => "FAILED",
        "processing" | "paid" => "PROCESSING",
        _ => "PENDING",
    }
}

pub fn flatten_services(items: &[serde_json::Value]) -> Vec<CeirgoFlatService> {
    let mut out = Vec::new();

    for svc in items {
        let code = svc
            .get("code")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if code.is_empty() {
            continue;
        }

        let name = svc
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(&code)
            .trim()
            .to_string();

        let description = svc
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        let processing_type = svc
            .get("rule")
            .and_then(|r| r.get("processing_type"))
            .or_else(|| svc.get("processing_type"))
            .and_then(|v| v.as_str())
            .unwrap_or("automatic")
            .to_lowercase();

        let rule = svc.get("rule");
        let buy_price = extract_number(rule.and_then(|r| r.get("unit_price"))).unwrap_or(0.0);
        let min_qty = rule
            .and_then(|r| r.get("min_items"))
            .and_then(|v| v.as_i64())
            .unwrap_or(1)
            .clamp(1, 10) as i32;
        let max_items = rule
            .and_then(|r| r.get("max_items"))
            .and_then(|v| v.as_i64());

        // Inspect input_schema to detect `imeis` (array) vs `imei` (single string)
        let input_props = svc
            .get("service_type")
            .and_then(|st| st.get("input_schema"))
            .and_then(|sc| sc.get("properties"))
            .and_then(|p| p.as_object());

        let (api_type, allow_bulk, max_qty) = if let Some(props) = input_props {
            if props.contains_key("imeis") {
                let cap = max_items.unwrap_or(10).clamp(1, 10);
                ("ceirgo_imeis".to_string(), cap > 1, cap.to_string())
            } else if props.contains_key("imei") {
                ("ceirgo_imei".to_string(), false, "1".to_string())
            } else {
                let cap = max_items.unwrap_or(10).clamp(1, 10);
                ("ceirgo_imeis".to_string(), cap > 1, cap.to_string())
            }
        } else {
            let cap = max_items.unwrap_or(10).clamp(1, 10);
            ("ceirgo_imeis".to_string(), cap > 1, cap.to_string())
        };

        let service_type_code = svc
            .get("service_type")
            .and_then(|st| st.get("code"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();

        let item_schema = input_props
            .and_then(|props| {
                props
                    .get("imeis")
                    .and_then(|imeis| imeis.get("items"))
                    .or_else(|| props.get("imei"))
            });
        let item_pattern = item_schema
            .and_then(|s| s.get("pattern"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let item_title = item_schema
            .and_then(|s| s.get("title"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        let accepts_sn = item_title.contains("sn")
            || item_title.contains("serial")
            || (!item_pattern.is_empty()
                && item_pattern != "^[0-9]{15}$"
                && item_pattern != r"^\d{15}$");

        let (custom_field_name, custom_field_regex, custom_field_maxlen) = if accepts_sn {
            (
                "IMEI / Serial Number".to_string(),
                "^[A-Za-z0-9]{8,18}$".to_string(),
                "18".to_string(),
            )
        } else {
            ("IMEI".to_string(), r"^\d{15}$".to_string(), "15".to_string())
        };

        let lower = format!("{} {}", code.to_lowercase(), name.to_lowercase());
        let is_unblock = (lower.contains("roamer") || lower.contains("unblock"))
            && !lower.contains("cek")
            && !lower.contains("check")
            && !lower.contains("valid")
            && !lower.contains("history")
            && !lower.contains("status");
        let is_gsm = processing_type == "dhru"
            || service_type_code.starts_with("dhru_")
            || lower.contains("carrier")
            || lower.contains("simlock")
            || lower.contains("icloud")
            || lower.contains("apple")
            || lower.contains("iphone");

        let default_category = if is_unblock {
            "unblock-imei".to_string()
        } else if is_gsm {
            "gsm-service".to_string()
        } else {
            "cek-imei".to_string()
        };

        let group_name = if is_unblock {
            "Layanan Server (CeirGO)".to_string()
        } else {
            "CeirGO Services".to_string()
        };

        let open_time = svc.get("open_time").and_then(|v| v.as_str());
        let close_time = svc.get("close_time").and_then(|v| v.as_str());
        let time_info = match (processing_type.as_str(), open_time, close_time) {
            ("automatic" | "dhru", _, _) => "Instan".to_string(),
            (_, Some(open), Some(close)) => format!("Proses server ({} - {})", open, close),
            _ => "Proses server".to_string(),
        };

        out.push(CeirgoFlatService {
            service_id: format!("ceirgo-{}", code),
            api_service_id: code,
            service_name: name,
            group_name,
            default_category,
            buy_price,
            time_info,
            info: description,
            min_qty,
            max_qty,
            allow_bulk,
            api_type,
            custom_field_name,
            custom_field_regex,
            custom_field_maxlen,
        });
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webhook_signature_matches_docs_formula() {
        let cfg = AppConfig {
            database_url: String::new(),
            app_url: String::new(),
            session_secret: String::new(),
            jwt_secret: String::new(),
            ceirgo_api_url: "https://ceirgo.id".into(),
            ceirgo_api_key: "keyid123.supersecret999".into(),
            ceirgo_webhook_secret: String::new(),
            gopay_api_url: String::new(),
            gopay_api_key: String::new(),
            smtp_host: String::new(),
            smtp_port: 587,
            smtp_user: String::new(),
            smtp_pass: String::new(),
            smtp_from: String::new(),
            cron_secret: None,
            telegram_bot_token: String::new(),
            telegram_chat_id: String::new(),
            telegram_webhook_secret: String::new(),
            google_client_id: String::new(),
        };
        let client = CeirgoClient::new(&cfg);
        assert_eq!(client.effective_webhook_secret(), "supersecret999");

        // Verify exact HMAC_SHA256(JSON.stringify({ orderId: 42, amount: "15000" }), "supersecret999")
        use hmac::{Hmac, Mac};
        use sha2::Sha256;
        let mut mac = Hmac::<Sha256>::new_from_slice(b"supersecret999").unwrap();
        mac.update(br#"{"orderId":42,"amount":"15000"}"#);
        let sig = hex::encode(mac.finalize().into_bytes());

        assert!(client.verify_webhook_signature(
            42,
            "completed",
            Some(&json!(20000)),
            Some(&json!(15000)),
            &sig,
        ));
        assert!(!client.verify_webhook_signature(
            42,
            "failed",
            Some(&json!(20000)),
            Some(&json!(15000)),
            &sig,
        ));
    }

    #[test]
    fn flatten_detects_single_vs_bulk_schema() {
        let sample = vec![
            json!({
                "code": "cek_imei_beacukai",
                "name": "Cek IMEI Bea Cukai",
                "processing_type": "automatic",
                "rule": { "unit_price": 2500, "min_items": 1, "max_items": 10 },
                "service_type": { "input_schema": { "properties": { "imeis": { "type": "array" } } } }
            }),
            json!({
                "code": "add_roamer_1m",
                "name": "Add Roamer 1 Bulan",
                "processing_type": "manual",
                "open_time": "09:00",
                "close_time": "21:00",
                "rule": { "unit_price": 50000, "min_items": 1, "max_items": 1 },
                "service_type": { "input_schema": { "properties": { "imei": { "type": "string" } } } }
            }),
            json!({
                "code": "iphossy",
                "name": "iPHONE CARRIER",
                "processing_type": "dhru",
                "rule": { "unit_price": 3000, "min_items": 1, "max_items": 10 },
                "service_type": {
                    "code": "dhru_sickw_103",
                    "input_schema": {
                        "properties": {
                            "imeis": {
                                "type": "array",
                                "title": "IMEI or SN",
                                "items": {
                                    "type": "string",
                                    "title": "IMEI or SN",
                                    "minLength": 8,
                                    "maxLength": 18,
                                    "pattern": "^[A-Za-z0-9][A-Za-z0-9 _./:@+-]{7,17}$"
                                }
                            }
                        }
                    }
                }
            }),
        ];
        let flat = flatten_services(&sample);
        assert_eq!(flat.len(), 3);
        assert_eq!(flat[0].service_id, "ceirgo-cek_imei_beacukai");
        assert_eq!(flat[0].api_type, "ceirgo_imeis");
        assert_eq!(flat[0].default_category, "cek-imei");
        assert_eq!(flat[0].custom_field_regex, r"^\d{15}$");
        assert!(flat[0].allow_bulk);

        assert_eq!(flat[1].service_id, "ceirgo-add_roamer_1m");
        assert_eq!(flat[1].api_type, "ceirgo_imei");
        assert_eq!(flat[1].default_category, "unblock-imei");
        assert!(!flat[1].allow_bulk);

        assert_eq!(flat[2].service_id, "ceirgo-iphossy");
        assert_eq!(flat[2].api_type, "ceirgo_imeis");
        assert_eq!(flat[2].default_category, "gsm-service");
        assert_eq!(flat[2].custom_field_name, "IMEI / Serial Number");
        assert_eq!(flat[2].custom_field_regex, "^[A-Za-z0-9]{8,18}$");
        assert_eq!(flat[2].custom_field_maxlen, "18");
    }
}
