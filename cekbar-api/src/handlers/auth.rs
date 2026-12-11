use std::sync::Arc;
use axum::{
    Router, Json,
    extract::State,
    http::header,
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::middleware::auth::{create_token, CurrentUser};
use crate::models::user::UserRole;
use crate::services::google_oauth::{
    derive_username_base_from_email, generate_no_password_sentinel, has_usable_password,
};
use crate::utils::crypto::{generate_otp, generate_token};

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/login", post(login))
        .route("/register", post(register))
        .route("/google/config", get(google_config))
        .route("/google", post(google_login))
        .route("/google/complete", post(google_complete_registration))
        .route("/logout", post(logout))
        .route("/me", get(me))
        .route("/verify-email", post(verify_email))
        .route("/resend-otp", post(resend_otp))
        .route("/forgot-password", post(forgot_password))
        .route("/reset-password", post(reset_password))
}

// ── Login ──────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct LoginRequest {
    login: String,
    password: String,
}

async fn login(
    State(state): State<Arc<AppState>>,
    Json(body): Json<LoginRequest>,
) -> AppResult<Response> {
    let login_val = body.login.trim().to_string();
    let login_lower = login_val.to_lowercase();

    if login_val.is_empty() || body.password.is_empty() {
        return Err(AppError::BadRequest("Login dan password wajib diisi".into()));
    }

    // Rate limit: 5 per 15 min
    if !state.login_limiter.check(&login_lower) {
        return Err(AppError::RateLimited);
    }

    let user = sqlx::query_as::<_, UserRow>(
        "SELECT id, nama, username, email, no_hp, password, role, status, email_verified
         FROM users WHERE LOWER(username) = $1 OR LOWER(email) = $1 LIMIT 1"
    )
    .bind(&login_lower)
    .fetch_optional(&state.db)
    .await?;

    let user = match user {
        Some(u) => u,
        None => return Err(AppError::BadRequest("Akun tidak ditemukan atau password salah".into())),
    };

    if user.status == "inactive" {
        if !user.email_verified {
            return Ok(Json(json!({
                "error": "Email belum diverifikasi. Silakan cek inbox email Anda.",
                "needVerification": true,
                "email": user.email
            })).into_response_with_status(axum::http::StatusCode::FORBIDDEN));
        }
        return Err(AppError::BadRequest("Akun Anda telah dinonaktifkan. Hubungi admin.".into()));
    }

    if !has_usable_password(&user.password) {
        return Err(AppError::BadRequest(
            "Akun ini terdaftar menggunakan Google dan belum memiliki password. Silakan masuk dengan Google atau atur password di menu Profil.".into(),
        ));
    }

    let valid = verify_password(&body.password, &user.password)?;
    if !valid {
        return Err(AppError::BadRequest("Akun tidak ditemukan atau password salah".into()));
    }

    // Update last_login_at
    sqlx::query("UPDATE users SET last_login_at = NOW() WHERE id = $1")
        .bind(user.id)
        .execute(&state.db)
        .await?;

    let current_user = CurrentUser {
        id: user.id,
        nama: user.nama.clone(),
        username: user.username.clone(),
        email: user.email.clone(),
        role: parse_role(&user.role),
    };

    let token = create_token(&current_user, &state.config.jwt_secret)
        .map_err(|e| AppError::Internal(format!("Token creation failed: {e}")))?;

    let cookie = build_auth_cookie(&token, 7 * 24 * 60 * 60);

    let body = json!({
        "message": "Login berhasil",
        "user": {
            "id": user.id,
            "nama": user.nama,
            "username": user.username,
            "email": user.email,
            "role": user.role,
        }
    });

    Ok(json_response_with_cookie(body, cookie))
}

// ── Register ───────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct RegisterRequest {
    nama: Option<String>,
    username: Option<String>,
    email: Option<String>,
    no_hp: Option<String>,
    password: Option<String>,
}

