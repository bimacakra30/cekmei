import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  Search,
  FileText,
  CreditCard,
  Copy,
  Check,
  Loader2,
  ChevronLeft,
  ChevronRight,
  Plus,
} from "lucide-react";
import { cn, formatDate, formatRupiah } from "@/lib/utils";
import {
  getTopupHistory,
  type PaginationMeta,
  type TopupRecord,
  type TopupStatus,
} from "@/lib/services";
import { updateCachedBalance, useAuth } from "@/hooks/use-auth";

const STATUS_STYLE: Record<TopupStatus, { label: string; badge: string }> = {
  LUNAS: {
    label: "PAID",
    badge: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20",
  },
  MENUNGGU: {
    label: "MENUNGGU",
    badge: "bg-amber-500/10 text-amber-800 dark:text-amber-400 border-amber-500/20",
  },
  KADALUARSA: {
    label: "EXPIRED",
    badge: "bg-gray-500/10 text-gray-700 dark:text-gray-400 border-gray-500/20",
  },
  GAGAL: {
    label: "GAGAL",
    badge: "bg-red-500/10 text-red-700 dark:text-red-400 border-red-500/20",
  },
};

function CopyBtn({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }}
      aria-label="Salin ID Referensi"
      title="Salin"
      className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground shrink-0 cursor-pointer"
    >
      {copied ? <Check size={11} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={11} />}
    </button>
  );
}

