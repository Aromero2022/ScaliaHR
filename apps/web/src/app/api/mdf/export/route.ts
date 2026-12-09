import { z } from "zod";
import { activeAdminModules } from "@/lib/admin-center/access";
import { ADMIN_TOOLS } from "@/lib/admin-center/tools";
import { CurrentUserUnavailable, getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { exportRecords } from "@/lib/mdf/admin";
import { MDF_OBJECT_CODES, mdfObject } from "@/lib/mdf/registry";
import { limitApi } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D66 (Phase 11, PR 5b): the CSV export of one foundation object, on D65's
// engine (PR 4c). Answered here, in the request, as the Picklist Center's:
// configuration without personal data (codes, names, validity, references by
// code), expected to be small (a tenant's departments, a few thousand rows).
// If a tenant's records reach tens of thousands, the export moves to the
// worker (D28/22b) or streams.
//
// A route handler gets no layout, so it asks for itself what the Admin
// Center's layout and «Gestionar datos»'s page ask: the limiter (the api
// bucket, the one limitRead spends), a session of a tenant with AAL2,
// admin_center.access (view), the object's key (the registry's; PR 5c: at
// view or edit, as the page that lists the records) and the tool's module
// active. Every authorization refusal is a 404, as the page's
// (D62). The limiter answers 429, and an unexpected error 500 (logged with
// the request id). The file is read under the session's RLS and written to
// audit_logs (MDF_EXPORTED: the object and the row count, never the values)
// in the same transaction.

export const dynamic = "force-dynamic";

const Query = z.object({ object: z.enum(MDF_OBJECT_CODES) }).strict();
const NOT_FOUND = () => new Response(null, { status: 404, headers: { "Cache-Control": "private, no-store" } });
const SERVER_ERROR = () => new Response(null, { status: 500, headers: { "Cache-Control": "private, no-store" } });
const TOOL = ADMIN_TOOLS.find((tool) => tool.id === "manage-data");

export async function GET(request: Request): Promise<Response> {
  const limited = await limitApi();
  if (limited) return limited;

  // A download is a navigation from «Gestionar datos»'s own page: another site cannot start one (and write an audit
  // entry) with the person's cookies. When Sec-Fetch-Site is there it must be same-origin or none; a request without
  // it (an older browser) is not refused.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return NOT_FOUND();

  const parsed = Query.safeParse({ object: new URL(request.url).searchParams.get("object") });
  if (!parsed.success) return NOT_FOUND();
  const object = parsed.data.object;

  try {
    const claims = await getClaims();
    if (!claims?.tenantId || claims.aal !== "aal2") return NOT_FOUND();
    let me;
    try {
      me = await getCurrentUser();
    } catch (error) {
      // D45: the caller's employee row could not be read (already logged with the request id).
      if (error instanceof CurrentUserUnavailable) return SERVER_ERROR();
      throw error;
    }
    if (!me || !TOOL) return NOT_FOUND();

    const o = mdfObject(object);
    const [access, view, edit, modules] = await Promise.all([
      can(me.id, "admin_center.access", "view"),
      can(me.id, o.rbpKey, "view"),
      can(me.id, o.rbpKey, o.rbpAction),
      activeAdminModules(claims.tenantId),
    ]);
    if (!access.allowed || !(view.allowed || edit.allowed) || !modules.has(TOOL.module)) return NOT_FOUND();

    const exported = await exportRecords({ userId: claims.userId, tenantId: claims.tenantId }, object);
    return new Response(exported.csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${o.table}.csv"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    await safeError("mdf.csv_export", error);
    return SERVER_ERROR();
  }
}