async fn register(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RegisterRequest>,
) -> AppResult<Json<serde_json::Value>> {
    let nama = body.nama.unwrap_or_default().trim().to_string();
    let username = body.username.unwrap_or_default().trim().to_string();
    let email = body.email.unwrap_or_default().trim().to_lowercase();
    let no_hp = body.no_hp.unwrap_or_default().trim().to_string();
    let password = body.password.unwrap_or_default();

    if nama.is_empty() || username.is_empty() || email.is_empty() || no_hp.is_empty() || password.is_empty() {
        return Err(AppError::BadRequest("Semua field wajib diisi".into()));
    }

    // Rate limit: 5 per hour
    if !state.register_limiter.check(&email) {
        return Err(AppError::RateLimited);
    }

    if nama.len() < 2 {
        return Err(AppError::BadRequest("Nama minimal 2 karakter".into()));
    }
    if username.len() < 3 {
        return Err(AppError::BadRequest("Username minimal 3 karakter".into()));
    }

    let email_regex = regex_lite::Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").unwrap();
    if !email_regex.is_match(&email) {
        return Err(AppError::BadRequest("Format email tidak valid".into()));
    }

    let phone_clean: String = no_hp.chars().filter(|c| !matches!(c, ' ' | '-' | '(' | ')')).collect();
    let phone_regex = regex_lite::Regex::new(r"^(\+62|62|0)[0-9]{8,13}$").unwrap();
    if !phone_regex.is_match(&phone_clean) {
        return Err(AppError::BadRequest("Format nomor HP tidak valid (contoh: 081234567890)".into()));
    }

    if password.len() < 6 {
        return Err(AppError::BadRequest("Password minimal 6 karakter".into()));
    }

    // Check existing verified user
    let existing: Option<(i32,)> = sqlx::query_as(
        "SELECT id FROM users WHERE (LOWER(email) = $1 AND email_verified = true) OR LOWER(username) = LOWER($2) OR (no_hp = $3 AND email_verified = true) LIMIT 1"
    )
    .bind(&email)
    .bind(&username)
    .bind(&phone_clean)
    .fetch_optional(&state.db)
    .await?;

    if existing.is_some() {
        return Err(AppError::Conflict("Email, username, atau nomor HP sudah terdaftar".into()));
    }

    // Delete unverified users with same email
    sqlx::query("DELETE FROM users WHERE LOWER(email) = $1 AND email_verified = false")
        .bind(&email)
        .execute(&state.db)
        .await?;

    let hashed = hash_password(&password)?;

    sqlx::query(
        "INSERT INTO users (nama, username, email, no_hp, password, role, status, email_verified) VALUES ($1, $2, $3, $4, $5, 'user', 'inactive', false)"
    )
    .bind(&nama)
    .bind(&username)
    .bind(&email)
    .bind(&phone_clean)
    .bind(&hashed)
    .execute(&state.db)
    .await?;

    // Invalidate old OTPs
    sqlx::query("UPDATE email_verifications SET used = true WHERE LOWER(email) = $1 AND used = false")
        .bind(&email)
        .execute(&state.db)
        .await?;

    let otp = generate_otp();
    let expires_at = Utc::now() + chrono::Duration::minutes(10);

    sqlx::query("INSERT INTO email_verifications (email, otp, expires_at) VALUES ($1, $2, $3)")
        .bind(&email)
        .bind(&otp)
        .bind(expires_at)
        .execute(&state.db)
        .await?;

    // Send OTP email
    if let Err(e) = state.mailer.send_otp_email(&email, &otp).await {
        tracing::error!("Failed to send OTP email: {e}");
        return Err(AppError::Internal("Gagal mengirim kode verifikasi ke email. Coba lagi.".into()));
    }

    Ok(Json(json!({
        "message": "Kode verifikasi telah dikirim ke email Anda",
        "requireVerification": true,
        "email": email
    })))
}

// ── Google OAuth (Sign In With Google) ────────────────────────────────

const GOOGLE_REG_TOKEN_PURPOSE: &str = "google_complete_registration";

#[derive(Debug, Serialize, Deserialize)]
struct GoogleRegClaims {
    purpose: String,
    sub: String,
    email: String,
    nama: String,
    exp: usize,
    iat: usize,
}

