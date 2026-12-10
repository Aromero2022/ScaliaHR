import { describe, expect, it } from "vitest";
import { messages } from "@/lib/i18n/es-MX";
import {
  MDF_CONFIGURABLE_CODES,
  baseConfig,
  configFrom,
  configLabel,
  configurableFields,
  missingRequired,
  orderedFields,
  toPortableConfig,
  type FieldConfigRow,
  type FieldSetting,
} from "@/lib/mdf/config";
import { ConfigDraftRef, CreateConfigDraft, SaveConfigDraft, configInputError } from "@/lib/mdf/config-schema";
import { mdfFieldLabel } from "@/lib/mdf/labels";

// D66 (Phase 11, PR 5e): a tenant's field configuration, before the database
// (which repeats every rule: __tests__/integration/mdf-config.test.ts).

const e = messages.mdfConfig.errors;
const ID = "7d1d1b8e-3c55-4c55-9c55-1b8e3c554c55";
const AT = "2026-12-10 17:00:00.123456+00";

const row = (field_code: string, over: Partial<FieldConfigRow> = {}): FieldConfigRow => ({
  field_code,
  required: false,
  visible: true,
  sort_order: 10,
  label_es_mx: null,
  label_en_us: null,
  ...over,
});

/** Every field of the object at its registry base, as the screen sends it. */
function allBase(object: (typeof MDF_CONFIGURABLE_CODES)[number]): Record<string, FieldSetting> {
  return { ...baseConfig(object).fields };
}

describe("the registry's configurable objects (D66, PR 5e)", () => {
  it("are the foundation objects, then the three EC elements, each field with its platform label", () => {
    expect(MDF_CONFIGURABLE_CODES).toEqual([
      "legal_entity",
      "business_unit",
      "location",
      "department",
      "event_reason",
      "job_family",
      "job_role",
      "job_classification",
      "ec_job_information",
      "ec_compensation",
      "ec_personal_information",
    ]);
    for (const object of MDF_CONFIGURABLE_CODES) {
      for (const field of configurableFields(object)) expect(mdfFieldLabel(object, field.code), `${object}.${field.code}`).not.toBe(field.code);
    }
  });

  it("the platform's rules: base required, base visible (four personal fields hidden), the registry's order", () => {
    const personal = baseConfig("ec_personal_information");
    expect(personal.version).toBeNull();
    const hidden = Object.entries(personal.fields).filter(([, s]) => !s.visible).map(([code]) => code);
    expect(hidden).toEqual(["date_of_birth", "national_id", "tax_id", "address_line2"]);
    expect(personal.fields.first_name).toEqual({ required: true, visible: true, sortOrder: 10, labelEs: null, labelEn: null });
  });
});

describe("a stored version over the base", () => {
  it("only tightens: a field the platform requires stays required, a required field is visible", () => {
    const config = configFrom("legal_entity", 2, [row("country", { required: false }), row("rfc", { required: true, visible: false })]);
    expect(config.fields.country.required).toBe(true);
    expect(config.fields.rfc).toMatchObject({ required: true, visible: true });
  });

  it("a field without a row keeps its base, and a row the registry does not list is ignored", () => {
    const config = configFrom("location", 3, [row("city", { required: true, label_es_mx: "Municipio" }), row("gone")]);
    expect(Object.keys(config.fields)).toEqual(configurableFields("location").map((f) => f.code));
    expect(config.fields.address).toEqual(baseConfig("location").fields.address);
    expect(configLabel(config, "city", "Ciudad")).toBe("Municipio");
    expect(configLabel(config, "state", "Estado o provincia")).toBe("Estado o provincia");
  });

  it("orders the fields by the configured order, ties by the registry's", () => {
    const config = configFrom("department", 1, [row("cost_center", { sort_order: 1 }), row("location", { sort_order: 1 })]);
    expect(orderedFields(config).map((f) => f.code)).toEqual(["location", "cost_center", "parent", "legal_entity", "business_unit"]);
  });

  it("names the fields the tenant made required that a write leaves empty (blank counts), not the platform's", () => {
    const config = configFrom("ec_compensation", 4, [row("bonus_target", { required: true }), row("pay_group", { required: true, sort_order: 5 })]);
    const values: Record<string, unknown> = { base_salary: null, bonus_target: "  ", pay_group: undefined };
    expect(missingRequired(config, (f) => values[f.code])).toEqual(["pay_group", "bonus_target"]);
    expect(missingRequired(config, () => "1")).toEqual([]);
    expect(missingRequired(baseConfig("ec_compensation"), () => null)).toEqual([]);
  });
});

