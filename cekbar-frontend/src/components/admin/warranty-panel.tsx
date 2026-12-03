import { useState } from "react";
import { ShieldCheck, ShieldAlert, ShieldOff, Loader2, Calendar, Plus, RotateCcw } from "lucide-react";
import { cn, formatDate } from "@/lib/utils";
import { getWarrantyInfo, formatWarrantyDate, toWibDateInput } from "@/lib/warranty";

export function WarrantyCell({
  orderStatus,
  warrantyDays,
  warrantyExpiresAt,
}: {
  orderStatus: string;
  warrantyDays?: number | null;
  warrantyExpiresAt?: string | null;
}) {
  const info = getWarrantyInfo(orderStatus, warrantyDays, warrantyExpiresAt);
  if (info.state === "none") {
    return <span className="text-xs text-muted-foreground">—</span>;
  }

  return (
    <div className="flex flex-col items-start gap-0.5">
      <span className={cn("inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap", info.pill)}>
        <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", info.dot)} aria-hidden="true" />
        {info.label}
      </span>
      {info.sublabel && (
        <span className="text-[10px] text-muted-foreground pl-0.5 whitespace-nowrap">
          {info.sublabel}
        </span>
      )}
    </div>
  );
}

export function OrderWarrantySection({
  orderId,
  orderStatus,
  completedAt,
  warrantyDays,
  warrantyExpiresAt,
  onChanged,
}: {
  orderId: string;
  orderStatus: string;
  completedAt: string | null;
  warrantyDays?: number | null;
  warrantyExpiresAt?: string | null;
  onChanged: (next: { warrantyDays: number; warrantyExpiresAt: string | null }) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [dateVal, setDateVal] = useState(() => toWibDateInput(warrantyExpiresAt ?? null));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const info = getWarrantyInfo(orderStatus, warrantyDays, warrantyExpiresAt);

  if (orderStatus !== "SUCCESS") {
    if ((warrantyDays ?? 0) <= 0) return null;
    return (
      <div className="space-y-2.5">
        <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Masa Garansi</p>
        <div className="bg-muted/30 border border-border rounded-xl px-4 py-3 text-sm flex items-center justify-between gap-3">
          <span className="text-muted-foreground">Durasi Layanan</span>
          <span className="font-semibold text-foreground">{warrantyDays} Hari (mulai saat Selesai)</span>
        </div>
      </div>
    );
  }

  async function patchWarranty(payload: Record<string, unknown>) {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/orders/${orderId}/warranty`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Gagal memperbarui garansi");
        return;
      }
      setDateVal(toWibDateInput(data.warrantyExpiresAt ?? null));
      setEditing(false);
      onChanged({
        warrantyDays: data.warrantyDays ?? 0,
        warrantyExpiresAt: data.warrantyExpiresAt ?? null,
      });
    } catch {
      setError("Gagal terhubung ke server");
    } finally {
      setSaving(false);
    }
  }

  const StateIcon =
    info.state === "active"
      ? ShieldCheck
      : info.state === "expiring"
      ? ShieldAlert
      : ShieldOff;

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between">
        <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
          Masa Aktif Garansi
        </p>
        <button
          type="button"
          onClick={() => {
            setEditing((v) => !v);
            setDateVal(toWibDateInput(warrantyExpiresAt ?? null));
            setError(null);
          }}
          className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
        >
          {editing ? "Tutup Edit" : warrantyExpiresAt ? "Ubah / Perpanjang" : "Atur Garansi"}
        </button>
      </div>

      <div className="bg-muted/30 border border-border rounded-xl px-4 py-3 space-y-2.5 text-sm">
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground flex items-center gap-1.5">
            <StateIcon size={14} className="shrink-0" />
            Status Garansi
          </span>
          {info.state !== "none" ? (
            <span className={cn("inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border", info.pill)}>
              <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", info.dot)} aria-hidden="true" />
              {info.label}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">Tanpa Garansi</span>
          )}
        </div>

        {completedAt && (
          <div className="flex justify-between gap-4">
            <span className="text-muted-foreground">Mulai (Selesai)</span>
            <span className="text-right text-foreground">{formatDate(completedAt)}</span>
          </div>
        )}

        {warrantyExpiresAt && (
          <div className="flex justify-between gap-4">
            <span className="text-muted-foreground">Berakhir Pada</span>
            <span className="text-right font-semibold text-foreground">
              {formatWarrantyDate(warrantyExpiresAt)}
              {(warrantyDays ?? 0) > 0 && (
                <span className="text-xs font-normal text-muted-foreground ml-1">({warrantyDays} hari)</span>
              )}
            </span>
          </div>
        )}

        {editing && (
          <div className="pt-2.5 mt-2 border-t border-border space-y-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground mr-1">Perpanjang cepat:</span>
              {[7, 30, 90].map((d) => (
                <button
                  key={d}
                  type="button"
                  disabled={saving}
                  onClick={() => patchWarranty({ extend_days: d })}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-lg border border-border bg-background hover:bg-muted text-foreground transition-colors disabled:opacity-50"
                >
                  <Plus size={11} />
                  {d} Hari
                </button>
              ))}
              {warrantyExpiresAt && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => patchWarranty({ clear: true })}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-red-500/30 text-red-500 hover:bg-red-500/10 transition-colors disabled:opacity-50 ml-auto"
                >
                  <RotateCcw size={11} />
                  Hapus Garansi
                </button>
              )}
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <div className="relative flex-1">
                <Calendar size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
                <input
                  type="date"
                  value={dateVal}
                  onChange={(e) => setDateVal(e.target.value)}
                  className="w-full pl-9 pr-3 py-1.5 text-sm bg-background border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                />
              </div>
              <button
                type="button"
                disabled={saving || !dateVal}
                onClick={() => patchWarranty({ warranty_expires_at: dateVal })}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 transition-colors disabled:opacity-50"
              >
                {saving && <Loader2 size={12} className="animate-spin" />}
                Simpan Tanggal
              </button>
            </div>

            {error && <p className="text-xs text-red-500">{error}</p>}
          </div>
        )}
      </div>
    </div>
  );
}