fn create_google_reg_token(
    sub: &str,
    email: &str,
    nama: &str,
    secret: &str,
) -> AppResult<String> {
    let now = Utc::now().timestamp() as usize;
    let claims = GoogleRegClaims {
        purpose: GOOGLE_REG_TOKEN_PURPOSE.to_string(),
        sub: sub.to_string(),
        email: email.to_string(),
        nama: nama.to_string(),
        exp: now + 10 * 60, // 10 minutes
        iat: now,
    };
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(|e| AppError::Internal(format!("Registration token creation failed: {e}")))
}

fn verify_google_reg_token(token: &str, secret: &str) -> AppResult<GoogleRegClaims> {
    let data = jsonwebtoken::decode::<GoogleRegClaims>(
        token,
        &jsonwebtoken::DecodingKey::from_secret(secret.as_bytes()),
        &jsonwebtoken::Validation::default(),
    )
    .map_err(|_| {
        AppError::BadRequest(
            "Sesi pendaftaran Google sudah kadaluarsa. Silakan ulangi masuk dengan Google.".into(),
        )
    })?;

    if data.claims.purpose != GOOGLE_REG_TOKEN_PURPOSE {
        return Err(AppError::BadRequest("Token pendaftaran Google tidak valid".into()));
    }
    Ok(data.claims)
}

async fn resolve_unique_username(db: &crate::db::Db, base: &str) -> AppResult<String> {
    let exists: Option<(i32,)> =
        sqlx::query_as("SELECT id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1")
            .bind(base)
            .fetch_optional(db)
            .await?;
    if exists.is_none() {
        return Ok(base.to_string());
    }

    for suffix in 2..=50 {
        let candidate = format!("{}{}", base, suffix);
        let taken: Option<(i32,)> =
            sqlx::query_as("SELECT id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1")
                .bind(&candidate)
                .fetch_optional(db)
                .await?;
        if taken.is_none() {
            return Ok(candidate);
        }
    }

    Ok(format!("{}_{}", base, &generate_token(3)))
}

fn issue_login_session_response(user: &UserRow, jwt_secret: &str, message: &str) -> AppResult<Response> {
    let current_user = CurrentUser {
        id: user.id,
        nama: user.nama.clone(),
        username: user.username.clone(),
        email: user.email.clone(),
        role: parse_role(&user.role),
    };

    let token = create_token(&current_user, jwt_secret)
        .map_err(|e| AppError::Internal(format!("Token creation failed: {e}")))?;

    let cookie = build_auth_cookie(&token, 7 * 24 * 60 * 60);

    let body = json!({
        "message": message,
        "user": {
            "id": user.id,
            "nama": user.nama,
            "username": user.username,
            "email": user.email,
            "role": user.role,
        }
    });

    Ok(json_response_with_cookie(body, cookie))
}

async fn google_config(State(state): State<Arc<AppState>>) -> AppResult<Json<serde_json::Value>> {
    if state.google_oauth.is_configured() {
        Ok(Json(json!({
            "enabled": true,
            "clientId": state.google_oauth.client_id(),
        })))
    } else {
        Ok(Json(json!({
            "enabled": false,
            "clientId": null,
        })))
    }
}

#[derive(Deserialize)]
struct GoogleLoginRequest {
    credential: String,
}

