"use server";

import { z } from "zod";
import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import {
  createRecord,
  endRecordValidity,
  importRecords,
  setRecordStatus,
  updateRecord,
  type MdfImportResult,
  type MdfResult,
  type MdfScope,
} from "@/lib/mdf/admin";
import { loadMdfRecord, type MdfRecordView } from "@/lib/mdf/admin-view";
import { parseMdfCsv } from "@/lib/mdf/csv-import";
import { MDF_OBJECT_CODES, mdfObject, type MdfObjectCode } from "@/lib/mdf/registry";
import { CreateRecord, EndRecordValidity, SetRecordStatus, UpdateRecord, mdfInputError } from "@/lib/mdf/schema";
import { PICKLIST_CSV_MAX_BYTES } from "@/lib/picklists/csv";
import { limitImport, limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

// D66 (Phase 11, PR 5b): «Gestionar datos». In D64's order: a write token
// (D28), zod built from the registry (D31; .strict(), so an object or field
// the registry does not list is refused before any table is named), a
// session of the tenant with AAL2, can() for the object's key (the
// registry's, at edit: ec.manage_org_structure, ec.manage_event_reasons or,
// since PR 5d, ec.manage_job_structure), then lib/mdf/admin.ts takes the
// per-tenant lock and writes the record and its audit entry in one
// transaction (RLS asks the same key, AAL2 and the module again); an
// unexpected failure carries the request id (D27), a refusal its own text.
//
// No action revalidates a path (rule of PR 103, D59): a write returns the
// record as saved (`record`, null when it could not be read again), read by
// the id the database returned.

const t = messages.mdf.errors;

export type MdfActionResult = MdfResult<{ changed: boolean; record: MdfRecordView | null }>;

/** The session's scope when it may edit the object's records, or the text that says why not. */
async function authorize(object: MdfObjectCode): Promise<{ ok: MdfScope; error?: never } | { ok?: never; error: string }> {
  const claims = await getClaims();
  if (!claims?.tenantId) return { error: t.noSession };
  if (claims.aal !== "aal2") return { error: t.needsMfa };
  const { user, error } = await currentUserOrError();
  if (error) return { error };
  if (!user) return { error: t.noSession };
  const o = mdfObject(object);
  const { allowed } = await can(user.id, o.rbpKey, o.rbpAction);
  if (!allowed) return { error: t.noPermission };
  // AAL2 was read from the claims above: the scope carries it to RLS (requesting_aal2()).
  return { ok: { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" } };
}

/** authorize(), with an unexpected failure logged and answered as a failed save. */
async function authorizeSafely(object: MdfObjectCode): Promise<{ ok: MdfScope; error?: never } | { ok?: never; error: string }> {
  try {
    return await authorize(object);
  } catch (error) {
    return { error: await safeError("mdf.authorize", error, t.saveError) };
  }
}

/** The record the write touched, as saved, or null when it cannot be read (the write is committed by then; the miss is logged). */
async function saved(object: MdfObjectCode, id: string): Promise<MdfRecordView | null> {
  try {
    const read = await loadMdfRecord(object, id);
    if (read.error) return null; // loadMdfRecord logged it with the request id
    if (!read.record) {
      await safeError("mdf.saved_view", new Error(`${object} ${id} not readable after its write`), t.viewStale);
      return null;
    }
    return read.record;
  } catch (error) {
    await safeError("mdf.saved_view", error, t.viewStale);
    return null;
  }
}

export async function createMdfRecordAction(input: unknown): Promise<MdfActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = CreateRecord.safeParse(input);
  if (!parsed.success) return { success: false, ...mdfInputError(parsed.error) };
  const auth = await authorizeSafely(parsed.data.object);
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await createRecord(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { changed: true, record: await saved(parsed.data.object, written.data.id) } };
}

export async function updateMdfRecordAction(input: unknown): Promise<MdfActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = UpdateRecord.safeParse(input);
  if (!parsed.success) return { success: false, ...mdfInputError(parsed.error) };
  const auth = await authorizeSafely(parsed.data.object);
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await updateRecord(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { changed: written.data.changed, record: await saved(parsed.data.object, written.data.id) } };
}

export async function endMdfRecordValidityAction(input: unknown): Promise<MdfActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = EndRecordValidity.safeParse(input);
  if (!parsed.success) return { success: false, ...mdfInputError(parsed.error) };
  const auth = await authorizeSafely(parsed.data.object);
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await endRecordValidity(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { changed: written.data.changed, record: await saved(parsed.data.object, written.data.id) } };
}

export async function setMdfRecordStatusAction(input: unknown): Promise<MdfActionResult> {
  // limitWrite, zod and authorize, in that order (D28, D31).
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = SetRecordStatus.safeParse(input);
  if (!parsed.success) return { success: false, ...mdfInputError(parsed.error) };
  const auth = await authorizeSafely(parsed.data.object);
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const written = await setRecordStatus(auth.ok, parsed.data);
  if (!written.success) return written;
  return { success: true, data: { changed: written.data.changed, record: await saved(parsed.data.object, written.data.id) } };
}

// ─── CSV import ────────────────────────────────────────────────────────────

const csv = messages.picklistsPage.csv;

// The FormData's two fields: the object, checked against the registry, and a file, bounded before a byte of it is read
// (1 MB = 1,048,576 bytes; next.config.ts lets a Server Action's body reach 2 MB, so this message, not Next's, answers).
const ImportForm = z
  .object({
    object: z.enum(MDF_OBJECT_CODES),
    file: z
      .instanceof(File, { message: csv.noFile })
      .refine((f) => f.size > 0, { message: csv.empty })
      .refine((f) => f.size <= PICKLIST_CSV_MAX_BYTES, { message: csv.tooLarge }),
  })
  .strict();

/**
 * D66 (PR 5b, decision 16): imports a CSV of one object's records. In the
 * actions' order: a token of the import bucket (D28), zod over the form (the
 * object against the registry, the file's size before it is read), the
 * session with AAL2 and the object's key, then the file is parsed and checked
 * whole, and written all or nothing (lib/mdf/admin.ts). A refused file
 * returns its report, row by row. The action does not revalidate the page:
 * the client loads it again in full (D59).
 */
export async function importMdfCsvAction(form: FormData): Promise<MdfImportResult> {
  const limited = await limitImport();
  if (limited) return { success: false, error: limited };
  const parsed = ImportForm.safeParse(
    form instanceof FormData ? { object: form.get("object"), file: form.get("file") } : { object: null, file: null },
  );
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { success: false, error: issue?.path[0] === "file" ? issue.message : t.invalidInput };
  }
  const { object, file } = parsed.data;
  const auth = await authorizeSafely(object);
  if (auth.error !== undefined) return { success: false, error: auth.error };
  try {
    const read = parseMdfCsv(object, new Uint8Array(await file.arrayBuffer()));
    if (!read.ok) return { success: false, error: messages.mdf.csv.rejected(read.issues.length), issues: read.issues };
    return await importRecords(auth.ok, object, { sha256: read.sha256, rows: read.rows });
  } catch (error) {
    return { success: false, error: await safeError("mdf.csv_import", error, messages.mdf.csv.saveFailed) };
  }
}
