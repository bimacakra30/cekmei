use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use jsonwebtoken::{decode, decode_header, Algorithm, DecodingKey, Validation};
use reqwest::Client;
use serde::Deserialize;
use tokio::sync::RwLock;

use crate::error::{AppError, AppResult};
use crate::utils::crypto::generate_token;

const GOOGLE_JWKS_URL: &str = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS: &[&str] = &["https://accounts.google.com", "accounts.google.com"];
const MIN_JWKS_TTL_SECS: u64 = 300;
const MAX_JWKS_TTL_SECS: u64 = 6 * 3600;
const DEFAULT_JWKS_TTL_SECS: u64 = 3600;

/// Sentinel prefix stored in `users.password` for Google-registered users who haven't set a local password yet.
/// Because it does not start with `$argon2` or `$2`, `verify_password` always rejects it.
pub const NO_PASSWORD_SENTINEL_PREFIX: &str = "!google_oauth_no_password!";

pub fn has_usable_password(stored_hash: &str) -> bool {
    !stored_hash.is_empty() && !stored_hash.starts_with(NO_PASSWORD_SENTINEL_PREFIX)
}

pub fn generate_no_password_sentinel() -> String {
    format!("{}{}", NO_PASSWORD_SENTINEL_PREFIX, generate_token(24))
}

/// Derive a clean lowercase username base from an email's local part (`blablalba@gmail.com` -> `blablalba`).
pub fn derive_username_base_from_email(email: &str) -> String {
    let local = email.split('@').next().unwrap_or("").trim().to_lowercase();
    let mut sanitized = String::with_capacity(local.len());
    let mut prev_underscore = false;

    for ch in local.chars() {
        if ch.is_ascii_alphanumeric() {
            sanitized.push(ch);
            prev_underscore = false;
        } else if (ch == '_' || ch == '.' || ch == '-' || ch == '+') && !prev_underscore && !sanitized.is_empty() {
            sanitized.push('_');
            prev_underscore = true;
        }
    }

    let trimmed = sanitized.trim_matches('_').to_string();
    let mut base: String = trimmed.chars().take(40).collect();

    if base.len() < 3 {
        if base.is_empty() {
            base = "user".to_string();
        } else {
            base = format!("user_{}", base);
        }
    }

    base
}

/// Pick a clean display name from Google profile fields, falling back to email prefix.
pub fn derive_display_name(
    name: Option<&str>,
    given_name: Option<&str>,
    family_name: Option<&str>,
    email: &str,
) -> String {
    let candidate = name
        .map(str::trim)
        .filter(|s| s.chars().count() >= 2)
        .map(|s| s.to_string())
        .or_else(|| {
            let combined = format!(
                "{} {}",
                given_name.unwrap_or("").trim(),
                family_name.unwrap_or("").trim()
            )
            .trim()
            .to_string();
            if combined.chars().count() >= 2 {
                Some(combined)
            } else {
                None
            }
        })
        .unwrap_or_else(|| derive_username_base_from_email(email));

    candidate.chars().take(100).collect()
}

#[derive(Debug, Clone)]
pub struct GoogleUserInfo {
    pub sub: String,
    pub email: String,
    pub nama: String,
}

#[derive(Debug, Deserialize)]
struct JwksResponse {
    keys: Vec<GoogleJwk>,
}

#[derive(Debug, Clone, Deserialize)]
struct GoogleJwk {
    kid: String,
    n: String,
    e: String,
    #[serde(default)]
    kty: String,
}

#[derive(Debug, Deserialize)]
struct GoogleIdTokenClaims {
    sub: String,
    email: Option<String>,
    #[serde(default)]
    email_verified: bool,
    name: Option<String>,
    given_name: Option<String>,
    family_name: Option<String>,
}

struct CachedJwks {
    keys: HashMap<String, GoogleJwk>,
    expires_at: Instant,
}

#[derive(Clone)]
pub struct GoogleOAuthVerifier {
    client: Client,
    client_id: String,
    jwks_cache: Arc<RwLock<Option<CachedJwks>>>,
}

impl GoogleOAuthVerifier {
    pub fn new(client_id: &str) -> Self {
        let client = Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .expect("Failed to build HTTP client for Google OAuth");

        Self {
            client,
            client_id: client_id.trim().to_string(),
            jwks_cache: Arc::new(RwLock::new(None)),
        }
    }

