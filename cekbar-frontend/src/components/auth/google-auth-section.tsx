import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, CheckCircle2, Phone } from "lucide-react";
import { refreshAuth } from "@/hooks/use-auth";

export type GooglePendingRegistration = {
  registrationToken: string;
  profile: {
    nama: string;
    username: string;
    email: string;
  };
};

type GoogleCredentialResponse = {
  credential?: string;
};

type GoogleAccountsId = {
  initialize: (config: {
    client_id: string;
    callback: (response: GoogleCredentialResponse) => void;
    auto_select?: boolean;
    cancel_on_tap_outside?: boolean;
  }) => void;
  renderButton: (
    parent: HTMLElement,
    options: {
      type?: "standard" | "icon";
      theme?: "outline" | "filled_blue" | "filled_black";
      size?: "large" | "medium" | "small";
      text?: "signin_with" | "signup_with" | "continue_with" | "signin";
      shape?: "rectangular" | "pill" | "circle" | "square";
      logo_alignment?: "left" | "center";
      width?: number;
      locale?: string;
    }
  ) => void;
};

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: GoogleAccountsId;
      };
    };
  }
}

let gsiScriptPromise: Promise<void> | null = null;

function loadGoogleIdentityScript(): Promise<void> {
  if (typeof window === "undefined") return Promise.reject(new Error("No window"));
  if (window.google?.accounts?.id) return Promise.resolve();
  if (gsiScriptPromise) return gsiScriptPromise;

  gsiScriptPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://accounts.google.com/gsi/client"]'
    );
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error("Gagal memuat Google Sign-In")), {
        once: true,
      });
      return;
    }
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gsiScriptPromise = null;
      reject(new Error("Gagal memuat Google Sign-In"));
    };
    document.head.appendChild(script);
  });

  return gsiScriptPromise;
}

type GoogleSignInButtonProps = {
  mode: "login" | "register";
  onPendingRegistration: (pending: GooglePendingRegistration) => void;
  onError: (message: string) => void;
  disabled?: boolean;
};

export function GoogleSignInButton({
  mode,
  onPendingRegistration,
  onError,
  disabled,
}: GoogleSignInButtonProps) {
  const navigate = useNavigate();
  const containerRef = useRef<HTMLDivElement>(null);
  const [clientId, setClientId] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);

  const onPendingRef = useRef(onPendingRegistration);
  const onErrorRef = useRef(onError);
  onPendingRef.current = onPendingRegistration;
  onErrorRef.current = onError;

  useEffect(() => {
    let active = true;
    fetch("/api/auth/google/config")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data) return;
        if (data.enabled && typeof data.clientId === "string" && data.clientId.trim()) {
          setClientId(data.clientId.trim());
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!clientId) return;
    let cancelled = false;

    const handleCredential = async (response: GoogleCredentialResponse) => {
      if (!response.credential) {
        onErrorRef.current("Gagal menerima kredensial dari Google");
        return;
      }
      onErrorRef.current("");
      setVerifying(true);
      try {
        const res = await fetch("/api/auth/google", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ credential: response.credential }),
        });
        const data = await res.json();
        if (!res.ok) {
          onErrorRef.current(data.error || `Login Google gagal (${res.status})`);
          return;
        }
        if (data.needsRegistration && data.registrationToken && data.profile) {
          onPendingRef.current({
            registrationToken: data.registrationToken,
            profile: data.profile,
          });
          return;
        }
        await refreshAuth();
        if (data.user?.role === "admin" || data.user?.role === "superadmin") {
          navigate("/admin");
        } else {
          navigate("/dashboard");
        }
      } catch {
        onErrorRef.current("Gagal terhubung ke server saat login Google");
      } finally {
        if (!cancelled) setVerifying(false);
      }
    };

    loadGoogleIdentityScript()
      .then(() => {
        if (cancelled || !containerRef.current || !window.google?.accounts?.id) return;
        window.google.accounts.id.initialize({
          client_id: clientId,
          callback: (resp) => {
            void handleCredential(resp);
          },
          auto_select: false,
          cancel_on_tap_outside: true,
        });

        containerRef.current.innerHTML = "";
        const width = Math.min(400, Math.max(240, containerRef.current.offsetWidth || 380));
        window.google.accounts.id.renderButton(containerRef.current, {
          type: "standard",
          theme: "outline",
          size: "large",
          text: mode === "register" ? "signup_with" : "signin_with",
          shape: "rectangular",
          logo_alignment: "center",
          width,
          locale: "id",
        });
      })
      .catch(() => {
        // Silently skip Google button if script fails to load (e.g. offline/adblocker)
      });

    return () => {
      cancelled = true;
    };
  }, [clientId, mode, navigate]);

  if (!clientId) return null;

  return (
    <div className="mb-5">
      <div
        className={`relative flex justify-center ${
          disabled || verifying ? "pointer-events-none opacity-60" : ""
        }`}
      >
        <div ref={containerRef} className="w-full flex justify-center min-h-[44px]" />
        {verifying && (
          <div className="absolute inset-0 flex items-center justify-center rounded-lg bg-white/80 text-xs font-semibold text-slate-700 gap-2">
            <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-blue-600/30 border-t-blue-600" />
            Memverifikasi akun Google...
          </div>
        )}
      </div>

      <div className="mt-5 flex items-center gap-3 text-xs text-slate-400">
        <span className="h-px flex-1 bg-slate-200" />
        <span>{mode === "register" ? "atau daftar manual" : "atau masuk dengan email / username"}</span>
        <span className="h-px flex-1 bg-slate-200" />
      </div>
    </div>
  );
}

