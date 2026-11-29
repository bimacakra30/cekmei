import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  Search,
  Wallet,
  Loader2,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  Plus,
} from "lucide-react";
import { cn, formatDate, formatRupiah } from "@/lib/utils";
import {
  getWalletTransactions,
  type PaginationMeta,
  type WalletTransaction,
} from "@/lib/services";
import { updateCachedBalance, useAuth } from "@/hooks/use-auth";

const CATEGORY_BADGE: Record<string, { label: string; style: string }> = {
  TOPUP: {
    label: "Top Up",
    style: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20",
  },
  CEIR: {
    label: "CEIR",
    style: "bg-blue-500/10 text-blue-700 dark:text-blue-400 border-blue-500/20",
  },
  UNLOCK_IMEI: {
    label: "Layanan Server",
    style: "bg-violet-500/10 text-violet-700 dark:text-violet-400 border-violet-500/20",
  },
  GSM: {
    label: "GSM",
    style: "bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/20",
  },
  ADMIN: {
    label: "Admin",
    style: "bg-amber-500/10 text-amber-800 dark:text-amber-400 border-amber-500/20",
  },
};

export default function WalletHistoryPage() {
  const { user } = useAuth();
  const [transactions, setTransactions] = useState<WalletTransaction[]>([]);
  const [balance, setBalance] = useState<number>(user?.balance ?? 0);
  const [pagination, setPagination] = useState<PaginationMeta>({
    total: 0,
    page: 1,
    limit: 20,
    totalPages: 1,
  });
  const [loading, setLoading] = useState(true);

  const [searchInput, setSearchInput] = useState("");
  const [mutationFilter, setMutationFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [applied, setApplied] = useState({ search: "", mutation: "", category: "" });
  const [page, setPage] = useState(1);

  const loadTransactions = useCallback(async () => {
    setLoading(true);
    try {
      const params: Parameters<typeof getWalletTransactions>[0] = {
        page,
        limit: 20,
        search: applied.search || undefined,
        category: applied.category || undefined,
      };
      if (applied.mutation === "CREDIT" || applied.mutation === "DEBIT") {
        params.direction = applied.mutation;
      } else if (applied.mutation) {
        params.type = applied.mutation;
      }

      const data = await getWalletTransactions(params);
      setTransactions(data.transactions);
      setBalance(data.balance);
      setPagination(data.pagination);
      updateCachedBalance(data.balance);
    } catch {
      setTransactions([]);
    } finally {
      setLoading(false);
    }
  }, [page, applied]);

  useEffect(() => {
    void loadTransactions();
  }, [loadTransactions]);

  function handleApply(e: React.FormEvent) {
    e.preventDefault();
    setPage(1);
    setApplied({
      search: searchInput.trim(),
      mutation: mutationFilter,
      category: categoryFilter,
    });
  }

  function handleReset() {
    setSearchInput("");
    setMutationFilter("");
    setCategoryFilter("");
    setPage(1);
    setApplied({ search: "", mutation: "", category: "" });
  }

  const hasFilters = Boolean(applied.search || applied.mutation || applied.category);

  return (
    <div className="space-y-5 pb-12">
      {/* Saldo Saat Ini Card */}
      <section className="bg-card rounded-2xl border border-border p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
            Saldo Saat Ini
          </p>
          <p className="text-2xl sm:text-3xl font-extrabold text-foreground tracking-tight mt-0.5 tabular-nums">
            {formatRupiah(user?.balance ?? balance)}
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          <Link
            to="/saldo/topup"
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl gradient-brand text-white text-xs font-semibold hover:opacity-95 transition-opacity"
          >
            <Plus size={14} />
            Top Up Saldo
          </Link>
          <div className="w-10 h-10 rounded-xl bg-blue-500/10 text-brand-primary flex items-center justify-center shrink-0">
            <Wallet size={19} />
          </div>
        </div>
      </section>

      {/* Filter Bar */}
      <form
        onSubmit={handleApply}
        className="bg-card rounded-2xl border border-border p-4 sm:p-5 grid grid-cols-1 md:grid-cols-12 gap-3 items-end"
      >
        <div className="md:col-span-5">
          <label
            htmlFor="wallet-search"
            className="block text-[10px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5"
          >
            Cari Referensi / Keterangan / IMEI
          </label>
          <input
            id="wallet-search"
            type="text"
            placeholder="Contoh: CEKBAR-ORD, IMEI, TOPUP..."
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className="w-full px-3.5 py-2 text-sm bg-background border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-primary/30 focus:border-brand-primary"
          />
        </div>

        <div className="md:col-span-3">
          <label
            htmlFor="wallet-mutation"
            className="block text-[10px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5"
          >
            Jenis Mutasi
          </label>
          <select
            id="wallet-mutation"
            value={mutationFilter}
            onChange={(e) => setMutationFilter(e.target.value)}
            className="w-full px-3 py-2 text-sm bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-2 focus:ring-brand-primary/30"
          >
            <option value="">Semua Mutasi</option>
            <option value="CREDIT">Saldo Masuk (Kredit)</option>
            <option value="DEBIT">Saldo Keluar (Debit)</option>
            <option value="TOPUP">Top Up QRIS</option>
            <option value="ORDER_DEBIT">Pembayaran Order</option>
            <option value="REFUND">Refund Gagal Order</option>
            <option value="ADMIN_CREDIT">Top Up Manual Admin</option>
            <option value="ADMIN_DEBIT">Penyesuaian Admin</option>
          </select>
        </div>

        <div className="md:col-span-2">
          <label
            htmlFor="wallet-category"
            className="block text-[10px] font-bold uppercase tracking-wider text-muted-foreground mb-1.5"
          >
            Layanan
          </label>
          <select
            id="wallet-category"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="w-full px-3 py-2 text-sm bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-2 focus:ring-brand-primary/30"
          >
            <option value="">Semua Layanan</option>
            <option value="TOPUP">Top Up</option>
            <option value="CEIR">CEIR</option>
            <option value="UNLOCK_IMEI">Layanan Server</option>
            <option value="GSM">GSM</option>
            <option value="ADMIN">Admin</option>
          </select>
        </div>

        <div className="md:col-span-2 flex items-center gap-2">
          <button
            type="submit"
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg border border-brand-primary text-brand-primary text-xs font-bold hover:bg-blue-50 dark:hover:bg-blue-500/10 transition-colors cursor-pointer"
          >
            <Search size={13} />
            Tampilkan
          </button>
          {hasFilters && (
            <button
              type="button"
              onClick={handleReset}
              aria-label="Reset filter"
              title="Reset"
              className="p-2 rounded-lg border border-border text-muted-foreground hover:bg-muted transition-colors cursor-pointer"
            >
              <RotateCcw size={14} />
            </button>
          )}
        </div>
      </form>

      {/* Mutations List */}
      <div className="bg-card rounded-xl border border-border overflow-hidden">
        {loading ? (
          <div className="py-14 text-center">
            <Loader2 size={24} className="animate-spin mx-auto text-muted-foreground mb-2" />
            <p className="text-sm text-muted-foreground">Memuat mutasi saldo...</p>
          </div>
        ) : transactions.length === 0 ? (
          <div className="py-14 text-center px-4">
            <p className="text-sm text-muted-foreground">Belum ada mutasi saldo.</p>
            <p className="text-xs text-muted-foreground mt-1">
              {hasFilters
                ? "Tidak ada mutasi yang sesuai dengan filter."
                : "Mutasi saldo masuk dan keluar akan tercatat otomatis di sini."}
            </p>
          </div>
        ) : (
          <>
            {/* Mobile Cards */}
            <div className="md:hidden space-y-3 p-3">
              {transactions.map((tx) => {
                const cat = CATEGORY_BADGE[tx.serviceCategory] ?? {
                  label: tx.serviceCategory,
                  style: "bg-muted text-muted-foreground border-border",
                };
                const isCredit = tx.direction === "CREDIT";
                return (
                  <div
                    key={tx.id}
                    className="border border-border rounded-xl p-4 space-y-2.5 bg-card"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span
                          className={cn(
                            "inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-bold border",
                            cat.style
                          )}
                        >
                          {cat.label}
                        </span>
                        <p className="text-xs font-semibold text-foreground mt-1.5">{tx.title}</p>
                        {tx.description && (
                          <p className="text-[11px] text-muted-foreground font-mono mt-0.5 break-all">
                            {tx.description}
                          </p>
                        )}
                      </div>
                      <span
                        className={cn(
                          "text-sm font-extrabold tabular-nums shrink-0",
                          isCredit
                            ? "text-emerald-700 dark:text-emerald-400"
                            : "text-red-700 dark:text-red-400"
                        )}
                      >
                        {isCredit ? "+" : "-"} {formatRupiah(tx.amount)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between text-[11px] text-muted-foreground pt-2 border-t border-border">
                      <span>{formatDate(tx.createdAt)}</span>
                      <span className="tabular-nums">
                        {formatRupiah(tx.balanceBefore)} →{" "}
                        <strong className="text-foreground">{formatRupiah(tx.balanceAfter)}</strong>
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full">
                <caption className="sr-only">Riwayat mutasi saldo</caption>
                <thead>
                  <tr className="border-b border-border bg-muted/30">
                    <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Tanggal
                    </th>
                    <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Layanan
                    </th>
                    <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Keterangan
                    </th>
                    <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Mutasi
                    </th>
                    <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Saldo Sebelum
                    </th>
                    <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">
                      Saldo Sesudah
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {transactions.map((tx) => {
                    const cat = CATEGORY_BADGE[tx.serviceCategory] ?? {
                      label: tx.serviceCategory,
                      style: "bg-muted text-muted-foreground border-border",
                    };
                    const isCredit = tx.direction === "CREDIT";
                    return (
                      <tr
                        key={tx.id}
                        className="border-b border-border last:border-b-0 hover:bg-muted/20 transition-colors"
                      >
                        <td className="px-4 py-3.5 text-xs text-muted-foreground whitespace-nowrap">
                          {formatDate(tx.createdAt)}
                        </td>
                        <td className="px-4 py-3.5 whitespace-nowrap">
                          <span
                            className={cn(
                              "inline-flex items-center px-2.5 py-1 rounded-lg text-[11px] font-bold border",
                              cat.style
                            )}
                          >
                            {cat.label}
                          </span>
                        </td>
                        <td className="px-4 py-3.5">
                          <p className="text-sm font-medium text-foreground">{tx.title}</p>
                          {tx.description && (
                            <p className="text-[11px] text-muted-foreground font-mono mt-0.5">
                              {tx.description}
                            </p>
                          )}
                        </td>
                        <td
                          className={cn(
                            "px-4 py-3.5 text-right text-sm font-extrabold tabular-nums whitespace-nowrap",
                            isCredit
                              ? "text-emerald-700 dark:text-emerald-400"
                              : "text-red-700 dark:text-red-400"
                          )}
                        >
                          {isCredit ? "+" : "-"} {formatRupiah(tx.amount)}
                        </td>
                        <td className="px-4 py-3.5 text-right text-xs font-medium text-muted-foreground tabular-nums whitespace-nowrap">
                          {formatRupiah(tx.balanceBefore)}
                        </td>
                        <td className="px-4 py-3.5 text-right text-xs font-bold text-foreground tabular-nums whitespace-nowrap">
                          {formatRupiah(tx.balanceAfter)}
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
