import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  CheckCircle2,
  Clock,
  Copy,
  Download,
  FileText,
  Loader2,
  QrCode,
  RefreshCw,
  RotateCcw,
  Timer,
  XCircle,
} from "lucide-react";
import { formatDate, formatRupiah } from "@/lib/utils";
import { isIosDevice, saveImageFromSrc } from "@/lib/save-image";
import { getTopupDetail, syncTopupStatus, type TopupRecord } from "@/lib/services";
import { refreshAuth, updateCachedBalance } from "@/hooks/use-auth";

export default function TopUpPaymentPage() {
  const { topupId } = useParams<{ topupId: string }>();
  const [topup, setTopup] = useState<TopupRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [countdown, setCountdown] = useState("");
  const sseRef = useRef<EventSource | null>(null);

  const loadDetail = useCallback(async () => {
    if (!topupId) return;
    try {
      const data = await getTopupDetail(topupId);
      setTopup(data);
      setError(null);
      if (data.status === "LUNAS") {
        void refreshAuth();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Transaksi top up tidak ditemukan");
    } finally {
      setLoading(false);
    }
  }, [topupId]);

  const handleSync = useCallback(async (manual = false) => {
    if (!topupId) return;
    if (manual) setSyncing(true);
    try {
      const res = await syncTopupStatus(topupId);
      if (typeof res.balance === "number") {
        updateCachedBalance(res.balance);
      }
      if (res.synced || res.status === "LUNAS" || res.status === "KADALUARSA") {
        await loadDetail();
      }
    } catch {
      // ignore transient poll errors
    } finally {
      if (manual) setSyncing(false);
    }
  }, [topupId, loadDetail]);

  useEffect(() => {
    loadDetail();
  }, [loadDetail]);

  // Realtime SSE while MENUNGGU
  const topupStatus = topup?.status;
  const topupQrisId = topup?.qrisId;
  useEffect(() => {
    if (!topupId || topupStatus !== "MENUNGGU" || !topupQrisId) return;

    if (sseRef.current) {
      sseRef.current.close();
    }

    const evtSource = new EventSource(`/api/wallet/topups/${topupId}/sse`);
    sseRef.current = evtSource;

    evtSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.paid && data.status === "PAID") {
          evtSource.close();
          sseRef.current = null;
          void handleSync(false);
        }
      } catch {
        // ignore non-json SSE keepalive
      }
    };

    evtSource.onerror = () => {
      evtSource.close();
      sseRef.current = null;
    };

    return () => {
      evtSource.close();
      sseRef.current = null;
    };
  }, [topupId, topupStatus, topupQrisId, handleSync]);

  // Fallback polling every 5s while MENUNGGU
  useEffect(() => {
    if (topupStatus !== "MENUNGGU") return;
    const id = setInterval(() => {
      void handleSync(false);
    }, 5000);
    return () => clearInterval(id);
  }, [topupStatus, handleSync]);

  // Countdown timer
  const expiresAt = topup?.expiresAt;
  useEffect(() => {
    if (topupStatus !== "MENUNGGU" || !expiresAt) {
      setCountdown("");
      return;
    }

    const updateTimer = () => {
      const diff = new Date(expiresAt).getTime() - Date.now();
      if (diff <= 0) {
        setCountdown("00:00");
        void loadDetail();
        return;
      }
      const mins = Math.floor(diff / 60000);
      const secs = Math.floor((diff % 60000) / 1000);
      setCountdown(`${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`);
    };

    updateTimer();
    const timer = setInterval(updateTimer, 1000);
    return () => clearInterval(timer);
  }, [topupStatus, expiresAt, loadDetail]);

  function handleCopyRef() {
    if (!topup) return;
    navigator.clipboard.writeText(topup.topupId);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  const isIos = isIosDevice();

  async function handleDownloadQr() {
    if (!topup?.qrImage) return;
    await saveImageFromSrc(topup.qrImage, `QRIS-${topup.topupId}.png`, {
      title: `QRIS Top Up Saldo — ${topup.topupId}`,
      preferShareOnIos: true,
    });
  }

  if (loading) {
    return (
      <div className="max-w-lg mx-auto py-20 flex flex-col items-center gap-3">
        <Loader2 size={28} className="animate-spin text-brand-primary" />
        <p className="text-sm text-muted-foreground">Memuat detail pembayaran top up...</p>
      </div>
    );
  }

  if (error || !topup) {
    return (
      <div className="max-w-lg mx-auto py-16 text-center space-y-4">
        <XCircle size={40} className="mx-auto text-red-600 dark:text-red-400" />
        <p className="text-base font-bold text-foreground">{error ?? "Transaksi tidak ditemukan"}</p>
        <Link
          to="/saldo/topup"
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl gradient-brand text-white text-sm font-semibold"
        >
          <RotateCcw size={14} />
          Buat Top Up Baru
        </Link>
      </div>
    );
  }

  return (
    <div className="max-w-lg mx-auto space-y-5 pb-12">
      <div className="bg-card rounded-2xl border border-border overflow-hidden shadow-sm">
        {/* Header */}
        <div className="gradient-brand px-6 py-5 text-white flex items-center justify-between gap-4">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-blue-100">
              Top Up Saldo QRIS
            </p>
            <p className="text-2xl font-extrabold tracking-tight mt-0.5 tabular-nums">
              {formatRupiah(topup.totalAmount)}
            </p>
          </div>
          <span className="px-3 py-1 rounded-full text-xs font-bold bg-white/20 text-white">
            {topup.status === "LUNAS"
              ? "LUNAS"
              : topup.status === "MENUNGGU"
              ? "MENUNGGU"
              : topup.status === "KADALUARSA"
              ? "KADALUARSA"
              : "GAGAL"}
          </span>
        </div>

        <div className="p-6 space-y-5">
          {topup.status === "LUNAS" ? (
            <div className="text-center space-y-4 py-4">
              <div className="w-16 h-16 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 flex items-center justify-center mx-auto">
                <CheckCircle2 size={34} />
              </div>
              <div>
                <h2 className="text-lg font-bold text-foreground">Top Up Berhasil!</h2>
                <p className="text-sm text-muted-foreground mt-1">
                  Saldo sebesar <strong className="text-foreground">{formatRupiah(topup.amount)}</strong>{" "}
                  sudah ditambahkan ke akun Anda.
                </p>
              </div>
              <div className="flex flex-col sm:flex-row gap-2.5 pt-2">
                <Link
                  to={`/saldo/invoice/${topup.topupId}`}
                  className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl gradient-brand text-white text-sm font-semibold hover:opacity-95 transition-opacity"
                >
                  <FileText size={15} />
                  Lihat Invoice
                </Link>
                <Link
                  to="/dashboard"
                  className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-border text-sm font-semibold text-foreground hover:bg-muted transition-colors"
                >
                  Ke Dashboard
                </Link>
              </div>
            </div>
          ) : topup.status === "KADALUARSA" || topup.status === "GAGAL" ? (
            <div className="text-center space-y-4 py-4">
              <div className="w-16 h-16 rounded-full bg-red-500/10 text-red-700 dark:text-red-400 flex items-center justify-center mx-auto">
                <XCircle size={34} />
              </div>
              <div>
                <h2 className="text-lg font-bold text-foreground">
                  {topup.status === "KADALUARSA" ? "Pembayaran Kadaluarsa" : "Pembayaran Gagal"}
                </h2>
                <p className="text-sm text-muted-foreground mt-1">
                  Batas waktu pembayaran QRIS telah berakhir. Silakan buat transaksi top up baru.
                </p>
              </div>
              <Link
                to="/saldo/topup"
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl gradient-brand text-white text-sm font-semibold hover:opacity-95 transition-opacity"
              >
                <RotateCcw size={15} />
                Buat Top Up Baru
              </Link>
            </div>
          ) : (
            <>
              {/* Countdown */}
              {countdown && (
                <div className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-800 dark:text-amber-400 text-xs font-semibold">
                  <Timer size={15} />
                  <span>Selesaikan pembayaran dalam</span>
                  <span className="font-mono font-bold text-sm tabular-nums">{countdown}</span>
                </div>
              )}

              {/* QR Image */}
              <div className="flex flex-col items-center">
                <div className="relative p-4 bg-white rounded-2xl border border-border shadow-xs">
                  {topup.qrImage ? (
                    <img
                      src={topup.qrImage}
                      alt="QRIS Top Up Saldo"
                      className="w-56 h-56 sm:w-64 sm:h-64 object-contain"
                    />
                  ) : (
                    <div className="w-56 h-56 flex flex-col items-center justify-center text-muted-foreground gap-2">
                      <QrCode size={40} />
                      <span className="text-xs">QR tidak tersedia</span>
                    </div>
                  )}
                </div>
                <p className="text-xs text-muted-foreground mt-3 text-center">
                  Scan QRIS menggunakan GoPay, DANA, OVO, ShopeePay, atau aplikasi m-banking
                </p>
              </div>

              {/* Action buttons */}
              <div className="flex flex-col sm:flex-row gap-2.5">
                <button
                  type="button"
                  onClick={() => handleSync(true)}
                  disabled={syncing}
                  className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl gradient-brand text-white text-sm font-semibold hover:opacity-95 disabled:opacity-60 transition-opacity cursor-pointer"
                >
                  <RefreshCw size={14} className={syncing ? "animate-spin" : ""} />
                  {syncing ? "Memeriksa..." : "Cek Status Pembayaran"}
                </button>
                {topup.qrImage && (
                  <button
                    type="button"
                    onClick={handleDownloadQr}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-border text-sm font-semibold text-foreground hover:bg-muted transition-colors cursor-pointer"
                  >
                    <Download size={14} />
                    {isIos ? "Simpan QR ke Foto" : "Unduh QR"}
                  </button>
                )}
              </div>
              {isIos && topup.qrImage && (
                <p className="text-[11px] text-muted-foreground text-center -mt-2">
                  Tips iPhone: pilih <strong>Simpan Gambar</strong> di menu bagikan (atau tekan lama QR) agar langsung masuk ke Foto.
                </p>
              )}
            </>
          )}

          {/* Transaction details */}
          <div className="pt-4 border-t border-border space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">ID Referensi</span>
              <div className="flex items-center gap-1.5">
                <span className="font-mono font-semibold text-foreground">{topup.topupId}</span>
                <button
                  type="button"
                  onClick={handleCopyRef}
                  aria-label="Salin ID Referensi"
                  className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  {copied ? (
                    <CheckCircle2 size={12} className="text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy size={12} />
                  )}
                </button>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Nomor Invoice</span>
              <span className="font-mono font-semibold text-foreground">{topup.invoiceNumber}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Saldo Masuk</span>
              <span className="font-semibold text-foreground tabular-nums">{formatRupiah(topup.amount)}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Biaya Admin</span>
              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                {topup.fee === 0 ? "Gratis (Rp 0)" : formatRupiah(topup.fee)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Waktu Dibuat</span>
              <span className="text-foreground flex items-center gap-1">
                <Clock size={11} className="text-muted-foreground" />
                {formatDate(topup.createdAt)}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="text-center">
        <Link
          to="/riwayat/topup"
          className="text-xs font-semibold text-brand-primary hover:underline"
        >
          Lihat Semua Riwayat Top Up →
        </Link>
      </div>
    </div>
  );
}