async fn google_login(
    State(state): State<Arc<AppState>>,
    Json(body): Json<GoogleLoginRequest>,
) -> AppResult<Response> {
    let google_info = state.google_oauth.verify_id_token(&body.credential).await?;

    if !state.login_limiter.check(&google_info.email) {
        return Err(AppError::RateLimited);
    }

    let existing = sqlx::query_as::<_, UserRow>(
        "SELECT id, nama, username, email, no_hp, password, role, status, email_verified \
         FROM users WHERE LOWER(email) = $1 LIMIT 1",
    )
    .bind(&google_info.email)
    .fetch_optional(&state.db)
    .await?;

    if let Some(user) = existing {
        if user.status == "inactive" {
            if !user.email_verified {
                // Previously registered manually but never completed email OTP; Google has verified this email.
                sqlx::query(
                    "UPDATE users SET status = 'active', email_verified = true, last_login_at = NOW() WHERE id = $1",
                )
                .bind(user.id)
                .execute(&state.db)
                .await?;
            } else {
                return Err(AppError::BadRequest(
                    "Akun Anda telah dinonaktifkan. Hubungi admin.".into(),
                ));
            }
        } else {
            sqlx::query("UPDATE users SET last_login_at = NOW() WHERE id = $1")
                .bind(user.id)
                .execute(&state.db)
                .await?;
        }

        return issue_login_session_response(&user, &state.config.jwt_secret, "Login berhasil");
    }

    // New user: require active WhatsApp number before creating the account
    let username_base = derive_username_base_from_email(&google_info.email);
    let suggested_username = resolve_unique_username(&state.db, &username_base).await?;
    let registration_token = create_google_reg_token(
        &google_info.sub,
        &google_info.email,
        &google_info.nama,
        &state.config.jwt_secret,
    )?;

    Ok(Json(json!({
        "needsRegistration": true,
        "registrationToken": registration_token,
        "profile": {
            "nama": google_info.nama,
            "username": suggested_username,
            "email": google_info.email,
        }
    }))
    .into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoogleCompleteRequest {
    registration_token: String,
    #[serde(alias = "no_hp")]
    no_hp: String,
}

async fn google_complete_registration(
    State(state): State<Arc<AppState>>,
    Json(body): Json<GoogleCompleteRequest>,
) -> AppResult<Response> {
    let claims = verify_google_reg_token(&body.registration_token, &state.config.jwt_secret)?;

    if !state.register_limiter.check(&claims.email) {
        return Err(AppError::RateLimited);
    }

    let phone_clean: String = body
        .no_hp
        .trim()
        .chars()
        .filter(|c| !matches!(c, ' ' | '-' | '(' | ')'))
        .collect();
    let phone_regex = regex_lite::Regex::new(r"^(\+62|62|0)[0-9]{8,13}$").unwrap();
    if !phone_regex.is_match(&phone_clean) {
        return Err(AppError::BadRequest(
            "Format nomor WhatsApp tidak valid (contoh: 081234567890)".into(),
        ));
    }

    // If the email was concurrently registered and is already active, log them straight in.
    if let Some(existing) = sqlx::query_as::<_, UserRow>(
        "SELECT id, nama, username, email, no_hp, password, role, status, email_verified \
         FROM users WHERE LOWER(email) = $1 LIMIT 1",
    )
    .bind(&claims.email)
    .fetch_optional(&state.db)
    .await?
    {
        if existing.status == "inactive" && existing.email_verified {
            return Err(AppError::BadRequest(
                "Akun Anda telah dinonaktifkan. Hubungi admin.".into(),
            ));
        }
        sqlx::query(
            "UPDATE users SET status = 'active', email_verified = true, last_login_at = NOW() WHERE id = $1",
        )
        .bind(existing.id)
        .execute(&state.db)
        .await?;
        return issue_login_session_response(&existing, &state.config.jwt_secret, "Login berhasil");
    }

    // Ensure WhatsApp number is not already owned by a verified account
    if let Some((existing_phone_id, is_verified)) = sqlx::query_as::<_, (i32, bool)>(
        "SELECT id, email_verified FROM users WHERE no_hp = $1 LIMIT 1",
    )
    .bind(&phone_clean)
    .fetch_optional(&state.db)
    .await?
    {
        if is_verified {
            return Err(AppError::Conflict(
                "Nomor WhatsApp sudah terdaftar pada akun lain".into(),
            ));
        }
        sqlx::query("DELETE FROM users WHERE id = $1 AND email_verified = false")
            .bind(existing_phone_id)
            .execute(&state.db)
            .await?;
    }

    let username_base = derive_username_base_from_email(&claims.email);
    let final_username = resolve_unique_username(&state.db, &username_base).await?;
    let sentinel_password = generate_no_password_sentinel();

    let created_user = sqlx::query_as::<_, UserRow>(
        "INSERT INTO users (nama, username, email, no_hp, password, role, status, email_verified, last_login_at) \
         VALUES ($1, $2, $3, $4, $5, 'user', 'active', true, NOW()) \
         RETURNING id, nama, username, email, no_hp, password, role, status, email_verified",
    )
    .bind(&claims.nama)
    .bind(&final_username)
    .bind(&claims.email)
    .bind(&phone_clean)
    .bind(&sentinel_password)
    .fetch_one(&state.db)
    .await?;

    tracing::info!(
        "Google OAuth registration completed: user_id={}, username={}, email={}",
        created_user.id,
        created_user.username,
        created_user.email
    );

    issue_login_session_response(&created_user, &state.config.jwt_secret, "Pendaftaran berhasil")
}

// ── Logout ─────────────────────────────────────────────────────────────

async fn logout() -> AppResult<Response> {
    let cookie = build_auth_cookie("", 0);
    let body = json!({ "message": "Logout berhasil" });
    Ok(json_response_with_cookie(body, cookie))
}

// ── Me ─────────────────────────────────────────────────────────────────

async fn me(
    State(state): State<Arc<AppState>>,
    user: Option<Extension<CurrentUser>>,
) -> AppResult<Json<serde_json::Value>> {
    let user = match user {
        Some(Extension(u)) => u,
        None => return Ok(Json(json!({ "user": null }))),
    };

    // Cross-check DB for role/status/balance
    let db_user: Option<(String, String, i64)> = sqlx::query_as(
        "SELECT role, status, balance FROM users WHERE id = $1"
    )
    .bind(user.id)
    .fetch_optional(&state.db)
    .await?;

    let (role, balance) = if let Some((db_role, db_status, db_balance)) = db_user {
        if db_status != "active" {
            return Ok(Json(json!({ "user": null })));
        }
        (db_role, db_balance)
    } else {
        (format!("{:?}", user.role).to_lowercase(), 0)
    };

    Ok(Json(json!({
        "user": {
            "id": user.id,
            "nama": user.nama,
            "username": user.username,
            "email": user.email,
            "role": role,
            "balance": balance,
        }
    })))
}

// ── Verify Email ───────────────────────────────────────────────────────

#[derive(Deserialize)]
struct VerifyEmailRequest {
    email: String,
    otp: String,
}

async fn verify_email(
    State(state): State<Arc<AppState>>,
    Json(body): Json<VerifyEmailRequest>,
) -> AppResult<Json<serde_json::Value>> {
    let email = body.email.trim().to_lowercase();
    let otp = body.otp.trim().to_string();

    if email.is_empty() || otp.is_empty() {
        return Err(AppError::BadRequest("Email dan kode OTP wajib diisi".into()));
    }

    if !state.verify_limiter.check(&email) {
        return Err(AppError::RateLimited);
    }

    let record: Option<(i32, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, expires_at FROM email_verifications WHERE LOWER(email) = $1 AND otp = $2 AND used = false ORDER BY created_at DESC LIMIT 1"
    )
    .bind(&email)
    .bind(&otp)
    .fetch_optional(&state.db)
    .await?;

    let (record_id, expires_at) = match record {
        Some(r) => r,
        None => return Err(AppError::BadRequest("Kode verifikasi salah".into())),
    };

    if Utc::now() > expires_at {
        return Err(AppError::BadRequest("Kode verifikasi sudah kadaluarsa. Silakan kirim ulang.".into()));
    }

    // Transaction: mark OTP used + activate user
    let mut tx = state.db.begin().await?;

    sqlx::query("UPDATE email_verifications SET used = true WHERE id = $1")
        .bind(record_id)
        .execute(&mut *tx)
        .await?;

    sqlx::query("UPDATE users SET email_verified = true, status = 'active' WHERE LOWER(email) = $1")
        .bind(&email)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;

    Ok(Json(json!({
        "message": "Email berhasil diverifikasi! Silakan login.",
        "verified": true
    })))
}

// ── Resend OTP ─────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ResendOtpRequest {
    email: String,
}

async fn resend_otp(
    State(state): State<Arc<AppState>>,
    Json(body): Json<ResendOtpRequest>,
) -> AppResult<Json<serde_json::Value>> {
    let email = body.email.trim().to_lowercase();

    if email.is_empty() {
        return Err(AppError::BadRequest("Email wajib diisi".into()));
    }

    // Check user exists and not verified
    let user: Option<(i32, bool)> = sqlx::query_as(
        "SELECT id, email_verified FROM users WHERE LOWER(email) = $1"
    )
    .bind(&email)
    .fetch_optional(&state.db)
    .await?;

    match user {
        Some((_, true)) | None => {
            return Ok(Json(json!({ "message": "Kode verifikasi telah dikirim jika email terdaftar" })));
        }
        _ => {}
    }

    // 60-second cooldown
    let last_otp: Option<(DateTime<Utc>,)> = sqlx::query_as(
        "SELECT created_at FROM email_verifications WHERE LOWER(email) = $1 AND used = false ORDER BY created_at DESC LIMIT 1"
    )
    .bind(&email)
    .fetch_optional(&state.db)
    .await?;

    if let Some((created_at,)) = last_otp {
        let elapsed = (Utc::now() - created_at).num_seconds();
        if elapsed < 60 {
            return Err(AppError::BadRequest("Tunggu 60 detik sebelum mengirim ulang".into()));
        }
    }

    // Invalidate old OTPs
    sqlx::query("UPDATE email_verifications SET used = true WHERE LOWER(email) = $1 AND used = false")
        .bind(&email)
        .execute(&state.db)
        .await?;

    let otp = generate_otp();
    let expires_at = Utc::now() + chrono::Duration::minutes(10);

    sqlx::query("INSERT INTO email_verifications (email, otp, expires_at) VALUES ($1, $2, $3)")
        .bind(&email)
        .bind(&otp)
        .bind(expires_at)
        .execute(&state.db)
        .await?;

    if let Err(e) = state.mailer.send_otp_email(&email, &otp).await {
        tracing::error!("Failed to send OTP email: {e}");
        return Err(AppError::Internal("Gagal mengirim email".into()));
    }

    Ok(Json(json!({ "message": "Kode verifikasi baru telah dikirim" })))
}

// ── Forgot Password ───────────────────────────────────────────────────

#[derive(Deserialize)]
struct ForgotPasswordRequest {
    email: String,
}

async fn forgot_password(
    State(state): State<Arc<AppState>>,
    Json(body): Json<ForgotPasswordRequest>,
) -> AppResult<Json<serde_json::Value>> {
    let email = body.email.trim().to_lowercase();

    if email.is_empty() {
        return Err(AppError::BadRequest("Email wajib diisi".into()));
    }

    if !state.forgot_limiter.check(&email) {
        return Err(AppError::RateLimited);
    }

    let generic_msg = json!({ "message": "Jika email terdaftar, link reset password telah dikirim" });

    let user: Option<(i32,)> = sqlx::query_as("SELECT id FROM users WHERE LOWER(email) = $1")
        .bind(&email)
        .fetch_optional(&state.db)
        .await?;

    if user.is_none() {
        return Ok(Json(generic_msg));
    }

    // Invalidate old tokens
    sqlx::query("UPDATE password_resets SET used = true WHERE LOWER(email) = $1 AND used = false")
        .bind(&email)
        .execute(&state.db)
        .await?;

    let token = generate_token(32);
    let expires_at = Utc::now() + chrono::Duration::hours(1);

    sqlx::query("INSERT INTO password_resets (email, token, expires_at) VALUES ($1, $2, $3)")
        .bind(&email)
        .bind(&token)
        .bind(expires_at)
        .execute(&state.db)
        .await?;

    if let Err(e) = state.mailer.send_reset_email(&email, &token, &state.config.app_url).await {
        tracing::error!("Failed to send reset email: {e}");
        return Err(AppError::Internal("Gagal mengirim email. Coba lagi nanti.".into()));
    }

    Ok(Json(generic_msg))
}

// ── Reset Password ────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetPasswordRequest {
    token: String,
    password: String,
    confirm_password: String,
}

