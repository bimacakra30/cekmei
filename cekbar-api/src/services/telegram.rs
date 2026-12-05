use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::Client;
use serde::Deserialize;
use serde_json::json;
use tracing;

pub const DEFAULT_LOW_CEIR_BALANCE_THRESHOLD: f64 = 200_000.0;

#[derive(Clone)]
pub struct TelegramNotifier {
    client: Client,
    bot_token: String,
    chat_id: String,
    last_low_ceir_alert: Arc<Mutex<Option<Instant>>>,
    last_low_ceirgo_alert: Arc<Mutex<Option<Instant>>>,
}

#[derive(Deserialize, Debug)]
pub struct TelegramUpdate {
    pub callback_query: Option<CallbackQuery>,
    pub message: Option<IncomingMessage>,
}

#[derive(Deserialize, Debug)]
pub struct IncomingMessage {
    pub chat: CallbackChat,
    pub text: Option<String>,
}

#[derive(Deserialize, Debug)]
pub struct CallbackQuery {
    pub id: String,
    pub data: Option<String>,
    pub message: Option<CallbackMessage>,
}

#[derive(Deserialize, Debug)]
pub struct CallbackMessage {
    pub message_id: i64,
    pub chat: CallbackChat,
}

#[derive(Deserialize, Debug)]
pub struct CallbackChat {
    pub id: i64,
}

#[derive(Clone)]
pub struct InlineButton {
    pub text: String,
    pub callback_data: String,
}

pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn format_rupiah_i64(amount: i64) -> String {
    let negative = amount < 0;
    let abs_str = amount.unsigned_abs().to_string();
    let mut grouped = String::new();
    for (i, c) in abs_str.chars().rev().enumerate() {
        if i > 0 && i % 3 == 0 {
            grouped.push('.');
        }
        grouped.push(c);
    }
    let formatted: String = grouped.chars().rev().collect();
    if negative {
        format!("-Rp {}", formatted)
    } else {
        format!("Rp {}", formatted)
    }
}

pub fn format_price(price: f64) -> String {
    format_rupiah_i64(price.round() as i64)
}

/// Formats IMEI list so every single IMEI is in its own `<code>` block for 1-tap copy on mobile.
pub fn format_imei_lines(imei_list: &[String]) -> String {
    if imei_list.is_empty() {
        return "<code>-</code>".to_string();
    }
    if imei_list.len() == 1 {
        return format!("<code>{}</code>", escape_html(&imei_list[0]));
    }
    let mut lines = String::new();
    for imei in imei_list.iter().take(10) {
        lines.push_str(&format!("\n• <code>{}</code>", escape_html(imei)));
    }
    if imei_list.len() > 10 {
        lines.push_str(&format!("\n<i>... (+{} IMEI lainnya)</i>", imei_list.len() - 10));
    }
    lines
}

pub fn format_payment_method_label(payment_method: &str) -> &'static str {
    if payment_method.eq_ignore_ascii_case("BALANCE") {
        "💳 Saldo"
    } else {
        "📱 QRIS"
    }
}

pub fn format_manual_order_message(
    header: &str,
    status_line: &str,
    order_id: &str,
    username: &str,
    user_role: &str,
    service_name: &str,
    payment_method: &str,
    imei_list: &[String],
    total_price: f64,
    extra_footer: Option<&str>,
) -> String {
    let role_tag = if user_role.eq_ignore_ascii_case("reseller") {
        " (Reseller)"
    } else {
        ""
    };
    let imei_block = format_imei_lines(imei_list);
    let mut text = format!(
        "{}\n\n\
         📋 Order ID: <code>{}</code>\n\
         👤 User: <b>{}</b>{}\n\
         🛠 Layanan: {}\n\
         {} | 💰 Total: <b>{}</b>\n\
         📱 IMEI ({}): {}\n\n\
         {}",
        header,
        escape_html(order_id),
        escape_html(username),
        role_tag,
        escape_html(service_name),
        format_payment_method_label(payment_method),
        format_price(total_price),
        imei_list.len(),
        imei_block,
        status_line,
    );

    if let Some(footer) = extra_footer {
        if !footer.is_empty() {
            text.push_str("\n");
            text.push_str(footer);
        }
    }

    text
}

