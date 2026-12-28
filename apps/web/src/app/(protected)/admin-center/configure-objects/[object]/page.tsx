import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import MdfConfigEditor, { type ConfigEditorField } from "@/components/mdf-config-editor";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { messages } from "@/lib/i18n/es-MX";
import { configurableFields, configurableObject, isConfigurableCode } from "@/lib/mdf/config";
import { loadConfigEditor, type ConfigEditorRead } from "@/lib/mdf/config-read";
import { mdfFieldLabel, mdfObjectName } from "@/lib/mdf/labels";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";

// D66 (Phase 11, PR 5e): one object's field configuration: its published
// version and its draft. The object comes from the URL and is checked against
// the registry (a 404 otherwise); the page is its own guard (D41), as the
// list: admin.manage_object_config at view or edit.
export const metadata: Metadata = { title: `${messages.adminCenter.tools["configure-objects"].name} · ${messages.app.name}` };

export default async function ConfigureObjectPage({ params }: { params: Promise<{ object: string }> }) {
  const { object } = await params;
  if (!isConfigurableCode(object)) notFound();
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");
  const [view, edit] = await Promise.all([
    can(bizUser.id, "admin.manage_object_config", "view"),
    can(bizUser.id, "admin.manage_object_config", "edit"),
  ]);
  if (!view.allowed && !edit.allowed) notFound();
  const limited = await limitRead();
  const read: ConfigEditorRead = limited ? { published: null, draft: null, error: limited } : await loadConfigEditor(object);

  const name = mdfObjectName(object).one;
  const fields: ConfigEditorField[] = configurableFields(object).map((f) => ({
    code: f.code,
    platformLabel: mdfFieldLabel(object, f.code),
    baseRequired: f.baseRequired,
    baseVisible: f.baseVisible,
  }));
  const p = messages.mdfConfig;

  return (
    <div className="space-y-section">
      <div data-glass-strip>
        <nav aria-label={messages.mdf.page.breadcrumb} className="flex flex-wrap items-center gap-2">
          <Link href="/admin-center" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {messages.adminCenter.heading}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <Link href="/admin-center/configure-objects" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {p.editor.breadcrumb}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <span aria-current="page" className="text-sm text-fg-muted">{name}</span>
        </nav>
        <h1 className="mt-2 text-2xl font-bold text-fg">{p.editor.heading(name)}</h1>
      </div>
      <MdfConfigEditor
        object={object}
        objectName={name}
        fields={fields}
        initial={read}
        canEdit={edit.allowed}
        element={configurableObject(object).kind === "element"}
      />
    </div>
  );
}
