import { AlertCircle, CheckCircle2, Globe } from "lucide-react";
import { cn } from "@/lib/utils";

export type CeirResultsData = {
  provider?: string;
  ceir_order_id?: string;
  ceirgo_order_id?: number;
  reference_id?: string | null;
  service_id?: number;
  service_code?: string;
  status?: string;
  result?: unknown;
  processed?: number;
  processed_success?: number;
  processed_error?: number;
  total_potong?: number;
  transaction_id?: string;
  error?: string;
  error_message?: string | null;
  errorCode?: string;
};

export type OrderResult = {
  imei?: string;
  status?: string;
  detail?: string;
};

export type Pagination = {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
};

export function isCeirResults(results: unknown): results is CeirResultsData {
  if (typeof results !== "object" || results === null) return false;
  return "service_id" in results || ("provider" in results && (results as { provider?: unknown }).provider === "ceirgo");
}

export function isCeirFailureResult(results: unknown): boolean {
  if (!isCeirResults(results)) return false;
  const errText = results.error || results.error_message;
  return Boolean(
    results.error || (results.provider === "ceirgo" && results.status === "failed" && errText)
  );
}

/**
 * Translate raw provider/network error codes into clear Indonesian messages for users.
 */
export function formatUserFriendlyError(raw?: string | null): string {
  const cleaned = (raw ?? "")
    .replace(/^Gagal proses otomatis:\s*/i, "")
    .replace(/^Gagal:\s*/i, "")
    .replace(/^\[[A-Z0-9_]+\]\s*/, "")
    .trim();

  if (!cleaned) {
    return "Pesanan gagal diproses. Jika sudah dibayar, dana otomatis dikembalikan ke saldo akun Anda.";
  }

  const lower = cleaned.toLowerCase();

  if (
    lower.includes("provider_transport_error") ||
    lower.includes("transport_error") ||
    lower.includes("connection reset") ||
    lower.includes("connection refused") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("dns error")
  ) {
    return "Koneksi ke server provider sedang gangguan sementara. Dana yang sudah dibayar otomatis dikembalikan ke saldo akun Anda, silakan coba lagi sebentar lagi.";
  }

  if (
    lower.includes("service_unavailable") ||
    lower.includes("upstream") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("maintenance")
  ) {
    return "Server provider sedang sibuk atau maintenance sementara. Dana yang sudah dibayar otomatis dikembalikan ke saldo akun Anda, silakan coba beberapa menit lagi.";
  }

  if (lower.includes("insufficient") || lower.includes("saldo ceirgo") || lower.includes("balance")) {
    return "Layanan sedang mengalami kendala sementara di server. Dana yang sudah dibayar otomatis dikembalikan ke saldo akun Anda, silakan hubungi admin atau coba lagi nanti.";
  }

  if (lower.includes("invalid_imei") || lower.includes("invalid imei") || lower.includes("invalid serial")) {
    return "Nomor IMEI / Serial Number ditolak oleh server provider. Mohon periksa kembali nomor perangkat Anda.";
  }

  return cleaned;
}

export type DhruParsedField = {
  key: string | null;
  value: string;
};

export type DhruItemData = {
  provider_order_id?: string | number | null;
  identifier?: string | null;
  imei?: string | null;
  status?: string | null;
  result?: unknown;
  message?: string | null;
};

export type DhruValueTone = "emerald" | "red" | "amber" | "default";

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    });
}

/**
 * Safely parse DHRU / Sickw HTML/plain text result into clean Key/Value lines without DOM HTML injection.
 */
export function parseDhruResultText(raw: unknown): DhruParsedField[] {
  if (raw === null || raw === undefined) return [];

  if (typeof raw === "object" && !Array.isArray(raw)) {
    const out: DhruParsedField[] = [];
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (v === null || v === undefined || v === "") continue;
      if (k === "provider_order_id" || k === "raw") continue;
      const valStr = typeof v === "object" ? JSON.stringify(v) : decodeHtmlEntities(String(v).replace(/<[^>]+>/g, " ")).trim();
      if (!valStr) continue;
      out.push({ key: k.replace(/_/g, " "), value: valStr });
    }
    return out;
  }

  const text = String(raw);
  if (!text.trim()) return [];

  const withNewlines = text
    .replace(/\r\n/g, "\n")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  const decoded = decodeHtmlEntities(withNewlines);
  const lines = decoded
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0 && !/^[-_=]{3,}$/.test(line));

  const fields: DhruParsedField[] = [];
  for (const line of lines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx > 0 && colonIdx <= 48) {
      const rawKey = line.slice(0, colonIdx).trim();
      const rawVal = line.slice(colonIdx + 1).trim();
      const looksLikeUrl = /^https?$/i.test(rawKey);
      if (rawKey && !looksLikeUrl) {
        fields.push({ key: rawKey, value: rawVal || "—" });
        continue;
      }
    }
    fields.push({ key: null, value: line });
  }
  return fields;
}