impl TelegramNotifier {
    pub fn new(bot_token: &str, chat_id: &str) -> Self {
        Self {
            client: Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .unwrap_or_else(|_| Client::new()),
            bot_token: bot_token.trim().to_string(),
            chat_id: chat_id.trim().to_string(),
            last_low_ceir_alert: Arc::new(Mutex::new(None)),
            last_low_ceirgo_alert: Arc::new(Mutex::new(None)),
        }
    }

    pub fn is_configured(&self) -> bool {
        !self.bot_token.is_empty() && !self.chat_id.is_empty()
    }

    pub async fn send_message(&self, text: &str) -> Result<(), String> {
        if !self.is_configured() {
            return Ok(());
        }
        let chat_id: i64 = self
            .chat_id
            .parse()
            .map_err(|_| "TELEGRAM_CHAT_ID tidak valid".to_string())?;
        self.send_message_to(chat_id, text, None).await
    }

    pub async fn send_message_to(
        &self,
        chat_id: i64,
        text: &str,
        buttons: Option<Vec<Vec<InlineButton>>>,
    ) -> Result<(), String> {
        if !self.is_configured() {
            return Ok(());
        }

        let url = format!(
            "https://api.telegram.org/bot{}/sendMessage",
            self.bot_token
        );

        let mut body = json!({
            "chat_id": chat_id,
            "text": text,
            "parse_mode": "HTML"
        });

        if let Some(btns) = buttons {
            let keyboard: Vec<Vec<serde_json::Value>> = btns
                .iter()
                .map(|row| {
                    row.iter()
                        .map(|btn| {
                            json!({
                                "text": btn.text,
                                "callback_data": btn.callback_data
                            })
                        })
                        .collect()
                })
                .collect();
            body["reply_markup"] = json!({ "inline_keyboard": keyboard });
        }

        let res = self
            .client
            .post(&url)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Telegram request failed: {}", e))?;

        if !res.status().is_success() {
            let status = res.status();
            let resp_body = res.text().await.unwrap_or_default();
            tracing::error!("Telegram API error: {} - {}", status, resp_body);
            return Err(format!("Telegram API error: {}", status));
        }

        Ok(())
    }

    pub async fn send_message_with_buttons(
        &self,
        text: &str,
        buttons: Vec<Vec<InlineButton>>,
    ) -> Result<(), String> {
        if !self.is_configured() {
            return Ok(());
        }
        let chat_id: i64 = self
            .chat_id
            .parse()
            .map_err(|_| "TELEGRAM_CHAT_ID tidak valid".to_string())?;
        self.send_message_to(chat_id, text, Some(buttons)).await
    }

    pub async fn edit_message(
        &self,
        chat_id: i64,
        message_id: i64,
        text: &str,
        buttons: Option<Vec<Vec<InlineButton>>>,
    ) -> Result<(), String> {
        if !self.is_configured() {
            return Ok(());
        }

        let url = format!(
            "https://api.telegram.org/bot{}/editMessageText",
            self.bot_token
        );

        let mut body = json!({
            "chat_id": chat_id,
            "message_id": message_id,
            "text": text,
            "parse_mode": "HTML"
        });

        if let Some(btns) = buttons {
            let keyboard: Vec<Vec<serde_json::Value>> = btns
                .iter()
                .map(|row| {
                    row.iter()
                        .map(|btn| {
                            json!({
                                "text": btn.text,
                                "callback_data": btn.callback_data
                            })
                        })
                        .collect()
                })
                .collect();

            body["reply_markup"] = json!({ "inline_keyboard": keyboard });
        } else {
            body["reply_markup"] = json!({ "inline_keyboard": [] });
        }

        let res = self
            .client
            .post(&url)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Telegram edit failed: {}", e))?;

        if !res.status().is_success() {
            let status = res.status();
            let resp_body = res.text().await.unwrap_or_default();
            tracing::error!("Telegram edit error: {} - {}", status, resp_body);
        }

        Ok(())
    }