    pub fn is_configured(&self) -> bool {
        !self.client_id.is_empty()
    }

    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    async fn get_jwk(&self, kid: &str, force_refresh: bool) -> AppResult<Option<GoogleJwk>> {
        if !force_refresh {
            let guard = self.jwks_cache.read().await;
            if let Some(ref cached) = *guard {
                if Instant::now() < cached.expires_at {
                    if let Some(jwk) = cached.keys.get(kid) {
                        return Ok(Some(jwk.clone()));
                    }
                }
            }
        }

        let resp = self
            .client
            .get(GOOGLE_JWKS_URL)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("Gagal mengambil kunci verifikasi Google: {e}")))?;

        if !resp.status().is_success() {
            return Err(AppError::Internal(format!(
                "Google JWKS mengembalikan status {}",
                resp.status()
            )));
        }

        let ttl_secs = resp
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_max_age_secs)
            .unwrap_or(DEFAULT_JWKS_TTL_SECS)
            .clamp(MIN_JWKS_TTL_SECS, MAX_JWKS_TTL_SECS);

        let body: JwksResponse = resp
            .json()
            .await
            .map_err(|e| AppError::Internal(format!("Format Google JWKS tidak valid: {e}")))?;

        let mut map = HashMap::new();
        for key in body.keys {
            if key.kty == "RSA" && !key.kid.is_empty() && !key.n.is_empty() && !key.e.is_empty() {
                map.insert(key.kid.clone(), key);
            }
        }

        let found = map.get(kid).cloned();
        let mut guard = self.jwks_cache.write().await;
        *guard = Some(CachedJwks {
            keys: map,
            expires_at: Instant::now() + Duration::from_secs(ttl_secs),
        });

        Ok(found)
    }

    /// Verify a Google Identity Services ID token (RS256) against Google's JWKS,
    /// enforcing `aud == GOOGLE_CLIENT_ID`, valid issuer, expiration, and `email_verified == true`.
    pub async fn verify_id_token(&self, id_token: &str) -> AppResult<GoogleUserInfo> {
        if !self.is_configured() {
            return Err(AppError::BadRequest(
                "Login Google belum dikonfigurasi oleh admin".into(),
            ));
        }

        let token = id_token.trim();
        if token.is_empty() {
            return Err(AppError::BadRequest("Token Google tidak boleh kosong".into()));
        }

        let header = decode_header(token)
            .map_err(|_| AppError::BadRequest("Token Google tidak valid".into()))?;

        if header.alg != Algorithm::RS256 {
            return Err(AppError::BadRequest("Algoritma token Google tidak didukung".into()));
        }

        let kid = header
            .kid
            .ok_or_else(|| AppError::BadRequest("Header token Google tidak memiliki key ID".into()))?;

        let jwk = match self.get_jwk(&kid, false).await? {
            Some(k) => k,
            None => self
                .get_jwk(&kid, true)
                .await?
                .ok_or_else(|| AppError::BadRequest("Kunci verifikasi Google tidak dikenali".into()))?,
        };

        let decoding_key = DecodingKey::from_rsa_components(&jwk.n, &jwk.e)
            .map_err(|_| AppError::Internal("Gagal membaca public key Google".into()))?;

        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_audience(&[self.client_id.as_str()]);
        validation.set_issuer(GOOGLE_ISSUERS);
        validation.validate_exp = true;

        let token_data = decode::<GoogleIdTokenClaims>(token, &decoding_key, &validation)
            .map_err(|e| {
                tracing::warn!("Google ID token verification failed: {}", e);
                AppError::BadRequest("Token login Google tidak valid atau sudah kadaluarsa".into())
            })?;

        let claims = token_data.claims;
        if !claims.email_verified {
            return Err(AppError::BadRequest(
                "Email akun Google Anda belum terverifikasi".into(),
            ));
        }

        let email = claims
            .email
            .unwrap_or_default()
            .trim()
            .to_lowercase();
        if email.is_empty() || !email.contains('@') {
            return Err(AppError::BadRequest("Email tidak ditemukan pada akun Google".into()));
        }

        let nama = derive_display_name(
            claims.name.as_deref(),
            claims.given_name.as_deref(),
            claims.family_name.as_deref(),
            &email,
        );

        Ok(GoogleUserInfo {
            sub: claims.sub,
            email,
            nama,
        })
    }
}

fn parse_max_age_secs(cache_control: &str) -> Option<u64> {
    for part in cache_control.split(',') {
        let trimmed = part.trim().to_ascii_lowercase();
        if let Some(val) = trimmed.strip_prefix("max-age=") {
            if let Ok(secs) = val.trim().parse::<u64>() {
                return Some(secs);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_username_from_gmail_prefix() {
        assert_eq!(derive_username_base_from_email("blablalba@gmail.com"), "blablalba");
        assert_eq!(derive_username_base_from_email("Budi.Santoso+test@gmail.com"), "budi_santoso_test");
        assert_eq!(derive_username_base_from_email("ab@gmail.com"), "user_ab");
        assert_eq!(derive_username_base_from_email("...@gmail.com"), "user");
    }

    #[test]
    fn derives_display_name_with_fallbacks() {
        assert_eq!(
            derive_display_name(Some("  Bima Cakra  "), Some("Bima"), Some("Cakra"), "bima@gmail.com"),
            "Bima Cakra"
        );
        assert_eq!(
            derive_display_name(None, Some("Bima"), Some("Cakra"), "bima@gmail.com"),
            "Bima Cakra"
        );
        assert_eq!(
            derive_display_name(Some("A"), None, None, "blablalba@gmail.com"),
            "blablalba"
        );
    }

    #[test]
    fn sentinel_is_not_usable_password_and_fails_verification() {
        let sentinel = generate_no_password_sentinel();
        assert!(!has_usable_password(&sentinel));
        assert!(!crate::middleware::auth::verify_password("anything", &sentinel));
        assert!(!crate::middleware::auth::verify_password(&sentinel, &sentinel));

        let real_hash = crate::middleware::auth::hash_password("secret123").unwrap();
        assert!(has_usable_password(&real_hash));
        assert!(crate::middleware::auth::verify_password("secret123", &real_hash));
    }

    #[test]
    fn parses_cache_control_max_age() {
        assert_eq!(parse_max_age_secs("public, max-age=19421, must-revalidate"), Some(19421));
        assert_eq!(parse_max_age_secs("no-cache"), None);
    }
}