export default function TopUpHistoryPage() {
  const { user } = useAuth();
  const [topups, setTopups] = useState<TopupRecord[]>([]);
  const [balance, setBalance] = useState<number>(user?.balance ?? 0);
  const [pagination, setPagination] = useState<PaginationMeta>({
    total: 0,
    page: 1,
    limit: 15,
    totalPages: 1,
  });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [page, setPage] = useState(1);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getTopupHistory({
        page,
        limit: 15,
        status: statusFilter || undefined,
        search: search.trim() || undefined,
      });
      setTopups(data.topups);
      setBalance(data.balance);
      setPagination(data.pagination);
      updateCachedBalance(data.balance);
    } catch {
      setTopups([]);
    } finally {
      setLoading(false);
    }
  }, [page, statusFilter, search]);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadHistory();
    }, 200);
    return () => clearTimeout(t);
  }, [loadHistory]);

  return (
    <div className="space-y-4 pb-12">
      {/* Top Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex flex-col sm:flex-row gap-2.5 flex-1">
          <div className="relative flex-1 max-w-sm">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              placeholder="Cari ID Referensi atau Invoice..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              className="w-full pl-9 pr-4 py-2 text-sm bg-card border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-primary/30 focus:border-brand-primary transition-colors"
            />
          </div>
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Filter status top up"
            className="text-sm bg-card border border-border rounded-lg px-3 py-2 text-foreground focus:outline-none focus:ring-2 focus:ring-brand-primary/30"
          >
            <option value="">Semua Status</option>
            <option value="LUNAS">Lunas (PAID)</option>
            <option value="MENUNGGU">Menunggu</option>
            <option value="KADALUARSA">Kadaluarsa</option>
            <option value="GAGAL">Gagal</option>
          </select>
        </div>

        <Link
          to="/saldo/topup"
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg gradient-brand text-white text-xs font-semibold hover:opacity-95 transition-opacity shrink-0"
        >
          <Plus size={14} />
          Top Up Saldo
        </Link>
      </div>

      {/* Table / Card container */}
      <div className="bg-card rounded-xl border border-border overflow-hidden">
        <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Riwayat Top Up</h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              Saldo saat ini:{" "}
              <span className="font-semibold text-foreground tabular-nums">
                {formatRupiah(user?.balance ?? balance)}
              </span>
            </p>
          </div>
          <span className="text-xs text-muted-foreground shrink-0">
            {loading ? "..." : `${pagination.total} transaksi`}
          </span>
        </div>

        {loading ? (
          <div className="py-14 text-center">
            <Loader2 size={24} className="animate-spin mx-auto text-muted-foreground mb-2" />
            <p className="text-sm text-muted-foreground">Memuat riwayat top up...</p>
          </div>
        ) : topups.length === 0 ? (
          <div className="py-14 text-center px-4">
            <p className="text-sm text-muted-foreground">Belum ada riwayat top up saldo.</p>
            <p className="text-xs text-muted-foreground mt-1">
              {search || statusFilter
                ? "Coba ubah filter pencarian"
                : "Klik Top Up Saldo untuk mengisi saldo akun Anda"}
            </p>
          </div>
        ) : (
          <>
            {/* Mobile Cards */}
            <div className="md:hidden space-y-3 p-3">
              {topups.map((item) => {
                const st = STATUS_STYLE[item.status] ?? STATUS_STYLE.MENUNGGU;
                return (
                  <div
                    key={item.topupId}
                    className="border border-border rounded-xl p-4 space-y-3 bg-card"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1 min-w-0">
                          <p className="text-xs font-mono font-bold text-blue-700 dark:text-blue-400 truncate">
                            {item.topupId}
                          </p>
                          <CopyBtn text={item.topupId} />
                        </div>
                        <p className="text-[10px] text-muted-foreground mt-0.5">
                          {formatDate(item.createdAt)}
                        </p>
                      </div>
                      <span
                        className={cn(
                          "shrink-0 inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-bold border",
                          st.badge
                        )}
                      >
                        {st.label}
                      </span>
                    </div>

                    <div className="space-y-1.5 text-xs">
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Metode:</span>
                        <span className="font-medium text-foreground">
                          {item.method === "MANUAL_ADMIN" ? "Manual Admin" : "QRIS"}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Jumlah:</span>
                        <span className="font-bold text-foreground tabular-nums">
                          {formatRupiah(item.amount)}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Tanggal Lunas:</span>
                        <span className="text-foreground">
                          {item.confirmedAt ? formatDate(item.confirmedAt) : "—"}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 pt-1">
                      <Link
                        to={`/saldo/invoice/${item.topupId}`}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-brand-primary/40 text-brand-primary text-xs font-semibold hover:bg-blue-50 dark:hover:bg-blue-500/10 transition-colors"
                      >
                        <FileText size={13} />
                        Invoice
                      </Link>
                      {item.status === "MENUNGGU" && (
                        <Link
                          to={`/saldo/bayar/${item.topupId}`}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl gradient-brand text-white text-xs font-semibold hover:opacity-95 transition-opacity"
                        >
                          <CreditCard size={13} />
                          Bayar
                        </Link>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full">
                <caption className="sr-only">Riwayat top up saldo</caption>
                <thead>
                  <tr className="border-b border-border bg-muted/30">
                    <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Tanggal
                    </th>
                    <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      ID Referensi
                    </th>
                    <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Metode
                    </th>
                    <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Jumlah
                    </th>
                    <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Status
                    </th>
                    <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Invoice
                    </th>
                    <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Aksi
                    </th>
                    <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Tanggal Lunas
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {topups.map((item) => {
                    const st = STATUS_STYLE[item.status] ?? STATUS_STYLE.MENUNGGU;
                    return (
                      <tr
                        key={item.topupId}
                        className="border-b border-border last:border-b-0 hover:bg-muted/20 transition-colors"
                      >
                        <td className="px-4 py-3.5 text-xs text-muted-foreground whitespace-nowrap">
                          {formatDate(item.createdAt)}
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex items-center gap-1">
                            <span className="text-xs font-mono font-medium text-foreground whitespace-nowrap">
                              {item.topupId}
                            </span>
                            <CopyBtn text={item.topupId} />
                          </div>
                        </td>
                        <td className="px-4 py-3.5 text-xs font-medium text-foreground whitespace-nowrap">
                          {item.method === "MANUAL_ADMIN" ? "Manual Admin" : "QRIS"}
                        </td>
                        <td className="px-4 py-3.5 text-right text-sm font-semibold text-foreground tabular-nums whitespace-nowrap">
                          {formatRupiah(item.amount)}
                        </td>
                        <td className="px-4 py-3.5 text-center">
                          <span
                            className={cn(
                              "inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-bold border",
                              st.badge
                            )}
                          >
                            {st.label}
                          </span>
                        </td>
                        <td className="px-4 py-3.5 text-center">
                          <Link
                            to={`/saldo/invoice/${item.topupId}`}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-brand-primary/40 text-brand-primary text-xs font-semibold hover:bg-blue-50 dark:hover:bg-blue-500/10 transition-colors"
                          >
                            <FileText size={12} />
                            Invoice
                          </Link>
                        </td>
                        <td className="px-4 py-3.5 text-center">
                          {item.status === "MENUNGGU" ? (
                            <Link
                              to={`/saldo/bayar/${item.topupId}`}
                              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg gradient-brand text-white text-xs font-semibold hover:opacity-95 transition-opacity"
                            >
                              <CreditCard size={12} />
                              Bayar
                            </Link>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="px-4 py-3.5 text-right text-xs text-muted-foreground whitespace-nowrap">
                          {item.confirmedAt ? formatDate(item.confirmedAt) : "—"}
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
                type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                aria-label="Halaman sebelumnya"
                className="p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground disabled:opacity-40 cursor-pointer"
              >
                <ChevronLeft size={16} />
              </button>
              <span className="px-3 py-1 text-xs font-medium text-foreground bg-muted rounded-lg">
                {page}
              </span>
              <button
                type="button"
                onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                disabled={page === pagination.totalPages}
                aria-label="Halaman berikutnya"
                className="p-1.5 rounded-lg hover:bg-muted transition-colors text-muted-foreground disabled:opacity-40 cursor-pointer"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
