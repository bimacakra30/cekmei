#!/usr/bin/env node
/**
 * Cekbar: MySQL -> Supabase PostgreSQL Data Migration Script
 *
 * Copies all 9 tables in foreign-key order inside a single PostgreSQL transaction,
 * converts MySQL types (TINYINT booleans, naive UTC DATETIME, JSON -> JSONB),
 * resets PostgreSQL identity sequences, and verifies exact row counts + wallet
 * balance checksums between source MySQL and destination PostgreSQL.
 *
 * Usage:
 *   cd cekbar-api/scripts
 *   npm install
 *
 *   # Preview source counts & verify connectivity without writing:
 *   MYSQL_DATABASE_URL="mysql://user:pass@host:3306/cekbar" \
 *   POSTGRES_DATABASE_URL="postgresql://postgres.<ref>:<pass>@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=require" \
 *   node migrate_mysql_to_postgres.mjs --dry-run
 *
 *   # Apply schema (if empty DB) and migrate all rows:
 *   node migrate_mysql_to_postgres.mjs --apply-schema
 *
 *   # Re-run on a staging DB by wiping destination tables first:
 *   node migrate_mysql_to_postgres.mjs --truncate
 *
 * Optional env:
 *   MYSQL_SOURCE_TZ_OFFSET="+00:00"  (default UTC; set "+07:00" ONLY if legacy MySQL stored WIB wall-clock times)
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import pg from "pg";

const { Client: PgClient } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCHEMA_PATH = path.resolve(__dirname, "../migrations/001_initial_postgres_schema.sql");

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has("--dry-run");
const APPLY_SCHEMA = args.has("--apply-schema");
const TRUNCATE_DEST = args.has("--truncate");

const MYSQL_URL = process.env.MYSQL_DATABASE_URL?.trim();
const PG_URL = process.env.POSTGRES_DATABASE_URL?.trim();
const SOURCE_TZ_OFFSET = (process.env.MYSQL_SOURCE_TZ_OFFSET || "+00:00").trim();

if (!MYSQL_URL || !PG_URL) {
  console.error("ERROR: Both MYSQL_DATABASE_URL and POSTGRES_DATABASE_URL must be set.");
  console.error("Example:");
  console.error('  MYSQL_DATABASE_URL="mysql://root:pass@127.0.0.1:3306/cekbar"');
  console.error('  POSTGRES_DATABASE_URL="postgresql://postgres.<ref>:<pass>@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=require"');
  process.exit(1);
}

if (!/^[+-]\d{2}:\d{2}$/.test(SOURCE_TZ_OFFSET)) {
  console.error(`ERROR: Invalid MYSQL_SOURCE_TZ_OFFSET "${SOURCE_TZ_OFFSET}". Expected format like "+00:00" or "+07:00".`);
  process.exit(1);
}

// Strict FK dependency order (parents before children)
const TABLES = [
  {
    name: "users",
    hasIdSequence: true,
    columns: [
      "id", "nama", "username", "email", "no_hp", "password", "role",
      "balance", "status", "email_verified", "last_login_at", "created_at", "updated_at",
    ],
    boolCols: new Set(["email_verified"]),
    tsCols: new Set(["last_login_at", "created_at", "updated_at"]),
    jsonCols: new Set(),
  },
  {
    name: "services",
    hasIdSequence: true,
    columns: [
      "id", "service_id", "service_name", "group_name", "category",
      "api_provider", "api_service_id", "api_type", "buy_price", "sell_price",
      "reseller_price", "warranty_days", "time_info", "info", "min_qty",
      "max_qty", "custom_field_name", "custom_field_regex", "custom_field_maxlen",
      "allow_bulk", "is_active", "last_synced_at", "created_at", "updated_at",
    ],
    boolCols: new Set(["allow_bulk", "is_active"]),
    tsCols: new Set(["last_synced_at", "created_at", "updated_at"]),
    jsonCols: new Set(),
  },
  {
    name: "orders",
    hasIdSequence: true,
    columns: [
      "id", "order_id", "user_id", "service_id", "service_name", "imei_list",
      "total_price", "payment_method", "status", "dhru_order_id", "ceir_order_id",
      "roamer_months", "warranty_days", "status_note", "unit_price", "results",
      "is_direct_order", "is_manual_order", "admin_note", "processed_by",
      "processed_at", "created_at", "updated_at", "completed_at", "warranty_expires_at",
    ],
    boolCols: new Set(["is_direct_order", "is_manual_order"]),
    tsCols: new Set(["processed_at", "created_at", "updated_at", "completed_at", "warranty_expires_at"]),
    jsonCols: new Set(["imei_list", "results"]),
  },
  {
    name: "payments",
    hasIdSequence: true,
    columns: [
      "id", "payment_id", "order_id", "amount", "fee", "total_amount",
      "qris_id", "trx_id", "qr_image", "qris_url", "gopay_transaction_id",
      "payer_issuer", "payment_type", "status", "confirmed_at", "expires_at",
      "created_at", "updated_at",
    ],
    boolCols: new Set(),
    tsCols: new Set(["confirmed_at", "expires_at", "created_at", "updated_at"]),
    jsonCols: new Set(),
  },
  {
    name: "topups",
    hasIdSequence: true,
    columns: [
      "id", "topup_id", "invoice_number", "user_id", "method", "amount",
      "fee", "total_amount", "qris_id", "trx_id", "qr_image", "qris_url",
      "gopay_transaction_id", "payer_issuer", "status", "note", "created_by",
      "confirmed_at", "expires_at", "created_at", "updated_at",
    ],
    boolCols: new Set(),
    tsCols: new Set(["confirmed_at", "expires_at", "created_at", "updated_at"]),
    jsonCols: new Set(),
  },
  {
    name: "wallet_transactions",
    hasIdSequence: true,
    columns: [
      "id", "user_id", "type", "direction", "service_category", "amount",
      "balance_before", "balance_after", "reference_id", "title", "description",
      "created_by", "created_at",
    ],
    boolCols: new Set(),
    tsCols: new Set(["created_at"]),
    jsonCols: new Set(),
  },
  {
    name: "system_settings",
    hasIdSequence: false,
    columns: ["key_name", "value", "updated_at"],
    boolCols: new Set(),
    tsCols: new Set(["updated_at"]),
    jsonCols: new Set(),
  },
  {
    name: "password_resets",
    hasIdSequence: true,
    columns: ["id", "email", "token", "used", "expires_at", "created_at"],
    boolCols: new Set(["used"]),
    tsCols: new Set(["expires_at", "created_at"]),
    jsonCols: new Set(),
  },
  {
    name: "email_verifications",
    hasIdSequence: true,
    columns: ["id", "email", "otp", "used", "expires_at", "created_at"],
    boolCols: new Set(["used"]),
    tsCols: new Set(["expires_at", "created_at"]),
    jsonCols: new Set(),
  },
];

function buildPgClientConfig(connectionString) {
  const url = new URL(connectionString);
  const host = url.hostname.toLowerCase();
  const sslMode = (url.searchParams.get("sslmode") || "").toLowerCase();

  // Strip params that confuse node-postgres / Supavisor
  url.searchParams.delete("pgbouncer");
  const needsSsl =
    host.endsWith(".supabase.com") ||
    host.endsWith(".supabase.co") ||
    sslMode === "require" ||
    sslMode === "verify-ca" ||
    sslMode === "verify-full";

  if (needsSsl) {
    url.searchParams.delete("sslmode");
  }

  return {
    connectionString: url.toString(),
    ssl: needsSsl ? { rejectUnauthorized: false } : false,
  };
}

function normalizeTimestamp(val, colName, tableName) {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  const s = String(val).trim();
  if (!s || s.startsWith("0000-00-00")) {
    console.warn(`  [WARN] Invalid zero timestamp in ${tableName}.${colName}: "${s}" -> NULL`);
    return null;
  }
  // Already ISO with timezone
  if (s.includes("T") && (s.endsWith("Z") || /[+-]\d{2}:?\d{2}$/.test(s))) {
    return s;
  }
  // MySQL DATETIME string: "YYYY-MM-DD HH:MM:SS(.ffffff)"
  const iso = `${s.replace(" ", "T")}${SOURCE_TZ_OFFSET}`;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Unparseable timestamp in ${tableName}.${colName}: "${s}"`);
  }
  return parsed.toISOString();
}

function normalizeJson(val, colName, tableName) {
  if (val === null || val === undefined) return null;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    // Validate JSON string so Postgres JSONB never fails silently
    return JSON.stringify(JSON.parse(trimmed));
  }
  return JSON.stringify(val);
}

function normalizeValue(val, col, spec) {
  if (val === null || val === undefined) return null;
  if (spec.boolCols.has(col)) {
    if (typeof val === "boolean") return val;
    if (Buffer.isBuffer(val)) return val[0] !== 0;
    return Number(val) !== 0;
  }
  if (spec.tsCols.has(col)) {
    return normalizeTimestamp(val, col, spec.name);
  }
  if (spec.jsonCols.has(col)) {
    return normalizeJson(val, col, spec.name);
  }
  return val;
}

async function fetchMysqlStats(mysqlConn) {
  const counts = {};
  for (const tbl of TABLES) {
    const [rows] = await mysqlConn.query(`SELECT COUNT(*) AS cnt FROM \`${tbl.name}\``);
    counts[tbl.name] = BigInt(rows[0].cnt);
  }
  const [balRows] = await mysqlConn.query("SELECT COALESCE(SUM(balance), 0) AS total FROM `users`");
  const [topupRows] = await mysqlConn.query(
    "SELECT COALESCE(SUM(amount), 0) AS total FROM `topups` WHERE `status` = 'LUNAS'"
  );
  const [wtRows] = await mysqlConn.query(
    "SELECT COALESCE(SUM(amount), 0) AS total FROM `wallet_transactions`"
  );
  return {
    counts,
    totalUserBalance: BigInt(balRows[0].total),
    totalTopupLunas: BigInt(topupRows[0].total),
    totalWalletTxAmount: BigInt(wtRows[0].total),
  };
}

async function fetchPgStats(pgClient) {
  const counts = {};
  for (const tbl of TABLES) {
    const res = await pgClient.query(`SELECT COUNT(*)::text AS cnt FROM public.${tbl.name}`);
    counts[tbl.name] = BigInt(res.rows[0].cnt);
  }
  const balRes = await pgClient.query("SELECT COALESCE(SUM(balance), 0)::bigint::text AS total FROM public.users");
  const topupRes = await pgClient.query(
    "SELECT COALESCE(SUM(amount), 0)::bigint::text AS total FROM public.topups WHERE status = 'LUNAS'"
  );
  const wtRes = await pgClient.query(
    "SELECT COALESCE(SUM(amount), 0)::bigint::text AS total FROM public.wallet_transactions"
  );
  return {
    counts,
    totalUserBalance: BigInt(balRes.rows[0].total),
    totalTopupLunas: BigInt(topupRes.rows[0].total),
    totalWalletTxAmount: BigInt(wtRes.rows[0].total),
  };
}

async function main() {
  console.log("=== Cekbar MySQL -> Supabase PostgreSQL Migration ===");
  console.log(`Mode: ${DRY_RUN ? "DRY-RUN (read-only)" : "LIVE MIGRATION"}`);
  console.log(`Source timestamp offset assumption: ${SOURCE_TZ_OFFSET}`);

  const mysqlConn = await mysql.createConnection({
    uri: MYSQL_URL,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });

  const pgClient = new PgClient(buildPgClientConfig(PG_URL));
  await pgClient.connect();

  try {
    // Print MySQL server timezone info so operator can double-check UTC assumption
    const [tzRows] = await mysqlConn.query(
      "SELECT @@global.time_zone AS global_tz, @@session.time_zone AS session_tz, NOW() AS server_now, UTC_TIMESTAMP() AS utc_now"
    );
    console.log("MySQL time check:", tzRows[0]);

    // Verify all 9 source tables exist in MySQL
    const [mysqlTablesRows] = await mysqlConn.query("SHOW TABLES");
    const mysqlTableSet = new Set(mysqlTablesRows.map((r) => Object.values(r)[0]));
    for (const tbl of TABLES) {
      if (!mysqlTableSet.has(tbl.name)) {
        throw new Error(`Source MySQL is missing expected table: ${tbl.name}`);
      }
    }

    // Optionally apply consolidated PostgreSQL schema
    if (APPLY_SCHEMA && !DRY_RUN) {
      console.log(`Applying PostgreSQL schema from ${SCHEMA_PATH}...`);
      const schemaSql = fs.readFileSync(SCHEMA_PATH, "utf8");
      await pgClient.query(schemaSql);
      console.log("Schema applied cleanly.");
    }

    // Verify all 9 destination tables exist in PostgreSQL
    const pgTablesRes = await pgClient.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
    );
    const pgTableSet = new Set(pgTablesRes.rows.map((r) => r.tablename));
    const missingPgTables = TABLES.map((t) => t.name).filter((n) => !pgTableSet.has(n));
    if (missingPgTables.length > 0) {
      throw new Error(
        `Destination PostgreSQL is missing tables: ${missingPgTables.join(", ")}. ` +
          `Re-run with --apply-schema or start cekbar-api once so sqlx migrations run first.`
      );
    }

    const srcStats = await fetchMysqlStats(mysqlConn);
    console.log("\nSource MySQL summary:");
    for (const tbl of TABLES) {
      console.log(`  - ${tbl.name.padEnd(22)} ${srcStats.counts[tbl.name]} rows`);
    }
    console.log(`  - SUM(users.balance)     = ${srcStats.totalUserBalance}`);
    console.log(`  - SUM(topups LUNAS)      = ${srcStats.totalTopupLunas}`);
    console.log(`  - SUM(wallet_tx.amount)  = ${srcStats.totalWalletTxAmount}`);

    const existingPgStats = await fetchPgStats(pgClient);
    const totalDestRows = Object.values(existingPgStats.counts).reduce((a, b) => a + b, 0n);

    if (DRY_RUN) {
      console.log(`\nDestination PostgreSQL currently has ${totalDestRows} total rows across all 9 tables.`);
      console.log("Dry-run succeeded. Re-run without --dry-run to execute migration.");
      return;
    }

    if (totalDestRows > 0n && !TRUNCATE_DEST) {
      throw new Error(
        `Destination PostgreSQL is NOT empty (${totalDestRows} existing rows). ` +
          `Refusing to overwrite. If you intend to wipe and re-import, pass --truncate.`
      );
    }

    console.log("\nStarting transactional migration...");
    await pgClient.query("BEGIN");
    try {
      if (TRUNCATE_DEST && totalDestRows > 0n) {
        console.log("Truncating destination tables (CASCADE)...");
        await pgClient.query(
          `TRUNCATE TABLE ${TABLES.map((t) => `public.${t.name}`).join(", ")} RESTART IDENTITY CASCADE`
        );
      }

      const BATCH_SIZE = 200;

      for (const tbl of TABLES) {
        const selectCols = tbl.columns.map((c) => `\`${c}\``).join(", ");
        const [rows] = await mysqlConn.query(`SELECT ${selectCols} FROM \`${tbl.name}\``);

        if (rows.length === 0) {
          console.log(`  [0 rows] ${tbl.name}`);
          continue;
        }

        const pgCols = tbl.columns.map((c) => `"${c}"`).join(", ");

        for (let i = 0; i < rows.length; i += BATCH_SIZE) {
          const chunk = rows.slice(i, i + BATCH_SIZE);
          const values = [];
          const tuples = [];

          for (const row of chunk) {
            const placeholders = [];
            for (const col of tbl.columns) {
              values.push(normalizeValue(row[col], col, tbl));
              const idx = values.length;
              placeholders.push(tbl.jsonCols.has(col) ? `$${idx}::jsonb` : `$${idx}`);
            }
            tuples.push(`(${placeholders.join(", ")})`);
          }

          const insertSql = `INSERT INTO public.${tbl.name} (${pgCols}) VALUES ${tuples.join(", ")}`;
          await pgClient.query(insertSql, values);
        }

        console.log(`  [migrated ${rows.length} rows] ${tbl.name}`);
      }

      // Reset all identity sequences so future INSERTs continue smoothly after MAX(id)
      console.log("\nResetting PostgreSQL identity sequences...");
      for (const tbl of TABLES) {
        if (!tbl.hasIdSequence) continue;
        const seqRes = await pgClient.query(
          `SELECT setval(
             pg_get_serial_sequence('public.${tbl.name}', 'id'),
             COALESCE((SELECT MAX(id) FROM public.${tbl.name}), 1),
             (SELECT COUNT(*) > 0 FROM public.${tbl.name})
           ) AS next_val`
        );
        console.log(`  - ${tbl.name}.id sequence set -> ${seqRes.rows[0].next_val}`);
      }

      await pgClient.query("COMMIT");
      console.log("PostgreSQL transaction COMMITTED.");
    } catch (err) {
      await pgClient.query("ROLLBACK");
      console.error("Migration error -> PostgreSQL transaction ROLLED BACK cleanly.");
      throw err;
    }

    // Strict post-commit verification
    console.log("\nVerifying row counts and financial checksums...");
    const destStats = await fetchPgStats(pgClient);
    let hasMismatch = false;

    for (const tbl of TABLES) {
      const s = srcStats.counts[tbl.name];
      const d = destStats.counts[tbl.name];
      const ok = s === d;
      if (!ok) hasMismatch = true;
      console.log(
        `  ${ok ? "OK  " : "FAIL"} ${tbl.name.padEnd(22)} MySQL=${s} | Postgres=${d}`
      );
    }

    const checks = [
      ["SUM(users.balance)", srcStats.totalUserBalance, destStats.totalUserBalance],
      ["SUM(topups LUNAS)", srcStats.totalTopupLunas, destStats.totalTopupLunas],
      ["SUM(wallet_tx.amount)", srcStats.totalWalletTxAmount, destStats.totalWalletTxAmount],
    ];
    for (const [label, s, d] of checks) {
      const ok = s === d;
      if (!ok) hasMismatch = true;
      console.log(`  ${ok ? "OK  " : "FAIL"} ${label.padEnd(22)} MySQL=${s} | Postgres=${d}`);
    }

    if (hasMismatch) {
      console.error("\nVERIFICATION FAILED: One or more counts or sums do not match!");
      process.exit(1);
    }

    console.log("\nALL CHECKS PASSED. Data migration MySQL -> Supabase PostgreSQL completed cleanly.");
  } finally {
    await mysqlConn.end().catch(() => {});
    await pgClient.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("\nFATAL:", err.message || err);
  process.exit(1);
});
