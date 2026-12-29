import { requireAuth } from "@/lib/supabase/claims";
import { getModuleFlags } from "@/lib/tenant/get-module-flags";
import { isModuleRouteBlocked } from "@/lib/tenant/module-guards";
import { can } from "@/lib/authz/can";
import { redirect } from "next/navigation";
import AccessDenied from "@/components/access-denied";
import { NewWindowIcon } from "@/components/ui/icons";
import Link from "next/link";
import { getCurrentUser } from "@/lib/auth/current-user";

export default async function LmsPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/dashboard");

  const flags = await getModuleFlags(claims.tenantId);
  if (isModuleRouteBlocked("/lms", flags)) redirect("/dashboard");

  const bizUser = await getCurrentUser();

  if (!bizUser) redirect("/login");

  const { allowed } = await can(bizUser.id, "lms.access", "view");
  if (!allowed) return <AccessDenied />;

  return (
    <div className="space-y-section">
      <div data-glass-strip>
        <h1 className="text-2xl font-bold text-fg">
          Formación (LMS)
        </h1>
        <p className="mt-1 text-fg-muted">
          Plataforma de aprendizaje integrada con Moodle
        </p>
      </div>

      <div className="rounded-lg border border-line bg-surface-muted p-card">
        <h2 className="text-lg font-semibold text-fg">
          Acceder a la plataforma
        </h2>
        <p className="mt-2 text-sm text-fg-muted">
          Se abrirá Moodle en una nueva ventana con tu sesión activa.
          Tus cursos y avances están asociados a tu organización.
        </p>
        {/* Not prefetched: the route creates the person's Moodle account and asks for a login. */}
        <Link
          href="/lms/launch"
          prefetch={false}
          className="mt-4 inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-on-accent transition hover:bg-accent-hover"
        >
          <NewWindowIcon className="h-5 w-5" />
          Abrir Moodle
        </Link>
      </div>
    </div>
  );
}
