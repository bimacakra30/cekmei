import { useState, useEffect, useCallback, useRef } from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import type { Pagination } from "@/lib/ceir-helpers";
import { refreshAuth } from "@/hooks/use-auth";

export type OrderHistoryConfig = {
  category: string;
  limit?: number;
  statusOptions?: string[];
};

export type OrderHistoryState<T> = {
  orders: T[];
  pagination: Pagination;
  loading: boolean;
  search: string;
  setSearch: (v: string) => void;
  statusFilter: string;
  setStatusFilter: (v: string) => void;
  page: number;
  setPage: (v: number | ((p: number) => number)) => void;
  selectedOrder: T | null;
  setSelectedOrder: (o: T | null) => void;
  patchOrder: (orderId: string, patch: Partial<T>) => void;
  handleCloseDetail: () => void;
  allStatuses: string[];
};

type OrderStreamEvent = {
  orderId: string;
  status?: string;
  statusNote?: string | null;
  adminNote?: string | null;
  completedAt?: string | null;
  results?: unknown;
  refunded?: boolean;
};

const DEFAULT_PAGINATION: Pagination = { total: 0, page: 1, limit: 20, totalPages: 1 };
const DEFAULT_STATUSES = ["SUCCESS", "PROCESSING", "PENDING", "PENDING_PAYMENT", "FAILED", "EXPIRED"];

function applyStreamEvent<T extends { orderId: string }>(item: T, ev: OrderStreamEvent): T {
  const next = { ...item } as Record<string, unknown>;
  if (ev.status !== undefined) next.status = ev.status;
  if (ev.statusNote !== undefined) next.statusNote = ev.statusNote;
  if (ev.adminNote !== undefined) next.adminNote = ev.adminNote;
  if (ev.completedAt !== undefined) next.completedAt = ev.completedAt;
  if (ev.results !== undefined && ev.results !== null) next.results = ev.results;
  return next as T;
}

export function useOrderHistory<T extends { orderId: string }>(
  config: OrderHistoryConfig,
): OrderHistoryState<T> {
  const { category, limit = 20, statusOptions } = config;

  const [orders, setOrders] = useState<T[]>([]);
  const [pagination, setPagination] = useState<Pagination>(DEFAULT_PAGINATION);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState(search);
  const [statusFilter, setStatusFilter] = useState("");
  const [page, setPage] = useState(1);
  const [selectedOrder, setSelectedOrder] = useState<T | null>(null);

  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const autoOpenedRef = useRef(false);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 500);
    return () => clearTimeout(timer);
  }, [search]);

  const fetchOrders = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const params = new URLSearchParams({
        category,
        page: page.toString(),
        limit: limit.toString(),
      });
      if (debouncedSearch) params.set("search", debouncedSearch);
      if (statusFilter) params.set("status", statusFilter);

      const res = await fetch(`/api/orders/history?${params}`, { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        const freshOrders: T[] = data.orders ?? [];
        setOrders(freshOrders);
        setPagination(data.pagination ?? DEFAULT_PAGINATION);
        setSelectedOrder((prev) => {
          if (!prev) return null;
          const updated = freshOrders.find((o) => o.orderId === prev.orderId);
          return updated ?? prev;
        });
      }
    } catch {}
    finally {
      if (!silent) setLoading(false);
    }
  }, [category, page, limit, debouncedSearch, statusFilter]);

  useEffect(() => { void fetchOrders(false); }, [fetchOrders]);
  useEffect(() => { setPage(1); }, [debouncedSearch, statusFilter]);

  const patchOrder = useCallback((orderId: string, patch: Partial<T>) => {
    setOrders((prev) =>
      prev.map((o) => (o.orderId === orderId ? { ...o, ...patch } : o))
    );
    setSelectedOrder((prev) =>
      prev && prev.orderId === orderId ? { ...prev, ...patch } : prev
    );
  }, []);

  // Realtime SSE subscription for instant status updates without manual refresh
  useEffect(() => {
    if (typeof EventSource === "undefined") return;

    const es = new EventSource("/api/orders/stream");
    let hasConnectedOnce = false;

    const onConnected = () => {
      if (hasConnectedOnce) {
        // Silent re-sync after reconnect so no events were missed
        void fetchOrders(true);
      }
      hasConnectedOnce = true;
    };

    const onOrderUpdate = (event: MessageEvent) => {
      try {
        const ev = JSON.parse(event.data) as OrderStreamEvent;
        if (!ev?.orderId) return;

        let matchedExisting = false;
        setOrders((prev) => {
          const next = prev.map((o) => {
            if (o.orderId === ev.orderId) {
              matchedExisting = true;
              return applyStreamEvent(o, ev);
            }
            return o;
          });
          return matchedExisting ? next : prev;
        });

        setSelectedOrder((prev) =>
          prev && prev.orderId === ev.orderId ? applyStreamEvent(prev, ev) : prev
        );

        if (ev.refunded) {
          void refreshAuth();
        }
      } catch {
        // Ignore malformed SSE frame
      }
    };

    const onResync = () => {
      void fetchOrders(true);
    };

    es.addEventListener("connected", onConnected);
    es.addEventListener("order_update", onOrderUpdate);
    es.addEventListener("resync", onResync);

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void fetchOrders(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      es.removeEventListener("connected", onConnected);
      es.removeEventListener("order_update", onOrderUpdate);
      es.removeEventListener("resync", onResync);
      es.close();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [fetchOrders]);

  useEffect(() => {
    const openId = searchParams.get("open");
    if (!openId || autoOpenedRef.current || loading || orders.length === 0) return;
    const target = orders.find(o => o.orderId === openId);
    if (target) {
      setSelectedOrder(target);
      autoOpenedRef.current = true;
    }
  }, [searchParams, orders, loading]);

  const handleCloseDetail = useCallback(() => {
    setSelectedOrder(null);
    if (searchParams.get("open")) {
      const url = new URL(window.location.href);
      url.searchParams.delete("open");
      navigate(url.pathname + url.search, { replace: true });
    }
  }, [searchParams, navigate]);

  return {
    orders,
    pagination,
    loading,
    search,
    setSearch,
    statusFilter,
    setStatusFilter,
    page,
    setPage,
    selectedOrder,
    setSelectedOrder,
    patchOrder,
    handleCloseDetail,
    allStatuses: statusOptions ?? DEFAULT_STATUSES,
  };
}

