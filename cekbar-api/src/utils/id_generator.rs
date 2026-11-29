use chrono::Utc;
use rand::Rng;

/// Generate unique order ID: CEKBAR-ORD-YYYYMMDD-XXXXX
pub fn generate_order_id() -> String {
    let now = Utc::now();
    let date = now.format("%Y%m%d");
    let mut rng = rand::thread_rng();
    let random: u32 = rng.gen_range(10000..99999);
    format!("CEKBAR-ORD-{}-{}", date, random)
}

/// Generate unique payment ID: CEKBAR-PAY-YYYYMMDD-XXXXX
pub fn generate_payment_id() -> String {
    let now = Utc::now();
    let date = now.format("%Y%m%d");
    let mut rng = rand::thread_rng();
    let random: u32 = rng.gen_range(10000..99999);
    format!("CEKBAR-PAY-{}-{}", date, random)
}

/// Generate unique topup ID: TOPUP-YYYYMMDD-XXXXX
pub fn generate_topup_id() -> String {
    let now = Utc::now();
    let date = now.format("%Y%m%d");
    let mut rng = rand::thread_rng();
    let random: u32 = rng.gen_range(10000..99999);
    format!("TOPUP-{}-{}", date, random)
}

/// Generate unique invoice number: INV-YYMMDD-XXXXX
pub fn generate_invoice_number() -> String {
    let now = Utc::now();
    let date = now.format("%y%m%d");
    let mut rng = rand::thread_rng();
    let random: u32 = rng.gen_range(10000..99999);
    format!("INV-{}-{}", date, random)
}

/// Generate unique manual balance adjustment reference ID: ADJ-YYYYMMDD-XXXXX
pub fn generate_adjust_id() -> String {
    let now = Utc::now();
    let date = now.format("%Y%m%d");
    let mut rng = rand::thread_rng();
    let random: u32 = rng.gen_range(10000..99999);
    format!("ADJ-{}-{}", date, random)
}

