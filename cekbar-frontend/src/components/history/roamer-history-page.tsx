import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  Search, ChevronLeft, ChevronRight, Loader2,
  Eye, Clock, AlertCircle, Copy, Check, CreditCard, X,
} from "lucide-react";
import { formatRupiah, formatDate } from "@/lib/utils";
import { cn } from "@/lib/utils";
import { statusConfig, getStatusNoteStyle } from "@/lib/status-config";
import { useOrderHistory } from "@/hooks/use-order-history";
import { Link } from "react-router-dom";
type OrderResult = {
  imei?: string;
  status?: string;
  detail?: string;
  [key: string]: unknown;
};

type HistoryOrder = {
  orderId: string;
  serviceId: string;
  serviceName: string;
  groupName: string;
  timeInfo: string;
  imeiList: string[];
  totalPrice: number;
  status: string;
  dhruOrderId: string | null;
  paymentId: string | null;
  paymentType: string | null;
  paymentStatus: string | null;
  confirmedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  results: OrderResult[] | null;
  statusNote: string | null;
  adminNote?: string | null;
  isManualOrder?: boolean;
};

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className="p-1 rounded hover:bg-muted transition-colors text-muted-foreground hover:text-foreground shrink-0"
      title="Salin"
      aria-label="Salin"
    >
      {copied ? <Check size={11} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={11} />}
    </button>
  );
}

