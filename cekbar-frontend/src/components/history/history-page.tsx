import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Search, ChevronLeft, ChevronRight, Loader2, ExternalLink, X, Eye, Download, Share2 } from "lucide-react";
import { formatRupiah, formatDate } from "@/lib/utils";
import { statusConfig, getStatusNoteStyle } from "@/lib/status-config";
import { CeirResultRenderer } from "./ceir-result-renderer";
import { CeirResultsData, OrderResult, isCeirResults, isCeirFailureResult, formatUserFriendlyError, getCeirSectionLabel, extractStatusMap, StatusCatatan } from "@/lib/ceir-helpers";
import { downloadImeiCertificatePng, shareImeiCertificatePng } from "@/lib/imei-certificate";
import { useOrderHistory } from "@/hooks/use-order-history";
import { Link } from "react-router-dom";
type HistoryOrder = {
  orderId: string;
  serviceId: string;
  serviceName: string;
  groupName: string;
  timeInfo: string;
  imeiList: string[];
  totalPrice: number;
  status: string;
  ceirOrderId: string | null;
  roamerMonths: number | null;
  statusNote: string | null;
  unitPrice: number | null;
  paymentId: string | null;
  paymentType: string | null;
  paymentStatus: string | null;
  confirmedAt: string | null;
  createdAt: string;
  updatedAt: string;
  results: OrderResult[] | CeirResultsData | null;
  isDirectOrder?: boolean;
};