    pub async fn answer_callback(&self, callback_id: &str, text: &str) -> Result<(), String> {
        if !self.is_configured() {
            return Ok(());
        }

        let url = format!(
            "https://api.telegram.org/bot{}/answerCallbackQuery",
            self.bot_token
        );

        let _ = self
            .client
            .post(&url)
            .json(&json!({
                "callback_query_id": callback_id,
                "text": text
            }))
            .send()
            .await;

        Ok(())
    }

    pub async fn set_webhook_with_secret(&self, webhook_url: &str, secret_token: &str) -> Result<(), String> {
        let url = format!(
            "https://api.telegram.org/bot{}/setWebhook",
            self.bot_token
        );

        let mut body = json!({
            "url": webhook_url,
            "allowed_updates": ["message", "callback_query"]
        });
        if !secret_token.is_empty() {
            body["secret_token"] = json!(secret_token);
        }

        let res = self
            .client
            .post(&url)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Set webhook failed: {}", e))?;

        let body = res.text().await.unwrap_or_default();
        tracing::info!("Telegram setWebhook response: {}", body);
        Ok(())
    }

    pub async fn set_my_commands(&self) -> Result<(), String> {
        if !self.is_configured() {
            return Ok(());
        }

        let url = format!(
            "https://api.telegram.org/bot{}/setMyCommands",
            self.bot_token
        );

        let body = json!({
            "commands": [
                { "command": "stats", "description": "Ringkasan omzet, order, saldo user & CEIR hari ini" },
                { "command": "pending", "description": "Daftar order manual yang belum selesai" },
                { "command": "saldo", "description": "Cek saldo user: /saldo <username>" },
                { "command": "topup", "description": "Top up manual: /topup <username> <nominal> <catatan>" },
                { "command": "help", "description": "Daftar perintah bot admin Cekbar" }
            ]
        });

        let res = self
            .client
            .post(&url)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("setMyCommands failed: {}", e))?;

