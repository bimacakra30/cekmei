import { useState } from "react";
import { CalendarClock, Check, Copy, Globe, Loader2, AlertCircle } from "lucide-react";
import { formatRupiah } from "@/lib/utils";
import {
  formatDhruPlainText,
  formatUserFriendlyError,
  getDhruValueTone,
  isDhruItems,
  isStatusMapData,
  parseDhruResultText,
  unwrapCeirgoResult,
  type DhruItemData,
  type DhruValueTone,
} from "@/lib/ceir-helpers";

type CeirResults = {
  provider?: string;
  ceir_order_id?: string;
  ceirgo_order_id?: number;
  reference_id?: string | null;
  service_id?: number;
  service_code?: string;
  status?: string;
  result?: unknown;
  processed?: number;
  total_potong?: number;
  transaction_id?: string;
  error?: string;
  error_message?: string | null;
  errorCode?: string;
};

export function CeirResultRenderer({ results }: { results: CeirResults }) {
  const errText = results.error || results.error_message;
  if (results.error || (results.provider === "ceirgo" && results.status === "failed" && errText)) {
    return (
      <div className="flex gap-3 p-3.5 bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-900/30 rounded-xl">
        <AlertCircle size={16} className="text-red-500 shrink-0 mt-0.5" />
        <div>
          <p className="text-[10px] font-bold uppercase tracking-wider text-red-600 dark:text-red-400 mb-0.5">
            Gagal Diproses
          </p>
          <p className="text-sm leading-relaxed font-medium text-red-700 dark:text-red-300">
            {formatUserFriendlyError(errText)}
          </p>
        </div>
      </div>
    );
  }

  const serviceId = results.service_id;
  const result = results.result;

  if (result === null || result === undefined) {
    const st = (results.status ?? "").toLowerCase();
    if (results.provider === "ceirgo" && (st === "processing" || st === "pending" || st === "paid")) {
      return (
        <div className="flex items-start gap-3 p-4 rounded-xl bg-blue-500/5 border border-blue-500/20">
          <Loader2 size={18} className="text-blue-500 animate-spin shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="text-sm font-semibold text-foreground">Sedang memproses di server...</p>
            <p className="text-xs text-muted-foreground leading-relaxed">
              Hasil akan muncul otomatis di layar ini begitu selesai diproses, tanpa perlu refresh.
            </p>
          </div>
        </div>
      );
    }
    return (
      <p className="text-[11px] text-muted-foreground">Hasil belum tersedia</p>
    );
  }

  if (results.provider === "ceirgo") {
    return <CeirgoResult result={result} />;
  }

  switch (serviceId) {
    case 30:
      return <StatusResult result={result} />;
    case 31:
      return <HistoryResult result={result} />;
    case 38:
      return <ValidityResult result={result} />;
    case 39:
      return (
        <BeaCukaiResult
          result={result}
          processed={results.processed}
          totalPotong={results.total_potong}
          transactionId={results.transaction_id}
        />
      );
    default:
      return <GenericResult result={result} />;
  }
}

function StatusResult({ result }: { result: unknown }) {
  const data = result as Record<string, string[]>;
  const categories = Object.entries(data);

  const statusStyle: Record<
    string,
    { label: string; color: string; bg: string; isRoamer?: boolean }
  > = {
    REGISTERED: {
      label: "REGISTERED",
      color: "text-emerald-700 dark:text-emerald-400",
      bg: "bg-emerald-500/10 border border-emerald-500/20",
    },
    ROAMER: {
      label: "ROAMER · Mode Turis",
      color: "text-amber-700 dark:text-amber-400",
      bg: "bg-amber-500/10 border border-amber-500/25",
      isRoamer: true,
    },
    UNREGISTERED: {
      label: "UNREGISTERED",
      color: "text-red-600 dark:text-red-400",
      bg: "bg-red-500/10 border border-red-500/20",
    },
    UNKNOWN: {
      label: "UNKNOWN",
      color: "text-red-600 dark:text-red-400",
      bg: "bg-red-500/10 border border-red-500/20",
    },
  };

  return (
    <div className="space-y-2">
      {categories.map(([status, imeis]) =>
        imeis.map((imei, i) => {
          const key = status.trim().toUpperCase();
          const style = statusStyle[key] ?? {
            label: key,
            color: "text-muted-foreground",
            bg: "bg-muted border border-border",
          };
          return (
            <div
              key={`${status}-${i}`}
              className="flex items-center justify-between gap-3 bg-card border border-border rounded-xl px-3.5 py-3"
            >
              <span className="text-xs sm:text-sm font-mono font-medium text-foreground truncate">
                {imei}
              </span>
              <span
                className={`inline-flex items-center gap-1.5 shrink-0 text-[11px] font-semibold px-2.5 py-1 rounded-full ${style.color} ${style.bg}`}
              >
                {style.isRoamer && <Globe size={12} className="shrink-0" />}
                {style.label}
              </span>
            </div>
          );
        })
      )}
    </div>
  );
}

