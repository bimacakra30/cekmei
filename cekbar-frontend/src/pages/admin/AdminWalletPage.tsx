import { useState, useEffect } from "react";
import { Link } from "react-router-dom";
import { formatDate, formatRupiah } from "@/lib/utils";
import { useAuth } from "@/hooks/use-auth";
import {
  Wallet,
  Search,
  RefreshCw,
  Loader2,
  ArrowDownLeft,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  FileText,
  QrCode,
  ShieldCheck,
  Users,
  ArrowLeftRight,
} from "lucide-react";

type AdminTopup = {
  id: number;
  topupId: string;
  invoiceNumber: string;
  userId: number;
  username: string;
  userEmail: string;
  userRole: string;
  method: "QRIS" | "MANUAL_ADMIN";
  amount: number;
  fee: number;
  totalAmount: number;
  status: "MENUNGGU" | "LUNAS" | "KADALUARSA" | "GAGAL";
  payerIssuer: string | null;
  note: string | null;
  createdBy: number | null;
  createdByUsername: string | null;
  confirmedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
};

type AdminWalletTx = {
  id: number;
  userId: number;
  username: string;
  userEmail: string;
  userRole: string;
  type: "TOPUP" | "ORDER_DEBIT" | "REFUND" | "ADMIN_CREDIT" | "ADMIN_DEBIT";
  direction: "CREDIT" | "DEBIT";
  serviceCategory: string;
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  referenceId: string;
  title: string;
  description: string | null;
  createdBy: number | null;
  createdByUsername: string | null;
  createdAt: string;
};

const TOPUP_STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  LUNAS: {
    label: "Lunas",
    cls: "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 border-emerald-500/20",
  },
  MENUNGGU: {
    label: "Menunggu",
    cls: "bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/20",
  },
  KADALUARSA: {
    label: "Kadaluarsa",
    cls: "bg-slate-500/10 text-slate-700 dark:text-slate-300 border-slate-500/20",
  },
  GAGAL: {
    label: "Gagal",
    cls: "bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/20",
  },
};

const TX_TYPE_LABEL: Record<string, { label: string; cls: string }> = {
  TOPUP: {
    label: "Top Up QRIS",
    cls: "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
  },
  ADMIN_CREDIT: {
    label: "Top Up Manual",
    cls: "bg-blue-500/10 text-blue-800 dark:text-blue-300",
  },
  REFUND: {
    label: "Refund",
    cls: "bg-cyan-500/10 text-cyan-800 dark:text-cyan-300",
  },
  ORDER_DEBIT: {
    label: "Pembayaran Order",
    cls: "bg-amber-500/10 text-amber-800 dark:text-amber-300",
  },
  ADMIN_DEBIT: {
    label: "Koreksi Admin",
    cls: "bg-red-500/10 text-red-700 dark:text-red-300",
  },
};