function DetailModal({
  order,
  onClose,
  onOrderPatch,
}: {
  order: HistoryOrder;
  onClose: () => void;
  onOrderPatch: (orderId: string, patch: Partial<HistoryOrder>) => void;
}) {
  const currentOrder = order;
  const isPolling = currentOrder.status === "PENDING" || currentOrder.status === "PROCESSING";
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleEsc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", handleEsc);
    };
  }, [onClose]);

  useEffect(() => {
    if (!isPolling || currentOrder.isManualOrder) return;
    const poll = async () => {
      try {
        const res = await fetch(`/api/orders/${currentOrder.orderId}/refresh-status`);
        if (!res.ok) return;
        const data = await res.json();
        onOrderPatch(currentOrder.orderId, {
          status: data.status ?? currentOrder.status,
          statusNote: data.statusNote ?? currentOrder.statusNote,
          adminNote: data.adminNote ?? currentOrder.adminNote,
        });
        if (data.final && pollRef.current) {
          clearInterval(pollRef.current);
          pollRef.current = null;
        }
      } catch { }
    };
    pollRef.current = setInterval(poll, 15_000);
    return () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };
  }, [isPolling, currentOrder.isManualOrder, currentOrder.orderId, currentOrder.status, currentOrder.statusNote, currentOrder.adminNote, onOrderPatch]);

  const sc = statusConfig[currentOrder.status] ?? statusConfig.PENDING;
  const StatusIcon = sc.icon;
  const noteTheme = getStatusNoteStyle(currentOrder.status);
  const NoteIcon = noteTheme.icon;

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="hidden sm:block absolute inset-0 bg-black/60 backdrop-blur-sm" />
      <div
        className="relative bg-card w-full h-[100dvh] sm:h-auto sm:max-w-2xl sm:max-h-[85dvh] rounded-none sm:rounded-2xl border-0 sm:border sm:border-border shadow-none sm:shadow-2xl flex flex-col animate-fade-in overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 sm:px-6 pt-[max(0.875rem,env(safe-area-inset-top))] pb-3.5 sm:py-4 border-b border-border shrink-0">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h3 className="text-base sm:text-lg font-bold text-foreground">Detail Pesanan</h3>
              <p className="text-xs text-muted-foreground mt-0.5 font-mono truncate">{currentOrder.orderId}</p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className={cn("inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-full text-xs font-semibold shrink-0", sc.pill)}>
                <StatusIcon size={13} />
                {sc.label}
                {isPolling && <Loader2 size={11} className="animate-spin ml-1" />}
              </span>
              <button
                onClick={onClose}
                aria-label="Tutup"
                className="p-2 rounded-xl border border-border hover:bg-muted transition-colors text-muted-foreground cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
          </div>
        </div>

        <div className="px-4 sm:px-6 py-4 sm:py-5 space-y-5 overflow-y-auto overscroll-contain min-h-0 flex-1">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <InfoCell label="Order ID" value={currentOrder.orderId} mono />
            {currentOrder.dhruOrderId && (
              <InfoCell label="DHRU Order ID" value={currentOrder.dhruOrderId} mono />
            )}
            <InfoCell label="Layanan" value={currentOrder.serviceName} />
            <InfoCell
              label="Via (Pembayaran)"
              value={currentOrder.paymentType ? currentOrder.paymentType.replace(/_/g, " ").toUpperCase() : "—"}
            />
            <InfoCell label="Waktu Order" value={formatDate(currentOrder.createdAt)} />
            <InfoCell
              label="Waktu Selesai"
              value={currentOrder.completedAt ? formatDate(currentOrder.completedAt) : "Belum selesai"}
            />
            <InfoCell label="Total Biaya" value={formatRupiah(currentOrder.totalPrice)} />
          </div>

          {currentOrder.statusNote && (
            <div className={cn("flex gap-3 p-3.5 border rounded-xl", noteTheme.box)}>
              <NoteIcon
                size={16}
                className={cn(
                  "shrink-0 mt-0.5",
                  noteTheme.iconClass,
                  currentOrder.status === "PROCESSING" && "animate-spin"
                )}
              />
              <div>
                <p className={cn("text-[10px] font-bold uppercase tracking-wider mb-0.5", noteTheme.labelClass)}>
                  Catatan
                </p>
                <p className={cn("text-sm leading-relaxed font-medium", noteTheme.textClass)}>
                  {currentOrder.statusNote}
                </p>
              </div>
            </div>
          )}

          {currentOrder.adminNote && currentOrder.adminNote !== currentOrder.statusNote && (
            <div className="flex gap-3 p-3.5 bg-blue-500/5 border border-blue-500/15 rounded-lg">
              <AlertCircle size={16} className="text-blue-500 shrink-0 mt-0.5" />
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60 mb-0.5">Catatan Admin</p>
                <p className="text-sm text-foreground leading-relaxed">{currentOrder.adminNote}</p>
              </div>
            </div>
          )}

          {currentOrder.isManualOrder && (currentOrder.status === "PENDING" || currentOrder.status === "PROCESSING") && (
            <div className="flex gap-3 p-3.5 bg-muted/50 border border-border rounded-lg">
              <Clock size={16} className="text-muted-foreground shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-medium text-foreground">
                  {currentOrder.status === "PENDING" ? "Menunggu admin memproses" : "Sedang diproses oleh admin"}
                </p>
                <p className="text-xs text-muted-foreground mt-0.5">Estimasi 1-24 jam (jam efektif 10.00 - 21.00 WIB)</p>
              </div>
            </div>
          )}

          <div>
            <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">
              IMEI ({currentOrder.imeiList.length})
            </p>
            <div className="flex flex-wrap gap-1.5">
              {currentOrder.imeiList.map((imei, i) => (
                <div key={i} className="inline-flex items-center gap-1 bg-muted text-muted-foreground text-[11px] font-mono px-2 py-1 rounded-md">
                  {imei}
                  <CopyButton text={imei} />
                </div>
              ))}
            </div>
          </div>

          {currentOrder.results && currentOrder.results.length > 0 && (
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                Hasil dari API
              </p>
              <div className="space-y-2">
                {currentOrder.results.map((r, i) => (
                  <div key={i} className="bg-muted/30 border border-border rounded-lg px-4 py-3">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-xs font-mono text-muted-foreground">{r.imei ?? `#${i + 1}`}</span>
                      {r.status && (
                        <span className={cn(
                          "text-[11px] font-semibold px-2 py-0.5 rounded-full",
                          r.status.toLowerCase().includes("success") || r.status.toLowerCase().includes("selesai")
                            ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                            : r.status.toLowerCase().includes("fail") || r.status.toLowerCase().includes("gagal")
                              ? "bg-red-500/10 text-red-600 dark:text-red-400"
                              : "bg-blue-500/10 text-blue-600 dark:text-blue-400"
                        )}>
                          {r.status}
                        </span>
                      )}
                    </div>
                    {r.detail && (
                      <p className="text-xs text-muted-foreground mt-1">{r.detail}</p>
                    )}
                    {Object.entries(r).filter(([k]) => !["imei", "status", "detail"].includes(k)).map(([key, val]) => (
                      <div key={key} className="flex items-center gap-2 mt-1">
                        <span className="text-[10px] text-muted-foreground/60 uppercase">{key}:</span>
                        <span className="text-[11px] text-foreground">{String(val)}</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="shrink-0 px-4 sm:px-6 py-3 sm:py-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-4 border-t border-border bg-card flex items-center justify-between gap-2">
          {currentOrder.status === "PENDING_PAYMENT" && currentOrder.paymentId && (
            <Link to={`/pembayaran/${currentOrder.paymentId}`}
              className="text-xs sm:text-sm font-semibold text-blue-500 hover:text-blue-600 transition-colors whitespace-nowrap"
            >
              Lanjutkan Pembayaran →
            </Link>
          )}
          <button
            onClick={onClose}
            className="ml-auto min-h-[42px] text-xs sm:text-sm font-semibold text-foreground border border-border px-4 sm:px-5 py-2 rounded-xl hover:bg-muted transition-colors cursor-pointer"
          >
            Tutup
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

function InfoCell({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div>
      <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60 mb-0.5">{label}</p>
      <p className={cn("text-sm text-foreground", mono && "font-mono text-xs")}>{value}</p>
    </div>
  );
}

function MobileRoamerOrderCard({
  order,
  onViewDetail,
}: {
  order: HistoryOrder;
  onViewDetail: (order: HistoryOrder) => void;
}) {
  const sc = statusConfig[order.status] ?? statusConfig.PENDING;
  const StatusIcon = sc.icon;

  return (
    <div className="border border-border rounded-xl p-4 space-y-3 bg-card">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1 min-w-0">
            <p className="text-xs font-mono font-bold text-blue-600 dark:text-blue-400 truncate">
              {order.orderId}
            </p>
            <CopyButton text={order.orderId} />
          </div>
          <p className="text-[10px] text-muted-foreground mt-0.5">{formatDate(order.createdAt)}</p>
          {order.dhruOrderId && (
            <p className="text-[10px] text-muted-foreground font-mono mt-0.5 truncate">
              DHRU: {order.dhruOrderId}
            </p>
          )}
        </div>
        <span className={cn("shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold", sc.pill)}>
          <StatusIcon size={11} />
          {sc.label}
        </span>
      </div>

      <div className="space-y-2 text-sm">
        <div className="flex justify-between items-start gap-3">
          <span className="text-muted-foreground text-xs shrink-0">Layanan:</span>
          <span className="font-medium text-foreground text-xs text-right">{order.serviceName}</span>
        </div>
        <div className="flex justify-between items-start gap-3">
          <span className="text-muted-foreground text-xs shrink-0">IMEI:</span>
          <div className="flex flex-wrap gap-1 justify-end">
            {order.imeiList.slice(0, 2).map((imei, i) => (
              <span key={i} className="text-[10px] font-mono bg-muted text-muted-foreground px-1.5 py-0.5 rounded">
                {imei}
              </span>
            ))}
            {order.imeiList.length > 2 && (
              <span className="text-[10px] text-muted-foreground">+{order.imeiList.length - 2}</span>
            )}
          </div>
        </div>
        <div className="flex justify-between items-center gap-3">
          <span className="text-muted-foreground text-xs shrink-0">Waktu Selesai:</span>
          <span className="text-foreground text-xs text-right">
            {order.completedAt ? formatDate(order.completedAt) : "—"}
          </span>
        </div>
        <div className="flex justify-between items-center gap-3">
          <span className="text-muted-foreground text-xs shrink-0">Biaya:</span>
          <span className="font-bold text-foreground text-xs">{formatRupiah(order.totalPrice)}</span>
        </div>
      </div>

      <div className="flex items-center gap-2 pt-1">
        <button
          onClick={() => onViewDetail(order)}
          className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl border border-border text-xs font-semibold text-foreground hover:bg-muted transition-colors"
        >
          <Eye size={13} />
          Lihat Detail
        </button>
        {order.status === "PENDING_PAYMENT" && order.paymentId && (
          <Link
            to={`/pembayaran/${order.paymentId}`}
            className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 transition-colors"
          >
            <CreditCard size={13} />
            Bayar Sekarang
          </Link>
        )}
      </div>
    </div>
  );
}

type RoamerHistoryPageProps = {
  category: "CEIR" | "GSM" | "UNLOCK_IMEI";
  title: string;
  subtitle: string;
  emptyMessage: string;
};

export function RoamerHistoryPage({ category, title, subtitle, emptyMessage }: RoamerHistoryPageProps) {
  const {
    orders, pagination, loading, search, setSearch,
    statusFilter, setStatusFilter, page, setPage,
    selectedOrder, setSelectedOrder, patchOrder, handleCloseDetail, allStatuses,
  } = useOrderHistory<HistoryOrder>({ category });

  return (
    <div className="space-y-4">

      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1 max-w-md">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            placeholder="Order ID atau IMEI..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-9 pr-4 py-2 text-sm bg-card border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-primary/30 focus:border-brand-primary transition-colors"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="text-sm bg-card border border-border rounded-lg px-3 py-2 text-foreground focus:outline-none focus:ring-2 focus:ring-brand-primary/30"
        >
          <option value="">Semua Status</option>
          {allStatuses.map((s) => (
            <option key={s} value={s}>{statusConfig[s]?.label ?? s}</option>
          ))}
        </select>
      </div>

      <div className="bg-card rounded-xl border border-border overflow-hidden">
        <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{title}</h2>
            <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>
          </div>
          <span className="text-xs text-muted-foreground shrink-0">
            {loading ? "..." : `${pagination.total} pesanan`}
          </span>
        </div>

        {loading ? (
          <div className="py-14 text-center">
            <Loader2 size={24} className="animate-spin mx-auto text-muted-foreground mb-2" />
            <p className="text-sm text-muted-foreground">Memuat riwayat...</p>
          </div>
        ) : orders.length === 0 ? (
          <div className="py-14 text-center px-4">
            <p className="text-sm text-muted-foreground">{emptyMessage}</p>
            <p className="text-xs text-muted-foreground mt-1">
              {search || statusFilter ? "Coba ubah filter pencarian" : "Pesanan akan muncul di sini setelah Anda melakukan order"}
            </p>
          </div>
        ) : (
          <>
            <div className="md:hidden space-y-3 p-3">
              {orders.map((order) => (
                <MobileRoamerOrderCard
                  key={order.orderId}
                  order={order}
                  onViewDetail={setSelectedOrder}
                />
              ))}
            </div>

            <div className="hidden md:block overflow-x-auto">
              <table className="w-full">
                <caption className="sr-only">Riwayat pesanan Layanan Server</caption>
                <thead>
                  <tr className="border-b border-border bg-muted/30">
                    <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Order ID</th>
                    <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Layanan</th>
                    <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">IMEI</th>
                    <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Status</th>
                    <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Waktu Order</th>
                    <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Waktu Selesai</th>
                    <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Aksi</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((order) => {
                    const sc = statusConfig[order.status] ?? statusConfig.PENDING;
                    const StatusIcon = sc.icon;

                    return (
                      <tr
                        key={order.orderId}
                        className="border-b border-border hover:bg-muted/20 transition-colors"
                      >
                        <td className="px-4 py-3.5">
                          <div className="flex items-center gap-1">
                            <span className="text-xs font-mono font-medium text-foreground whitespace-nowrap">{order.orderId}</span>
                            <CopyButton text={order.orderId} />
                          </div>
                          {order.dhruOrderId && (
                            <p className="text-[10px] text-muted-foreground font-mono mt-0.5">
                              DHRU: {order.dhruOrderId}
                            </p>
                          )}
                        </td>

                        <td className="px-4 py-3.5">
                          <p className="text-sm text-foreground font-medium leading-snug">{order.serviceName}</p>
                        </td>

                        <td className="px-4 py-3.5">
                          <div className="flex flex-wrap gap-1 max-w-[200px]">
                            {order.imeiList.slice(0, 2).map((imei, i) => (
                              <span key={i} className="text-[10px] font-mono bg-muted text-muted-foreground px-1.5 py-0.5 rounded">
                                {imei}
                              </span>
                            ))}
                            {order.imeiList.length > 2 && (
                              <span className="text-[10px] text-muted-foreground px-1 py-0.5">
                                +{order.imeiList.length - 2} lainnya
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-4 py-3.5 text-center">
                          <span className={cn("inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold whitespace-nowrap", sc.pill)}>
                            <StatusIcon size={11} />
                            {sc.label}
                          </span>
                        </td>

                        <td className="px-4 py-3.5 text-center">
                          <span className="text-xs text-muted-foreground whitespace-nowrap">{formatDate(order.createdAt)}</span>
                        </td>

                        <td className="px-4 py-3.5 text-center">
                          <span className="text-xs text-muted-foreground whitespace-nowrap">
                            {order.completedAt ? formatDate(order.completedAt) : "—"}
                          </span>
                        </td>

                        <td className="px-4 py-3.5 text-center">
                          <div className="flex items-center justify-center gap-1">
                            <button
                              onClick={() => setSelectedOrder(order)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium text-foreground hover:bg-muted transition-colors"
                              aria-label="Lihat detail pesanan"
                            >
                              <Eye size={12} />
                              Lihat
                            </button>
                            {order.status === "PENDING_PAYMENT" && order.paymentId && (
                              <Link to={`/pembayaran/${order.paymentId}`}
                                className="p-1.5 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-950/30 transition-colors text-blue-600 dark:text-blue-400"
                                title="Bayar"
                                aria-label="Lanjutkan pembayaran"
                              >
                                <CreditCard size={14} />
                              </Link>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}

        {pagination.totalPages > 1 && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-border">
            <p className="text-xs text-muted-foreground">
              Halaman {pagination.page} dari {pagination.totalPages} ({pagination.total} total)
            </p>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                aria-label="Halaman sebelumnya"
                className="p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground disabled:opacity-40"
              >
                <ChevronLeft size={16} />
              </button>
              <span className="px-3 py-1 text-xs font-medium text-foreground bg-muted rounded-lg">{page}</span>
              <button
                onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                disabled={page === pagination.totalPages}
                aria-label="Halaman berikutnya"
                className="p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground disabled:opacity-40"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          </div>
        )}
      </div>

      {selectedOrder && createPortal(
        <DetailModal order={selectedOrder} onClose={handleCloseDetail} onOrderPatch={patchOrder} />,
        document.body
      )}
    </div>
  );
}
