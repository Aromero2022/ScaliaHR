// D66 (Phase 11, PR 5e): a tenant's field configuration of a foundation
// object or an EC element (mdf_config_versions, mdf_field_config): per field,
// required, visible, its order and its labels. No zod and no I/O, so a client
// component can import it. The base is the registry's: a field the
// configuration does not name keeps its base rule, its base visibility, its
// order and the platform's label, and a field the platform requires stays
// required (the configuration only tightens). The database applies the
// published version too (mdf_required_fields_check()); visible is a
// presentation rule, never a permission (RBP and D47 still decide reads).
import { MDF_FIELDS, MDF_OBJECTS } from "./mdf.generated";
import type { MdfElement, MdfElementField, MdfField, MdfObject } from "./registry";

/** What a tenant configures: a foundation object or an EC element. */
export type MdfConfigurable = MdfObject | MdfElement;
export type MdfConfigurableCode = MdfConfigurable["code"];
export type MdfConfigurableField = MdfField | MdfElementField;

/** In the registry's order: the foundation objects, then the EC elements. */
export const MDF_CONFIGURABLE_OBJECTS: readonly MdfConfigurable[] = MDF_OBJECTS.filter(
  (o): o is MdfConfigurable => o.kind === "foundation" || o.kind === "element",
).sort((a, b) => a.sortOrder - b.sortOrder);

export const MDF_CONFIGURABLE_CODES = MDF_CONFIGURABLE_OBJECTS.map((o) => o.code) as [MdfConfigurableCode, ...MdfConfigurableCode[]];

export function isConfigurableCode(code: string): code is MdfConfigurableCode {
  return (MDF_CONFIGURABLE_CODES as readonly string[]).includes(code);
}

export function configurableObject(code: MdfConfigurableCode): MdfConfigurable {
  const object = MDF_CONFIGURABLE_OBJECTS.find((o) => o.code === code);
  if (!object) throw new Error(`mdf object ${code} is not configurable`);
  return object;
}

/** An object's fields in the registry's order. */
export function configurableFields(code: MdfConfigurableCode): readonly MdfConfigurableField[] {
  return MDF_FIELDS.filter((f): f is MdfConfigurableField => f.object === code).sort((a, b) => a.sortOrder - b.sortOrder);
}

export interface FieldSetting {
  required: boolean;
  visible: boolean;
  sortOrder: number;
  /** The tenant's label; null: the platform's. */
  labelEs: string | null;
  labelEn: string | null;
}

export interface ObjectConfig {
  object: MdfConfigurableCode;
  /** The published version's number; null: none is published, the platform's rules apply. */
  version: number | null;
  fields: Readonly<Record<string, FieldSetting>>;
}

/** A row of mdf_field_config as the Data API returns it. */
export interface FieldConfigRow {
  field_code: string;
  required: boolean;
  visible: boolean;
  sort_order: number;
  label_es_mx: string | null;
  label_en_us: string | null;
}

export function baseSetting(field: MdfConfigurableField): FieldSetting {
  return { required: field.baseRequired, visible: field.baseVisible, sortOrder: field.sortOrder, labelEs: null, labelEn: null };
}

/** The platform's rules: what applies while the tenant has published nothing. */
export function baseConfig(object: MdfConfigurableCode): ObjectConfig {
  return { object, version: null, fields: Object.fromEntries(configurableFields(object).map((f) => [f.code, baseSetting(f)])) };
}

/**
 * A stored version over the base. A row for a field the registry no longer
 * lists is ignored; a field without a row keeps its base; the platform's
 * required and the rule «required is visible» hold whatever the row says (the
 * database's CHECKs already refuse the opposite).
 */
export function configFrom(object: MdfConfigurableCode, version: number | null, rows: readonly FieldConfigRow[]): ObjectConfig {
  const byField = new Map(rows.map((r) => [r.field_code, r]));
  const fields: Record<string, FieldSetting> = {};
  for (const field of configurableFields(object)) {
    const row = byField.get(field.code);
    if (!row) {
      fields[field.code] = baseSetting(field);
      continue;
    }
    const required = field.baseRequired || row.required;
    fields[field.code] = {
      required,
      visible: required || row.visible,
      sortOrder: row.sort_order,
      labelEs: row.label_es_mx,
      labelEn: row.label_en_us,
    };
  }
  return { object, version, fields };
}

export function settingOf(config: ObjectConfig, field: MdfConfigurableField): FieldSetting {
  return config.fields[field.code] ?? baseSetting(field);
}

/** The configured label, or the platform's. */
export function configLabel(config: ObjectConfig, fieldCode: string, platform: string): string {
  return config.fields[fieldCode]?.labelEs ?? platform;
}

/** The object's fields in the configured order (ties keep the registry's order). Order applies in «Gestionar datos». */
export function orderedFields(config: ObjectConfig): readonly MdfConfigurableField[] {
  const fields = configurableFields(config.object);
  return [...fields].sort((a, b) => settingOf(config, a).sortOrder - settingOf(config, b).sortOrder || a.sortOrder - b.sortOrder);
}

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === "string" && value.trim() === "");
}

/**
 * The fields the tenant made required (the platform's own rules are the
 * forms' and the columns') that a write leaves empty, in the configured
 * order: what mdf_required_fields_check() refuses on an INSERT. `valueOf`
 * reads a field of the record as it will be saved.
 */
export function missingRequired(config: ObjectConfig, valueOf: (field: MdfConfigurableField) => unknown): string[] {
  return orderedFields(config)
    .filter((f) => !f.baseRequired && settingOf(config, f).required && isEmpty(valueOf(f)))
    .map((f) => f.code);
}

/**
 * D58: the configuration in its portable form, by (object, field), from the
 * published version only. No id and no version number travels: the receiving
 * tenant publishes its own version (Phase 12 simulates and applies packages).
 */
export interface PortableFieldConfig {
  object: MdfConfigurableCode;
  field: string;
  required: boolean;
  visible: boolean;
  order: number;
  labels: { "es-MX"?: string; "en-US"?: string };
}

export function toPortableConfig(config: ObjectConfig): PortableFieldConfig[] {
  if (config.version === null) return [];
  return configurableFields(config.object).map((field) => {
    const s = settingOf(config, field);
    return {
      object: config.object,
      field: field.code,
      required: s.required,
      visible: s.visible,
      order: s.sortOrder,
      labels: { ...(s.labelEs !== null ? { "es-MX": s.labelEs } : {}), ...(s.labelEn !== null ? { "en-US": s.labelEn } : {}) },
    };
  });
}
