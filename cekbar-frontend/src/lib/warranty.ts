export type WarrantyState = "active" | "expiring" | "expired" | "pending" | "none";

export type WarrantyInfo = {
  state: WarrantyState;
  label: string;
  sublabel: string | null;
  daysLeft: number | null;
  pill: string;
  dot: string;
};

const SHORT_DATE_FMT = new Intl.DateTimeFormat("id-ID", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "Asia/Jakarta",
});

export function formatWarrantyDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return SHORT_DATE_FMT.format(d);
}

export function toWibDateInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Jakarta",
  }).format(d);
  return parts;
}

export function getWarrantyInfo(
  orderStatus: string,
  warrantyDays: number | undefined | null,
  warrantyExpiresAt: string | null | undefined,
  nowMs: number = Date.now()
): WarrantyInfo {
  const days = warrantyDays ?? 0;

  if (orderStatus === "SUCCESS" && warrantyExpiresAt) {
    const expMs = new Date(warrantyExpiresAt).getTime();
    if (!Number.isNaN(expMs)) {
      const diffMs = expMs - nowMs;
      const dateStr = formatWarrantyDate(warrantyExpiresAt);

      if (diffMs <= 0) {
        const agoDays = Math.floor(Math.abs(diffMs) / 86_400_000);
        return {
          state: "expired",
          label: "Expired",
          sublabel: agoDays > 0 ? `Habis ${dateStr} (${agoDays}h lalu)` : `Habis ${dateStr}`,
          daysLeft: 0,
          pill: "bg-red-50 text-red-700 border-red-200 dark:bg-red-950/30 dark:text-red-400 dark:border-red-800/40",
          dot: "bg-red-500",
        };
      }

      const daysLeft = Math.ceil(diffMs / 86_400_000);
      if (daysLeft <= 7) {
        return {
          state: "expiring",
          label: daysLeft <= 1 ? "Sisa < 1 hari" : `Sisa ${daysLeft} hari`,
          sublabel: `s/d ${dateStr}`,
          daysLeft,
          pill: "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/30 dark:text-amber-400 dark:border-amber-800/40",
          dot: "bg-amber-500",
        };
      }

      return {
        state: "active",
        label: `Aktif · ${daysLeft} hari`,
        sublabel: `s/d ${dateStr}`,
        daysLeft,
        pill: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/30 dark:text-emerald-400 dark:border-emerald-800/40",
        dot: "bg-emerald-500",
      };
    }
  }

  if (orderStatus !== "SUCCESS" && orderStatus !== "FAILED" && orderStatus !== "EXPIRED" && days > 0) {
    return {
      state: "pending",
      label: `${days} Hari`,
      sublabel: "Mulai saat selesai",
      daysLeft: null,
      pill: "bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800/60 dark:text-slate-300 dark:border-slate-700",
      dot: "bg-slate-400",
    };
  }

  return {
    state: "none",
    label: "—",
    sublabel: null,
    daysLeft: null,
    pill: "",
    dot: "",
  };
}
