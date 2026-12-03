import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  FileText,
  Loader2,
  Printer,
  Wallet,
  XCircle,
} from "lucide-react";
import { formatDate, formatRupiah } from "@/lib/utils";
import { getTopupDetail, type TopupRecord } from "@/lib/services";
import { useAuth } from "@/hooks/use-auth";

export default function TopUpInvoicePage({ adminMode = false }: { adminMode?: boolean }) {
  const { topupId } = useParams<{ topupId: string }>();
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const [topup, setTopup] = useState<TopupRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fallbackPath = adminMode ? "/admin/saldo" : "/riwayat/topup";
  const fallbackLabel = adminMode ? "Kembali ke Saldo & Top Up" : "Kembali ke Riwayat Top Up";
  const adminForbidden = adminMode && !authLoading && user?.role !== "superadmin";

  useEffect(() => {
    if (!topupId || authLoading || adminForbidden) return;
    let cancelled = false;
    getTopupDetail(topupId)
      .then((data) => {
        if (!cancelled) {
          setTopup(data);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Invoice tidak ditemukan");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [topupId, authLoading, adminForbidden]);

  if (authLoading || (!adminForbidden && loading)) {
    return (
      <div className="max-w-lg mx-auto py-20 flex flex-col items-center gap-3">
        <Loader2 size={28} className="animate-spin text-brand-primary" />
        <p className="text-sm text-muted-foreground">Memuat invoice...</p>
      </div>
    );
  }

  if (adminForbidden || error || !topup) {
    const displayError = adminForbidden
      ? "Akses ditolak. Invoice hanya dapat dibuka oleh pemilik akun atau Superadmin."
      : error ?? "Invoice tidak ditemukan";
    return (
      <div className="max-w-lg mx-auto py-16 text-center space-y-4">
        <XCircle size={40} className="mx-auto text-red-600 dark:text-red-400" />
        <p className="text-base font-bold text-foreground">{displayError}</p>
        <Link
          to={fallbackPath}
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl border border-border text-sm font-semibold text-foreground hover:bg-muted"
        >
          <ArrowLeft size={14} />
          {fallbackLabel}
        </Link>
      </div>
    );
  }

  return (
    <div className="max-w-lg mx-auto space-y-4 pb-12">
      {/* Top Action Bar (hidden when printing) */}
      <div className="flex items-center gap-2.5 print:hidden">
        <button
          type="button"
          onClick={() => (adminMode ? navigate("/admin/saldo") : navigate(-1))}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-card border border-border text-xs font-semibold text-foreground hover:bg-muted transition-colors cursor-pointer"
        >
          <ArrowLeft size={14} />
          Kembali
        </button>
        <button
          type="button"
          onClick={() => window.print()}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl gradient-brand text-white text-xs font-semibold hover:opacity-95 transition-opacity cursor-pointer"
        >
          <Printer size={14} />
          Cetak Invoice
        </button>
      </div>

      {/* Invoice Card */}
      <article className="bg-card rounded-2xl border border-border shadow-sm overflow-hidden print:shadow-none print:border-gray-300">
        {/* Header Gradient */}
        <div className="gradient-brand px-6 py-6 text-white space-y-4">
          <div className="flex items-center justify-between">
            <p className="text-sm font-extrabold tracking-tight">
              CEKBAR <span className="font-normal text-blue-100">/ Invoice</span>
            </p>
            <span className="px-3 py-1 rounded-full text-[11px] font-bold bg-white/20 text-white uppercase tracking-wide">
              {topup.status}
            </span>
          </div>

          <div className="flex items-end justify-between gap-4">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-blue-100">
                Nomor Invoice
              </p>
              <p className="text-base font-extrabold font-mono mt-0.5">{topup.invoiceNumber}</p>
            </div>
            <div className="text-right">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-blue-100">
                Total Dibayar
              </p>
              <p className="text-2xl font-extrabold tracking-tight mt-0.5 tabular-nums">
                {formatRupiah(topup.totalAmount)}
              </p>
            </div>
          </div>
        </div>

        {/* Body */}
        <div className="p-6 space-y-6">
          {/* Detail Transaksi */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-muted-foreground pb-2 border-b border-border">
              <FileText size={13} />
              <span>Detail Transaksi</span>
            </div>

            <div className="space-y-2.5 text-xs">
              {(adminMode || topup.isOwner === false) && topup.ownerUsername && (
                <div className="flex items-center justify-between gap-4">
                  <span className="text-muted-foreground">Pemilik Akun</span>
                  <span className="font-semibold text-foreground text-right">
                    @{topup.ownerUsername}
                    {topup.ownerEmail ? ` (${topup.ownerEmail})` : ""}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between gap-4">
                <span className="text-muted-foreground">Nomor Invoice</span>
                <span className="font-mono font-semibold text-foreground">{topup.invoiceNumber}</span>
              </div>
              <div className="flex items-center justify-between gap-4">
                <span className="text-muted-foreground">ID Referensi</span>
                <span className="font-mono font-semibold text-foreground">{topup.topupId}</span>
              </div>
              <div className="flex items-center justify-between gap-4">
                <span className="text-muted-foreground">Metode Pembayaran</span>
                <span className="font-semibold text-foreground">
                  {topup.method === "MANUAL_ADMIN" ? "Manual Admin" : "QRIS"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-4">
                <span className="text-muted-foreground">Tanggal Dibuat</span>
                <span className="font-medium text-foreground">{formatDate(topup.createdAt)}</span>
              </div>
              <div className="flex items-center justify-between gap-4">
                <span className="text-muted-foreground">Tanggal Lunas</span>
                <span className="font-medium text-foreground">
                  {topup.confirmedAt ? formatDate(topup.confirmedAt) : "—"}
                </span>
              </div>
              {topup.note && (
                <div className="flex items-start justify-between gap-4">
                  <span className="text-muted-foreground shrink-0">Catatan</span>
                  <span className="font-medium text-foreground text-right">{topup.note}</span>
                </div>
              )}
            </div>
          </div>

          {/* Rincian Pembayaran */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-muted-foreground pb-2 border-b border-border">
              <Wallet size={13} />
              <span>Rincian Pembayaran</span>
            </div>

            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Saldo Masuk</span>
                <span className="font-semibold text-foreground tabular-nums">
                  {formatRupiah(topup.amount)}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Biaya Admin</span>
                <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                  {topup.fee === 0 ? "Gratis (Rp 0)" : formatRupiah(topup.fee)}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-between px-4 py-3 rounded-xl bg-blue-50/70 dark:bg-blue-500/10 border border-blue-500/20">
              <span className="text-xs font-bold text-foreground">Total yang Dibayar</span>
              <span className="text-base font-extrabold text-brand-primary tabular-nums">
                {formatRupiah(topup.totalAmount)}
              </span>
            </div>
          </div>

          {/* Status Banner */}
          {topup.status === "LUNAS" ? (
            <div className="flex items-start gap-2.5 px-4 py-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-emerald-800 dark:text-emerald-300 text-xs leading-relaxed">
              <CheckCircle2 size={16} className="shrink-0 mt-0.5 text-emerald-700 dark:text-emerald-400" />
              <p>
                Pembayaran telah <strong>berhasil dikonfirmasi</strong>. Saldo sebesar{" "}
                <strong>{formatRupiah(topup.amount)}</strong> sudah ditambahkan ke{" "}
                {topup.isOwner === false && topup.ownerUsername ? (
                  <>akun <strong>@{topup.ownerUsername}</strong>.</>
                ) : (
                  "akun Anda."
                )}
              </p>
            </div>
          ) : topup.status === "MENUNGGU" ? (
            <div className="flex items-start gap-2.5 px-4 py-3.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-amber-800 dark:text-amber-300 text-xs leading-relaxed">
              <Clock size={16} className="shrink-0 mt-0.5" />
              <p>
                Transaksi ini masih <strong>menunggu pembayaran</strong>. Selesaikan scan QRIS sebelum
                waktu kadaluarsa.
              </p>
            </div>
          ) : (
            <div className="flex items-start gap-2.5 px-4 py-3.5 rounded-xl bg-red-500/10 border border-red-500/25 text-red-800 dark:text-red-300 text-xs leading-relaxed">
              <XCircle size={16} className="shrink-0 mt-0.5" />
              <p>
                Transaksi ini berstatus <strong>{topup.status}</strong>. Tidak ada saldo yang ditambahkan.
              </p>
            </div>
          )}

          {/* Footer */}
          <div className="pt-4 border-t border-border text-center text-[11px] text-muted-foreground space-y-0.5">
            <p>
              Dokumen ini diterbitkan secara otomatis oleh <strong className="text-foreground">Cekbar</strong>.
            </p>
            <p>Simpan invoice ini sebagai bukti transaksi Anda.</p>
          </div>
        </div>
      </article>
    </div>
  );
}
