// D65 (Phase 11, PR 4c, point 4c): what the app knows of which column stores a
// code of which picklist, all of it read from PICKLIST_FIELD_BINDINGS, which
// scripts/gen-picklist-bindings.mjs generates from the database's
// picklist_field_bindings(). Nothing here lists a column or a picklist again:
// a binding added in a migration reaches the forms, the profile and the
// refusal's field through the generated constant, and tsc then asks for its
// label where one is needed.
import { PICKLIST_FIELD_BINDINGS } from "./bindings.generated";

export { PICKLIST_FIELD_BINDINGS };

export type PicklistBinding = (typeof PICKLIST_FIELD_BINDINGS)[number];
export type BoundTable = PicklistBinding["table"];
export type BoundColumn<T extends BoundTable> = Extract<PicklistBinding, { table: T }>["column"];

type EcBinding = Extract<PicklistBinding, { table: `ec_${string}` }>;
/** An EC column that stores a picklist code (in any of the EC tables). */
export type EcBoundColumn = EcBinding["column"];

type Camel<S extends string> = S extends `${infer Head}_${infer Tail}` ? `${Head}${Capitalize<Camel<Tail>>}` : S;
/** The EC forms' field for a bound column: the column in camelCase (marital_status → maritalStatus). */
export type EcPicklistField = Camel<EcBoundColumn>;

function camel<S extends string>(column: S): Camel<S> {
  return column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()) as Camel<S>;
}

function bindingOf<T extends BoundTable>(table: T, column: BoundColumn<T>): PicklistBinding {
  const binding = PICKLIST_FIELD_BINDINGS.find((b) => b.table === table && b.column === column);
  // The types only let a bound (table, column) through; this is for a caller that casts.
  if (!binding) throw new Error(`no picklist binding for ${table}.${String(column)}`);
  return binding;
}

/** The picklist whose code a bound column stores. */
export function picklistOf<T extends BoundTable>(table: T, column: BoundColumn<T>): PicklistBinding["picklist"] {
  return bindingOf(table, column).picklist;
}

/** The picklist that holds a bound column's legacy texts (D65 decision 5; the picklist itself when it has none apart). */
export function legacyPicklistOf<T extends BoundTable>(table: T, column: BoundColumn<T>): PicklistBinding["legacyPicklist"] {
  return bindingOf(table, column).legacyPicklist;
}

/** Every picklist the EC forms read, and the profile labels with (their own and their legacy ones), once each. */
export const EC_PICKLIST_CODES: readonly string[] = [
  ...new Set(PICKLIST_FIELD_BINDINGS.filter((b) => b.table.startsWith("ec_")).flatMap((b) => [b.picklist, b.legacyPicklist])),
];

/** The EC form field of a bound column, or null for a column that is not one (a refusal's DETAIL names the column). */
export function ecFieldOfColumn(column: string): EcPicklistField | null {
  const binding = PICKLIST_FIELD_BINDINGS.find((b) => b.table.startsWith("ec_") && b.column === column);
  return binding ? (camel(binding.column) as EcPicklistField) : null;
}
