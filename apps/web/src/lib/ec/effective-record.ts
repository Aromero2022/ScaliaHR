import "server-only";
import { messages } from "@/lib/i18n/es-MX";
import type { FieldsInForce } from "./fields-in-force";

/**
 * PR 127 (D63): a change of an effective-dated EC record, built as SuccessFactors
 * builds a Job Information record. The new record starts from every field of
 * the record in force on its start date (the latest one starting on or before
 * it, as the database's triggers read it), and the form's fields go on top: a
 * field the form leaves out keeps its value, one it sends as null is cleared.
 * Before, the record had only the form's fields, so «Cambio de puesto» dropped
 * the manager its dialog did not send and the employee left the manager's team.
 *
 * D73: the record in force is read by ec_fields_in_force() (lib/ec/fields-in-force.ts), with only the
 * fields the actor sees over the person and which of them they may edit. Only fields they may edit go to
 * the database: a value the change brings for any other field is ignored (its name is logged, never its
 * value), and the database carries the value in force, of the fields the actor sees and of the ones they
 * do not, without the app ever reading the latter. ec_write_effective_record() checks it again and does
 * not trust this: it refuses a value for a field the actor may not edit (any value when the field is
 * hidden from them, one other than the value in force when it is not).
 */

export type EcTable = "ec_job_information" | "ec_compensation" | "ec_personal_information";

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

export function isEcColumn<T extends EcTable>(table: T, column: string): column is EcColumn<T> {
  return Object.hasOwn(FIELD_LABEL[table], column);
}

/** The field's name as the forms show it; a column that is not a field shows as itself. */
function labelOf(table: EcTable, column: string): string {
  return isEcColumn(table, column) ? (FIELD_LABEL[table] as Record<string, string>)[column] : column;
}

/** PR 5h: the table's fields in the forms' order, with their names; a change that waits shows the ones it sets. */
export function ecFields(table: EcTable): readonly { column: string; label: string }[] {
  return Object.entries(FIELD_LABEL[table]).map(([column, label]) => ({ column, label }));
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
  return columns.length > 0 && columns.every((column) => isEcColumn(table, column)) ? columns : null;
}

/** insert_effective_record refused a start date before the person's first record (22023, later_record; PR B of PR 127). */
export function startsBeforeARecord(error: { code?: string; details?: string | null }): boolean {
  return error.code === "22023" && error.details === "later_record";
}

/** A change's fields by column: a value sets it, null clears it, undefined keeps the value in force. */
export type EcChanges<T extends EcTable> = Readonly<Partial<Record<EcColumn<T>, string | number | null | undefined>>>;

export interface EffectiveRecord<T extends EcTable> {
  /** What goes to the database: the fields the change sets that the actor may edit, and its reason. */
  data: Record<string, unknown>;
  /**
   * The new record as the actor sees it (the values in force of the fields they see, with the change and
   * its reason on top), for the published configuration's required fields. A hidden field is absent: the
   * database checks it with the value it carries.
   */
  seen: Record<string, unknown>;
  visible: ReadonlySet<EcColumn<T>>;
  editable: ReadonlySet<EcColumn<T>>;
  /** The fields the change brought a value for that the actor may not edit: not sent, the value in force stays. */
  ignored: ReadonlySet<EcColumn<T>>;
}

export function buildEffectiveRecord<T extends EcTable>(
  table: T,
  fields: FieldsInForce<T>,
  changes: EcChanges<T>,
  eventReason: string,
): EffectiveRecord<T> {
  const data: Record<string, unknown> = {};
  const ignored = new Set<EcColumn<T>>();
  for (const [column, value] of Object.entries(changes as Readonly<Record<string, string | number | null | undefined>>)) {
    if (value === undefined || !isEcColumn(table, column)) continue;
    if (fields.editable.has(column)) data[column] = value;
    else ignored.add(column);
  }
  return {
    data: { ...data, event_reason: eventReason },
    seen: { ...fields.values, ...data, event_reason: eventReason },
    visible: fields.visible,
    editable: fields.editable,
    ignored,
  };
}

/**
 * The change's own input without the fields the server ignored, for the app's audit entry: it records
 * what was sent to the database, never a value the actor may not edit. `columns` maps each input key
 * to its column; keys without one (the person, the date, the reason) stay.
 */
export function sentInput<I extends Record<string, unknown>>(
  input: I,
  columns: Partial<Record<keyof I, string>>,
  ignored: ReadonlySet<string>,
): Partial<I> {
  return Object.fromEntries(
    Object.entries(input).filter(([key]) => {
      const column = columns[key as keyof I];
      return column === undefined || !ignored.has(column);
    }),
  ) as Partial<I>;
}
