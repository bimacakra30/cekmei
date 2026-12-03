import { Navigate, Outlet, useLocation } from "react-router-dom";
import { AppShell } from "@/components/layout/app-shell";
import { useAuth } from "@/hooks/use-auth";

export function MainLayout() {
  const { user, loading } = useAuth();
  const { pathname } = useLocation();

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-background">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-muted border-t-brand-primary" />
      </div>
    );
  }

  if (user && (user.role === "admin" || user.role === "superadmin")) {
    if (user.role === "superadmin" && pathname.startsWith("/saldo/invoice/")) {
      return <Navigate to={`/admin${pathname}`} replace />;
    }
    return <Navigate to="/admin" replace />;
  }

  if (!user && pathname !== "/syarat-ketentuan") {
    return <Navigate to="/login" replace />;
  }

  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

