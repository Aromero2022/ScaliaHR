import "server-only";
import { z } from "zod";
import type { createClient } from "@/lib/supabase/server";
import { canFields } from "@/lib/authz/can";
import type { UserId } from "@/lib/authz/user-id";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";

/**
 * PR 127 (D63): a change of an effective-dated EC record, built as SuccessFactors
 * builds a Job Information record. The new record starts from every field of
 * the record in force on its start date (the latest one starting on or before
 * it, as the database's triggers read it), read with the caller's own client
 * under RLS, and the form's fields go on top: a field the form leaves out
 * keeps its value, one it sends as null is cleared. Before, the record had only
 * the form's fields, so «Cambio de puesto» dropped the manager its dialog did
 * not send and the employee left the manager's team.
 *
 * Only fields the caller may write are written: can() with the field's key
 * (the column with its table, «ec_job_information.manager_id») over the
 * person. A field they may not write is neither carried nor taken from the
 * form; if the record in force has a value in it, or the form sends one, the
 * change is refused, since the new record would have to write it or lose it.
 * insert_effective_record checks the same in the database, with the column's
 * privilege too, and does not trust this.
 */

export type EcTable = "ec_job_information" | "ec_compensation" | "ec_personal_information";

/** The key each table's writes ask, as insert_effective_record asks it. */
const TABLE_KEY: Record<EcTable, string> = {
  ec_job_information: "ec.manage_employees",
  ec_compensation: "ec.manage_compensation",
  ec_personal_information: "ec.manage_employees",
};

/** Never carried: the record's identity and dates, and the change's own reason. */
const NOT_CARRIED = new Set(["id", "tenant_id", "user_id", "start_date", "end_date", "sequence", "created_at", "updated_at", "event_reason"]);

const f = messages.fields;
const pi = messages.personalInfoForm;
/** The fields of each table a change may set, with their names as the forms show them. */
const FIELD_LABEL = {
  ec_job_information: {
    job_title: f.jobTitle,
    position_id: f.position,
    department_id: f.department,
    job_classification_id: f.classification,
    manager_id: f.manager,
    location_id: f.location,
  },
  ec_compensation: {
    base_salary: f.baseSalary,
    currency: f.currency,
    frequency: f.payFrequency,
    bonus_target: f.bonusTarget,
    pay_group: f.payGroup,
  },
  ec_personal_information: {
    first_name: f.firstName,
    middle_name: pi.middleName,
    last_name: f.lastName,
    date_of_birth: f.birthDate,
    gender: f.gender,
    marital_status: f.maritalStatus,
    nationality: f.nationality,
    national_id: f.nationalId,
    tax_id: f.taxId,
    phone: f.phone,
    personal_email: f.personalEmail,
    address_line1: f.street,
    address_line2: f.street2,
    city: f.city,
    state: f.state,
    postal_code: f.postalCode,
    country: f.country,
    emergency_contact_name: pi.emergencyContactName,
    emergency_contact_phone: pi.emergencyContactPhone,
  },
} as const satisfies Record<EcTable, Record<string, string>>;

/** A field of the table: a typo in a change's column does not compile. */
export type EcColumn<T extends EcTable> = keyof (typeof FIELD_LABEL)[T] & string;

function isField<T extends EcTable>(table: T, column: string): column is EcColumn<T> {
  return Object.hasOwn(FIELD_LABEL[table], column);
}

/** The field's name as the forms show it; a column that is not a field shows as itself. */
function labelOf(table: EcTable, column: string): string {
  return isField(table, column) ? (FIELD_LABEL[table] as Record<string, string>)[column] : column;
}

/** PR 5h: the table's fields in the forms' order, with their names; a change that waits shows the ones it sets. */
export function ecFields(table: EcTable): readonly { column: string; label: string }[] {
  return Object.entries(FIELD_LABEL[table]).map(([column, label]) => ({ column, label }));
}

/** The field key of a column: the column with its table in front. */
export function ecFieldKey(table: EcTable, column: string): string {
  return `${table}.${column}`;
}

/** The person's message for fields the caller may not write. */
export function fieldsNotPermittedMessage(table: EcTable, columns: readonly string[]): string {
  return messages.ecFields.notPermitted(columns.map((column) => labelOf(table, column)));
}

/**
 * The columns insert_effective_record refused for the caller's field permissions (42501 with the
 * columns in DETAIL), or null for any other error: a refusal of the person carries no DETAIL, and a
 * DETAIL naming anything but the table's own fields is not read as one (it goes to safeError).
 */
export function refusedColumns(table: EcTable, error: { code?: string; details?: string | null }): string[] | null {
  if (error.code !== "42501" || !error.details) return null;
  const columns = error.details.split(",").map((column) => column.trim());
  return columns.length > 0 && columns.every((column) => isField(table, column)) ? columns : null;
}

/** insert_effective_record refused a start date before one of the person's records (22023, later_record). */
export function startsBeforeARecord(error: { code?: string; details?: string | null }): boolean {
  return error.code === "22023" && error.details === "later_record";
}

/** A change's fields by column: a value sets it, null clears it, undefined keeps the value in force. */
export type EcChanges<T extends EcTable> = Readonly<Partial<Record<EcColumn<T>, string | number | null | undefined>>>;

export type EffectiveRecord =
  | { ok: true; data: Record<string, unknown> }
  /** Columns the caller may not write that the change would write or empty. */
  | { ok: false; refused: string[] }
  /** The record in force could not be read: our own text, with the request id. */
  | { ok: false; failed: string };

const InForce = z.record(z.string(), z.unknown()).nullable();

export async function buildEffectiveRecord<T extends EcTable>(
  supabase: Awaited<ReturnType<typeof createClient>>,
  input: { actorId: string; table: T; userId: UserId; startDate: string; changes: EcChanges<T>; eventReason: string },
): Promise<EffectiveRecord> {
  const { actorId, table, userId, startDate, eventReason } = input;
  const { data: row, error } = await supabase
    .from(table)
    .select("*")
    .eq("user_id", userId)
    .lte("start_date", startDate)
    .order("start_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) return { ok: false, failed: await safeError(`ec.${table}.in_force`, error) };
  const parsed = InForce.safeParse(row);
  if (!parsed.success) return { ok: false, failed: await safeError(`ec.${table}.in_force_shape`, parsed.error) };

  const carried = new Map(Object.entries(parsed.data ?? {}).filter(([column]) => !NOT_CARRIED.has(column)));
  const changes = new Map<string, string | number | null>(
    Object.entries(input.changes as Readonly<Record<string, string | number | null | undefined>>).flatMap(([column, value]) =>
      value === undefined ? [] : [[column, value] as const],
    ),
  );
  const columns = [...new Set([...carried.keys(), ...changes.keys()])];
  const allowed = await canFields(
    actorId,
    TABLE_KEY[table],
    "edit",
    userId,
    columns.map((column) => ecFieldKey(table, column)),
  );

  const data: Record<string, unknown> = {};
  const refused: string[] = [];
  for (const column of columns) {
    const value = changes.has(column) ? changes.get(column) : carried.get(column);
    if (allowed.has(ecFieldKey(table, column))) {
      data[column] = value ?? null;
    } else if ((carried.get(column) ?? null) !== null || (changes.get(column) ?? null) !== null) {
      refused.push(column);
    }
  }
  if (refused.length > 0) return { ok: false, refused: refused.sort() };
  return { ok: true, data: { ...data, event_reason: eventReason } };
}
