import { z } from "zod";
import { activeAdminModules } from "@/lib/admin-center/access";
import { ADMIN_TOOLS } from "@/lib/admin-center/tools";
import { CurrentUserUnavailable, getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { exportPicklists } from "@/lib/picklists/admin";
import { PICKLIST_CODE } from "@/lib/picklists/model";
import { limitApi } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D65 (Phase 11, PR 4c): the Picklist Center's CSV export. D28/22b sends
// report exports through the worker (a job, a file in storage, a link); this
// one is answered here, in the request, because it is configuration without
// personal data (codes, labels, order, validity: what the tenant's forms
// offer) and small (the tenant's picklists, a few thousand rows at most).
//
// A route handler gets no layout, so it asks for itself what the Admin
// Center's layout and the Picklist Center's page ask: the limiter (api
// bucket), a session of a tenant with AAL2, admin_center.access (view),
// admin.manage_picklists (view or edit) and the tool's module active. Any
// refusal is a 404, as the page's (D62): it does not say the tool exists.
// The file is read under the session's RLS and written to audit_logs
// (PICKLIST_EXPORTED: the picklists and the row count, never the values) in
// the same transaction.

export const dynamic = "force-dynamic";

const Query = z.object({ picklist: z.string().regex(PICKLIST_CODE).nullable() });
const NOT_FOUND = () => new Response(null, { status: 404, headers: { "Cache-Control": "private, no-store" } });
const TOOL = ADMIN_TOOLS.find((tool) => tool.id === "picklists");

export async function GET(request: Request): Promise<Response> {
  const limited = await limitApi();
  if (limited) return limited;

  // A download is a navigation from the Picklist Center's own page: another site cannot start one
  // (and write an audit entry) with the person's cookies. Browsers send Sec-Fetch-Site on every request.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return NOT_FOUND();

  const parsed = Query.safeParse({ picklist: new URL(request.url).searchParams.get("picklist") });
  if (!parsed.success) return NOT_FOUND();

  const claims = await getClaims();
  if (!claims?.tenantId || claims.aal !== "aal2") return NOT_FOUND();
  let me;
  try {
    me = await getCurrentUser();
  } catch (error) {
    // D45: the caller's employee row could not be read (already logged with the request id).
    if (error instanceof CurrentUserUnavailable) return new Response(null, { status: 500 });
    throw error;
  }
  if (!me || !TOOL) return NOT_FOUND();

  try {
    const [access, view, edit, modules] = await Promise.all([
      can(me.id, "admin_center.access", "view"),
      can(me.id, "admin.manage_picklists", "view"),
      can(me.id, "admin.manage_picklists", "edit"),
      activeAdminModules(claims.tenantId),
    ]);
    if (!access.allowed || !(view.allowed || edit.allowed) || !modules.has(TOOL.module)) return NOT_FOUND();

    const exported = await exportPicklists({ userId: claims.userId, tenantId: claims.tenantId }, parsed.data.picklist);
    if (!exported) return NOT_FOUND();
    const name = parsed.data.picklist ? `picklist-${parsed.data.picklist}.csv` : "picklists.csv";
    return new Response(exported.csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${name}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    await safeError("picklists.csv_export", error);
    return new Response(null, { status: 500, headers: { "Cache-Control": "private, no-store" } });
  }
}