type HistoryPageProps = {
  category: "CEIR" | "GSM" | "UNLOCK_IMEI";
  title: string;
  subtitle: string;
  emptyMessage: string;
  statusOptions?: string[];
};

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
  const isRoamer = currentOrder.roamerMonths !== null;
  const canPollRemote = isRoamer || Boolean(currentOrder.ceirOrderId);
  const isPolling = canPollRemote && (currentOrder.status === "PENDING" || currentOrder.status === "PROCESSING");
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [exporting, setExporting] = useState<"download" | "share" | null>(null);

  const canExportProof =
    !isRoamer && currentOrder.status === "SUCCESS" && Boolean(currentOrder.results);
  const canNativeShare =
    typeof navigator !== "undefined" && typeof navigator.share === "function";

  const handleDownloadProof = async () => {
    setExporting("download");
    try {
      await downloadImeiCertificatePng({
        orderId: currentOrder.orderId,
        serviceName: currentOrder.serviceName,
        imeiList: currentOrder.imeiList,
        status: currentOrder.status,
        createdAt: currentOrder.createdAt,
        results: currentOrder.results,
      });
    } catch {
      // handled silently
    } finally {
      setExporting(null);
    }
  };

  const handleShareProof = async () => {
    setExporting("share");
    try {
      await shareImeiCertificatePng({
        orderId: currentOrder.orderId,
        serviceName: currentOrder.serviceName,
        imeiList: currentOrder.imeiList,
        status: currentOrder.status,
        createdAt: currentOrder.createdAt,
        results: currentOrder.results,
      });
    } catch {
      // handled silently
    } finally {
      setExporting(null);
    }
  };

  useEffect(() => {
    if (!isPolling) return;
    const poll = async () => {
      try {
        const res = await fetch(`/api/orders/${currentOrder.orderId}/refresh-status`);
        if (!res.ok) return;
        const data = await res.json();
        const patch: Partial<HistoryOrder> = {
          status: data.status ?? currentOrder.status,
          statusNote: data.statusNote ?? currentOrder.statusNote,
        };
        if (data.results !== undefined && data.results !== null) {
          patch.results = data.results;
        }
        onOrderPatch(currentOrder.orderId, patch);
        if (data.final && pollRef.current) {
          clearInterval(pollRef.current);
          pollRef.current = null;
        }
      } catch { }
    };
    const intervalMs = isRoamer ? 15_000 : 8_000;
    pollRef.current = setInterval(poll, intervalMs);
    return () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };
  }, [isPolling, isRoamer, currentOrder.orderId, currentOrder.status, currentOrder.statusNote, onOrderPatch]);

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

  const hasCeirResults = Boolean(currentOrder.results && isCeirResults(currentOrder.results));
  const hasCeirFailureBox = Boolean(currentOrder.results && isCeirFailureResult(currentOrder.results));
  const ceirData = hasCeirResults ? (currentOrder.results as CeirResultsData) : null;
  const serviceId = ceirData?.service_id;
  const statusMap = !isRoamer ? extractStatusMap(ceirData) : null;

  return createPortal(
    <div className="fixed inset-0 z-[9999] flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="hidden sm:block absolute inset-0 bg-black/50 backdrop-blur-sm" />
      <div
        className="relative bg-card w-full h-[100dvh] sm:h-auto sm:max-w-2xl sm:max-h-[85dvh] rounded-none sm:rounded-2xl border-0 sm:border sm:border-border shadow-none sm:shadow-2xl flex flex-col overflow-hidden animate-fade-in"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 border-b border-border px-4 sm:px-6 pt-[max(0.875rem,env(safe-area-inset-top))] pb-3.5 sm:py-4 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-lg font-bold text-foreground">Detail Order</h3>
            <p className="text-xs font-mono text-muted-foreground mt-0.5 truncate">{currentOrder.orderId}</p>
          </div>
          <button
            onClick={onClose}
            aria-label="Tutup"
            className="p-2 rounded-xl border border-border hover:bg-muted transition-colors text-muted-foreground shrink-0 cursor-pointer"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto overscroll-contain min-h-0 px-4 sm:px-6 py-4 sm:py-5 space-y-4 sm:space-y-5">

          <div className="border-b border-border pb-3">
            <p className="text-[11px] font-bold uppercase tracking-widest text-muted-foreground">
              {isRoamer
                ? "Detail Layanan Server"
                : hasCeirResults
                  ? `Hasil Pengecekan ${getCeirSectionLabel(ceirData, currentOrder.serviceName)}`
                  : "Detail Pesanan"
              }
            </p>
          </div>

          <div className="bg-muted/30 border border-border rounded-xl px-4 py-3 space-y-1">
            <p className="text-sm font-semibold text-foreground">
              Total: {currentOrder.imeiList.length}/{currentOrder.imeiList.length}
            </p>
            {currentOrder.imeiList.map((imei, i) => (
              <p key={i} className="text-sm font-mono text-foreground">
                {/^\d{15}$/.test(imei.trim()) ? "IMEI" : "SN"}: {imei}
              </p>
            ))}
          </div>

          {isRoamer && (
            <div className="bg-card border border-border rounded-xl px-4 py-3 space-y-2">
              <div className="flex items-center gap-3">
                <span className="text-sm font-mono text-muted-foreground">{currentOrder.imeiList[0]}</span>
                <span className="text-sm text-muted-foreground">
                  Durasi: <strong className="text-foreground">{currentOrder.roamerMonths} Bulan</strong>
                </span>
              </div>
              {currentOrder.statusNote && (
                <p className={`text-sm font-medium ${
                  currentOrder.status === "SUCCESS" ? "text-emerald-600 dark:text-emerald-400"
                  : currentOrder.status === "FAILED" ? "text-red-500"
                  : "text-muted-foreground"
                }`}>
                  {currentOrder.statusNote}
                </p>
              )}
              {isPolling && (
                <p className="text-xs text-muted-foreground/70 flex items-center gap-1.5 mt-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
                  Memperbarui status otomatis...
                </p>
              )}
            </div>
          )}

          {!isRoamer && hasCeirResults && (
            <CeirResultRenderer results={currentOrder.results as CeirResultsData} />
          )}

          {!isRoamer && !hasCeirResults && (currentOrder.status === "PROCESSING" || currentOrder.status === "PENDING") && (
            <div className="flex items-start gap-3 p-4 rounded-xl bg-blue-500/5 border border-blue-500/20">
              <Loader2 size={18} className="text-blue-500 animate-spin shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="text-sm font-semibold text-foreground">Sedang memproses pengecekan perangkat...</p>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  Hasil akan muncul otomatis di layar ini begitu server selesai (biasanya 2–15 detik), tanpa perlu refresh.
                </p>
              </div>
            </div>
          )}

          {statusMap && (
            <StatusCatatan result={statusMap} />
          )}

          {serviceId === 31 && hasCeirResults && (currentOrder.results as CeirResultsData).transaction_id && (
            <div className="rounded-xl px-4 py-3 border-l-4 bg-blue-50 dark:bg-blue-950/20 border-blue-400">
              <p className="text-sm font-semibold text-blue-700 dark:text-blue-300 mb-1">Catatan:</p>
              <p className="text-sm text-blue-600 dark:text-blue-400 font-mono">
                {`{"provider_transaction_id":"${(currentOrder.results as CeirResultsData).transaction_id}"}`}
              </p>
            </div>
          )}

          {!isRoamer && currentOrder.results && !isCeirResults(currentOrder.results) && Array.isArray(currentOrder.results) && (
            <div className="space-y-1.5">
              {(currentOrder.results as OrderResult[]).map((r, i) => (
                <div key={i} className="flex items-start gap-3 bg-card border border-border rounded-lg px-3 py-2.5">
                  <span className="text-[11px] font-mono text-muted-foreground shrink-0">{r.imei ?? `#${i + 1}`}</span>
                  <div className="flex-1 min-w-0">
                    <span className={`text-[11px] font-semibold mr-2 ${
                      r.status?.toLowerCase().includes("gagal") || r.status?.toLowerCase().includes("blocked") || r.status?.toLowerCase().includes("invalid")
                        ? "text-red-500"
                        : "text-emerald-600 dark:text-emerald-400"
                    }`}>{r.status}</span>
                    <span className="text-[11px] text-muted-foreground">{r.detail}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {!isRoamer && currentOrder.statusNote && !(currentOrder.status === "FAILED" && hasCeirFailureBox) && (() => {
            const noteTheme = getStatusNoteStyle(currentOrder.status);
            const NoteIcon = noteTheme.icon;
            const noteTitle = currentOrder.status === "FAILED" ? "Gagal Diproses" : "Catatan";
            const noteBody =
              currentOrder.status === "FAILED"
                ? formatUserFriendlyError(currentOrder.statusNote)
                : currentOrder.statusNote;
            return (
              <div className={`flex gap-3 p-3.5 border rounded-xl ${noteTheme.box}`}>
                <NoteIcon
                  size={16}
                  className={`shrink-0 mt-0.5 ${noteTheme.iconClass} ${currentOrder.status === "PROCESSING" ? "animate-spin" : ""}`}
                />
                <div>
                  <p className={`text-[10px] font-bold uppercase tracking-wider mb-0.5 ${noteTheme.labelClass}`}>
                    {noteTitle}
                  </p>
                  <p className={`text-sm leading-relaxed font-medium ${noteTheme.textClass}`}>
                    {noteBody}
                  </p>
                </div>
              </div>
            );
          })()}
        </div>

        <div className="shrink-0 border-t border-border bg-card px-3.5 sm:px-6 py-3 sm:py-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-4 flex items-center gap-2">
          {canExportProof && (
            <>
              <button
                type="button"
                onClick={handleDownloadProof}
                disabled={exporting !== null}
                className="flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 min-h-[42px] px-3 sm:px-4 py-2.5 rounded-xl gradient-brand text-white text-xs sm:text-sm font-semibold hover:opacity-90 transition-opacity disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {exporting === "download" ? (
                  <Loader2 size={14} className="animate-spin shrink-0" />
                ) : (
                  <Download size={14} className="shrink-0" />
                )}
                <span className="sm:hidden">Unduh PNG</span>
                <span className="hidden sm:inline">Unduh Bukti (PNG)</span>
              </button>
              {canNativeShare && (
                <button
                  type="button"
                  onClick={handleShareProof}
                  disabled={exporting !== null}
                  className="shrink-0 inline-flex items-center justify-center gap-1.5 min-h-[42px] px-3 sm:px-3.5 py-2.5 rounded-xl border border-border text-xs sm:text-sm font-semibold text-foreground hover:bg-muted transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  {exporting === "share" ? (
                    <Loader2 size={14} className="animate-spin shrink-0" />
                  ) : (
                    <Share2 size={14} className="shrink-0" />
                  )}
                  Bagikan
                </button>
              )}
            </>
          )}
          <button
            onClick={onClose}
            className={`shrink-0 inline-flex items-center justify-center min-h-[42px] px-3.5 sm:px-5 py-2.5 rounded-xl border border-border text-xs sm:text-sm font-semibold text-foreground hover:bg-muted transition-colors cursor-pointer whitespace-nowrap ${
              canExportProof ? "sm:ml-auto" : "ml-auto"
            }`}
          >
            Tutup
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

function OrderRow({ order: initialOrder, onViewDetail }: { order: HistoryOrder; onViewDetail: (order: HistoryOrder) => void }) {
  const [order] = useState(initialOrder);
  const sc = statusConfig[order.status] ?? { label: order.status, pill: "bg-gray-500/10 text-gray-500", dot: "bg-gray-400" };
  const hasResults = (order.results !== null && (
    isCeirResults(order.results)
      ? order.results.result !== undefined || order.results.error !== undefined
      : Array.isArray(order.results) && order.results.length > 0
  )) || order.roamerMonths !== null;

  return (
    <tr className="border-b border-border hover:bg-muted/20 transition-colors">
      <td className="px-4 py-3.5">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-mono font-medium text-foreground">{order.orderId}</span>
          {order.isDirectOrder && (
            <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
              Direct
            </span>
          )}
          {order.status === "PENDING_PAYMENT" && order.paymentId && (
            <Link to={`/pembayaran/${order.paymentId}`}
              className="text-blue-500 hover:text-blue-600"
            >
              <ExternalLink size={11} />
            </Link>
          )}
        </div>
        <p className="text-[10px] text-muted-foreground mt-0.5">{formatDate(order.createdAt)}</p>
      </td>

      <td className="px-4 py-3.5">
        <p className="text-sm text-foreground font-medium">{order.serviceName}</p>
        {order.timeInfo && (
          <p className="text-[10px] text-muted-foreground mt-0.5">{order.timeInfo}</p>
        )}
      </td>

      <td className="px-4 py-3.5">
        <div className="flex flex-wrap gap-1 max-w-[220px]">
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

      <td className="px-4 py-3.5 text-right">
        <span className="text-sm font-semibold text-foreground">{formatRupiah(order.totalPrice)}</span>
        {order.paymentType && (
          <p className="text-[10px] text-muted-foreground capitalize mt-0.5">
            {order.paymentType.replace(/_/g, " ")}
          </p>
        )}
      </td>

      <td className="px-4 py-3.5 text-center">
        <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold ${sc.pill}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${sc.dot}`} aria-hidden="true" />
          {sc.label}
        </span>
      </td>

      <td className="px-4 py-3.5 text-center">
        {hasResults ? (
          <button
            onClick={() => onViewDetail(order)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-medium text-foreground hover:bg-muted transition-colors"
          >
            <Eye size={12} />
            Lihat
          </button>
        ) : (
          <span className="text-[10px] text-muted-foreground/40">—</span>
        )}
      </td>
    </tr>
  );
}

function MobileOrderCard({ order: initialOrder, onViewDetail }: { order: HistoryOrder; onViewDetail: (order: HistoryOrder) => void }) {
  const [order] = useState(initialOrder);
  const sc = statusConfig[order.status] ?? { label: order.status, pill: "bg-gray-500/10 text-gray-500", dot: "bg-gray-400" };
  const hasResults = (order.results !== null && (
    isCeirResults(order.results)
      ? order.results.result !== undefined || order.results.error !== undefined
      : Array.isArray(order.results) && order.results.length > 0
  )) || order.roamerMonths !== null;

  return (
    <div className="border border-border rounded-xl p-4 space-y-3 bg-card">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-mono font-bold text-blue-600 dark:text-blue-400 truncate">
            {order.orderId}
            {order.isDirectOrder && (
              <span className="ml-1.5 text-[9px] font-semibold px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                Direct
              </span>
            )}
          </p>
          <p className="text-[10px] text-muted-foreground mt-0.5">{formatDate(order.createdAt)}</p>
        </div>
        <span className={`shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold ${sc.pill}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${sc.dot}`} aria-hidden="true" />
          {sc.label}
        </span>
      </div>

      <div className="space-y-2 text-sm">
        <div className="flex justify-between items-center">
          <span className="text-muted-foreground text-xs">Layanan:</span>
          <span className="font-medium text-foreground text-xs text-right">{order.serviceName}</span>
        </div>
        <div className="flex justify-between items-start">
          <span className="text-muted-foreground text-xs shrink-0">IMEI:</span>
          <div className="flex flex-wrap gap-1 justify-end ml-2">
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
        <div className="flex justify-between items-center">
          <span className="text-muted-foreground text-xs">Harga:</span>
          <span className="font-bold text-foreground text-xs">{formatRupiah(order.totalPrice)}</span>
        </div>
      </div>

      <div className="flex items-center gap-2 pt-1">
        {hasResults ? (
          <button
            onClick={() => onViewDetail(order)}
            className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl border border-border text-xs font-semibold text-foreground hover:bg-muted transition-colors"
          >
            <Eye size={13} />
            Lihat Detail
          </button>
        ) : order.status === "PENDING_PAYMENT" && order.paymentId ? (
          <Link to={`/pembayaran/${order.paymentId}`}
            className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 transition-colors"
          >
            <ExternalLink size={13} />
            Bayar Sekarang
          </Link>
        ) : null}
      </div>
    </div>
  );
}

function OrderList({ orders, loading, emptyMessage, search, statusFilter, onViewDetail }: {
  orders: HistoryOrder[];
  loading: boolean;
  emptyMessage: string;
  search: string;
  statusFilter: string;
  onViewDetail: (order: HistoryOrder) => void;
}) {
  if (loading) {
    return (
      <div className="py-14 text-center">
        <Loader2 size={24} className="animate-spin mx-auto text-muted-foreground mb-2" />
        <p className="text-sm text-muted-foreground">Memuat riwayat...</p>
      </div>
    );
  }

  if (orders.length === 0) {
    return (
      <div className="py-14 text-center">
        <p className="text-sm text-muted-foreground">{emptyMessage}</p>
        <p className="text-xs text-muted-foreground/60 mt-1">
          {search || statusFilter ? "Coba ubah filter pencarian" : "Pesanan akan muncul di sini setelah Anda melakukan order"}
        </p>
      </div>
    );
  }

  return (
    <>
      <div className="md:hidden space-y-3 p-3">
        {orders.map((order) => (
          <MobileOrderCard key={order.orderId} order={order} onViewDetail={onViewDetail} />
        ))}
      </div>

      <div className="hidden md:block overflow-x-auto">
        <table className="w-full">
          <caption className="sr-only">Riwayat pesanan</caption>
          <thead>
            <tr className="border-b border-border bg-muted/30">
              <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Order ID</th>
              <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Layanan</th>
              <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">IMEI</th>
              <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Biaya</th>
              <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Status</th>
              <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Detail</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => (
              <OrderRow key={order.orderId} order={order} onViewDetail={onViewDetail} />
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function HistoryPage({ category, title, subtitle, emptyMessage, statusOptions }: HistoryPageProps) {
  const {
    orders, pagination, loading, search, setSearch,
    statusFilter, setStatusFilter, page, setPage,
    selectedOrder, setSelectedOrder, patchOrder, handleCloseDetail, allStatuses,
  } = useOrderHistory<HistoryOrder>({ category, statusOptions });

  return (
    <div className="space-y-4 animate-fade-in">

      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1 max-w-md">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            placeholder="Cari Order ID atau nama layanan..."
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
        <div className="px-4 py-3 border-b border-border flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-foreground">{title}</h2>
            <p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>
          </div>
          <span className="text-xs text-muted-foreground">
            {loading ? "..." : `${pagination.total} pesanan`}
          </span>
        </div>

        <OrderList
          orders={orders}
          loading={loading}
          emptyMessage={emptyMessage}
          search={search}
          statusFilter={statusFilter}
          onViewDetail={setSelectedOrder}
        />

        {pagination.totalPages > 1 && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-border">
            <p className="text-xs text-muted-foreground">
              Halaman {pagination.page} dari {pagination.totalPages} ({pagination.total} total)
            </p>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                className="p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground disabled:opacity-40"
              >
                <ChevronLeft size={16} />
              </button>
              <span className="px-3 py-1 text-xs font-medium text-foreground bg-muted rounded-lg">{page}</span>
              <button
                onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                disabled={page === pagination.totalPages}
                className="p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground disabled:opacity-40"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          </div>
        )}
      </div>

      {selectedOrder && (
        <DetailModal order={selectedOrder} onClose={handleCloseDetail} onOrderPatch={patchOrder} />
      )}
    </div>
  );
}
