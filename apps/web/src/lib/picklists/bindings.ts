// D65 (Phase 11, PR 4c, point 4c): what the app knows of which column stores a
// code of which picklist (D66, PR 5c: or of which foundation object's
// records), all of it read from PICKLIST_FIELD_BINDINGS, which
// scripts/gen-picklist-bindings.mjs generates from the database's
// picklist_field_bindings(). Nothing here lists a column or a picklist again:
// a binding added in a migration reaches the forms, the profile and the
// refusal's field through the generated constant, and tsc then asks for its
// label where one is needed.
import { PICKLIST_FIELD_BINDINGS } from "./bindings.generated";

export { PICKLIST_FIELD_BINDINGS };

export type FieldBinding = (typeof PICKLIST_FIELD_BINDINGS)[number];
/** D66 (PR 5c): a column that stores a code of a picklist. */
export type PicklistBinding = Extract<FieldBinding, { kind: "picklist" }>;
/** D66 (PR 5c): a column that stores the code of a foundation object's record (event_reason → «Motivo del evento»). */
export type ObjectBinding = Extract<FieldBinding, { kind: "object" }>;
export type BoundTable = PicklistBinding["table"];
/** A column of `T` that stores a picklist code. */
export type BoundColumn<T extends BoundTable> = Extract<PicklistBinding, { table: T }>["column"];
export type ObjectBoundTable = ObjectBinding["table"];
/** A column of `T` that stores an object record's code. */
export type ObjectBoundColumn<T extends ObjectBoundTable> = Extract<ObjectBinding, { table: T }>["column"];

type EcBinding = Extract<FieldBinding, { table: `ec_${string}` }>;
/** An EC column that stores a picklist or an object code (in any of the EC tables). */
export type EcBoundColumn = EcBinding["column"];

type Camel<S extends string> = S extends `${infer Head}_${infer Tail}` ? `${Head}${Capitalize<Camel<Tail>>}` : S;
/** The EC forms' field for a bound column: the column in camelCase (marital_status → maritalStatus). */
export type EcPicklistField = Camel<EcBoundColumn>;

function camel<S extends string>(column: S): Camel<S> {
  return column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()) as Camel<S>;
}

function bindingOf<T extends BoundTable>(table: T, column: BoundColumn<T>): PicklistBinding {
  const binding = PICKLIST_FIELD_BINDINGS.find(
    (b): b is PicklistBinding => b.kind === "picklist" && b.table === table && b.column === column,
  );
  // The types only let a bound (table, column) through; this is for a caller that casts.
  if (!binding) throw new Error(`no picklist binding for ${table}.${String(column)}`);
  return binding;
}

/** D66 (PR 5c): the foundation object whose record's code a bound column stores. */
export function objectOf<T extends ObjectBoundTable>(table: T, column: ObjectBoundColumn<T>): ObjectBinding["object"] {
  const binding = PICKLIST_FIELD_BINDINGS.find(
    (b): b is ObjectBinding => b.kind === "object" && b.table === table && b.column === column,
  );
  if (!binding) throw new Error(`no object binding for ${table}.${String(column)}`);
  return binding.object;
}

/** The picklist whose code a bound column stores. */
export function picklistOf<T extends BoundTable>(table: T, column: BoundColumn<T>): PicklistBinding["picklist"] {
  return bindingOf(table, column).picklist;
}

/** The picklist that holds a bound column's legacy texts (D65 decision 5; the picklist itself when it has none apart; null when it has none). */
export function legacyPicklistOf<T extends BoundTable>(table: T, column: BoundColumn<T>): PicklistBinding["legacyPicklist"] {
  return bindingOf(table, column).legacyPicklist;
}

/** Every picklist the EC forms read, and the profile labels with (their own and their legacy ones), once each. */
export const EC_PICKLIST_CODES: readonly string[] = [
  ...new Set(
    PICKLIST_FIELD_BINDINGS.filter((b): b is PicklistBinding => b.kind === "picklist" && b.table.startsWith("ec_")).flatMap((b) =>
      b.legacyPicklist === null ? [b.picklist] : [b.picklist, b.legacyPicklist],
    ),
  ),
];

/** The EC form field of a bound column, or null for a column that is not one (a refusal's DETAIL names the column). */
export function ecFieldOfColumn(column: string): EcPicklistField | null {
  const binding = PICKLIST_FIELD_BINDINGS.find((b) => b.table.startsWith("ec_") && b.column === column);
  return binding ? (camel(binding.column) as EcPicklistField) : null;
}