type GoogleCompleteRegistrationCardProps = {
  pending: GooglePendingRegistration;
  onCancel: () => void;
};

export function GoogleCompleteRegistrationCard({
  pending,
  onCancel,
}: GoogleCompleteRegistrationCardProps) {
  const navigate = useNavigate();
  const [noHp, setNoHp] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function handleComplete(e: React.FormEvent) {
    e.preventDefault();
    setError("");

    const cleaned = noHp.trim().replace(/[\s\-()]/g, "");
    if (!/^(\+62|62|0)[0-9]{8,13}$/.test(cleaned)) {
      setError("Format nomor WhatsApp tidak valid (contoh: 081234567890)");
      return;
    }

    setLoading(true);
    try {
      const res = await fetch("/api/auth/google/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          registrationToken: pending.registrationToken,
          no_hp: cleaned,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || `Gagal menyelesaikan pendaftaran (${res.status})`);
        return;
      }

      await refreshAuth();
      if (data.user?.role === "admin" || data.user?.role === "superadmin") {
        navigate("/admin");
      } else {
        navigate("/dashboard");
      }
    } catch {
      setError("Gagal terhubung ke server");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-blue-200 bg-blue-50/70 p-4 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-bold uppercase tracking-wider text-blue-700">
            Akun Google Terverifikasi
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
            <CheckCircle2 size={12} />
            Terverifikasi
          </span>
        </div>
        <div className="space-y-0.5">
          <p className="text-sm font-bold text-slate-900">{pending.profile.nama}</p>
          <p className="text-xs text-slate-600 font-mono">
            @{pending.profile.username} · {pending.profile.email}
          </p>
        </div>
      </div>

      <form onSubmit={handleComplete} className="space-y-4">
        {error && (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm leading-5 text-red-700"
          >
            {error}
          </div>
        )}

        <div>
          <label htmlFor="google_no_hp" className="mb-1.5 block text-sm font-semibold text-slate-700">
            Nomor WhatsApp Aktif
          </label>
          <div className="relative">
            <Phone
              aria-hidden="true"
              size={18}
              className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-slate-400"
            />
            <input
              id="google_no_hp"
              type="tel"
              value={noHp}
              onChange={(e) => setNoHp(e.target.value)}
              autoComplete="tel"
              autoFocus
              required
              className="h-[52px] w-full rounded-xl border border-slate-200 bg-slate-50/70 pl-11 pr-4 text-sm text-slate-900 outline-none transition placeholder:text-slate-400 hover:border-slate-300 focus:border-blue-500 focus:bg-white focus:ring-4 focus:ring-blue-500/10"
              placeholder="081234567890"
            />
          </div>
          <p className="mt-1.5 text-xs text-slate-500">
            Wajib diisi untuk aktivasi akun baru &amp; notifikasi layanan. Anda juga bisa mengatur password kapan saja di menu Profil.
          </p>
        </div>

        <button
          type="submit"
          disabled={loading}
          className="group flex h-[52px] w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-blue-600 to-blue-700 px-5 text-sm font-semibold text-white shadow-lg shadow-blue-600/25 transition hover:from-blue-500 hover:to-blue-600 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-blue-500/25 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {loading ? (
            <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-white/35 border-t-white" />
          ) : (
            <>
              Selesai &amp; Masuk Dashboard
              <ArrowRight size={17} className="transition-transform group-hover:translate-x-0.5" />
            </>
          )}
        </button>

        <button
          type="button"
          onClick={onCancel}
          disabled={loading}
          className="w-full py-2.5 text-xs font-semibold text-slate-500 hover:text-slate-800 transition-colors cursor-pointer"
        >
          Batal / Gunakan akun lain
        </button>
      </form>
    </div>
  );
}
