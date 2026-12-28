"use server";

import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getClaims } from "@/lib/supabase/claims";
import { writeAuditLog } from "@/lib/audit/log";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { limitWrite } from "@/lib/rate-limit";
import { currentUserOrError } from "@/lib/auth/current-user";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { messages } from "@/lib/i18n/es-MX";
import { requestContext } from "@/lib/log/request-context";
import { arcoExportFile } from "@/lib/arco/export";
import { ARCO_COLUMNS, arcoRow, type ArcoRow } from "@/lib/arco/rows";

// D46: guid, not uuid. The seed's ids (e0000000-…, 5c000000-…, aa100000-…) are
// not RFC 4122, and z.uuid() refused them, so nothing could be saved on demo data.
const idSchema = z.guid();

type ActionResult<T = unknown> =
  | { success: true; data: T }
  | { success: false; error: string };

/**
 * D59 (PR 7): no action here revalidates a path. A revalidation makes Next
 * render the panel's page again in the action's response, and its router now
 * and then left a segment without data and waited forever: the panel's
 * transition never ended and every button stayed disabled. Each action reads
 * its request back and answers with its row, and the panel shows that.
 */
type Saved = { row: ArcoRow | null; viewError: string | null };

/** The request as the panel shows it, read back after the write; a failed read never makes the saved write an error. */
async function savedRow(ctx: { supabase: Awaited<ReturnType<typeof createClient>>; tenantId: string }, id: string): Promise<Saved> {
  const stale = messages.arco.viewStale;
  try {
    const { data, error } = await ctx.supabase.from("arco_requests").select(ARCO_COLUMNS).eq("id", id).maybeSingle();
    if (error) return { row: null, viewError: await safeError("arco.saved_row", error, stale) };
    if (!data) return { row: null, viewError: await safeError("arco.saved_row_missing", new Error("not readable after the write"), stale) };
    const { timeZone } = await getTenantTimeZone(ctx.tenantId);
    return { row: arcoRow(data, timeZone), viewError: null };
  } catch (error) {
    return { row: null, viewError: await safeError("arco.saved_row", error, stale) };
  }
}

/** The person's file (D10), or the message to return: a failed read, or one without all its sections, gives no file. */
async function exportFile(ctx: { supabase: Awaited<ReturnType<typeof createClient>>; tenantId: string }, subjectId: string, scope: string) {
  const { data, error } = await ctx.supabase.rpc("export_user_data", { p_user_id: subjectId });
  if (error) return safeError(scope, error);
  try {
    const { timeZone } = await getTenantTimeZone(ctx.tenantId);
    return arcoExportFile(data, timeZone);
  } catch (cause) {
    return safeError(scope, cause);
  }
}

/** The actor of the action, or the message to return (D45: a failed read is not "No autenticado"). */
async function getActorContext() {
  const claims = await getClaims();
  if (!claims?.tenantId) return "No autenticado";
  // D62: the page is under /admin-center, where the middleware asks for
  // AAL2; an action can be posted from any path, so it asks for it itself (D28).
  if (claims.aal !== "aal2") return messages.arco.needsMfa;

  const { user, error } = await currentUserOrError();
  if (error) return error;
  if (!user) return "No autenticado";

  return { supabase: await createClient(), actorId: user.id, tenantId: claims.tenantId };
}

// ─── Create ARCO Request ──────────────────────────────────────

const createArcoSchema = z.object({
  subjectId: idSchema,
  requestType: z.enum(["acceso", "rectificacion", "cancelacion", "oposicion"]),
  description: z.string().min(1, "Descripción requerida"),
});

export async function createArcoRequest(
  input: z.input<typeof createArcoSchema>
): Promise<ActionResult<{ id: string } & Saved>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };

  const parsed = createArcoSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }

  const ctx = await getActorContext();
  if (typeof ctx === "string") return { success: false, error: ctx };

  const { allowed } = await can(ctx.actorId, "arco.manage", "view");
  if (!allowed) return { success: false, error: "Sin permiso para gestionar ARCO" };

  const { data: dueDate, error: dueDateError } = await ctx.supabase.rpc("compute_arco_due_date");
  if (dueDateError) return { success: false, error: await safeError("arco.due_date", dueDateError) };

  const { data, error } = await ctx.supabase
    .from("arco_requests")
    .insert({
      tenant_id: ctx.tenantId,
      requester_id: ctx.actorId,
      subject_id: parsed.data.subjectId,
      request_type: parsed.data.requestType,
      description: parsed.data.description,
      due_date: dueDate,
    })
    .select("id")
    .single();

  if (error) {
    return { success: false, error: await safeError("arco.create", error) };
  }

  await writeAuditLog({
    tenantId: ctx.tenantId,
    actorId: ctx.actorId,
    action: "arco.request_created",
    entity: "arco_requests",
    entityId: data.id,
    diff: parsed.data,
  });

  return { success: true, data: { id: data.id, ...(await savedRow(ctx, data.id)) } };
}

// ─── Process ARCO Request ─────────────────────────────────────

const processArcoSchema = z.object({
  requestId: idSchema,
  action: z.enum(["approve", "reject"]),
  resolutionNotes: z.string().optional(),
});

