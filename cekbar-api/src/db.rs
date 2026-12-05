use std::str::FromStr;
use std::time::Duration;

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::PgPool;

pub type Db = PgPool;

/// Parses a PostgreSQL connection URL and configures Supavisor/PgBouncer compatibility.
///
/// Strips the Prisma-style `pgbouncer=true` query parameter if present (since PostgreSQL
/// treats unknown query params as startup GUCs and rejects `pgbouncer`), and disables
/// sqlx's per-connection prepared statement cache when using Transaction Pooler (port 6543
/// or `pgbouncer=true`).
pub fn parse_connect_options(database_url: &str) -> Result<(PgConnectOptions, bool), sqlx::Error> {
    let mut has_pgbouncer_flag = false;
    let cleaned_url = if let Some((base, query)) = database_url.split_once('?') {
        let mut kept = Vec::new();
        for pair in query.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            if k.eq_ignore_ascii_case("pgbouncer") {
                if v.eq_ignore_ascii_case("true") || v == "1" {
                    has_pgbouncer_flag = true;
                }
                continue;
            }
            kept.push(pair);
        }
        if kept.is_empty() {
            base.to_string()
        } else {
            format!("{}?{}", base, kept.join("&"))
        }
    } else {
        database_url.to_string()
    };

    let mut opts = PgConnectOptions::from_str(&cleaned_url)?;
    let uses_tx_pooler = opts.get_port() == 6543 || has_pgbouncer_flag;
    if uses_tx_pooler {
        opts = opts.statement_cache_capacity(0);
    }

    Ok((opts, uses_tx_pooler))
}

/// Builds a PostgreSQL connection pool tuned for Supabase (Session or Transaction Pooler)
/// as well as direct local PostgreSQL connections.
pub async fn connect_pool(database_url: &str) -> Result<PgPool, sqlx::Error> {
    let (opts, uses_tx_pooler) = parse_connect_options(database_url)?;

    if uses_tx_pooler {
        tracing::info!("PostgreSQL pool configured for Transaction Pooler (statement cache disabled)");
    }

    PgPoolOptions::new()
        .min_connections(2)
        .max_connections(8)
        .acquire_timeout(Duration::from_secs(15))
        .idle_timeout(Duration::from_secs(300))
        .max_lifetime(Duration::from_secs(1800))
        .test_before_acquire(true)
        .connect_with(opts)
        .await
}

#[cfg(test)]
mod tests {
    use super::parse_connect_options;

    #[test]
    fn parses_supabase_session_pooler_5432() {
        let url = "postgresql://postgres.abcdef:secret@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=require";
        let (opts, tx_pooler) = parse_connect_options(url).expect("should parse session pooler URL");
        assert!(!tx_pooler);
        assert_eq!(opts.get_port(), 5432);
    }

    #[test]
    fn parses_supabase_tx_pooler_6543_with_pgbouncer_flag() {
        let url = "postgresql://postgres.abcdef:secret@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?pgbouncer=true&sslmode=require";
        let (opts, tx_pooler) = parse_connect_options(url).expect("should parse tx pooler URL");
        assert!(tx_pooler);
        assert_eq!(opts.get_port(), 6543);
    }

    #[test]
    fn parses_local_postgres_without_query() {
        let url = "postgresql://postgres:password@127.0.0.1:5432/cekbar";
        let (opts, tx_pooler) = parse_connect_options(url).expect("should parse local URL");
        assert!(!tx_pooler);
        assert_eq!(opts.get_port(), 5432);
    }
}
