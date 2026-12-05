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
