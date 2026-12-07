import { useState, useEffect } from "react";
import { useParams } from "react-router-dom";
import { Clock } from "lucide-react";
import { ServiceOrderPage } from "@/components/service-order/service-order-page";
import type { Service } from "@/types";

type DbService = {
  id: number;
  service_id: string;
  service_name: string;
  group_name: string;
  category: string | null;
  sell_price: number;
  reseller_price?: number | null;
  effective_price?: number;
  is_reseller_price?: boolean;
  time_info: string;
  info: string | null;
  min_qty: number;
  max_qty: string;
  custom_field_name: string;
  custom_field_regex: string;
  custom_field_maxlen: string;
  allow_bulk: number;
  is_active: boolean;
};

const CATEGORY_CONFIG: Record<string, {
  label: string;
  breadcrumb: string;
  requiresAgreement: boolean;
  bannerInfo?: string;
}> = {
  "cek-imei": {
    label: "Cek IMEI",
    breadcrumb: "CEK IMEI",
    requiresAgreement: false,
    bannerInfo: "Layanan pengecekan IMEI. Pastikan IMEI yang dimasukkan valid (15 digit).",
  },
  "unblock-imei": {
    label: "Layanan Server",
    breadcrumb: "LAYANAN SERVER",
    requiresAgreement: true,
    bannerInfo: "Penting: Dengan melanjutkan pemesanan, Anda dianggap telah membaca dan menyetujui Syarat & Ketentuan kami.",
  },
  "gsm-service": {
    label: "GSM Service",
    breadcrumb: "LAYANAN GSM",
    requiresAgreement: false,
    bannerInfo: "Layanan GSM. Mendukung IMEI (15 digit) maupun Serial Number Apple (8–18 karakter).",
  },
};

function dbServiceToService(dbSvc: DbService, categorySlug: string): Service {
  const config = CATEGORY_CONFIG[categorySlug];
  const isCeir = categorySlug === "cek-imei";
  const rx = (dbSvc.custom_field_regex ?? "").trim();
  const allowSerialNumber =
    categorySlug === "gsm-service" ||
    (rx.length > 0 && rx !== "^\\d{15}$" && rx !== "^[0-9]{15}$");

  return {
    id: dbSvc.service_id,
    category: isCeir ? "CEIR" : categorySlug === "unblock-imei" ? "UNLOCK_IMEI" : "GSM",
    name: dbSvc.service_name,
    description: dbSvc.service_name,
    icon: "Package",
    iconColor: "#3B82F6",
    isOnline: dbSvc.is_active,
    pricePerUnit: dbSvc.effective_price ?? dbSvc.sell_price,
    normalPrice: dbSvc.sell_price,
    isResellerPrice: Boolean(dbSvc.is_reseller_price),
    requiresAgreement: config?.requiresAgreement ?? false,
    processTime: dbSvc.time_info || undefined,
    bannerInfo: config?.bannerInfo,
    inputLabel: allowSerialNumber ? "Input IMEI / Serial Number Apple" : (dbSvc.custom_field_name || "Input IMEI Perangkat"),
    allowSerialNumber,
    submitLabel: config?.requiresAgreement
      ? `Submit Pesanan`
      : `Cek Sekarang`,
    subtitle: dbSvc.time_info || dbSvc.service_name,
  };
}

export default function ServiceCategoryPage() {
  const { categorySlug } = useParams<{ categorySlug: string }>();
  const [services, setServices] = useState<Service[]>([]);
  const [loadedSlug, setLoadedSlug] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);

  const config = categorySlug ? CATEGORY_CONFIG[categorySlug] : undefined;
  const loading = Boolean(categorySlug && config && loadedSlug !== categorySlug);

  useEffect(() => {
    if (!categorySlug || !config) {
      return;
    }

    let cancelled = false;
    async function fetchData() {
      try {
        const res = await fetch(`/api/services?category=${categorySlug}`);
        const data = await res.json();

        if (!cancelled) {
          if (res.ok && data.services?.length > 0) {
            const mapped = data.services.map((svc: DbService) =>
              dbServiceToService(svc, categorySlug!)
            );
            setServices(mapped);
            setNotFound(false);
          } else {
            setServices([]);
            setNotFound(true);
          }
        }
      } catch {
        if (!cancelled) {
          setServices([]);
          setNotFound(true);
        }
      } finally {
        if (!cancelled) {
          setLoadedSlug(categorySlug!);
        }
      }
    }

    fetchData();
    return () => { cancelled = true; };
  }, [categorySlug, config]);

  if (!categorySlug || !config) {
    return (
      <div className="flex flex-col items-center justify-center py-20">
        <p className="text-lg font-semibold text-foreground mb-2">Layanan Tidak Tersedia</p>
        <p className="text-sm text-muted-foreground">
          Kategori layanan tidak ditemukan.
        </p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="max-w-6xl mx-auto pb-20">
        <div className="mb-8">
          <p className="text-sm text-muted-foreground mb-2">
            {config.breadcrumb} · Order baru
          </p>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-foreground tracking-tight leading-tight">
            Pilih layanan, masukkan IMEI
          </h1>
          {config.bannerInfo && (
            <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
              <Clock size={14} className="shrink-0" />
              <span>{config.bannerInfo}</span>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8">
          <div className="lg:col-span-8 space-y-6">
            <section>
              <h2 className="text-sm font-semibold text-foreground mb-3">Pilih Layanan</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="h-[92px] rounded-xl bg-card border border-border p-4 space-y-2">
                    <div className="h-4 w-3/4 bg-muted rounded animate-skeleton" />
                    <div className="h-3 w-1/3 bg-muted rounded animate-skeleton" />
                    <div className="h-4 w-1/2 bg-muted rounded animate-skeleton" />
                  </div>
                ))}
              </div>
            </section>
            <section>
              <h2 className="text-sm font-semibold text-foreground mb-3">Daftar IMEI</h2>
              <div className="bg-card rounded-xl border border-border p-5 h-[220px] animate-skeleton" />
            </section>
          </div>
          <div className="lg:col-span-4">
            <div className="rounded-xl border border-border bg-card h-[340px] animate-skeleton" />
          </div>
        </div>
      </div>
    );
  }

  if (notFound || services.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-20">
        <p className="text-lg font-semibold text-foreground mb-2">Layanan Tidak Tersedia</p>
        <p className="text-sm text-muted-foreground">
          Belum ada layanan aktif untuk kategori ini. Hubungi admin untuk mengaktifkan.
        </p>
      </div>
    );
  }

  return (
    <ServiceOrderPage
      key={categorySlug}
      services={services}
      categorySlug={categorySlug}
      categoryLabel={config.breadcrumb}
    />
  );
}
