import { requireAal2 } from "@/lib/supabase/claims";
import { redirect, notFound } from "next/navigation";
import { can } from "@/lib/authz/can";
import { CurrentUserUnavailable, getCurrentUser } from "@/lib/auth/current-user";
import { opensWithoutAdminCenter } from "@/lib/admin-center/access";

export default async function AdminCenterLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const claims = await requireAal2("/admin-center");
  if (!claims.tenantId) redirect("/login");

  // D45: a failed read throws CurrentUserUnavailable; the protected layout
  // already shows it with its request id, so this segment renders nothing.
  const bizUser = await getCurrentUser().catch((error: unknown) => {
    if (error instanceof CurrentUserUnavailable) return undefined;
    throw error;
  });
  if (bizUser === undefined) return null;
  if (!bizUser) redirect("/login");

  // D18 (PR 7c): a tool that opens without admin_center.access («Tema») lets its holder in; its page and every
  // other page still ask their own permission (D41).
  const { allowed } = await can(bizUser.id, "admin_center.access", "view");
  if (!allowed && !(await opensWithoutAdminCenter(bizUser.id))) notFound();

  return <>{children}</>;
}