export function formatDhruPlainText(item: DhruItemData): string {
  const id = String(item.identifier ?? item.imei ?? "").trim();
  const fields = parseDhruResultText(item.result);
  const lines: string[] = [];
  if (id && !fields.some((f) => f.value.toUpperCase() === id.toUpperCase())) {
    lines.push(`IMEI / SN: ${id}`);
  }
  for (const f of fields) {
    lines.push(f.key ? `${f.key}: ${f.value}` : f.value);
  }
  if (lines.length === 0 && item.message) {
    lines.push(String(item.message));
  }
  return lines.join("\n");
}

export function isDhruItems(value: unknown): value is DhruItemData[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((x) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return false;
    const obj = x as Record<string, unknown>;
    return (
      "identifier" in obj ||
      "provider_order_id" in obj ||
      (typeof obj.result === "string" && ("status" in obj || "message" in obj))
    );
  });
}

export function getDhruValueTone(key: string | null, value: string): DhruValueTone {
  const k = (key ?? "").toLowerCase();
  const v = value.trim().toLowerCase();
  if (!v || v === "—") return "default";

  // SIM-Lock / Carrier Lock
  if (k.includes("sim-lock") || k.includes("sim lock") || k.includes("simlock")) {
    if (v.includes("unlocked")) return "emerald";
    if (v.includes("locked")) return "red";
  }

  // Find My iPhone / iCloud Lock / Activation Lock
  if (k.includes("icloud") || k.includes("find my") || k.includes("fmi") || k.includes("activation lock")) {
    if (v === "off" || v.startsWith("off ") || v.includes("clean")) return "emerald";
    if (v === "on" || v.startsWith("on ") || v.includes("lost") || v.includes("stolen") || v.includes("erased")) return "red";
  }

  // Blacklist / Lost / Stolen
  if (k.includes("blacklist") || k.includes("lost") || k.includes("stolen")) {
    if (v.includes("clean") || v === "no") return "emerald";
    if (v.includes("blacklist") || v.includes("lost") || v.includes("stolen") || v === "yes") return "red";
  }

  // Demo / Loaner / Refurbished / Replaced flags
  if (k.includes("demo") || k.includes("loaner") || k.includes("refurb") || k.includes("replace")) {
    if (v === "no") return "emerald";
    if (v === "yes") return "amber";
  }

  // Warranty / Coverage
  if (k.includes("warranty") || k.includes("coverage")) {
    if (v.includes("out of warranty") || v.includes("expired")) return "amber";
    if (v.includes("active") || v.includes("limited warranty") || v.includes("applecare")) return "emerald";
  }

  if (v === "unlocked" || v === "clean") return "emerald";
  if (v === "locked" || v === "blacklisted") return "red";
  return "default";
}

export function unwrapCeirgoResult(result: unknown): unknown {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const obj = result as Record<string, unknown>;
    if (Array.isArray(obj.items)) return obj.items;
    if (Array.isArray(obj.results)) return obj.results;
    if (obj.data !== undefined && obj.data !== null) return obj.data;
  }
  return result;
}

export function isStatusMapData(value: unknown): value is Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  return (
    entries.length > 0 &&
    entries.every(([, v]) => Array.isArray(v) && v.every((x) => typeof x === "string"))
  );
}

const CEIR_STATUS_CODES = new Set(["REGISTERED", "ROAMER", "UNREGISTERED", "UNKNOWN"]);

export function extractStatusMap(results?: CeirResultsData | null): Record<string, string[]> | null {
  if (!results || results.result === null || results.result === undefined) return null;

  if (results.service_id === 30) {
    return isStatusMapData(results.result) ? results.result : null;
  }

  if (results.provider === "ceirgo") {
    const code = (results.service_code ?? "").toLowerCase();
    const isNonStatusService =
      code.includes("beacukai") ||
      code.includes("bea_cukai") ||
      code.includes("valid") ||
      code.includes("masa_aktif") ||
      code.includes("history");

    const unwrapped = unwrapCeirgoResult(results.result);
    if (isDhruItems(unwrapped)) {
      return null;
    }
    if (isStatusMapData(unwrapped)) {
      return unwrapped;
    }

    if (!isNonStatusService && Array.isArray(unwrapped) && unwrapped.length > 0) {
      const grouped: Record<string, string[]> = {};
      let matched = 0;
      for (const raw of unwrapped) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        if (Array.isArray(item.history) || "valid_until" in item || "registered_at" in item) {
          return null;
        }
        const status = typeof item.status === "string" ? item.status.trim().toUpperCase() : "";
        const imei = item.imei != null ? String(item.imei) : "";
        if (imei && CEIR_STATUS_CODES.has(status)) {
          if (!grouped[status]) grouped[status] = [];
          grouped[status].push(imei);
          matched += 1;
        }
      }
      if (matched > 0) return grouped;
    }
  }

  return null;
}

export function getServiceLabel(serviceId?: number): string {
  switch (serviceId) {
    case 30: return "STATUS IMEI CEIR";
    case 31: return "HISTORY IMEI CEIR";
    case 38: return "VALID ROAMER CEIR";
    case 39: return "IMEI BEA CUKAI";
    default: return "CEIR";
  }
}

