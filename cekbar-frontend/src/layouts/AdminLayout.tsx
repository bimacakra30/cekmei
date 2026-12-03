import { Navigate, Outlet } from "react-router-dom";
import { AdminShell } from "@/components/admin/admin-shell";
import { useAuth } from "@/hooks/use-auth";

export function AdminLayout() {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-background">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-muted border-t-brand-primary" />
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  if (user.role !== "admin" && user.role !== "superadmin") {
    return <Navigate to="/dashboard" replace />;
  }

  return (
    <AdminShell>
      <Outlet />
    </AdminShell>
  );
}