describe("the portable configuration (D58)", () => {
  it("travels by (object, field), the published version only, without ids or version numbers", () => {
    expect(toPortableConfig(baseConfig("location"))).toEqual([]);
    const portable = toPortableConfig(configFrom("legal_entity", 7, [row("rfc", { required: true, label_es_mx: "RFC fiscal", sort_order: 20 })]));
    expect(portable).toEqual([
      { object: "legal_entity", field: "country", required: true, visible: true, order: 10, labels: {} },
      { object: "legal_entity", field: "rfc", required: true, visible: true, order: 20, labels: { "es-MX": "RFC fiscal" } },
    ]);
    const text = JSON.stringify(portable);
    expect(text).not.toMatch(/"(id|version|versionId|tenant_id|tenantId)"/);
  });
});

describe("what «Configurar objetos» sends", () => {
  const save = (object: (typeof MDF_CONFIGURABLE_CODES)[number], fields: Record<string, unknown>, over: Record<string, unknown> = {}) =>
    SaveConfigDraft.safeParse({ object, versionId: ID, updatedAt: AT, fields, ...over });

  it("takes every field of the object, labels trimmed and empty as the platform's", () => {
    const fields = { ...allBase("location"), city: { required: true, visible: true, sortOrder: 5, labelEs: "  Municipio ", labelEn: "" } };
    const parsed = save("location", fields);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.fields.city).toEqual({ required: true, visible: true, sortOrder: 5, labelEs: "Municipio", labelEn: null });
  });

  it("refuses a field the object does not list, a missing one, and an object that is not configurable", () => {
    expect(save("location", { ...allBase("location"), rfc: allBase("legal_entity").rfc }).success).toBe(false);
    const { city: _city, ...missing } = allBase("location");
    expect(save("location", missing).success).toBe(false);
    expect(CreateConfigDraft.safeParse({ object: "skill_ontology" }).success).toBe(false);
    expect(CreateConfigDraft.safeParse({ object: "location", extra: 1 }).success).toBe(false);
  });

  it("keeps a field the platform requires required, and a required field visible, on the field", () => {
    const base = allBase("ec_compensation");
    const optional = save("ec_compensation", { ...base, base_salary: { ...base.base_salary, required: false } });
    expect(optional.success).toBe(false);
    if (!optional.success) expect(configInputError(optional.error)).toEqual({ error: e.baseRequired, field: "fields.base_salary.required" });
    const hidden = save("ec_compensation", { ...base, bonus_target: { ...base.bonus_target, required: true, visible: false } });
    expect(hidden.success).toBe(false);
    if (!hidden.success) expect(configInputError(hidden.error)).toEqual({ error: e.requiredHidden, field: "fields.bonus_target.visible" });
  });

  it("bounds the order and the labels as the tables' CHECKs do", () => {
    const base = allBase("job_role");
    const order = save("job_role", { job_family: { ...base.job_family, sortOrder: 0 } });
    expect(order.success).toBe(false);
    if (!order.success) expect(configInputError(order.error)).toEqual({ error: e.invalidOrder, field: "fields.job_family.sortOrder" });
    const long = save("job_role", { job_family: { ...base.job_family, labelEs: "x".repeat(121) } });
    expect(long.success).toBe(false);
    if (!long.success) expect(configInputError(long.error)).toEqual({ error: e.invalidLabel, field: "fields.job_family.labelEs" });
    expect(save("job_role", { job_family: { ...base.job_family, labelEs: "a\u0007b" } }).success).toBe(false);
  });

  it("names the draft by id and by its updated_at to the microsecond", () => {
    expect(ConfigDraftRef.safeParse({ object: "location", versionId: ID, updatedAt: AT }).success).toBe(true);
    expect(ConfigDraftRef.safeParse({ object: "location", versionId: "1", updatedAt: AT }).success).toBe(false);
    expect(ConfigDraftRef.safeParse({ object: "location", versionId: ID, updatedAt: "ayer" }).success).toBe(false);
  });
});
