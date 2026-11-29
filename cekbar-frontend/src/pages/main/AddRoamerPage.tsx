import { Suspense } from "react";
import { RoamerHistoryPage } from "@/components/history/roamer-history-page";

export default function RiwayatAddRoamerPage() {
  return (
    <Suspense fallback={<div className="flex items-center justify-center py-16 text-sm text-muted-foreground">Memuat...</div>}>
      <RoamerHistoryPage
        category="UNLOCK_IMEI"
        title="Riwayat Layanan Server"
        subtitle="Semua pesanan Layanan Server 1/3 Bulan"
        emptyMessage="Anda belum memiliki riwayat pesanan Layanan Server."
      />
    </Suspense>
  );
}
