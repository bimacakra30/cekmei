export type TopupStatus = "MENUNGGU" | "LUNAS" | "KADALUARSA" | "GAGAL";

export type TopupRecord = {
  topupId: string;
  invoiceNumber: string;
  method: "QRIS" | "MANUAL_ADMIN";
  amount: number;
  fee: number;
  totalAmount: number;
  status: TopupStatus;
  note: string | null;
  qrisId: string;
  trxId: string;
  qrImage: string;
  qrisUrl: string;
  gopayTransactionId: string;
  payerIssuer: string;
  confirmedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  ownerUsername?: string;
  ownerEmail?: string;
  isOwner?: boolean;
};

export type WalletTransaction = {
  id: number;
  type: "TOPUP" | "ORDER_DEBIT" | "REFUND" | "ADMIN_CREDIT" | "ADMIN_DEBIT";
  direction: "CREDIT" | "DEBIT";
  serviceCategory: string;
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  referenceId: string;
  title: string;
  description: string | null;
  createdAt: string;
};

export type WalletSummary = {
  balance: number;
  minTopup: number;
  maxTopup: number;
  topupStep: number;
  topupFee: number;
};

export type PaginationMeta = {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
};

export async function getWalletSummary(): Promise<WalletSummary> {
  const res = await fetch("/api/wallet/summary", { cache: "no-store" });
  if (!res.ok) {
    throw new Error("Gagal memuat ringkasan saldo");
  }
  return res.json();
}

export async function createTopup(amount: number): Promise<TopupRecord> {
  const res = await fetch("/api/wallet/topups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ amount }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error ?? "Gagal membuat transaksi top up");
  }
  return data;
}

export async function getTopupDetail(topupId: string): Promise<TopupRecord> {
  const res = await fetch(`/api/wallet/topups/${topupId}`, { cache: "no-store" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error ?? "Transaksi top up tidak ditemukan");
  }
  return data;
}

export async function syncTopupStatus(topupId: string): Promise<{
  status: TopupStatus;
  synced: boolean;
  balance?: number;
  message?: string;
}> {
  const res = await fetch(`/api/wallet/topups/${topupId}/sync`, {
    method: "POST",
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error ?? "Gagal memeriksa status pembayaran");
  }
  return data;
}

export async function getTopupHistory(params: {
  page?: number;
  limit?: number;
  status?: string;
  search?: string;
}): Promise<{ balance: number; topups: TopupRecord[]; pagination: PaginationMeta }> {
  const qs = new URLSearchParams();
  if (params.page) qs.set("page", String(params.page));
  if (params.limit) qs.set("limit", String(params.limit));
  if (params.status) qs.set("status", params.status);
  if (params.search) qs.set("search", params.search);

  const res = await fetch(`/api/wallet/topups?${qs.toString()}`, { cache: "no-store" });
  if (!res.ok) {
    throw new Error("Gagal memuat riwayat top up");
  }
  return res.json();
}

export async function getWalletTransactions(params: {
  page?: number;
  limit?: number;
  search?: string;
  type?: string;
  direction?: string;
  category?: string;
}): Promise<{ balance: number; transactions: WalletTransaction[]; pagination: PaginationMeta }> {
  const qs = new URLSearchParams();
  if (params.page) qs.set("page", String(params.page));
  if (params.limit) qs.set("limit", String(params.limit));
  if (params.search) qs.set("search", params.search);
  if (params.type) qs.set("type", params.type);
  if (params.direction) qs.set("direction", params.direction);
  if (params.category) qs.set("category", params.category);

  const res = await fetch(`/api/wallet/transactions?${qs.toString()}`, { cache: "no-store" });
  if (!res.ok) {
    throw new Error("Gagal memuat riwayat saldo");
  }
  return res.json();
}
