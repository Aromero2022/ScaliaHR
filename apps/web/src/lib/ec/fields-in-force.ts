// D73 (PR 127): the record in force on a date, as the actor may see it. ec_fields_in_force() reads it in the
// database with the session's claims (only prisma_app executes it, so it runs here in asSession's
// transaction): the values of the fields the actor sees over the person, which of them they may edit, and
// nothing of a field they may not see. NULL when they may not write the person's records in the table.
import "server-only";
import { z } from "zod";
import { asSession } from "@/lib/workflows/engine";
import { getClaims } from "@/lib/supabase/claims";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { ecFields, type EcColumn, type EcTable } from "./effective-record";

const text = z.string().nullable();
// to_jsonb() writes numeric as a JSON number.
const amount = z.number().nullable();

/** Each table's fields as ec_fields_in_force() writes them: a field the actor does not see is absent. */
const VALUES = {
  ec_job_information: z
    .object({
      job_title: text,
      position_id: text,
      department_id: text,
      job_classification_id: text,
      manager_id: text,
      location_id: text,
    })
    .partial()
    .strict(),
  ec_compensation: z.object({ base_salary: amount, currency: text, frequency: text, bonus_target: amount, pay_group: text }).partial().strict(),
  ec_personal_information: z
    .object({
      first_name: text,
      middle_name: text,
      last_name: text,
      date_of_birth: text,
      gender: text,
      marital_status: text,
      nationality: text,
      national_id: text,
      tax_id: text,
      phone: text,
      personal_email: text,
      address_line1: text,
      address_line2: text,
      city: text,
      state: text,
      postal_code: text,
      country: text,
      emergency_contact_name: text,
      emergency_contact_phone: text,
    })
    .partial()
    .strict(),
} as const satisfies Record<EcTable, z.ZodType>;

export type EcValues<T extends EcTable> = z.infer<(typeof VALUES)[T]>;

export interface FieldsInForce<T extends EcTable> {
  /** The record in force's start date; null when nothing is in force on the date. */
  startDate: string | null;
  /** The values in force of the fields the actor sees (null: empty); a hidden field is absent. */
  values: EcValues<T>;
  visible: ReadonlySet<EcColumn<T>>;
  editable: ReadonlySet<EcColumn<T>>;
}

export type FieldsInForceRead<T extends EcTable> =
  /** fields null: the actor may not write the person's records in this table. */
  | { ok: true; fields: FieldsInForce<T> | null }
  /** Our own text for the person, with the request id (D45). */
  | { ok: false; failed: string };

/** The answer's frame; its values are parsed by their table's schema. */
const answerSchema = z
  .object({
    start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
    values: z.record(z.string(), z.unknown()),
    visible: z.array(z.string()),
    editable: z.array(z.string()),
  })
  .strict()
  .nullable();

function columnsOf<T extends EcTable>(table: T) {
  return z.array(z.enum(ecFields(table).map((f) => f.column) as [EcColumn<T>, ...EcColumn<T>[]]));
}

/**
 * The last record, whatever its start date (PR A of PR 127): a new record starts after it (later_record), so
 * it is the one the new record follows and carries from. PR B, with records in the middle of the history,
 * reads the record in force on the dialog's date instead.
 */
export const LAST_RECORD = "infinity";

/**
 * Reads the record in force on `on` (YYYY-MM-DD, or LAST_RECORD) for the session's user. `event` names the log entry of a
 * failure. A field the database names that the app does not know fails the read: nothing is shown or
 * sent from a shape it does not understand.
 */
export async function readFieldsInForce<T extends EcTable>(table: T, userId: string, on: string, event: string): Promise<FieldsInForceRead<T>> {
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) return { ok: false, failed: messages.workflowErrors.noSession };
    const rows = await asSession({ userId: claims.userId, tenantId: claims.tenantId }, (tx) =>
      tx.$queryRaw<{ r: unknown }[]>`SELECT public.ec_fields_in_force(${table}, ${userId}::uuid, ${on}::date) AS r`,
    );
    // The function answers one row, null included: no row is a failure, never «may not write».
    if (rows.length !== 1) return { ok: false, failed: await safeError(`${event}.in_force_shape`, `rows: ${rows.length}`) };
    const answer = answerSchema.safeParse(rows[0].r);
    if (!answer.success) return { ok: false, failed: await safeError(`${event}.in_force_shape`, answer.error) };
    if (!answer.data) return { ok: true, fields: null };
    const values = VALUES[table].safeParse(answer.data.values);
    const visible = columnsOf(table).safeParse(answer.data.visible);
    const editable = columnsOf(table).safeParse(answer.data.editable);
    if (!values.success) return { ok: false, failed: await safeError(`${event}.in_force_shape`, values.error) };
    if (!visible.success) return { ok: false, failed: await safeError(`${event}.in_force_shape`, visible.error) };
    if (!editable.success) return { ok: false, failed: await safeError(`${event}.in_force_shape`, editable.error) };
    // A value of a field the actor does not see fails the read too: a hidden field never reaches the form.
    const seen = new Set<string>(visible.data);
    const unseen = Object.keys(values.data).filter((column) => !seen.has(column));
    if (unseen.length > 0) return { ok: false, failed: await safeError(`${event}.in_force_shape`, `values of unseen fields: ${unseen.join(",")}`) };
    return {
      ok: true,
      fields: {
        startDate: answer.data.start_date,
        values: values.data as EcValues<T>,
        visible: new Set(visible.data),
        editable: new Set(editable.data),
      },
    };
  } catch (error) {
    return { ok: false, failed: await safeError(`${event}.in_force`, error) };
  }
}
