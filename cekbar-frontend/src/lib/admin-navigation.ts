export type AdminNavItem = {
  label: string;
  href: string;
  icon: string;
  superadminOnly?: boolean;
};

export type AdminNavGroup = {
  title: string;
  items: AdminNavItem[];
};

export const adminNavigation: AdminNavGroup[] = [
  {
    title: "",
    items: [
      { label: "Dashboard", href: "/admin", icon: "LayoutDashboard" },
    ],
  },
  {
    title: "MANAJEMEN",
    items: [
      { label: "Layanan", href: "/admin/layanan", icon: "Package" },
      { label: "Pesanan", href: "/admin/pesanan", icon: "ShoppingCart" },
      { label: "Pesanan Manual", href: "/admin/pesanan-manual", icon: "ClipboardList" },
      { label: "Transaksi", href: "/admin/transaksi", icon: "Receipt" },
      { label: "Saldo & Top Up", href: "/admin/saldo", icon: "Wallet" },
    ],
  },
  {
    title: "SISTEM",
    items: [
      { label: "Pengguna", href: "/admin/users", icon: "Users" },
      { label: "Pengaturan", href: "/admin/pengaturan", icon: "Settings" },
    ],
  },
];

/**
 * Cari judul halaman admin berdasarkan pathname
 */
export function getAdminPageInfo(pathname: string): { title: string; subtitle: string } {
  const pages: Record<string, { title: string; subtitle: string }> = {
    "/admin": { title: "Admin Dashboard", subtitle: "Ringkasan bisnis & aktivitas sistem" },
    "/admin/layanan": { title: "Kelola Layanan", subtitle: "Sinkronisasi & manajemen layanan dari DHRU API" },
    "/admin/pesanan": { title: "Kelola Pesanan", subtitle: "Semua pesanan dari seluruh pengguna" },
    "/admin/pesanan-manual": { title: "Pesanan Manual", subtitle: "Order yang perlu diproses manual (Layanan Server / Unblock IMEI)" },
    "/admin/transaksi": { title: "Riwayat Transaksi", subtitle: "Log keuangan & omzet pesanan" },
    "/admin/saldo": { title: "Saldo & Top Up", subtitle: "Monitoring top up QRIS, top up manual admin, dan mutasi saldo" },
    "/admin/users": { title: "Kelola Pengguna", subtitle: "Manajemen akun, role, dan saldo pengguna" },
    "/admin/pengaturan": { title: "Pengaturan", subtitle: "Konfigurasi keamanan sistem" },
    "/admin/profil": { title: "Profil Saya", subtitle: "Kelola informasi akun dan password" },
  };

  if (pathname.startsWith("/admin/saldo/invoice/")) {
    return { title: "Invoice Top Up", subtitle: "Detail bukti pembayaran saldo pengguna" };
  }

  return pages[pathname] || { title: "Admin", subtitle: "" };
}
