import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Wallet,
  Plus,
  Lock,
  Zap,
  QrCode,
  Clock,
  ShieldCheck,
  Info,
  Loader2,
  AlertCircle,
} from "lucide-react";
import { cn, formatRupiah } from "@/lib/utils";
import { createTopup, getWalletSummary } from "@/lib/services";
import { updateCachedBalance, useAuth } from "@/hooks/use-auth";

const PRESET_AMOUNTS = [
  5_000,
  10_000,
  20_000,
  50_000,
  100_000,
  200_000,
  500_000,
  1_000_000,
];

export default function TopUpPage() {
  const navigate = useNavigate();
  const { user } = useAuth();

  const [balance, setBalance] = useState<number>(user?.balance ?? 0);
  const [minTopup, setMinTopup] = useState(5_000);
  const [maxTopup, setMaxTopup] = useState(10_000_000);
  const [topupStep, setTopupStep] = useState(100);
  const [topupFee, setTopupFee] = useState(0);

  const [amountInput, setAmountInput] = useState<string>("50000");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getWalletSummary()
      .then((summary) => {
        if (cancelled) return;
        setBalance(summary.balance);
        setMinTopup(summary.minTopup);
        setMaxTopup(summary.maxTopup);
        setTopupStep(summary.topupStep);
        setTopupFee(summary.topupFee);
        updateCachedBalance(summary.balance);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const numericAmount = Number(amountInput.replace(/[^\d]/g, "")) || 0;
  const isValidAmount =
    numericAmount >= minTopup &&
    numericAmount <= maxTopup &&
    numericAmount % topupStep === 0;

  let validationHint: string | null = null;
  if (numericAmount > 0 && numericAmount < minTopup) {
    validationHint = `Minimal top up ${formatRupiah(minTopup)}`;
  } else if (numericAmount > maxTopup) {
    validationHint = `Maksimal top up ${formatRupiah(maxTopup)}`;
  } else if (numericAmount > 0 && numericAmount % topupStep !== 0) {
    validationHint = `Nominal harus kelipatan ${formatRupiah(topupStep)}`;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!isValidAmount || submitting) return;

    setSubmitting(true);
    setError(null);
    try {
      const topup = await createTopup(numericAmount);
      navigate(`/saldo/bayar/${topup.topupId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Gagal membuat transaksi top up");
    } finally {
      setSubmitting(false);
    }
  }

  const displayBalance = user?.balance ?? balance;

  return (
    <div className="max-w-5xl mx-auto space-y-6 pb-12">
      {/* Header Balance Card */}
      <section className="bg-card rounded-2xl border border-border p-5 sm:p-6 flex items-center justify-between gap-4 relative overflow-hidden">
        <div className="flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl gradient-brand flex items-center justify-center shrink-0 shadow-sm">
            <Wallet size={22} className="text-white" />
          </div>
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
              Saldo Anda Saat Ini
            </p>
            <p className="text-2xl sm:text-3xl font-extrabold text-foreground tracking-tight mt-0.5 tabular-nums">
              {formatRupiah(displayBalance)}
            </p>
          </div>
        </div>
        {user?.role === "reseller" && (
          <span className="hidden sm:inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-blue-500/10 text-blue-700 dark:text-blue-400 border border-blue-500/20">
            Reseller · Harga Khusus
          </span>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Isi Saldo Form */}
        <form
          onSubmit={handleSubmit}
          className="lg:col-span-8 bg-card rounded-2xl border border-border p-5 sm:p-6 space-y-6"
        >
          <div className="flex items-center gap-3 pb-4 border-b border-border">
            <div className="w-9 h-9 rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <Plus size={18} />
            </div>
            <div>
              <h2 className="text-base font-bold text-foreground">Isi Saldo</h2>
              <p className="text-xs text-muted-foreground">
                Pilih nominal dan metode pembayaran
              </p>
            </div>
          </div>

          {error && (
            <div className="flex items-start gap-2.5 px-4 py-3 rounded-xl bg-red-500/10 border border-red-500/25 text-red-700 dark:text-red-400 text-sm">
              <AlertCircle size={16} className="shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Preset Nominal Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            {PRESET_AMOUNTS.map((preset) => {
              const active = numericAmount === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setAmountInput(String(preset));
                    setError(null);
                  }}
                  className={cn(
                    "py-3 px-3 rounded-xl text-sm font-semibold border transition-all cursor-pointer tabular-nums",
                    active
                      ? "border-brand-primary bg-blue-50 dark:bg-blue-500/15 text-brand-primary dark:text-blue-300 shadow-xs"
                      : "border-border bg-muted/30 text-foreground hover:border-brand-primary/50 hover:bg-muted/60"
                  )}
                >
                  {formatRupiah(preset)}
                </button>
              );
            })}
          </div>

          {/* Custom Nominal Input */}
          <div className="space-y-2">
            <label
              htmlFor="custom-topup-amount"
              className="block text-[11px] font-bold uppercase tracking-wider text-muted-foreground"
            >
              Atau Masukkan Nominal Lain
            </label>
            <div className="flex items-center rounded-xl border border-border bg-background focus-within:border-brand-primary focus-within:ring-2 focus-within:ring-brand-primary/20 transition-all overflow-hidden">
              <span className="px-4 py-3 text-sm font-bold text-brand-primary bg-muted/40 border-r border-border select-none">
                Rp
              </span>
              <input
                id="custom-topup-amount"
                type="number"
                inputMode="numeric"
                min={minTopup}
                max={maxTopup}
                step={topupStep}
                value={amountInput}
                onChange={(e) => {
                  setAmountInput(e.target.value);
                  setError(null);
                }}
                placeholder="50000"
                className="w-full px-4 py-3 text-base font-bold text-foreground bg-transparent focus:outline-none tabular-nums"
              />
            </div>
            <div className="flex items-center justify-between flex-wrap gap-2">
              <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                <Info size={13} className="text-brand-primary shrink-0" />
                Min {formatRupiah(minTopup)} — Maks {formatRupiah(maxTopup)} — Kelipatan{" "}
                {formatRupiah(topupStep)}
              </p>
              {validationHint && (
                <p className="text-xs font-semibold text-red-700 dark:text-red-400">
                  {validationHint}
                </p>
              )}
            </div>
          </div>

          {/* Metode Pembayaran */}
          <div className="space-y-2.5">
            <p className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
              Metode Pembayaran
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="rounded-xl border-2 border-brand-primary bg-blue-50/50 dark:bg-blue-500/10 p-4 flex flex-col items-center text-center gap-1.5">
                <div className="w-10 h-10 rounded-lg bg-white dark:bg-card border border-border flex items-center justify-center">
                  <QrCode size={20} className="text-brand-primary" />
                </div>
                <p className="text-xs font-bold text-foreground tracking-wide">QRIS</p>
                <p className="text-[10px] font-medium text-muted-foreground uppercase">
                  Semua Dompet Digital
                </p>
              </div>
            </div>
          </div>

          {/* Ringkasan */}
          {isValidAmount && (
            <div className="rounded-xl bg-muted/40 border border-border p-4 space-y-2 text-sm">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Saldo Masuk</span>
                <span className="font-semibold text-foreground tabular-nums">
                  {formatRupiah(numericAmount)}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Biaya Admin QRIS</span>
                <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                  {topupFee === 0 ? "Gratis (Rp 0)" : formatRupiah(topupFee)}
                </span>
              </div>
              <div className="h-px bg-border my-1" />
              <div className="flex items-center justify-between">
                <span className="font-semibold text-foreground">Total Bayar</span>
                <span className="text-base font-extrabold text-brand-primary tabular-nums">
                  {formatRupiah(numericAmount + topupFee)}
                </span>
              </div>
            </div>
          )}

          {/* Submit */}
          <button
            type="submit"
            disabled={!isValidAmount || submitting}
            className="w-full py-3.5 px-5 rounded-xl gradient-brand text-white text-sm font-bold flex items-center justify-center gap-2 hover:opacity-95 active:scale-[0.99] transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {submitting ? (
              <>
                <Loader2 size={16} className="animate-spin" />
                Membuat QRIS Pembayaran...
              </>
            ) : (
              <>
                <Lock size={15} />
                Lanjutkan ke Pembayaran
              </>
            )}
          </button>
        </form>

        {/* Right: Informasi Penting */}
        <aside className="lg:col-span-4 bg-card rounded-2xl border border-border p-5 sm:p-6 space-y-5">
          <div className="flex items-center gap-2">
            <ShieldCheck size={16} className="text-brand-primary shrink-0" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
              Informasi Penting
            </h3>
          </div>

          <div className="space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 flex items-center justify-center shrink-0">
                <Zap size={15} />
              </div>
              <div>
                <p className="text-xs font-bold text-foreground">Saldo Instan</p>
                <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                  Saldo masuk otomatis setelah pembayaran berhasil diverifikasi.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-blue-500/10 text-blue-700 dark:text-blue-400 flex items-center justify-center shrink-0">
                <QrCode size={15} />
              </div>
              <div>
                <p className="text-xs font-bold text-foreground">Pembayaran QRIS</p>
                <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                  Scan QRIS menggunakan GoPay, DANA, OVO, ShopeePay, atau m-banking Anda. Bebas biaya admin.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-amber-500/10 text-amber-800 dark:text-amber-400 flex items-center justify-center shrink-0">
                <Clock size={15} />
              </div>
              <div>
                <p className="text-xs font-bold text-foreground">Ada Batas Waktu</p>
                <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                  Selesaikan pembayaran dalam 10 menit sebelum QRIS kadaluarsa. Transaksi baru bisa dibuat setelahnya.
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <div className="w-8 h-8 rounded-lg bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 flex items-center justify-center shrink-0">
                <Lock size={15} />
              </div>
              <div>
                <p className="text-xs font-bold text-foreground">Aman &amp; Terenkripsi</p>
                <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                  Setiap transaksi tercatat rapi di Riwayat Top Up &amp; Riwayat Saldo lengkap dengan invoice.
                </p>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
