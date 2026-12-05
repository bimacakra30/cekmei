import { formatRupiah } from "@/lib/utils";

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
      <div className="bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-900/30 rounded-lg px-3 py-2.5">
        <p className="text-[11px] font-semibold text-red-600 dark:text-red-400">
          Gagal: {errText}
        </p>
        {results.errorCode && (
          <p className="text-[10px] text-red-500/70 mt-0.5 font-mono">{results.errorCode}</p>
        )}
      </div>
    );
  }

  const serviceId = results.service_id;
  const result = results.result;

  if (result === null || result === undefined) {
    return (
      <p className="text-[11px] text-muted-foreground">Hasil belum tersedia</p>
    );
  }

  if (results.provider === "ceirgo") {
    return <CeirgoResult result={result} referenceId={results.reference_id} />;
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

  const statusStyle: Record<string, { label: string; color: string; bg: string }> = {
    REGISTERED:   { label: "REGISTERED",   color: "text-emerald-600 dark:text-emerald-400", bg: "bg-emerald-500/10" },
    UNREGISTERED: { label: "UNREGISTERED", color: "text-red-500",                           bg: "bg-red-500/10" },
    UNKNOWN:      { label: "UNKNOWN",      color: "text-amber-600 dark:text-amber-400",     bg: "bg-amber-500/10" },
  };

  return (
    <div className="space-y-1.5">
      {categories.map(([status, imeis]) =>
        imeis.map((imei, i) => {
          const style = statusStyle[status] ?? { label: status, color: "text-muted-foreground", bg: "bg-muted" };
          return (
            <div key={`${status}-${i}`} className="flex items-center gap-3 bg-card border border-border rounded-lg px-3 py-2.5">
              <span className="text-[11px] font-mono text-muted-foreground shrink-0">{imei}</span>
              <span className={`ml-auto text-[11px] font-semibold px-2 py-0.5 rounded-full ${style.color} ${style.bg}`}>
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
  const actionStyle = (action?: string) => {
    if (action === "add_roamer") {
      return "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border-emerald-500/20";
    }
    if (action === "remove_roamer") {
      return "text-red-700 dark:text-red-400 bg-red-500/10 border-red-500/20";
    }
    return "text-muted-foreground bg-muted/60 border-border";
  };

  return (
    <div className="space-y-3">
      {data.map((item, idx) => (
        <div key={idx} className="bg-card border border-border rounded-xl overflow-hidden">
          <div className="px-3.5 py-2.5 bg-muted/30 border-b border-border flex items-center justify-between gap-2">
            <span className="text-xs font-mono font-semibold text-foreground truncate">IMEI: {item.imei}</span>
            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-background border border-border text-muted-foreground shrink-0">
              {item.history?.length ?? 0} riwayat
            </span>
          </div>

          {item.history && item.history.length > 0 ? (
            <>
              {/* Mobile single-view cards (no horizontal scroll) */}
              <div className="sm:hidden divide-y divide-border">
                {item.history.map((h, hi) => (
                  <div key={hi} className="p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-md bg-muted text-[10px] font-bold text-muted-foreground shrink-0">
                          #{h.no}
                        </span>
                        <span className="text-[11px] font-mono font-medium text-foreground truncate">
                          {h.date}
                        </span>
                      </div>
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold border shrink-0 ${actionStyle(h.action)}`}
                      >
                        {formatVal(h.action)}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-[11px] bg-muted/25 rounded-lg px-2.5 py-2">
                      <div className="min-w-0">
                        <span className="block text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">IMEI</span>
                        <span className="font-mono text-foreground break-all">{formatVal(h.imei)}</span>
                      </div>
                      <div className="min-w-0">
                        <span className="block text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">IMSI</span>
                        <span className="font-mono text-foreground break-all">{formatVal(h.imsi)}</span>
                      </div>
                      <div className="col-span-2 pt-1 border-t border-border/60">
                        <span className="block text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">Note</span>
                        <span className="text-foreground break-words">{formatVal(h.note)}</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop table */}
              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="border-b border-border bg-muted/20">
                      <th className="text-left px-3 py-2 text-muted-foreground font-semibold">No</th>
                      <th className="text-left px-3 py-2 text-muted-foreground font-semibold">Tanggal</th>
                      <th className="text-left px-3 py-2 text-muted-foreground font-semibold">IMEI</th>
                      <th className="text-left px-3 py-2 text-muted-foreground font-semibold">IMSI</th>
                      <th className="text-left px-3 py-2 text-muted-foreground font-semibold">Action</th>
                      <th className="text-left px-3 py-2 text-muted-foreground font-semibold">Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {item.history.map((h, hi) => (
                      <tr key={hi} className="border-b border-border/50 last:border-0">
                        <td className="px-3 py-2 text-muted-foreground">{h.no}</td>
                        <td className="px-3 py-2 text-foreground font-mono whitespace-nowrap">{h.date}</td>
                        <td className="px-3 py-2 text-muted-foreground font-mono">{formatVal(h.imei)}</td>
                        <td className="px-3 py-2 text-muted-foreground font-mono">{formatVal(h.imsi)}</td>
                        <td className="px-3 py-2">
                          <span className={`font-medium ${
                            h.action === "add_roamer" ? "text-emerald-600 dark:text-emerald-400"
                            : h.action === "remove_roamer" ? "text-red-500"
                            : "text-muted-foreground"
                          }`}>
                            {formatVal(h.action)}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">{formatVal(h.note)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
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
  valid_until: string | null;
};

function ValidityResult({ result }: { result: unknown }) {
  const data = result as ValidityItem[];

  const statusStyle: Record<string, { label: string; color: string; bg: string }> = {
    ROAMER:       { label: "Roamer Aktif",    color: "text-emerald-600 dark:text-emerald-400", bg: "bg-emerald-500/10" },
    NOT_ROAMER:   { label: "Bukan Roamer",    color: "text-red-500",                           bg: "bg-red-500/10" },
    EXPIRED:      { label: "Expired",         color: "text-amber-600 dark:text-amber-400",     bg: "bg-amber-500/10" },
  };

  return (
    <div className="space-y-1.5">
      {data.map((item, idx) => {
        const style = statusStyle[item.status] ?? { label: item.status, color: "text-muted-foreground", bg: "bg-muted" };
        return (
          <div key={idx} className="flex items-center gap-3 bg-card border border-border rounded-lg px-3 py-2.5">
            <span className="text-[11px] font-mono text-muted-foreground shrink-0">{item.imei}</span>
            <div className="flex items-center gap-2 ml-auto">
              {item.valid_until && (
                <span className="text-[10px] text-muted-foreground">
                  Valid s/d: <span className="font-mono">{item.valid_until}</span>
                </span>
              )}
              <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${style.color} ${style.bg}`}>
                {style.label}
              </span>
            </div>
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

function CeirgoResult({ result, referenceId }: { result: unknown; referenceId?: string | null }) {
  // Unwrap common CeirGO envelope shapes: { items: [...] } | { results: [...] } | { data: ... } | direct
  const unwrapped = (() => {
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const obj = result as Record<string, unknown>;
      if (Array.isArray(obj.items)) return obj.items;
      if (Array.isArray(obj.results)) return obj.results;
      if (obj.data !== undefined && obj.data !== null) return obj.data;
    }
    return result;
  })();

  // 1. Status map: { REGISTERED: ["..."], UNKNOWN: ["..."] }
  if (unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
    const entries = Object.entries(unwrapped as Record<string, unknown>);
    const isStatusMap =
      entries.length > 0 &&
      entries.every(([, v]) => Array.isArray(v) && v.every((x) => typeof x === "string"));
    if (isStatusMap) {
      return <StatusResult result={unwrapped} />;
    }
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

  // 3. Array of IMEI result objects: [{ imei, status, ... }]
  if (Array.isArray(unwrapped) && unwrapped.length > 0 && unwrapped.every((x) => x && typeof x === "object")) {
    const badgeColor = (st: string) => {
      const u = st.toUpperCase();
      if (u === "REGISTERED" || u === "ROAMER" || u === "SUCCESS" || u.includes("AKTIF") || u.includes("TERDAFTAR")) {
        return "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10";
      }
      if (u === "UNREGISTERED" || u === "NOT_ROAMER" || u === "ERROR" || u === "FAILED" || u.includes("BLOCK") || u.includes("GAGAL")) {
        return "text-red-600 dark:text-red-400 bg-red-500/10";
      }
      if (u === "UNKNOWN" || u === "EXPIRED") {
        return "text-amber-600 dark:text-amber-400 bg-amber-500/10";
      }
      return "text-muted-foreground bg-muted";
    };

    return (
      <div className="space-y-2">
        {(unwrapped as Record<string, unknown>[]).map((item, idx) => {
          const imei = String(item.imei ?? item.device ?? `#${idx + 1}`);
          const status = item.status != null ? String(item.status) : null;
          const extras = Object.entries(item).filter(
            ([k, v]) => !["imei", "status"].includes(k) && v !== null && v !== undefined && v !== ""
          );
          return (
            <div key={idx} className="bg-card border border-border rounded-lg px-3 py-2.5 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-mono font-semibold text-foreground">{imei}</span>
                {status && (
                  <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${badgeColor(status)}`}>
                    {status.toUpperCase()}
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
        {referenceId && (
          <p className="text-[10px] font-mono text-muted-foreground">Ref: {referenceId}</p>
        )}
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
