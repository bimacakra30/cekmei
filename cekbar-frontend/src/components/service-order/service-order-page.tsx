import { lazy, Suspense, useState, useCallback, useEffect } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router-dom";
import {
  CheckCircle2,
  Loader2,
  X,
  Clock,
  QrCode,
  Search,
  ShieldAlert,
  BookOpen,
  Info,
  Wallet,
  XCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { parseIdentifierList, formatRupiah } from "@/lib/utils";
import { placeOrder } from "@/lib/services";
import { ImeiInput } from "./imei-input";
import type { Service, Order } from "@/types";
import { setSessionFlag, isSessionFlagActive } from "@/lib/session-flag";
import { refreshAuth, updateCachedBalance, useAuth } from "@/hooks/use-auth";

const SyaratKetentuanContent = lazy(() =>
  import("@/pages/main/TermsPage").then((m) => ({ default: m.SyaratKetentuanContent }))
);

type ServiceOrderPageProps = {
  services: Service[];
  categorySlug: string;
  categoryLabel: string;
};

function getOrderHistoryPath(categorySlug: string, serviceName?: string): string {
  if (categorySlug === "unblock-imei") return "/riwayat/layanan-server";
  if (categorySlug === "gsm-service") return "/riwayat/pesanan-gsm";
  if (categorySlug === "cek-imei") return "/riwayat/pesanan-ceir";
  const lower = (serviceName ?? "").toLowerCase();
  if (lower.includes("roamer") || lower.includes("server") || lower.includes("unlock") || lower.includes("unblock") || lower.includes("bulan")) {
    return "/riwayat/layanan-server";
  }
  if (lower.includes("carrier") || lower.includes("simlock") || lower.includes("apple") || lower.includes("icloud") || lower.includes("gsm")) {
    return "/riwayat/pesanan-gsm";
  }
  return "/riwayat/pesanan-ceir";
}

export function ServiceOrderPage({ services, categorySlug, categoryLabel }: ServiceOrderPageProps) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [selectedIndex, setSelectedIndex] = useState(() => {
    const firstActive = services.findIndex(s => s.isOnline);
    return firstActive >= 0 ? firstActive : 0;
  });
  const [imeiText, setImeiText] = useState("");
  const [agreed, setAgreed] = useState(() => {
    const firstActive = services.findIndex(s => s.isOnline);
    const initial = services[firstActive >= 0 ? firstActive : 0];
    return initial ? !initial.requiresAgreement : false;
  });
  const [preferredPayment, setPreferredPayment] = useState<"BALANCE" | "QRIS">("BALANCE");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [showTnC, setShowTnC] = useState(false);
  const [showUnblockInfo, setShowUnblockInfo] = useState(
    () => categorySlug === "unblock-imei" && !isSessionFlagActive("unblock_info_shown")
  );
  const [directOrderResult, setDirectOrderResult] = useState<{
    orderId: string;
    status: string;
    serviceName: string;
    refunded?: boolean;
    statusNote?: string;
  } | null>(null);

  const service = services[selectedIndex];

  useEffect(() => {
    if (!showTnC && !showUnblockInfo) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [showTnC, showUnblockInfo]);

  useEffect(() => {
    if (showUnblockInfo) {
      setSessionFlag("unblock_info_shown");
    }
  }, [showUnblockInfo]);

  useEffect(() => {
    if (showTnC || showUnblockInfo) {
      document.body.style.overflow = "hidden";
    } else {
      document.body.style.overflow = "";
    }
    return () => { document.body.style.overflow = ""; };
  }, [showTnC, showUnblockInfo]);

  const allowSerialNumber = Boolean(service?.allowSerialNumber);
  const { valid: validImeis, invalid: invalidImeis } = parseIdentifierList(imeiText, allowSerialNumber);
  const totalPrice = validImeis.length * (service?.pricePerUnit ?? 0);
  const userBalance = user?.balance ?? 0;
  const hasEnoughBalance = totalPrice > 0 ? userBalance >= totalPrice : userBalance > 0;
  const activePaymentMethod: "BALANCE" | "QRIS" =
    preferredPayment === "BALANCE" && hasEnoughBalance ? "BALANCE" : "QRIS";
  const canSubmit = Boolean(service) && validImeis.length > 0 && agreed && !isSubmitting;

  const handleSelectService = (index: number) => {
    setSelectedIndex(index);
    setOrderError(null);
    const nextService = services[index];
    if (nextService) {
      setAgreed(!nextService.requiresAgreement);
    }
  };

  const handleImeiChange = (nextVal: string) => {
    setImeiText(nextVal);
    if (orderError) setOrderError(null);
  };

  const handleSubmit = useCallback(async () => {
    if (!canSubmit || !service) return;

    setIsSubmitting(true);
    setOrderError(null);
    try {
      type PlaceOrderResult = Order & {
        paymentId?: string;
        isDirectOrder?: boolean;
        balance?: number;
        refunded?: boolean;
        statusNote?: string;
      };
      const order = await placeOrder({
        serviceId: service.id,
        serviceName: service.name,
        imeiList: validImeis,
        pricePerUnit: service.pricePerUnit,
        paymentMethod: activePaymentMethod,
      }) as PlaceOrderResult;

      if (order.isDirectOrder) {
        if (typeof order.balance === "number") {
          updateCachedBalance(order.balance);
        } else {
          void refreshAuth();
        }
        setImeiText("");

        if (
          (order.status === "SUCCESS" || order.status === "PROCESSING") &&
          (categorySlug === "cek-imei" || categorySlug === "gsm-service")
        ) {
          navigate(`${getOrderHistoryPath(categorySlug, service.name)}?open=${order.orderId}`);
          return;
        }

        setDirectOrderResult({
          orderId: order.orderId,
          status: order.status,
          serviceName: service.name,
          refunded: order.refunded,
          statusNote: order.statusNote,
        });
        return;
      }

      if (order.paymentId) {
        navigate(`/pembayaran/${order.paymentId}`);
      } else {
        throw new Error("Payment ID tidak ditemukan");
      }
    } catch (err) {
      console.error("handleSubmit error:", err);
      const message = err instanceof Error ? err.message : "Terjadi kesalahan, silakan coba lagi.";
      setOrderError(message);
    } finally {
      setIsSubmitting(false);
    }
  }, [canSubmit, service, validImeis, activePaymentMethod, categorySlug, navigate]);

  if (!service) return null;

  return (
    <div className="max-w-6xl mx-auto pb-20">

      <div className="mb-8">
        <p className="text-sm text-muted-foreground mb-2">
          {categoryLabel} · Order baru
        </p>
        <h1 className="text-2xl sm:text-3xl font-extrabold text-foreground tracking-tight leading-tight">
          {allowSerialNumber
            ? "Pilih layanan, masukkan IMEI / Serial Number"
            : "Pilih layanan, masukkan IMEI"}
        </h1>

        {service.bannerInfo && (
          <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
            <Clock size={14} className="shrink-0" />
            <span>{service.bannerInfo}</span>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8">

        <div className="lg:col-span-8 space-y-6">

          <section>
            <h2 className="text-sm font-semibold text-foreground mb-3">Pilih Layanan</h2>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {services.map((svc, i) => {
                const isSelected = i === selectedIndex;
                const isDisabled = !svc.isOnline;
                return (
                  <button
                    key={svc.id}
                    onClick={() => { if (!isDisabled) handleSelectService(i); }}
                    disabled={isDisabled}
                    className={cn(
                      "flex flex-col gap-1 px-4 py-3.5 rounded-xl border-2 text-left transition-colors",
                      isDisabled
                        ? "border-transparent bg-card ring-1 ring-border opacity-50 cursor-not-allowed"
                        : isSelected
                          ? "border-brand-primary bg-brand-primary/5 dark:bg-brand-primary/10 shadow-sm"
                          : "border-transparent bg-card ring-1 ring-border hover:ring-brand-primary/40"
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {svc.name}
                      </span>
                      <span className={cn(
                        "inline-flex items-center gap-1 text-[10px] font-medium shrink-0",
                        svc.isOnline ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400"
                      )}>
                        <span className={cn(
                          "w-1.5 h-1.5 rounded-full",
                          svc.isOnline ? "bg-emerald-500" : "bg-red-500"
                        )} />
                        {svc.isOnline ? "Online" : "Offline"}
                      </span>
                    </div>
                    {svc.processTime && (
                      <span className="text-xs text-muted-foreground">{svc.processTime}</span>
                    )}
                    <div className="flex items-baseline flex-wrap gap-x-2 gap-y-0.5 mt-0.5">
                      <span className={cn(
                        "text-sm font-semibold",
                        isSelected ? "text-brand-primary" : "text-muted-foreground"
                      )}>
                        {formatRupiah(svc.pricePerUnit)} / IMEI
                      </span>
                      {svc.isResellerPrice && svc.normalPrice && (
                        <span className="text-[11px] line-through text-muted-foreground">
                          {formatRupiah(svc.normalPrice)}
                        </span>
                      )}
                    </div>
                    {svc.isResellerPrice && (
                      <span className="inline-flex self-start items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-500/10 text-blue-700 dark:text-blue-400 mt-0.5">
                        Harga Reseller
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </section>

          <section>
            <h2 className="text-sm font-semibold text-foreground mb-3">
              {allowSerialNumber ? "Daftar IMEI / Serial Number" : "Daftar IMEI"}
            </h2>

            <div className="bg-card rounded-xl border border-border p-5">
              <ImeiInput
                value={imeiText}
                onChange={handleImeiChange}
                label={service.inputLabel}
                disabled={isSubmitting}
                allowSerialNumber={allowSerialNumber}
              />
            </div>
          </section>

          {service.requiresAgreement && (
            <section>
              <h2 className="text-sm font-semibold text-foreground mb-3">Persetujuan</h2>

              <div className="bg-card rounded-xl border border-border px-5 py-4">
                <label className="flex items-start gap-3 cursor-pointer group">
                  <div className="relative mt-0.5 shrink-0">
                    <input
                      type="checkbox"
                      checked={agreed}
                      onChange={(e) => setAgreed(e.target.checked)}
                      disabled={isSubmitting}
                      className="sr-only peer"
                    />
                    <div className={cn(
                      "w-5 h-5 rounded-md border-2 flex items-center justify-center transition-colors",
                      agreed
                        ? "bg-brand-primary border-brand-primary"
                        : "border-border group-hover:border-brand-primary/60"
                    )}>
                      {agreed && <CheckCircle2 size={12} className="text-white" />}
                    </div>
                  </div>
                  <span className="text-sm text-foreground leading-relaxed">
                    Saya sudah membaca dan menyetujui{" "}
                    <button
                      type="button"
                      onClick={() => setShowTnC(true)}
                      className="text-brand-primary hover:underline font-semibold underline-offset-2 transition-colors"
                    >
                      Syarat &amp; Ketentuan
                    </button>
                  </span>
                </label>
              </div>
            </section>
          )}
        </div>

        <div className="lg:col-span-4">
          <div className="lg:sticky lg:top-20">
            <div className="rounded-xl overflow-hidden shadow-sm border border-border">

              <div className="gradient-brand px-5 pt-5 pb-4">
                <p className="text-[11px] font-semibold text-white/95 uppercase tracking-wide mb-1.5">Ringkasan</p>
                <h3 className="text-base font-bold text-white leading-snug">{service.name}</h3>
              </div>

              <div className="bg-card">

              <div className="px-5 py-4 space-y-2.5">
                <div className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground">
                    {allowSerialNumber ? "Harga per IMEI / SN" : "Harga per IMEI"}
                    {service.isResellerPrice && (
                      <span className="ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-500/10 text-blue-700 dark:text-blue-400">
                        Reseller
                      </span>
                    )}
                  </span>
                  <span className="flex items-baseline gap-1.5 tabular-nums">
                    {service.isResellerPrice && service.normalPrice && (
                      <span className="text-xs line-through text-muted-foreground">
                        {formatRupiah(service.normalPrice)}
                      </span>
                    )}
                    <span className="text-foreground font-semibold">{formatRupiah(service.pricePerUnit)}</span>
                  </span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground">
                    {allowSerialNumber ? "IMEI / SN valid" : "IMEI valid"}
                  </span>
                  <span className="text-foreground font-semibold tabular-nums">{validImeis.length}</span>
                </div>
                {invalidImeis.length > 0 && (
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">Perlu diperbaiki</span>
                    <span className="text-red-600 dark:text-red-400 font-semibold tabular-nums">{invalidImeis.length} baris</span>
                  </div>
                )}
              </div>

              <div className="h-px bg-border mx-5" />

              <div className="px-5 py-4">
                <p className="text-xs text-muted-foreground mb-1">Total bayar</p>
                <p className={cn(
                  "text-2xl font-extrabold tracking-tight transition-colors",
                  validImeis.length > 0 ? "text-foreground" : "text-muted-foreground"
                )}>
                  {formatRupiah(totalPrice)}
                </p>
              </div>

              {/* Pilihan Metode Pembayaran */}
              <div className="mx-5 space-y-2">
                <p className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  Metode Pembayaran
                </p>

                <button
                  type="button"
                  onClick={() => {
                    if (hasEnoughBalance) setPreferredPayment("BALANCE");
                  }}
                  disabled={!hasEnoughBalance}
                  className={cn(
                    "w-full flex items-center gap-2.5 px-3.5 py-3 rounded-lg border text-left transition-all",
                    activePaymentMethod === "BALANCE"
                      ? "border-brand-primary bg-blue-50/70 dark:bg-blue-500/15"
                      : hasEnoughBalance
                      ? "border-border bg-muted/40 hover:border-brand-primary/50 cursor-pointer"
                      : "border-border bg-muted/20 opacity-65 cursor-not-allowed"
                  )}
                >
                  <Wallet size={16} className="text-brand-primary shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-foreground">Potong Saldo Akun</p>
                      <span className="text-[11px] font-bold text-foreground tabular-nums">
                        {formatRupiah(userBalance)}
                      </span>
                    </div>
                    <p className="text-[10px] text-muted-foreground mt-0.5">
                      {hasEnoughBalance
                        ? "Instan tanpa scan QRIS · Auto-refund jika gagal"
                        : "Saldo tidak cukup untuk pesanan ini"}
                    </p>
                  </div>
                </button>

                {!hasEnoughBalance && (
                  <div className="flex items-center justify-between px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-[11px]">
                    <span className="text-amber-800 dark:text-amber-300 font-medium">
                      Saldo belum mencukupi
                    </span>
                    <Link
                      to="/saldo/topup"
                      className="font-bold text-brand-primary hover:underline shrink-0"
                    >
                      Top Up Saldo →
                    </Link>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setPreferredPayment("QRIS")}
                  className={cn(
                    "w-full flex items-center gap-2.5 px-3.5 py-3 rounded-lg border text-left transition-all cursor-pointer",
                    activePaymentMethod === "QRIS"
                      ? "border-brand-primary bg-blue-50/70 dark:bg-blue-500/15"
                      : "border-border bg-muted/40 hover:border-brand-primary/50"
                  )}
                >
                  <QrCode size={16} className="text-brand-primary shrink-0" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-semibold text-foreground">Bayar dengan QRIS</p>
                    <p className="text-[10px] text-muted-foreground mt-0.5">
                      GoPay, DANA, OVO, ShopeePay, m-banking
                    </p>
                  </div>
                </button>
              </div>

              <div className="p-5">
                <button
                  onClick={handleSubmit}
                  disabled={!canSubmit}
                  className={cn(
                    "w-full py-3.5 rounded-xl font-bold text-sm flex items-center justify-center gap-2 transition-all cursor-pointer",
                    canSubmit
                      ? "gradient-brand text-white hover:opacity-90 active:scale-[0.98]"
                      : "bg-muted text-muted-foreground cursor-not-allowed"
                  )}
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 size={16} className="animate-spin" />
                      Memproses...
                    </>
                  ) : (
                    <>
                      {canSubmit
                        ? activePaymentMethod === "BALANCE"
                          ? `Bayar Saldo ${formatRupiah(totalPrice)}`
                          : `Bayar QRIS ${formatRupiah(totalPrice)}`
                        : "Masukkan IMEI"
                      }
                    </>
                  )}
                </button>

                {orderError && (
                  <div className="mt-3 flex items-start gap-2.5 px-3.5 py-3 bg-red-500/10 border border-red-500/20 rounded-lg">
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-semibold text-red-500">Gagal membuat pesanan</p>
                      <p className="text-[11px] text-red-400 mt-0.5">{orderError}</p>
                    </div>
                    <button
                      onClick={() => setOrderError(null)}
                      aria-label="Tutup pesan kesalahan"
                      className="text-red-600/80 hover:text-red-700 dark:text-red-400 transition-colors shrink-0 mt-0.5"
                    >
                      <X size={14} />
                    </button>
                  </div>
                )}

                {invalidImeis.length > 0 && validImeis.length > 0 && (
                  <p className="text-[11px] text-muted-foreground text-center mt-3">
                    Baris yang belum valid tidak ikut dihitung.
                  </p>
                )}
              </div>

              </div>
            </div>
          </div>
        </div>
      </div>

      {showTnC && createPortal(
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 p-3 sm:p-4"
          onClick={(e) => { if (e.target === e.currentTarget) setShowTnC(false); }}
        >
          <div className="relative w-full max-w-2xl max-h-[85dvh] bg-card rounded-xl border border-border animate-fade-in flex flex-col overflow-hidden">
            <div className="flex items-center justify-between px-4 sm:px-6 py-3.5 sm:py-4 border-b border-border shrink-0">
              <div>
                <h2 className="text-base font-bold text-foreground">Syarat &amp; Ketentuan</h2>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {service.name.includes("Roamer") || service.name.includes("Server") ? "Layanan Server" : service.name}
                </p>
              </div>
              <button
                onClick={() => setShowTnC(false)}
                aria-label="Tutup"
                className="p-2 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
              >
                <X size={18} />
              </button>
            </div>
            <div className="p-4 sm:p-6 overflow-y-auto overscroll-contain min-h-0">
              <Suspense fallback={<div className="py-10 flex justify-center"><Loader2 size={20} className="animate-spin text-muted-foreground" /></div>}>
                <SyaratKetentuanContent />
              </Suspense>
            </div>
          </div>
        </div>,
        document.body
      )}

      {directOrderResult && createPortal(
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 p-4"
          onClick={() => {
            const result = directOrderResult;
            setDirectOrderResult(null);
            if (result.status !== "FAILED") {
              const historyPath = getOrderHistoryPath(categorySlug, result.serviceName);
              navigate(result.orderId ? `${historyPath}?open=${result.orderId}` : historyPath);
            }
          }}
        >
          <div
            className="relative w-full max-w-md bg-card rounded-xl border border-border animate-fade-in"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-6 text-center space-y-4">
              <div className={cn(
                "w-14 h-14 rounded-full flex items-center justify-center mx-auto",
                directOrderResult.status === "FAILED"
                  ? "bg-red-500/10"
                  : "bg-emerald-500/10"
              )}>
                {directOrderResult.status === "FAILED" ? (
                  <XCircle size={28} className="text-red-600 dark:text-red-400" />
                ) : (
                  <CheckCircle2 size={28} className="text-emerald-600 dark:text-emerald-400" />
                )}
              </div>
              <div>
                <h3 className="text-lg font-bold text-foreground">
                  {directOrderResult.status === "FAILED"
                    ? "Order Gagal Diproses"
                    : "Order Berhasil Dibuat"}
                </h3>
                <p className="text-sm text-muted-foreground mt-1">
                  {directOrderResult.serviceName}
                </p>
              </div>
              <div className="bg-muted/50 rounded-lg px-4 py-3 text-left space-y-1.5">
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">Order ID</span>
                  <span className="font-mono text-xs text-foreground">{directOrderResult.orderId}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-muted-foreground">Status</span>
                  <span className={cn(
                    "font-semibold text-xs",
                    directOrderResult.status === "FAILED"
                      ? "text-red-700 dark:text-red-400"
                      : "text-amber-800 dark:text-amber-400"
                  )}>
                    {directOrderResult.status === "PENDING"
                      ? "Menunggu Proses"
                      : directOrderResult.status === "FAILED"
                      ? "Gagal"
                      : directOrderResult.status}
                  </span>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                {directOrderResult.status === "FAILED"
                  ? directOrderResult.refunded
                    ? "Saldo Anda telah dikembalikan otomatis ke akun. Cek detail di Riwayat Saldo."
                    : directOrderResult.statusNote ?? "Pesanan gagal diproses."
                  : "Pembayaran saldo berhasil. Klik OK untuk langsung menuju halaman riwayat pesanan Anda."}
              </p>
              <button
                onClick={() => {
                  const result = directOrderResult;
                  setDirectOrderResult(null);
                  if (result.status !== "FAILED") {
                    const historyPath = getOrderHistoryPath(categorySlug, result.serviceName);
                    navigate(result.orderId ? `${historyPath}?open=${result.orderId}` : historyPath);
                  }
                }}
                className="w-full py-3 rounded-xl gradient-brand text-white text-sm font-semibold hover:opacity-90 transition-opacity"
              >
                OK
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {showUnblockInfo && createPortal(
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 p-3 sm:p-4"
          onClick={(e) => { if (e.target === e.currentTarget) setShowUnblockInfo(false); }}
        >
          <div className="relative w-full max-w-lg max-h-[85dvh] bg-card rounded-xl border border-border animate-fade-in flex flex-col overflow-hidden">

            <div className="flex items-center justify-between px-4 sm:px-6 py-3.5 sm:py-4 border-b border-border shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-lg bg-amber-500/10 flex items-center justify-center shrink-0">
                  <Info size={18} className="text-amber-500" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-foreground">Informasi Penting</h2>
                  <p className="text-xs text-muted-foreground mt-0.5">Baca sebelum melakukan pemesanan</p>
                </div>
              </div>
              <button
                onClick={() => setShowUnblockInfo(false)}
                aria-label="Tutup"
                className="p-2 rounded-lg hover:bg-muted transition-colors text-muted-foreground hover:text-foreground"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-4 sm:p-6 space-y-3.5 sm:space-y-4 overflow-y-auto overscroll-contain min-h-0">

              <div className="flex gap-3 p-4 bg-muted/60 border border-border rounded-lg">
                <Clock size={18} className="text-muted-foreground shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-semibold text-foreground mb-1">Jam Operasional: 10.00 – 21.00 WIB</p>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Pesanan yang masuk di luar jam operasional akan dikerjakan keesokan harinya di pagi hari.
                  </p>
                </div>
              </div>

              <div className="flex gap-3 p-4 bg-blue-500/5 border border-blue-500/15 rounded-lg">
                <Search size={18} className="text-blue-500 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-semibold text-foreground mb-1">Cek Status CEIR Terlebih Dahulu</p>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Sebelum melakukan pemesanan, disarankan untuk mengecek status CEIR perangkat Anda secara mandiri melalui menu{" "}
                    <span className="font-semibold text-brand-primary">Cek IMEI</span> di sidebar.
                    Ini membantu memastikan IMEI Anda bisa diproses.
                  </p>
                  <p className="text-[11px] text-muted-foreground/70 mt-1.5 italic">Opsional, tapi sangat direkomendasikan</p>
                </div>
              </div>

              <div className="flex gap-3 p-4 bg-red-500/5 border border-red-500/15 rounded-lg">
                <ShieldAlert size={18} className="text-red-500 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-semibold text-foreground mb-1">Status IMEI Wajib UNKNOWN</p>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Layanan Server <span className="font-semibold text-red-500">hanya bisa memproses</span> IMEI
                    dengan status CEIR <span className="font-semibold text-foreground">UNKNOWN</span>.
                    IMEI dengan status lain (Registered, Blacklisted, dll.) tidak dapat diproses dan{" "}
                    <span className="font-semibold text-red-500">tidak ada refund</span>.
                  </p>
                </div>
              </div>

              <div className="flex gap-3 p-4 bg-amber-500/5 border border-amber-500/15 rounded-lg">
                <BookOpen size={18} className="text-amber-500 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-semibold text-foreground mb-1">Wajib Baca Syarat & Ketentuan</p>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Anda <span className="font-semibold text-foreground">wajib membaca</span> Syarat & Ketentuan sebelum melakukan order.
                    Dengan melanjutkan pemesanan, Anda dianggap telah memahami dan menyetujui seluruh ketentuan yang berlaku.
                  </p>
                </div>
              </div>

            </div>

            <div className="px-6 pb-6 pt-2">
              <button
                onClick={() => setShowUnblockInfo(false)}
                className="w-full py-3 rounded-xl gradient-brand text-white text-sm font-semibold hover:opacity-90 transition-opacity"
              >
                Saya Mengerti, Lanjutkan
              </button>
            </div>

          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