type HistoryEntry = {
  no: number;
  date: string;
  imei: string;
  imsi: string;
  action: string;
  note: string;
};

type HistoryItem = {
  imei: string;
  history: HistoryEntry[];
};

function HistoryResult({ result }: { result: unknown }) {
  const data = result as HistoryItem[];

  const formatVal = (v?: string | null) => (!v || v === "----" ? "—" : v);
  const splitDate = (raw?: string | null): { date: string; time?: string } => {
    if (!raw) return { date: "—" };
    const trimmed = raw.trim();
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2) {
      return { date: parts[0], time: parts.slice(1).join(" ") };
    }
    return { date: trimmed };
  };

  const showImeiHeader = data.length > 1;

  return (
    <div className="space-y-3">
      {data.map((item, idx) => (
        <div key={idx} className="bg-card border border-border rounded-xl overflow-hidden">
          {showImeiHeader && (
            <div className="px-3.5 py-2.5 bg-muted/30 border-b border-border flex items-center justify-between gap-2">
              <span className="text-xs font-mono font-semibold text-foreground truncate">
                IMEI: {item.imei}
              </span>
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-background border border-border text-muted-foreground shrink-0">
                {item.history?.length ?? 0} riwayat
              </span>
            </div>
          )}

          {item.history && item.history.length > 0 ? (
            <table className="w-full table-fixed sm:table-auto border-collapse">
              <thead>
                <tr className="border-b border-border bg-muted/25">
                  <th className="w-[8%] sm:w-auto text-left px-1.5 sm:px-3 py-2 text-[9px] sm:text-[11px] uppercase tracking-wide text-muted-foreground font-semibold">
                    No
                  </th>
                  <th className="w-[23%] sm:w-auto text-left px-1.5 sm:px-3 py-2 text-[9px] sm:text-[11px] uppercase tracking-wide text-muted-foreground font-semibold">
                    Date
                  </th>
                  <th className="w-[24%] sm:w-auto text-left px-1.5 sm:px-3 py-2 text-[9px] sm:text-[11px] uppercase tracking-wide text-muted-foreground font-semibold">
                    IMEI
                  </th>
                  <th className="w-[11%] sm:w-auto text-left px-1.5 sm:px-3 py-2 text-[9px] sm:text-[11px] uppercase tracking-wide text-muted-foreground font-semibold">
                    IMSI
                  </th>
                  <th className="w-[17%] sm:w-auto text-left px-1.5 sm:px-3 py-2 text-[9px] sm:text-[11px] uppercase tracking-wide text-muted-foreground font-semibold">
                    Action
                  </th>
                  <th className="w-[17%] sm:w-auto text-left px-1.5 sm:px-3 py-2 text-[9px] sm:text-[11px] uppercase tracking-wide text-muted-foreground font-semibold">
                    Note
                  </th>
                </tr>
              </thead>
              <tbody>
                {item.history.map((h, hi) => {
                  const dt = splitDate(h.date);
                  return (
                    <tr
                      key={hi}
                      className="border-b border-border/60 last:border-0 align-top text-[10px] sm:text-xs leading-snug"
                    >
                      <td className="px-1.5 sm:px-3 py-2.5 text-muted-foreground tabular-nums">
                        {h.no}
                      </td>
                      <td className="px-1.5 sm:px-3 py-2.5 text-foreground font-mono">
                        <span className="block sm:inline">{dt.date}</span>
                        {dt.time && (
                          <span className="block sm:inline sm:ml-1 text-muted-foreground sm:text-foreground">
                            {dt.time}
                          </span>
                        )}
                      </td>
                      <td className="px-1.5 sm:px-3 py-2.5 text-foreground font-mono break-all sm:break-normal">
                        {formatVal(h.imei)}
                      </td>
                      <td className="px-1.5 sm:px-3 py-2.5 text-muted-foreground font-mono break-all sm:break-normal">
                        {formatVal(h.imsi)}
                      </td>
                      <td className="px-1.5 sm:px-3 py-2.5 break-all sm:break-normal">
                        <span
                          className={`font-semibold ${
                            h.action === "add_roamer"
                              ? "text-emerald-600 dark:text-emerald-400"
                              : h.action === "remove_roamer"
                                ? "text-red-500"
                                : "text-muted-foreground font-normal"
                          }`}
                        >
                          {formatVal(h.action)}
                        </span>
                      </td>
                      <td className="px-1.5 sm:px-3 py-2.5 text-muted-foreground break-words">
                        {formatVal(h.note)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p className="px-3.5 py-3 text-xs text-muted-foreground">Tidak ada riwayat tercatat</p>
          )}
        </div>
      ))}
    </div>
  );
}

type ValidityItem = {
  imei: string;
  status: string;
  valid_until?: string | null;
};

function parseValidityDate(raw: string): {
  formattedDate: string;
  formattedTime: string | null;
  remainingLabel: string | null;
  state: "active" | "soon" | "expired";
} {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?)?/);
  if (!match) {
    return { formattedDate: trimmed, formattedTime: null, remainingLabel: null, state: "active" };
  }

  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const timePart = match[4] ?? null;

  const MONTHS_ID = [
    "Jan", "Feb", "Mar", "Apr", "Mei", "Jun",
    "Jul", "Agu", "Sep", "Okt", "Nov", "Des",
  ];
  const monthLabel = MONTHS_ID[monthIdx] ?? match[2];
  const formattedDate = `${day} ${monthLabel} ${year}`;

  const parsed = new Date(
    year,
    monthIdx,
    day,
    timePart ? Number(timePart.slice(0, 2)) : 23,
    timePart ? Number(timePart.slice(3, 5)) : 59,
    59
  );

  if (Number.isNaN(parsed.getTime())) {
    return { formattedDate, formattedTime: timePart, remainingLabel: null, state: "active" };
  }

  const diffMs = parsed.getTime() - Date.now();
  const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

  if (diffMs < 0) {
    const ago = Math.max(1, Math.abs(diffDays));
    return {
      formattedDate,
      formattedTime: timePart,
      remainingLabel: `Berakhir ${ago} hari lalu`,
      state: "expired",
    };
  }
  if (diffDays === 0) {
    return {
      formattedDate,
      formattedTime: timePart,
      remainingLabel: "Berakhir hari ini",
      state: "soon",
    };
  }
  return {
    formattedDate,
    formattedTime: timePart,
    remainingLabel: `Sisa ${diffDays} hari lagi`,
    state: diffDays <= 14 ? "soon" : "active",
  };
}

function ValidityResult({ result }: { result: unknown }) {
  const data = result as ValidityItem[];

  const statusStyle: Record<
    string,
    { label: string; color: string; bg: string; isRoamer?: boolean }
  > = {
    ROAMER: {
      label: "ROAMER · Mode Turis",
      color: "text-amber-700 dark:text-amber-400",
      bg: "bg-amber-500/10 border border-amber-500/25",
      isRoamer: true,
    },
    NOT_ROAMER: {
      label: "BUKAN ROAMER",
      color: "text-red-600 dark:text-red-400",
      bg: "bg-red-500/10 border border-red-500/20",
    },
    EXPIRED: {
      label: "EXPIRED",
      color: "text-red-600 dark:text-red-400",
      bg: "bg-red-500/10 border border-red-500/20",
    },
  };

  return (
    <div className="space-y-2.5">
      {data.map((item, idx) => {
        const key = (item.status ?? "").trim().toUpperCase();
        const style = statusStyle[key] ?? {
          label: key || "SELESAI",
          color: "text-muted-foreground",
          bg: "bg-muted border border-border",
        };
        const validUntil = typeof item.valid_until === "string" && item.valid_until.trim() ? item.valid_until.trim() : null;
        const parsed = validUntil ? parseValidityDate(validUntil) : null;
        const effectiveState = key === "EXPIRED" ? "expired" : parsed?.state ?? "active";

        const highlightTheme =
          effectiveState === "expired"
            ? {
                box: "bg-red-50/90 dark:bg-red-950/25 border-red-200 dark:border-red-900/40",
                icon: "bg-red-100 dark:bg-red-900/40 text-red-600 dark:text-red-400",
                label: "text-red-600/80 dark:text-red-400/90",
                date: "text-red-700 dark:text-red-300",
                pill: "bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800/50",
              }
            : effectiveState === "soon"
              ? {
                  box: "bg-amber-50/90 dark:bg-amber-950/25 border-amber-200 dark:border-amber-900/40",
                  icon: "bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400",
                  label: "text-amber-700/80 dark:text-amber-400/90",
                  date: "text-amber-900 dark:text-amber-200",
                  pill: "bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/50",
                }
              : {
                  box: "bg-emerald-50/90 dark:bg-emerald-950/25 border-emerald-200 dark:border-emerald-900/40",
                  icon: "bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-400",
                  label: "text-emerald-700/80 dark:text-emerald-400/90",
                  date: "text-emerald-900 dark:text-emerald-200",
                  pill: "bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/50",
                };

        return (
          <div key={idx} className="bg-card border border-border rounded-xl p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs sm:text-sm font-mono font-semibold text-foreground">
                {item.imei}
              </span>
              <span
                className={`inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1 rounded-full shrink-0 ${style.color} ${style.bg}`}
              >
                {style.isRoamer && <Globe size={12} className="shrink-0" />}
                {style.label}
              </span>
            </div>

            {validUntil && parsed ? (
              <div
                className={`rounded-xl border px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 ${highlightTheme.box}`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${highlightTheme.icon}`}
                  >
                    <CalendarClock size={18} />
                  </div>
                  <div className="min-w-0">
                    <p className={`text-[10px] font-bold uppercase tracking-wider ${highlightTheme.label}`}>
                      Aktif Sampai (Valid Until)
                    </p>
                    <p className={`text-base sm:text-lg font-extrabold tracking-tight leading-snug ${highlightTheme.date}`}>
                      {parsed.formattedDate}
                      {parsed.formattedTime && (
                        <span className="text-sm font-semibold opacity-85"> · {parsed.formattedTime}</span>
                      )}
                    </p>
                    <p className="text-[11px] font-mono text-muted-foreground mt-0.5">
                      {validUntil}
                    </p>
                  </div>
                </div>
                {parsed.remainingLabel && (
                  <span
                    className={`inline-flex self-start sm:self-center items-center text-xs font-bold px-2.5 py-1 rounded-full border shrink-0 ${highlightTheme.pill}`}
                  >
                    {parsed.remainingLabel}
                  </span>
                )}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground border-t border-border/60 pt-2">
                Tidak ada tanggal masa aktif Roamer tercatat.
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

type BeaCukaiItem = {
  imei: string;
  status: string;
  registered_at: string | null;
  checked_at: string | null;
};

function BeaCukaiResult({
  result,
  processed,
  totalPotong,
  transactionId,
}: {
  result: unknown;
  processed?: number;
  totalPotong?: number;
  transactionId?: string;
}) {
  const data = result as BeaCukaiItem[];

  const statusStyle: Record<string, { label: string; color: string; bg: string }> = {
    REGISTERED:   { label: "REGISTERED",   color: "text-emerald-600 dark:text-emerald-400", bg: "bg-emerald-500/10" },
    UNREGISTERED: { label: "UNREGISTERED", color: "text-red-500",                           bg: "bg-red-500/10" },
    UNKNOWN:      { label: "UNKNOWN",      color: "text-amber-600 dark:text-amber-400",     bg: "bg-amber-500/10" },
    ERROR:        { label: "ERROR",        color: "text-red-500",                           bg: "bg-red-500/10" },
  };

  return (
    <div className="space-y-2">
      {data.map((item, idx) => {
        const style = statusStyle[item.status] ?? { label: item.status, color: "text-muted-foreground", bg: "bg-muted" };
        return (
          <div key={idx} className="flex items-center gap-3 bg-card border border-border rounded-lg px-3 py-2.5">
            <div className="flex-1 min-w-0">
              <span className="text-[11px] font-mono text-muted-foreground">{item.imei}</span>
              {item.registered_at && (
                <p className="text-[10px] text-muted-foreground mt-0.5">
                  Terdaftar: <span className="font-mono">{item.registered_at}</span>
                </p>
              )}
            </div>
            <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${style.color} ${style.bg}`}>
              {style.label}
            </span>
          </div>
        );
      })}

      {(processed !== undefined || totalPotong !== undefined) && (
        <div className="flex items-center gap-4 bg-muted/30 rounded-lg px-3 py-2 text-[10px] text-muted-foreground">
          {processed !== undefined && (
            <span>Diproses: <strong className="text-foreground">{processed} IMEI</strong></span>
          )}
          {totalPotong !== undefined && (
            <span>Biaya: <strong className="text-foreground">{formatRupiah(totalPotong)}</strong></span>
          )}
          {transactionId && (
            <span className="ml-auto font-mono">TRX: {transactionId}</span>
          )}
        </div>
      )}
    </div>
  );
}

function DhruResult({ items }: { items: DhruItemData[] }) {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const handleCopy = async (item: DhruItemData, idx: number) => {
    const text = formatDhruPlainText(item);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx((prev) => (prev === idx ? null : prev)), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const statusPill = (rawStatus?: string | null) => {
    const u = (rawStatus ?? "SUCCESS").trim().toUpperCase();
    if (u === "SUCCESS" || u === "COMPLETED") {
      return {
        label: "SELESAI",
        cls: "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/20",
        spinning: false,
      };
    }
    if (u === "PROCESSING" || u === "PENDING" || u === "PAID") {
      return {
        label: "DIPROSES",
        cls: "text-blue-700 dark:text-blue-400 bg-blue-500/10 border border-blue-500/20",
        spinning: true,
      };
    }
    if (u === "FAILED" || u === "ERROR" || u === "CANCELLED" || u === "REJECTED") {
      return {
        label: "GAGAL",
        cls: "text-red-600 dark:text-red-400 bg-red-500/10 border border-red-500/20",
        spinning: false,
      };
    }
    return {
      label: u,
      cls: "text-muted-foreground bg-muted border border-border",
      spinning: false,
    };
  };

  const valueToneClass: Record<DhruValueTone, string> = {
    emerald: "text-emerald-700 dark:text-emerald-400 font-semibold",
    red: "text-red-600 dark:text-red-400 font-semibold",
    amber: "text-amber-700 dark:text-amber-400 font-semibold",
    default: "text-foreground font-medium",
  };

  return (
    <div className="space-y-3">
      {items.map((item, idx) => {
        const identifier = String(item.identifier ?? item.imei ?? `#${idx + 1}`).trim();
        const isNumericImei = /^\d{15}$/.test(identifier);
        const pill = statusPill(item.status);
        const fields = parseDhruResultText(item.result);
        const messageText =
          typeof item.message === "string" && item.message.trim().length > 0
            ? item.message.trim()
            : null;
        const isFailed = pill.label === "GAGAL";
        const isProcessing = pill.label === "DIPROSES";
        const canCopy = fields.length > 0 || Boolean(messageText);

        return (
          <div key={idx} className="bg-card border border-border rounded-xl overflow-hidden">
            <div className="px-3.5 py-2.5 bg-muted/30 border-b border-border flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-background border border-border text-muted-foreground shrink-0">
                  {isNumericImei ? "IMEI" : "SN"}
                </span>
                <span className="text-xs sm:text-sm font-mono font-semibold text-foreground truncate">
                  {identifier}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {canCopy && !isProcessing && (
                  <button
                    type="button"
                    onClick={() => void handleCopy(item, idx)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-1 rounded-lg border border-border bg-background hover:bg-muted text-foreground transition-colors cursor-pointer"
                  >
                    {copiedIdx === idx ? (
                      <>
                        <Check size={12} className="text-emerald-600 dark:text-emerald-400" />
                        Disalin
                      </>
                    ) : (
                      <>
                        <Copy size={12} className="text-muted-foreground" />
                        Salin
                      </>
                    )}
                  </button>
                )}
                <span
                  className={`inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1 rounded-full ${pill.cls}`}
                >
                  {pill.spinning && <Loader2 size={11} className="animate-spin shrink-0" />}
                  {pill.label}
                </span>
              </div>
            </div>

            {fields.length > 0 ? (
              <div className="divide-y divide-border/60">
                {fields.map((field, fi) => {
                  const tone = getDhruValueTone(field.key, field.value);
                  if (!field.key) {
                    return (
                      <div key={fi} className="px-3.5 py-2 text-xs text-foreground break-words">
                        {field.value}
                      </div>
                    );
                  }
                  return (
                    <div
                      key={fi}
                      className="px-3.5 py-2 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-0.5 sm:gap-4 text-xs"
                    >
                      <span className="text-muted-foreground shrink-0">{field.key}</span>
                      <span className={`sm:text-right break-words font-mono sm:font-sans ${valueToneClass[tone]}`}>
                        {field.value}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : isProcessing ? (
              <div className="px-3.5 py-3 flex items-center gap-2.5 text-xs text-muted-foreground">
                <Loader2 size={14} className="text-blue-500 animate-spin shrink-0" />
                <span>{messageText ?? "Sedang memproses pengecekan perangkat di server..."}</span>
              </div>
            ) : isFailed ? (
              <div className="px-3.5 py-3 flex items-start gap-2 text-xs text-red-600 dark:text-red-400 bg-red-50/50 dark:bg-red-950/15">
                <AlertCircle size={14} className="shrink-0 mt-0.5" />
                <span>{messageText ?? "Pengecekan gagal diproses untuk perangkat ini."}</span>
              </div>
            ) : (
              <div className="px-3.5 py-3 text-xs text-muted-foreground">
                {messageText ?? "Hasil belum tersedia"}
              </div>
            )}

            {fields.length > 0 && messageText && isFailed && (
              <div className="px-3.5 py-2.5 border-t border-border/60 bg-red-50/50 dark:bg-red-950/15 text-xs text-red-600 dark:text-red-400">
                {messageText}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function CeirgoResult({ result }: { result: unknown }) {
  const unwrapped = unwrapCeirgoResult(result);

  // 1. Status map: { REGISTERED: ["..."], ROAMER: ["..."], UNKNOWN: ["..."] }
  if (isStatusMapData(unwrapped)) {
    return <StatusResult result={unwrapped} />;
  }

  // 2. History array: [{ imei, history: [...] }]
  if (
    Array.isArray(unwrapped) &&
    unwrapped.length > 0 &&
    unwrapped.every(
      (x) => x && typeof x === "object" && "imei" in x && Array.isArray((x as { history?: unknown }).history)
    )
  ) {
    return <HistoryResult result={unwrapped} />;
  }

  // 2b. DHRU / Sickw canonical items: [{ identifier, status, result (HTML/text), message }]
  if (isDhruItems(unwrapped)) {
    return <DhruResult items={unwrapped} />;
  }

  // 2c. Validity / Masa Aktif array: [{ imei, status, valid_until }]
  if (
    Array.isArray(unwrapped) &&
    unwrapped.length > 0 &&
    unwrapped.every(
      (x) => x && typeof x === "object" && "imei" in x && "valid_until" in x
    )
  ) {
    return <ValidityResult result={unwrapped} />;
  }

  // 3. Array of IMEI result objects: [{ imei, status, ... }]
  if (Array.isArray(unwrapped) && unwrapped.length > 0 && unwrapped.every((x) => x && typeof x === "object")) {
    const badgeColor = (st: string) => {
      const u = st.trim().toUpperCase();
      if (u === "ROAMER") {
        return "text-amber-700 dark:text-amber-400 bg-amber-500/10 border border-amber-500/25";
      }
      if (u === "REGISTERED" || u === "SUCCESS" || u.includes("AKTIF") || u.includes("TERDAFTAR")) {
        return "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/20";
      }
      if (u === "UNREGISTERED" || u === "NOT_ROAMER" || u === "ERROR" || u === "FAILED" || u.includes("BLOCK") || u.includes("GAGAL")) {
        return "text-red-600 dark:text-red-400 bg-red-500/10 border border-red-500/20";
      }
      if (u === "UNKNOWN" || u === "EXPIRED") {
        return "text-amber-700 dark:text-amber-400 bg-amber-500/10 border border-amber-500/20";
      }
      return "text-muted-foreground bg-muted border border-border";
    };

    const hiddenKeys = new Set(["imei", "identifier", "device", "status", "provider_order_id", "raw"]);

    return (
      <div className="space-y-2">
        {(unwrapped as Record<string, unknown>[]).map((item, idx) => {
          const imei = String(item.imei ?? item.identifier ?? item.device ?? `#${idx + 1}`);
          const status = item.status != null ? String(item.status) : null;
          const isRoamerStatus = status?.trim().toUpperCase() === "ROAMER";
          const extras = Object.entries(item).filter(
            ([k, v]) => !hiddenKeys.has(k) && v !== null && v !== undefined && v !== ""
          );
          return (
            <div key={idx} className="bg-card border border-border rounded-xl px-3.5 py-3 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs sm:text-sm font-mono font-medium text-foreground">{imei}</span>
                {status && (
                  <span
                    className={`inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1 rounded-full shrink-0 ${badgeColor(status)}`}
                  >
                    {isRoamerStatus && <Globe size={12} className="shrink-0" />}
                    {isRoamerStatus ? "ROAMER · Mode Turis" : status.toUpperCase()}
                  </span>
                )}
              </div>
              {extras.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 pt-1 border-t border-border/60 text-[11px]">
                  {extras.map(([k, v]) => (
                    <div key={k} className="flex items-start justify-between gap-2">
                      <span className="text-muted-foreground capitalize">{k.replace(/_/g, " ")}:</span>
                      <span className="font-mono text-foreground text-right break-all">
                        {typeof v === "object" ? JSON.stringify(v) : String(v)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  // 4. Key-value object fallback
  if (unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
    const entries = Object.entries(unwrapped as Record<string, unknown>).filter(
      ([, v]) => v !== null && v !== undefined && v !== ""
    );
    if (entries.length > 0) {
      return (
        <div className="bg-card border border-border rounded-lg px-3.5 py-3 space-y-1.5 text-xs">
          {entries.map(([k, v]) => (
            <div key={k} className="flex items-start justify-between gap-3 border-b border-border/40 last:border-0 pb-1.5 last:pb-0">
              <span className="text-muted-foreground capitalize shrink-0">{k.replace(/_/g, " ")}</span>
              <span className="font-mono text-foreground text-right break-all">
                {typeof v === "object" ? JSON.stringify(v) : String(v)}
              </span>
            </div>
          ))}
        </div>
      );
    }
  }

  return <GenericResult result={result} />;
}

function GenericResult({ result }: { result: unknown }) {
  return (
    <pre className="text-[10px] font-mono text-muted-foreground bg-muted/30 rounded-lg p-3 overflow-x-auto max-h-60">
      {JSON.stringify(result, null, 2)}
    </pre>
  );
}