        if !res.status().is_success() {
            let status = res.status();
            let txt = res.text().await.unwrap_or_default();
            tracing::warn!("Telegram setMyCommands error: {} - {}", status, txt);
        }
        Ok(())
    }

    pub async fn notify_manual_order(
        &self,
        order_id: &str,
        username: &str,
        user_role: &str,
        service_name: &str,
        payment_method: &str,
        imei_list: &[String],
        total_price: f64,
    ) {
        if !self.is_configured() {
            return;
        }

        let text = format_manual_order_message(
            "🔔 <b>Order Manual Baru</b>",
            "⏳ Status: <b>PENDING</b>",
            order_id,
            username,
            user_role,
            service_name,
            payment_method,
            imei_list,
            total_price,
            None,
        );

        let buttons = vec![vec![
            InlineButton {
                text: "▶️ Mulai Proses".into(),
                callback_data: format!("process:{}", order_id),
            },
            InlineButton {
                text: "❌ Gagal".into(),
                callback_data: format!("confirm_fail:{}", order_id),
            },
        ]];

        if let Err(e) = self.send_message_with_buttons(&text, buttons).await {
            tracing::error!("Gagal kirim notif Telegram order {}: {}", order_id, e);
        }
    }

    pub async fn notify_topup_qris_paid(
        &self,
        username: &str,
        amount: i64,
        balance_after: i64,
        invoice_number: &str,
        payer_issuer: Option<&str>,
    ) {
        if !self.is_configured() {
            return;
        }

        let issuer_line = payer_issuer
            .filter(|s| !s.trim().is_empty())
            .map(|s| format!("\n🏦 Via: <b>{}</b>", escape_html(s)))
            .unwrap_or_default();

        let text = format!(
            "💰 <b>Top Up QRIS Lunas</b>\n\n\
             👤 User: <b>@{}</b>\n\
             ➕ Nominal: <b>+{}</b>\n\
             💳 Saldo Baru: <b>{}</b>{}\n\
             🧾 Invoice: <code>{}</code>",
            escape_html(username),
            format_rupiah_i64(amount),
            format_rupiah_i64(balance_after),
            issuer_line,
            escape_html(invoice_number),
        );

        if let Err(e) = self.send_message(&text).await {
            tracing::error!("Gagal kirim notif Telegram topup {}: {}", invoice_number, e);
        }
    }

    pub async fn notify_admin_balance_adjust(
        &self,
        is_credit: bool,
        admin_username: &str,
        target_username: &str,
        amount: i64,
        balance_before: i64,
        balance_after: i64,
        reference: &str,
        note: &str,
        source_label: &str,
    ) {
        if !self.is_configured() {
            return;
        }

        let (header, sign) = if is_credit {
            ("🟢 <b>Top Up Manual Admin</b>", "+")
        } else {
            ("🔴 <b>Pengurangan Saldo Admin</b>", "-")
        };

        let text = format!(
            "{} <i>({})</i>\n\n\
             🛡 Admin: <b>@{}</b>\n\
             👤 Target: <b>@{}</b>\n\
             💵 Nominal: <b>{}{}</b>\n\
             📊 Saldo: {} → <b>{}</b>\n\
             📝 Catatan: {}\n\
             🔖 Ref: <code>{}</code>",
            header,
            escape_html(source_label),
            escape_html(admin_username),
            escape_html(target_username),
            sign,
            format_rupiah_i64(amount),
            format_rupiah_i64(balance_before),
            format_rupiah_i64(balance_after),
            escape_html(note),
            escape_html(reference),
        );

        if let Err(e) = self.send_message(&text).await {
            tracing::error!("Gagal kirim notif Telegram audit saldo {}: {}", reference, e);
        }
    }

    pub async fn notify_order_api_error(
        &self,
        order_id: &str,
        username: &str,
        service_name: &str,
        error_msg: &str,
        refunded: bool,
    ) {
        if !self.is_configured() {
            return;
        }

        let refund_line = if refunded {
            "\n💸 <i>Saldo user otomatis dikembalikan (REFUND).</i>"
        } else {
            ""
        };

        let short_err: String = error_msg.chars().take(220).collect();
        let text = format!(
            "🚨 <b>Order Otomatis Gagal</b>\n\n\
             📋 Order ID: <code>{}</code>\n\
             👤 User: <b>@{}</b>\n\
             🛠 Layanan: {}\n\
             ❗ Error: <code>{}</code>{}",
            escape_html(order_id),
            escape_html(username),
            escape_html(service_name),
            escape_html(&short_err),
            refund_line,
        );

        if let Err(e) = self.send_message(&text).await {
            tracing::error!("Gagal kirim notif Telegram error order {}: {}", order_id, e);
        }
    }

    async fn notify_low_provider_balance(
        &self,
        provider_label: &str,
        cooldown: &Arc<Mutex<Option<Instant>>>,
        current_balance: f64,
        threshold: f64,
    ) {
        if !self.is_configured() || threshold <= 0.0 || current_balance >= threshold {
            return;
        }

        // Throttle to at most once every 2 hours per provider
        {
            let mut guard = match cooldown.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            if let Some(last) = *guard {
                if last.elapsed() < Duration::from_secs(2 * 60 * 60) {
                    return;
                }
            }
            *guard = Some(Instant::now());
        }

        let text = format!(
            "⚠️ <b>Peringatan: Saldo {} Menipis!</b>\n\n\
             💳 Sisa Saldo {}: <b>{}</b>\n\
             📉 Batas Minimum: {}\n\n\
             Segera isi ulang saldo provider {} agar order otomatis tidak gagal.",
            escape_html(provider_label),
            escape_html(provider_label),
            format_price(current_balance),
            format_price(threshold),
            escape_html(provider_label),
        );

        if let Err(e) = self.send_message(&text).await {
            tracing::error!("Gagal kirim alert saldo {} menipis: {}", provider_label, e);
        }
    }

    pub async fn notify_low_ceir_balance_if_needed(&self, current_balance: f64, threshold: f64) {
        self.notify_low_provider_balance("CEIRID", &self.last_low_ceir_alert, current_balance, threshold)
            .await;
    }

    pub async fn notify_low_ceirgo_balance_if_needed(&self, current_balance: f64, threshold: f64) {
        self.notify_low_provider_balance("CeirGO", &self.last_low_ceirgo_alert, current_balance, threshold)
            .await;
    }
}