export default function AdminWalletPage() {
  const { user } = useAuth();
  const isSuperadmin = user?.role === "superadmin";
  const [activeTab, setActiveTab] = useState<"topups" | "transactions">("topups");

  const [summary, setSummary] = useState({
    totalUserBalance: 0,
    totalTopupLunas: 0,
    totalTopupCount: 0,
  });

  // Top-ups state
  const [topups, setTopups] = useState<AdminTopup[]>([]);
  const [topupLoading, setTopupLoading] = useState(true);
  const [topupSearch, setTopupSearch] = useState("");
  const [topupStatus, setTopupStatus] = useState("ALL");
  const [topupMethod, setTopupMethod] = useState("ALL");
  const [topupPage, setTopupPage] = useState(1);
  const [topupTotalPages, setTopupTotalPages] = useState(1);
  const [topupTotal, setTopupTotal] = useState(0);

  // Transactions state
  const [txList, setTxList] = useState<AdminWalletTx[]>([]);
  const [txLoading, setTxLoading] = useState(false);
  const [txSearch, setTxSearch] = useState("");
  const [txType, setTxType] = useState("ALL");
  const [txCategory, setTxCategory] = useState("ALL");
  const [txPage, setTxPage] = useState(1);
  const [txTotalPages, setTxTotalPages] = useState(1);
  const [txTotal, setTxTotal] = useState(0);

  // Reload trigger counter for manual refresh button
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    async function loadTopups() {
      setTopupLoading(true);
      try {
        const params = new URLSearchParams();
        params.set("page", String(topupPage));
        params.set("limit", "15");
        if (topupStatus !== "ALL") params.set("status", topupStatus);
        if (topupMethod !== "ALL") params.set("method", topupMethod);
        if (topupSearch.trim()) params.set("search", topupSearch.trim());

        const res = await fetch(`/api/admin/wallet/topups?${params.toString()}`);
        const data = await res.json();
        if (res.ok && !cancelled) {
          setTopups(data.topups ?? []);
          setTopupTotal(data.pagination?.total ?? 0);
          setTopupTotalPages(Math.max(1, data.pagination?.totalPages ?? 1));
          if (data.summary) {
            setSummary({
              totalUserBalance: data.summary.totalUserBalance ?? 0,
              totalTopupLunas: data.summary.totalTopupLunas ?? 0,
              totalTopupCount: data.summary.totalTopupCount ?? 0,
            });
          }
        }
      } catch {
        // handled silently
      } finally {
        if (!cancelled) setTopupLoading(false);
      }
    }
    void loadTopups();
    return () => {
      cancelled = true;
    };
  }, [topupPage, topupStatus, topupMethod, topupSearch, reloadTick]);

  useEffect(() => {
    if (activeTab !== "transactions") return;
    let cancelled = false;
    async function loadTransactions() {
      setTxLoading(true);
      try {
        const params = new URLSearchParams();
        params.set("page", String(txPage));
        params.set("limit", "20");
        if (txType !== "ALL") params.set("type", txType);
        if (txCategory !== "ALL") params.set("category", txCategory);
        if (txSearch.trim()) params.set("search", txSearch.trim());

        const res = await fetch(`/api/admin/wallet/transactions?${params.toString()}`);
        const data = await res.json();
        if (res.ok && !cancelled) {
          setTxList(data.transactions ?? []);
          setTxTotal(data.pagination?.total ?? 0);
          setTxTotalPages(Math.max(1, data.pagination?.totalPages ?? 1));
          if (data.summary?.totalUserBalance !== undefined) {
            setSummary((prev) => ({
              ...prev,
              totalUserBalance: data.summary.totalUserBalance,
            }));
          }
        }
      } catch {
        // handled silently
      } finally {
        if (!cancelled) setTxLoading(false);
      }
    }
    void loadTransactions();
    return () => {
      cancelled = true;
    };
  }, [activeTab, txPage, txType, txCategory, txSearch, reloadTick]);

  function handleRefresh() {
    setReloadTick((t) => t + 1);
  }

  return (
    <div className="space-y-6">
      {/* Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="relative overflow-hidden rounded-xl p-5 bg-gradient-to-br from-blue-600 to-indigo-700 text-white">
          <div className="flex items-center justify-between mb-3">
            <div className="w-9 h-9 rounded-lg bg-white/20 flex items-center justify-center">
              <Wallet size={17} />
            </div>
            <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-white/15">
              Liabilitas
            </span>
          </div>
          <p className="text-xs text-white/90 mb-1">Total Saldo Mengendap (User)</p>
          <p className="text-2xl font-bold tracking-tight tabular-nums">
            {formatRupiah(summary.totalUserBalance)}
          </p>
        </div>

        <div className="relative overflow-hidden rounded-xl p-5 bg-gradient-to-br from-emerald-700 to-emerald-800 text-white">
          <div className="flex items-center justify-between mb-3">
            <div className="w-9 h-9 rounded-lg bg-white/20 flex items-center justify-center">
              <ArrowDownLeft size={17} />
            </div>
            <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-white/15 tabular-nums">
              {summary.totalTopupCount} Lunas
            </span>
          </div>
          <p className="text-xs text-white/90 mb-1">Total Top Up Lunas (All Time)</p>
          <p className="text-2xl font-bold tracking-tight tabular-nums">
            {formatRupiah(summary.totalTopupLunas)}
          </p>
        </div>

        <div className="bg-card rounded-xl border border-border p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2 text-foreground font-semibold text-sm">
              <Users size={16} className="text-brand-primary" />
              Top Up Manual / Koreksi Saldo
            </div>
            <p className="text-xs text-muted-foreground mt-1.5 leading-relaxed">
              Tambah saldo manual setelah menerima transfer atau lakukan koreksi saldo langsung dari daftar pengguna.
            </p>
          </div>
          <Link
            to="/admin/users"
            className="mt-4 inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold text-white gradient-brand hover:opacity-90 transition-opacity"
          >
            <Wallet size={14} />
            Buka Kelola Pengguna & Saldo
          </Link>
        </div>
      </div>

      {/* Tabs & Refresh */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex items-center gap-1.5 bg-muted/50 p-1 rounded-xl border border-border w-fit">
          <button
            type="button"
            onClick={() => setActiveTab("topups")}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors ${
              activeTab === "topups"
                ? "bg-card text-foreground shadow-sm border border-border"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <QrCode size={14} />
            Riwayat Top Up ({topupTotal})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("transactions")}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors ${
              activeTab === "transactions"
                ? "bg-card text-foreground shadow-sm border border-border"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <ArrowLeftRight size={14} />
            Mutasi Saldo {txTotal > 0 ? `(${txTotal})` : ""}
          </button>
        </div>

        <button
          type="button"
          onClick={handleRefresh}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-border bg-card hover:bg-muted transition-colors text-foreground w-fit"
        >
          <RefreshCw
            size={13}
            className={(activeTab === "topups" ? topupLoading : txLoading) ? "animate-spin" : ""}
          />
          Muat Ulang
        </button>
      </div>

      {/* TAB 1: TOP UPS */}
      {activeTab === "topups" && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row gap-2.5">
            <div className="relative flex-1 max-w-md">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={topupSearch}
                onChange={(e) => {
                  setTopupSearch(e.target.value);
                  setTopupPage(1);
                }}
                placeholder="Cari ID top up, invoice, username, email, catatan..."
                className="w-full pl-9 pr-3 py-2 text-sm bg-card border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-primary/30"
              />
            </div>
            <select
              value={topupStatus}
              onChange={(e) => {
                setTopupStatus(e.target.value);
                setTopupPage(1);
              }}
              aria-label="Filter status top up"
              className="text-sm bg-card border border-border rounded-lg px-3 py-2 text-foreground focus:outline-none focus:ring-2 focus:ring-brand-primary/30"
            >
              <option value="ALL">Semua Status</option>
              <option value="LUNAS">Lunas</option>
              <option value="MENUNGGU">Menunggu</option>
              <option value="KADALUARSA">Kadaluarsa</option>
              <option value="GAGAL">Gagal</option>
            </select>
            <select
              value={topupMethod}
              onChange={(e) => {
                setTopupMethod(e.target.value);
                setTopupPage(1);
              }}
              aria-label="Filter metode top up"
              className="text-sm bg-card border border-border rounded-lg px-3 py-2 text-foreground focus:outline-none focus:ring-2 focus:ring-brand-primary/30"
            >
              <option value="ALL">Semua Metode</option>
              <option value="QRIS">QRIS Otomatis</option>
              <option value="MANUAL_ADMIN">Manual Admin</option>
            </select>
          </div>

          {topupLoading ? (
            <div className="bg-card rounded-xl border border-border py-14 text-center">
              <Loader2 size={24} className="animate-spin mx-auto text-muted-foreground mb-2" />
              <p className="text-sm text-muted-foreground">Memuat riwayat top up...</p>
            </div>
          ) : topups.length === 0 ? (
            <div className="bg-card rounded-xl border border-border py-14 text-center">
              <Wallet size={30} className="mx-auto text-muted-foreground/40 mb-2" />
              <p className="text-sm text-muted-foreground">Belum ada data top up ditemukan</p>
            </div>
          ) : (
            <>
              {/* Mobile Cards */}
              <div className="space-y-3 md:hidden">
                {topups.map((t) => {
                  const st = TOPUP_STATUS_BADGE[t.status] ?? TOPUP_STATUS_BADGE.MENUNGGU;
                  return (
                    <div key={t.id} className="bg-card rounded-xl border border-border p-4 space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-xs font-mono font-semibold text-foreground truncate">
                            {t.invoiceNumber}
                          </p>
                          <p className="text-[11px] text-muted-foreground font-mono truncate">
                            {t.topupId}
                          </p>
                        </div>
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border shrink-0 ${st.cls}`}>
                          {st.label}
                        </span>
                      </div>

                      <div className="flex items-center justify-between text-xs">
                        <div>
                          <span className="font-semibold text-foreground">@{t.username}</span>
                          <span className="text-muted-foreground ml-1.5">({t.userRole})</span>
                        </div>
                        <span className="text-sm font-bold tabular-nums text-foreground">
                          {formatRupiah(t.amount)}
                        </span>
                      </div>

                      <div className="flex items-center justify-between text-[11px] text-muted-foreground pt-1 border-t border-border/60">
                        <span>
                          {t.method === "MANUAL_ADMIN"
                            ? `Manual oleh @${t.createdByUsername ?? "admin"}`
                            : `QRIS${t.payerIssuer ? ` · ${t.payerIssuer}` : ""}`}
                        </span>
                        <span>{formatDate(t.confirmedAt ?? t.createdAt)}</span>
                      </div>

                      {t.note && (
                        <p className="text-[11px] text-muted-foreground bg-muted/40 rounded-lg px-2.5 py-1.5">
                          Catatan: {t.note}
                        </p>
                      )}

                      {t.status === "LUNAS" && isSuperadmin && (
                        <div className="pt-1">
                          <Link
                            to={`/admin/saldo/invoice/${t.topupId}`}
                            className="inline-flex items-center gap-1 text-xs font-medium text-brand-primary hover:underline"
                          >
                            <FileText size={12} />
                            Lihat Invoice
                          </Link>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Desktop Table */}
              <div className="hidden md:block bg-card rounded-xl border border-border overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead>
                      <tr className="border-b border-border bg-muted/30">
                        <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Invoice / ID</th>
                        <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Pengguna</th>
                        <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Metode & Catatan</th>
                        <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Nominal</th>
                        <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Status</th>
                        <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Waktu</th>
                        <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Invoice</th>
                      </tr>
                    </thead>
                    <tbody>
                      {topups.map((t) => {
                        const st = TOPUP_STATUS_BADGE[t.status] ?? TOPUP_STATUS_BADGE.MENUNGGU;
                        return (
                          <tr key={t.id} className="border-b border-border last:border-b-0 hover:bg-muted/20 transition-colors">
                            <td className="px-4 py-3">
                              <p className="text-xs font-mono font-semibold text-foreground">{t.invoiceNumber}</p>
                              <p className="text-[11px] font-mono text-muted-foreground">{t.topupId}</p>
                            </td>
                            <td className="px-4 py-3">
                              <p className="text-sm font-medium text-foreground">@{t.username}</p>
                              <p className="text-[11px] text-muted-foreground">{t.userEmail}</p>
                            </td>
                            <td className="px-4 py-3 max-w-xs">
                              <div className="flex items-center gap-1.5">
                                {t.method === "MANUAL_ADMIN" ? (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-blue-500/10 text-blue-800 dark:text-blue-300">
                                    <ShieldCheck size={11} />
                                    Manual Admin
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/10 text-emerald-800 dark:text-emerald-300">
                                    <QrCode size={11} />
                                    QRIS{t.payerIssuer ? ` · ${t.payerIssuer}` : ""}
                                  </span>
                                )}
                                {t.createdByUsername && (
                                  <span className="text-[11px] text-muted-foreground">
                                    oleh @{t.createdByUsername}
                                  </span>
                                )}
                              </div>
                              {t.note && (
                                <p className="text-[11px] text-muted-foreground mt-1 truncate" title={t.note}>
                                  {t.note}
                                </p>
                              )}
                            </td>
                            <td className="px-4 py-3 text-right whitespace-nowrap">
                              <p className="text-sm font-bold tabular-nums text-foreground">
                                {formatRupiah(t.amount)}
                              </p>
                              <p className="text-[10px] text-muted-foreground">Fee Rp 0</p>
                            </td>
                            <td className="px-4 py-3 text-center">
                              <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-semibold border ${st.cls}`}>
                                {st.label}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-right whitespace-nowrap text-xs text-muted-foreground">
                              {formatDate(t.confirmedAt ?? t.createdAt)}
                            </td>
                            <td className="px-4 py-3 text-center">
                              {t.status === "LUNAS" && isSuperadmin ? (
                                <Link
                                  to={`/admin/saldo/invoice/${t.topupId}`}
                                  aria-label={`Lihat invoice ${t.invoiceNumber}`}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium text-brand-primary hover:bg-brand-primary/10 transition-colors"
                                >
                                  <FileText size={13} />
                                  Invoice
                                </Link>
                              ) : (
                                <span
                                  className="text-xs text-muted-foreground"
                                  title={t.status === "LUNAS" && !isSuperadmin ? "Invoice hanya dapat dibuka oleh Superadmin" : undefined}
                                >
                                  —
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {topupTotalPages > 1 && (
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    Halaman {topupPage} dari {topupTotalPages} ({topupTotal} data)
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setTopupPage((p) => Math.max(1, p - 1))}
                      disabled={topupPage <= 1}
                      aria-label="Halaman sebelumnya"
                      className="p-1.5 rounded-lg border border-border hover:bg-muted disabled:opacity-40"
                    >
                      <ChevronLeft size={15} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setTopupPage((p) => Math.min(topupTotalPages, p + 1))}
                      disabled={topupPage >= topupTotalPages}
                      aria-label="Halaman berikutnya"
                      className="p-1.5 rounded-lg border border-border hover:bg-muted disabled:opacity-40"
                    >
                      <ChevronRight size={15} />
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 2: WALLET TRANSACTIONS */}
      {activeTab === "transactions" && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row gap-2.5">
            <div className="relative flex-1 max-w-md">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={txSearch}
                onChange={(e) => {
                  setTxSearch(e.target.value);
                  setTxPage(1);
                }}
                placeholder="Cari referensi, judul, keterangan, username..."
                className="w-full pl-9 pr-3 py-2 text-sm bg-card border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-primary/30"
              />
            </div>
            <select
              value={txType}
              onChange={(e) => {
                setTxType(e.target.value);
                setTxPage(1);
              }}
              aria-label="Filter tipe mutasi"
              className="text-sm bg-card border border-border rounded-lg px-3 py-2 text-foreground focus:outline-none focus:ring-2 focus:ring-brand-primary/30"
            >
              <option value="ALL">Semua Tipe</option>
              <option value="TOPUP">Top Up QRIS</option>
              <option value="ADMIN_CREDIT">Top Up Manual Admin</option>
              <option value="ORDER_DEBIT">Pembayaran Order</option>
              <option value="REFUND">Refund</option>
              <option value="ADMIN_DEBIT">Koreksi Admin (-)</option>
            </select>
            <select
              value={txCategory}
              onChange={(e) => {
                setTxCategory(e.target.value);
                setTxPage(1);
              }}
              aria-label="Filter kategori mutasi"
              className="text-sm bg-card border border-border rounded-lg px-3 py-2 text-foreground focus:outline-none focus:ring-2 focus:ring-brand-primary/30"
            >
              <option value="ALL">Semua Kategori</option>
              <option value="TOPUP">TOPUP</option>
              <option value="CEIR">CEIR</option>
              <option value="GSM">GSM</option>
              <option value="ROAMER">Layanan Server</option>
              <option value="ADMIN">ADMIN</option>
            </select>
          </div>

          {txLoading ? (
            <div className="bg-card rounded-xl border border-border py-14 text-center">
              <Loader2 size={24} className="animate-spin mx-auto text-muted-foreground mb-2" />
              <p className="text-sm text-muted-foreground">Memuat mutasi saldo...</p>
            </div>
          ) : txList.length === 0 ? (
            <div className="bg-card rounded-xl border border-border py-14 text-center">
              <ArrowLeftRight size={30} className="mx-auto text-muted-foreground/40 mb-2" />
              <p className="text-sm text-muted-foreground">Belum ada mutasi saldo ditemukan</p>
            </div>
          ) : (
            <>
              {/* Mobile Cards */}
              <div className="space-y-3 md:hidden">
                {txList.map((tx) => {
                  const isCredit = tx.direction === "CREDIT";
                  const badge = TX_TYPE_LABEL[tx.type] ?? { label: tx.type, cls: "bg-muted text-foreground" };
                  return (
                    <div key={tx.id} className="bg-card rounded-xl border border-border p-4 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-foreground truncate">{tx.title}</p>
                          <p className="text-[11px] font-mono text-muted-foreground truncate">{tx.referenceId}</p>
                        </div>
                        <span
                          className={`text-sm font-bold tabular-nums shrink-0 ${
                            isCredit
                              ? "text-emerald-700 dark:text-emerald-400"
                              : "text-red-700 dark:text-red-400"
                          }`}
                        >
                          {isCredit ? "+" : "-"}
                          {formatRupiah(tx.amount)}
                        </span>
                      </div>

                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-foreground">@{tx.username}</span>
                        <span className={`px-2 py-0.5 rounded-md text-[10px] font-semibold ${badge.cls}`}>
                          {badge.label}
                        </span>
                      </div>

                      {tx.description && (
                        <p className="text-[11px] text-muted-foreground">{tx.description}</p>
                      )}

                      <div className="flex items-center justify-between text-[11px] text-muted-foreground pt-1.5 border-t border-border/60">
                        <span className="tabular-nums">
                          {formatRupiah(tx.balanceBefore)} → <strong className="text-foreground">{formatRupiah(tx.balanceAfter)}</strong>
                        </span>
                        <span>{formatDate(tx.createdAt)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Desktop Table */}
              <div className="hidden md:block bg-card rounded-xl border border-border overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead>
                      <tr className="border-b border-border bg-muted/30">
                        <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Transaksi & Referensi</th>
                        <th className="text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Pengguna</th>
                        <th className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Tipe</th>
                        <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Nominal</th>
                        <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Perubahan Saldo</th>
                        <th className="text-right text-[11px] font-semibold uppercase tracking-wider text-muted-foreground px-4 py-3">Waktu</th>
                      </tr>
                    </thead>
                    <tbody>
                      {txList.map((tx) => {
                        const isCredit = tx.direction === "CREDIT";
                        const badge = TX_TYPE_LABEL[tx.type] ?? { label: tx.type, cls: "bg-muted text-foreground" };
                        return (
                          <tr key={tx.id} className="border-b border-border last:border-b-0 hover:bg-muted/20 transition-colors">
                            <td className="px-4 py-3 max-w-xs">
                              <div className="flex items-start gap-2">
                                <div
                                  className={`mt-0.5 w-6 h-6 rounded-md flex items-center justify-center shrink-0 ${
                                    isCredit
                                      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                                      : "bg-red-500/10 text-red-700 dark:text-red-400"
                                  }`}
                                >
                                  {isCredit ? <ArrowDownLeft size={13} /> : <ArrowUpRight size={13} />}
                                </div>
                                <div className="min-w-0">
                                  <p className="text-sm font-medium text-foreground truncate">{tx.title}</p>
                                  <p className="text-[11px] font-mono text-muted-foreground truncate">
                                    {tx.referenceId}
                                    {tx.createdByUsername ? ` · oleh @${tx.createdByUsername}` : ""}
                                  </p>
                                  {tx.description && (
                                    <p className="text-[11px] text-muted-foreground truncate" title={tx.description}>
                                      {tx.description}
                                    </p>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="px-4 py-3">
                              <p className="text-sm font-medium text-foreground">@{tx.username}</p>
                              <p className="text-[11px] text-muted-foreground">{tx.userRole}</p>
                            </td>
                            <td className="px-4 py-3 text-center">
                              <span className={`inline-flex px-2 py-0.5 rounded-md text-[11px] font-semibold ${badge.cls}`}>
                                {badge.label}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-right whitespace-nowrap">
                              <span
                                className={`text-sm font-bold tabular-nums ${
                                  isCredit
                                    ? "text-emerald-700 dark:text-emerald-400"
                                    : "text-red-700 dark:text-red-400"
                                }`}
                              >
                                {isCredit ? "+" : "-"}
                                {formatRupiah(tx.amount)}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-right whitespace-nowrap text-xs tabular-nums">
                              <span className="text-muted-foreground">{formatRupiah(tx.balanceBefore)}</span>
                              <span className="mx-1 text-muted-foreground">→</span>
                              <span className="font-semibold text-foreground">{formatRupiah(tx.balanceAfter)}</span>
                            </td>
                            <td className="px-4 py-3 text-right whitespace-nowrap text-xs text-muted-foreground">
                              {formatDate(tx.createdAt)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {txTotalPages > 1 && (
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>
                    Halaman {txPage} dari {txTotalPages} ({txTotal} mutasi)
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setTxPage((p) => Math.max(1, p - 1))}
                      disabled={txPage <= 1}
                      aria-label="Halaman sebelumnya"
                      className="p-1.5 rounded-lg border border-border hover:bg-muted disabled:opacity-40"
                    >
                      <ChevronLeft size={15} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setTxPage((p) => Math.min(txTotalPages, p + 1))}
                      disabled={txPage >= txTotalPages}
                      aria-label="Halaman berikutnya"
                      className="p-1.5 rounded-lg border border-border hover:bg-muted disabled:opacity-40"
                    >
                      <ChevronRight size={15} />
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