async fn reset_password(
    State(state): State<Arc<AppState>>,
    Json(body): Json<ResetPasswordRequest>,
) -> AppResult<Json<serde_json::Value>> {
    if body.token.is_empty() || body.password.is_empty() || body.confirm_password.is_empty() {
        return Err(AppError::BadRequest("Semua field wajib diisi".into()));
    }

    if body.password.len() < 6 {
        return Err(AppError::BadRequest("Password minimal 6 karakter".into()));
    }

    if body.password != body.confirm_password {
        return Err(AppError::BadRequest("Konfirmasi password tidak cocok".into()));
    }

    let record: Option<(i32, String, bool, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, email, used, expires_at FROM password_resets WHERE token = $1"
    )
    .bind(&body.token)
    .fetch_optional(&state.db)
    .await?;

    let (record_id, email, used, expires_at) = match record {
        Some(r) => r,
        None => return Err(AppError::BadRequest("Token tidak valid".into())),
    };

    if used {
        return Err(AppError::BadRequest("Token sudah digunakan".into()));
    }

    if Utc::now() > expires_at {
        return Err(AppError::BadRequest("Token sudah kadaluarsa. Silakan minta reset password ulang.".into()));
    }

    let hashed = hash_password(&body.password)?;

    let mut tx = state.db.begin().await?;

    sqlx::query("UPDATE users SET password = $1 WHERE LOWER(email) = LOWER($2)")
        .bind(&hashed)
        .bind(&email)
        .execute(&mut *tx)
        .await?;

    sqlx::query("UPDATE password_resets SET used = true WHERE id = $1")
        .bind(record_id)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;

    Ok(Json(json!({
        "message": "Password berhasil direset. Silakan login dengan password baru."
    })))
}