export function getCeirSectionLabel(results?: CeirResultsData | null, fallbackServiceName?: string): string {
  if (results?.service_id) {
    return getServiceLabel(results.service_id);
  }
  const code = (results?.service_code ?? "").toLowerCase();
  if (code.includes("status")) return "STATUS IMEI CEIR";
  if (code.includes("history")) return "HISTORY IMEI CEIR";
  if (code.includes("valid") || code.includes("masa_aktif")) return "VALID ROAMER CEIR";
  if (code.includes("beacukai") || code.includes("bea_cukai")) return "IMEI BEA CUKAI";

  if (extractStatusMap(results)) {
    return "STATUS IMEI CEIR";
  }
  if (results?.provider === "ceirgo") {
    const unwrapped = unwrapCeirgoResult(results.result);
    if (
      Array.isArray(unwrapped) &&
      unwrapped.length > 0 &&
      unwrapped.every(
        (x) => x && typeof x === "object" && "imei" in x && Array.isArray((x as { history?: unknown }).history)
      )
    ) {
      return "HISTORY IMEI CEIR";
    }
  }
  if (fallbackServiceName && fallbackServiceName.trim().length > 0) {
    return fallbackServiceName.trim().toUpperCase();
  }
  return "CEIR";
}

export type StatusCatatanInfo = {
  type: "success" | "warning" | "error";
  lines: string[];
};

export function getStatusCatatan(status: string): StatusCatatanInfo | null {
  switch (status.trim().toUpperCase()) {
    case "REGISTERED":
      return {
        type: "success",
        lines: [
          "IMEI terdaftar resmi di CEIR.",
          "Perangkat aman digunakan secara legal.",
        ],
      };
    case "ROAMER":
      return {
        type: "warning",
        lines: [
          "Perangkat dalam mode turis (Roamer) dengan sinyal terbatas.",
          'Cek riwayat di "Cek History CEIR" untuk melihat detail durasi.',
        ],
      };
    case "UNREGISTERED":
      return {
        type: "error",
        lines: [
          "IMEI perangkat tidak terdaftar di database CEIR dan berisiko tinggi mengalami pemblokiran sinyal.",
          "Anda masih bisa mendapatkan sinyal dengan melakukan registrasi IMEI melalui Layanan Server di platform kami.",
        ],
      };
    case "UNKNOWN":
      return {
        type: "error",
        lines: [
          "IMEI perangkat tidak dikenal atau belum terdaftar di database CEIR dan berisiko tinggi mengalami pemblokiran sinyal.",
          "Anda masih bisa mendapatkan sinyal dengan melakukan registrasi IMEI melalui Layanan Server di platform kami.",
        ],
      };
    default:
      return null;
  }
}

export function StatusCatatan({ result }: { result: Record<string, string[]> }) {
  const flatItems: { status: string; imei: string; index: number }[] = [];
  for (const [status, imeis] of Object.entries(result)) {
    if (!Array.isArray(imeis)) continue;
    for (const imei of imeis) {
      flatItems.push({ status, imei, index: flatItems.length + 1 });
    }
  }

  return (
    <div className="space-y-2.5">
      {flatItems.map(({ status, imei, index }) => {
        const catatan = getStatusCatatan(status);
        if (!catatan) return null;

        const Icon =
          catatan.type === "success"
            ? CheckCircle2
            : catatan.type === "warning"
              ? Globe
              : AlertCircle;

        return (
          <div
            key={`cat-${status}-${index}-${imei}`}
            className={cn(
              "rounded-xl px-4 py-3.5 border border-l-4 flex items-start gap-3",
              catatan.type === "success" &&
                "bg-emerald-50/90 dark:bg-emerald-950/25 border-emerald-200/80 dark:border-emerald-900/40 border-l-emerald-500",
              catatan.type === "warning" &&
                "bg-amber-50/90 dark:bg-amber-950/25 border-amber-200/80 dark:border-amber-900/40 border-l-amber-500",
              catatan.type === "error" &&
                "bg-red-50/90 dark:bg-red-950/25 border-red-200/80 dark:border-red-900/40 border-l-red-500",
            )}
          >
            <Icon
              size={18}
              className={cn(
                "shrink-0 mt-0.5",
                catatan.type === "success" && "text-emerald-600 dark:text-emerald-400",
                catatan.type === "warning" && "text-amber-500 dark:text-amber-400",
                catatan.type === "error" && "text-red-500 dark:text-red-400",
              )}
            />
            <div className="min-w-0 space-y-1">
              <p className="text-xs sm:text-sm font-bold text-foreground break-words">
                Catatan IMEI {index} (
                <span
                  className={cn(
                    "font-mono",
                    catatan.type === "success" && "text-emerald-700 dark:text-emerald-300",
                    catatan.type === "warning" && "text-amber-700 dark:text-amber-300",
                    catatan.type === "error" && "text-red-600 dark:text-red-300",
                  )}
                >
                  {imei}
                </span>
                ):
              </p>
              {catatan.lines.map((line, li) => (
                <p
                  key={li}
                  className="text-xs sm:text-sm leading-relaxed text-muted-foreground dark:text-foreground/80"
                >
                  {line}
                </p>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
