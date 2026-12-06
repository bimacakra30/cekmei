import { useState, useEffect } from "react";

export type AuthUser = {
  id: number;
  username: string;
  email: string;
  role: string;
  nama?: string;
  balance: number;
};

type ResellerInfo = {
  ceirgoBalance?: number | null;
  activeUsers: number;
};

type CachedAuth = {
  user: AuthUser;
  resellerInfo: ResellerInfo | null;
};

type AuthData = {
  user: AuthUser | null;
  resellerInfo: ResellerInfo | null;
  loading: boolean;
};

let cachedData: CachedAuth | null = null;
let fetchPromise: Promise<CachedAuth | null> | null = null;
const listeners = new Set<(val: CachedAuth | null) => void>();

function notifyListeners(val: CachedAuth | null) {
  listeners.forEach((fn) => fn(val));
}

async function fetchAuth(): Promise<CachedAuth | null> {
  try {
    const res = await fetch("/api/auth/me", { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.user) return null;
    return {
      user: {
        ...data.user,
        balance: Number(data.user.balance ?? 0),
      } as AuthUser,
      resellerInfo: (data.resellerInfo as ResellerInfo) ?? null,
    };
  } catch {
    return null;
  }
}

export function useAuth(): AuthData {
  const [data, setData] = useState<AuthData>(() => {
    if (cachedData) return { ...cachedData, loading: false };
    return { user: null, resellerInfo: null, loading: true };
  });

  useEffect(() => {
    const onUpdate = (next: CachedAuth | null) => {
      if (next) {
        setData({ ...next, loading: false });
      } else {
        setData({ user: null, resellerInfo: null, loading: false });
      }
    };
    listeners.add(onUpdate);

    if (!cachedData) {
      if (!fetchPromise) {
        fetchPromise = fetchAuth();
      }
      fetchPromise.then((result) => {
        cachedData = result;
        notifyListeners(result);
      });
    }

    return () => {
      listeners.delete(onUpdate);
    };
  }, []);

  return data;
}

export function updateCachedBalance(balance: number) {
  if (!cachedData) return;
  cachedData = {
    ...cachedData,
    user: {
      ...cachedData.user,
      balance,
    },
  };
  notifyListeners(cachedData);
}

export async function refreshAuth(): Promise<CachedAuth | null> {
  fetchPromise = fetchAuth();
  const result = await fetchPromise;
  cachedData = result;
  notifyListeners(result);
  return result;
}

export function clearAuthCache() {
  cachedData = null;
  fetchPromise = null;
  notifyListeners(null);
}