// ── Helpers ────────────────────────────────────────────────────────────

#[derive(sqlx::FromRow)]
struct UserRow {
    id: i32,
    nama: String,
    username: String,
    email: String,
    no_hp: String,
    password: String,
    role: String,
    status: String,
    email_verified: bool,
}

fn hash_password(password: &str) -> AppResult<String> {
    crate::middleware::auth::hash_password(password)
}

fn verify_password(password: &str, hash: &str) -> AppResult<bool> {
    Ok(crate::middleware::auth::verify_password(password, hash))
}

fn parse_role(role: &str) -> UserRole {
    match role {
        "admin" => UserRole::Admin,
        "superadmin" => UserRole::Superadmin,
        "reseller" => UserRole::Reseller,
        _ => UserRole::User,
    }
}

fn build_auth_cookie(token: &str, max_age_secs: i64) -> String {
    let secure = std::env::var("NODE_ENV").unwrap_or_default() == "production";
    let secure_str = if secure { "; Secure" } else { "" };
    format!(
        "bara_token={}; HttpOnly; SameSite=Lax; Path=/; Max-Age={}{}",
        token, max_age_secs, secure_str
    )
}

fn json_response_with_cookie(body: serde_json::Value, cookie: String) -> Response {
    let mut response = Json(body).into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        cookie.parse().unwrap(),
    );
    response
}

trait IntoResponseWithStatus {
    fn into_response_with_status(self, status: axum::http::StatusCode) -> Response;
}

impl IntoResponseWithStatus for Json<serde_json::Value> {
    fn into_response_with_status(self, status: axum::http::StatusCode) -> Response {
        let mut response = self.into_response();
        *response.status_mut() = status;
        response
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn google_reg_token_roundtrip_and_rejects_wrong_secret() {
        let secret = "test-jwt-secret-32-chars-minimum-value";
        let tok = create_google_reg_token("sub123", "blablalba@gmail.com", "Bima Cakra", secret).unwrap();
        let decoded = verify_google_reg_token(&tok, secret).unwrap();
        assert_eq!(decoded.sub, "sub123");
        assert_eq!(decoded.email, "blablalba@gmail.com");
        assert_eq!(decoded.nama, "Bima Cakra");
        assert_eq!(decoded.purpose, GOOGLE_REG_TOKEN_PURPOSE);

        assert!(verify_google_reg_token(&tok, "wrong-secret").is_err());
    }
}