export async function processArcoRequest(
  input: z.input<typeof processArcoSchema>
): Promise<ActionResult<{ id: string; exportHash?: string } & Saved>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };

  const parsed = processArcoSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }

  const ctx = await getActorContext();
  if (typeof ctx === "string") return { success: false, error: ctx };

  const { allowed } = await can(ctx.actorId, "arco.manage", "view");
  if (!allowed) return { success: false, error: "Sin permiso para gestionar ARCO" };

  // maybeSingle: an id that is not (or no longer) visible is "not found"; a failed read is not.
  const { data: request, error: requestError } = await ctx.supabase
    .from("arco_requests")
    .select("*")
    .eq("id", parsed.data.requestId)
    .maybeSingle();

  if (requestError) return { success: false, error: await safeError("arco.process_read", requestError) };
  if (!request) return { success: false, error: "Solicitud no encontrada" };
  if (request.status === "completed" || request.status === "rejected") {
    return { success: false, error: "Solicitud ya procesada" };
  }

  if (parsed.data.action === "reject") {
    const { error } = await ctx.supabase
      .from("arco_requests")
      .update({
        status: "rejected",
        resolution_notes: parsed.data.resolutionNotes ?? "Rechazada",
        completed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("id", request.id);

    if (error) return { success: false, error: await safeError("arco.processArcoRequest", error) };

    await writeAuditLog({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      action: "arco.request_rejected",
      entity: "arco_requests",
      entityId: request.id,
      diff: { resolutionNotes: parsed.data.resolutionNotes },
    });

    return { success: true, data: { id: request.id, ...(await savedRow(ctx, request.id)) } };
  }

  // ── Approve: handle by type ──
  let exportHash: string | undefined;

  if (request.request_type === "acceso") {
    const file = await exportFile(ctx, request.subject_id, "arco.processArcoRequest");
    if (typeof file === "string") return { success: false, error: file };
    exportHash = file.hash;

    await writeAuditLog({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      action: "arco.data_exported",
      entity: "users",
      entityId: request.subject_id,
      diff: { exportHash, requestId: request.id },
    });
  }

  if (request.request_type === "cancelacion") {
    const { error: anonErr } = await ctx.supabase.rpc("anonymize_user", {
      p_user_id: request.subject_id,
      p_arco_request_id: request.id,
    });

    if (anonErr) return { success: false, error: await safeError("arco.processArcoRequest", anonErr) };

    await writeAuditLog({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      action: "arco.user_anonymized",
      entity: "users",
      entityId: request.subject_id,
      diff: { requestId: request.id },
    });
  }

  const { error: updateErr } = await ctx.supabase
    .from("arco_requests")
    .update({
      status: "completed",
      resolution_notes: parsed.data.resolutionNotes ?? "Completada",
      export_hash: exportHash ?? null,
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", request.id);

  if (updateErr) return { success: false, error: await safeError("arco.processArcoRequest", updateErr) };

  await writeAuditLog({
    tenantId: ctx.tenantId,
    actorId: ctx.actorId,
    action: "arco.request_completed",
    entity: "arco_requests",
    entityId: request.id,
    diff: { requestType: request.request_type, exportHash },
  });

  return { success: true, data: { id: request.id, exportHash, ...(await savedRow(ctx, request.id)) } };
}

// ─── Export user data (download JSON) ─────────────────────────

export async function exportUserData(
  requestId: string
): Promise<ActionResult<{ json: string; hash: string }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };

  const valid = idSchema.safeParse(requestId);
  if (!valid.success) return { success: false, error: "ID inválido" };

  const ctx = await getActorContext();
  if (typeof ctx === "string") return { success: false, error: ctx };

  const { allowed } = await can(ctx.actorId, "arco.manage", "view");
  if (!allowed) return { success: false, error: "Sin permiso para gestionar ARCO" };

  // D10: only from an open «acceso» request, and only about its own person; export_user_data() asks for one too.
  const { data: request, error: requestError } = await ctx.supabase
    .from("arco_requests")
    .select("id, subject_id, request_type, status")
    .eq("id", valid.data)
    .maybeSingle();

  if (requestError) return { success: false, error: await safeError("arco.export_read", requestError) };
  if (!request) return { success: false, error: "Solicitud no encontrada" };
  if (request.request_type !== "acceso" || (request.status !== "pending" && request.status !== "in_progress")) {
    return { success: false, error: messages.arco.exportNeedsRequest };
  }

  const file = await exportFile(ctx, request.subject_id, "arco.exportUserData");
  if (typeof file === "string") return { success: false, error: file };

  // Who, about whom, from which request and which file; never what the file says. Without its entry there is no download.
  const logged = await writeAuditLog({
    tenantId: ctx.tenantId,
    actorId: ctx.actorId,
    action: "arco.data_exported",
    entity: "users",
    entityId: request.subject_id,
    diff: { exportHash: file.hash, requestId: request.id, httpRequestId: (await requestContext()).requestId },
  });
  if (!logged) return { success: false, error: await safeError("arco.export_not_logged", new Error("the download was not recorded")) };

  return { success: true, data: file };
}
