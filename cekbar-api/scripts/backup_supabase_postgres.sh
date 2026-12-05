#!/usr/bin/env bash
# Cekbar: Daily Supabase PostgreSQL Backup Script (for VPS cron)
#
# Supabase Free tier does NOT include automated daily backups.
# Schedule this script via cron on your VPS to pull a verified compressed dump
# every night and keep 14 days of rotating backups.
#
# Prerequisites on VPS (Ubuntu/Debian):
#   sudo apt-get update && sudo apt-get install -y postgresql-client
#
# Make executable:
#   chmod +x /path/to/cekbar-api/scripts/backup_supabase_postgres.sh
#
# Example crontab (03:00 WIB / server local time daily):
#   0 3 * * * ENV_FILE=/path/to/cekbar-api/.env BACKUP_DIR=/var/backups/cekbar /path/to/cekbar-api/scripts/backup_supabase_postgres.sh >> /var/log/cekbar-backup.log 2>&1
#
# Example restore into a fresh PostgreSQL database:
#   pg_restore --clean --if-exists --no-owner --no-acl -d "$NEW_DATABASE_URL" /var/backups/cekbar/cekbar_YYYYMMDD_HHMMSS.dump

set -euo pipefail

ENV_FILE="${ENV_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.env}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/cekbar}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

DATABASE_URL="${BACKUP_DATABASE_URL:-${DATABASE_URL:-}}"
if [[ -z "$DATABASE_URL" ]]; then
    if [[ -f "$ENV_FILE" ]]; then
        # Extract DATABASE_URL safely without executing arbitrary shell code
        DATABASE_URL="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | head -n 1 | cut -d '=' -f 2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")"
    fi
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
    echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] ERROR: DATABASE_URL is not set and could not be read from $ENV_FILE" >&2
    exit 1
fi

if [[ "$DATABASE_URL" == *":6543/"* ]]; then
    echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] ERROR: pg_dump cannot run reliably on Transaction Pooler (:6543). Set BACKUP_DATABASE_URL to Supabase Session Pooler (:5432)." >&2
    exit 1
fi

if ! command -v pg_dump >/dev/null 2>&1; then
    echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] ERROR: pg_dump not found. Install postgresql-client first." >&2
    exit 1
fi

# Strip Prisma-style pgbouncer=true if present so pg_dump accepts the URI
CLEAN_DB_URL="$(printf '%s' "$DATABASE_URL" | sed -E 's/([?&])pgbouncer=true(&|$)/\1/g; s/[?&]$//')"

mkdir -p "$BACKUP_DIR"
umask 077

TIMESTAMP="$(date -u '+%Y%m%d_%H%M%S')"
TMP_FILE="${BACKUP_DIR}/.cekbar_${TIMESTAMP}.dump.tmp"
OUT_FILE="${BACKUP_DIR}/cekbar_${TIMESTAMP}.dump"

echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Starting pg_dump -> ${OUT_FILE}"

pg_dump \
    --format=custom \
    --compress=9 \
    --no-owner \
    --no-acl \
    --schema=public \
    --file="$TMP_FILE" \
    "$CLEAN_DB_URL"

# Verify dump integrity by reading its TOC via pg_restore
if ! pg_restore --list "$TMP_FILE" >/dev/null 2>&1; then
    rm -f "$TMP_FILE"
    echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] ERROR: Dump archive failed pg_restore --list verification!" >&2
    exit 1
fi

mv "$TMP_FILE" "$OUT_FILE"
FILE_SIZE="$(du -h "$OUT_FILE" | awk '{print $1}')"
echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Backup verified (${FILE_SIZE}): ${OUT_FILE}"

# Prune backups older than RETENTION_DAYS
find "$BACKUP_DIR" -type f -name 'cekbar_*.dump' -mtime +"$RETENTION_DAYS" -print -delete
echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Pruning complete (retention: ${RETENTION_DAYS} days)."
