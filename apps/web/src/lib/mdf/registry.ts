// D66 (Phase 11, PR 5b): typed access to the framework's registry, as
// scripts/gen-mdf-registry.mjs generated it from mdf_objects and mdf_fields.
// No zod and no I/O, so a client component can import it (zod v4 builds its
// object schemas with `new Function`, which the CSP refuses). Every table and
// column name the framework writes comes from here, never from input.
import { MDF_FIELDS, MDF_OBJECTS } from "./mdf.generated";

type RegistryObject = (typeof MDF_OBJECTS)[number];
type RegistryField = (typeof MDF_FIELDS)[number];

/** A foundation object: its records are the ones «Gestionar datos» edits. */
export type MdfObject = Extract<RegistryObject, { kind: "foundation" }>;
export type MdfObjectCode = MdfObject["code"];
export type MdfField = Extract<RegistryField, { object: MdfObjectCode }>;
export type MdfFieldType = MdfField["type"];

/**
 * D66 (PR 5e): an element of Employee Central. The tenant publishes its field configuration; the framework never
 * lists, writes or transports its records (D61).
 */
export type MdfElement = Extract<RegistryObject, { kind: "element" }>;
export type MdfElementCode = MdfElement["code"];
export type MdfElementField = Extract<RegistryField, { object: MdfElementCode }>;

/** The foundation objects, in the registry's order: the ones «Gestionar datos» edits. */
export const MDF_FOUNDATION_OBJECTS: readonly MdfObject[] = MDF_OBJECTS.filter((o): o is MdfObject => o.kind === "foundation").sort(
  (a, b) => a.sortOrder - b.sortOrder,
);

export const MDF_OBJECT_CODES = MDF_FOUNDATION_OBJECTS.map((o) => o.code) as [MdfObjectCode, ...MdfObjectCode[]];

export const MDF_LOCALES = ["es-MX", "en-US"] as const;
export type MdfLocale = (typeof MDF_LOCALES)[number];
export type MdfLabels = { "es-MX": string; "en-US"?: string };

export const MDF_STATUSES = ["active", "inactive"] as const;
export type MdfStatus = (typeof MDF_STATUSES)[number];

export function isMdfObjectCode(code: string): code is MdfObjectCode {
  return (MDF_OBJECT_CODES as readonly string[]).includes(code);
}

export function mdfObject(code: MdfObjectCode): MdfObject {
  const object = MDF_FOUNDATION_OBJECTS.find((o) => o.code === code);
  if (!object) throw new Error(`mdf object ${code} is not in the registry`);
  return object;
}

/** The object a reference field points at (the registry pairs `object` with `ref_object`). */
export function refObject(field: MdfField): MdfObjectCode {
  if (field.type !== "object" || !field.refObject) throw new Error(`mdf field ${field.object}.${field.code} is not a reference`);
  return field.refObject;
}

/** An object's fields in the registry's order. */
export function mdfFields(code: MdfObjectCode): readonly MdfField[] {
  return MDF_FIELDS.filter((f): f is MdfField => f.object === code).sort((a, b) => a.sortOrder - b.sortOrder);
}
