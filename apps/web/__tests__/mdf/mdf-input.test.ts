import { describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/es-MX";

// D66 (Phase 11, PR 5b): the input of «Gestionar datos», its CSV and its
// transport package, built from the registry, before the database (the
// database repeats every rule: __tests__/integration/mdf-*.test.ts).
vi.mock("server-only", () => ({}));

const { CreateRecord, UpdateRecord, SetRecordStatus, EndRecordValidity, mdfInputError, RECORD_CODE } = await import("@/lib/mdf/schema");
const { mdfCsvColumns, MDF_CSV_FIXED_COLUMNS } = await import("@/lib/mdf/csv");
const { parseMdfCsv } = await import("@/lib/mdf/csv-import");
const { MdfPackage, PORTABLE_FORMAT, portableToCsvRow, toPortable } = await import("@/lib/mdf/portable");
const { MDF_OBJECT_CODES, mdfFields } = await import("@/lib/mdf/registry");

const t = messages.mdf.errors;
const ID = "7d1d1b8e-3c55-4c55-9c55-1b8e3c554c55";

const legalEntity = (over: Record<string, unknown> = {}) => ({
  object: "legal_entity",
  code: "LE-NEW",
  labels: { "es-MX": "Entidad nueva", "en-US": "" },
  effectiveStart: "2026-01-01",
  effectiveEnd: null,
  fields: { country: "MX", rfc: "ACM010101AAA" },
  ...over,
});

const location = (fields: Record<string, string | null> = {}) => ({
  object: "location",
  code: "LOC-NEW",
  labels: { "es-MX": "Ubicación nueva" },
  effectiveStart: "2026-01-01",
  effectiveEnd: "",
  fields: { address: null, city: null, state: null, country: "MX", postal_code: null, timezone: "America/Mexico_City", ...fields },
});

/** The first refusal, as the action returns it. */
function refusal(schema: { safeParse: (v: unknown) => { success: boolean; error?: unknown } }, input: unknown) {
  const parsed = schema.safeParse(input);
  expect(parsed.success).toBe(false);
  return mdfInputError(parsed.error as Parameters<typeof mdfInputError>[0]);
}

describe("CreateRecord, built from the registry (D66)", () => {
  it("takes a record of each object and leaves an empty English name and end out", () => {
    const parsed = CreateRecord.safeParse(legalEntity());
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ ...legalEntity(), labels: { "es-MX": "Entidad nueva" } });
    const loc = CreateRecord.safeParse(location());
    expect(loc.success && loc.data.effectiveEnd).toBeNull();
  });

  it("refuses an object the registry does not list, and a field the object does not have, before any table is named", () => {
    expect(refusal(CreateRecord, legalEntity({ object: "users" }))).toEqual({ error: t.invalidInput });
    expect(refusal(CreateRecord, legalEntity({ fields: { country: "MX", rfc: null, tenant_id: "x" } }))).toEqual({ error: t.invalidInput });
    expect(refusal(CreateRecord, { ...legalEntity(), id: ID })).toEqual({ error: t.invalidInput });
    // A field of another object is unknown here too.
    expect(refusal(CreateRecord, legalEntity({ fields: { country: "MX", rfc: null, timezone: "UTC" } }))).toEqual({ error: t.invalidInput });
  });

  it("takes a new code only in its shape: upper-case letters, digits, «_» and «-», 1 to 64", () => {
    for (const ok of ["A", "LE-MX_01", "9", "A".repeat(64)]) expect(RECORD_CODE.test(ok), ok).toBe(true);
    for (const bad of ["", "le-mx", "-A", "_A", "A B", "Ñ", "A".repeat(65), "A\n"]) {
      expect(refusal(CreateRecord, legalEntity({ code: bad })), JSON.stringify(bad)).toEqual({ error: t.codeInvalid, field: "code" });
    }
  });

  it("checks the labels: Spanish required, both up to 200, no control characters", () => {
    expect(refusal(CreateRecord, legalEntity({ labels: { "es-MX": "  " } }))).toEqual({ error: t.labelRequired, field: "labels.es-MX" });
    expect(refusal(CreateRecord, legalEntity({ labels: { "es-MX": "x".repeat(201) } }))).toEqual({ error: t.labelTooLong, field: "labels.es-MX" });
    expect(refusal(CreateRecord, legalEntity({ labels: { "es-MX": "a\tb" } }))).toEqual({ error: t.labelInvalid, field: "labels.es-MX" });
    expect(refusal(CreateRecord, legalEntity({ labels: { "es-MX": "Bien", "en-US": "x".repeat(201) } }))).toEqual({ error: t.labelTooLong, field: "labels.en-US" });
    expect(refusal(CreateRecord, legalEntity({ labels: { "es-MX": "Bien", "fr-FR": "Bien" } }))).toEqual({ error: t.invalidInput });
  });

  it("takes real calendar days only, and an end that is not before the start", () => {
    expect(refusal(CreateRecord, legalEntity({ effectiveStart: "2026-02-31" }))).toEqual({ error: t.invalidDate, field: "effectiveStart" });
    expect(refusal(CreateRecord, legalEntity({ effectiveStart: "01/01/2026" }))).toEqual({ error: t.invalidDate, field: "effectiveStart" });
    expect(refusal(CreateRecord, legalEntity({ effectiveEnd: "2025-12-31" }))).toEqual({ error: t.invalidWindow, field: "effectiveEnd" });
    expect(CreateRecord.safeParse(legalEntity({ effectiveEnd: "2026-01-01" })).success).toBe(true);
  });

  it("checks each field by its type: required, text length, IANA zones, codes", () => {
    expect(refusal(CreateRecord, legalEntity({ fields: { country: "", rfc: null } }))).toEqual({ error: t.fieldRequired, field: "fields.country" });
    expect(refusal(CreateRecord, legalEntity({ fields: { country: "MX", rfc: "SHORT" } }))).toEqual({ error: t.textLength(12, 13), field: "fields.rfc" });
    expect(refusal(CreateRecord, location({ timezone: "Mars/Olympus" }))).toEqual({ error: t.timezoneInvalid, field: "fields.timezone" });
    expect(refusal(CreateRecord, location({ timezone: "posix/America/Mexico_City" }))).toEqual({ error: t.timezoneInvalid, field: "fields.timezone" });
    expect(refusal(CreateRecord, location({ timezone: "" }))).toEqual({ error: t.fieldRequired, field: "fields.timezone" });
    expect(refusal(CreateRecord, location({ postal_code: "12345678901" }))).toEqual({ error: t.textLength(null, 10), field: "fields.postal_code" });
    expect(CreateRecord.safeParse(location({ timezone: "UTC" })).success).toBe(true);
    // A reference travels by the referenced record's code (D58): bounded, never with surrounding spaces.
    const department = { object: "department", code: "D-NEW", labels: { "es-MX": "Nuevo" }, effectiveStart: "2026-01-01", effectiveEnd: null };
    const deptFields = { parent: null, legal_entity: null, business_unit: null, location: null, cost_center: null };
    expect(refusal(CreateRecord, { ...department, fields: { ...deptFields, parent: " ENG" } })).toEqual({ error: t.codeInvalid, field: "fields.parent" });
    expect(CreateRecord.safeParse({ ...department, fields: { ...deptFields, parent: "ENG", cost_center: "" } }).success).toBe(true);
  });
});

describe("UpdateRecord, SetRecordStatus and EndRecordValidity (D66)", () => {
  const update = { ...legalEntity(), recordId: ID, updatedAt: "2026-12-09 10:00:00.123456+00" } as Record<string, unknown>;
  delete update.code;

  it("takes an edit by id and version, and never a code: the code does not change", () => {
    expect(UpdateRecord.safeParse(update).success).toBe(true);
    expect(refusal(UpdateRecord, { ...update, code: "OTHER" })).toEqual({ error: t.invalidInput });
    expect(refusal(UpdateRecord, { ...update, recordId: "not-a-uuid" })).toEqual({ error: t.invalidInput, field: "recordId" });
  });

  it("takes a status or an end date, strictly", () => {
    const base = { object: "department", recordId: ID, updatedAt: "v1" };
    expect(SetRecordStatus.safeParse({ ...base, status: "inactive" }).success).toBe(true);
    expect(SetRecordStatus.safeParse({ ...base, status: "deleted" }).success).toBe(false);
    expect(SetRecordStatus.safeParse({ ...base, status: "active", code: "X" }).success).toBe(false);
    expect(EndRecordValidity.safeParse({ ...base, effectiveEnd: "2026-12-31" }).success).toBe(true);
    expect(EndRecordValidity.safeParse({ ...base, effectiveEnd: null }).success).toBe(false);
    expect(EndRecordValidity.safeParse({ ...base, object: "users", effectiveEnd: "2026-12-31" }).success).toBe(false);
  });
});

describe("the CSV of a foundation object (D66, 4c's engine)", () => {
  const enc = (text: string) => new TextEncoder().encode(text);
  const columns = mdfCsvColumns("legal_entity");
  const file = (...rows: string[]) => enc([columns.join(","), ...rows].join("\r\n") + "\r\n");

  it("names the fixed columns, then each field by its code, for every object", () => {
    expect(columns).toEqual([...MDF_CSV_FIXED_COLUMNS, "country", "rfc"]);
    for (const object of MDF_OBJECT_CODES) {
      expect(mdfCsvColumns(object)).toEqual([...MDF_CSV_FIXED_COLUMNS, ...mdfFields(object).map((f) => f.code)]);
    }
  });

  it("reads a valid file into rows, with its formulas unguarded and an empty end as none", () => {
    const read = parseMdfCsv("legal_entity", file("LE-1,'=Uno,One,active,2026-01-01,,MX,", "LE-2,Dos,,inactive,2026-01-01,2026-12-31,MX,ACM010101AAA"));
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(read.rows).toEqual([
      { line: 2, code: "LE-1", labels: { "es-MX": "=Uno", "en-US": "One" }, status: "active", effectiveStart: "2026-01-01", effectiveEnd: null, fields: { country: "MX", rfc: null } },
      { line: 3, code: "LE-2", labels: { "es-MX": "Dos" }, status: "inactive", effectiveStart: "2026-01-01", effectiveEnd: "2026-12-31", fields: { country: "MX", rfc: "ACM010101AAA" } },
    ]);
  });

  it("reports every problem of the file at once, by line and column, in line order", () => {
    const read = parseMdfCsv(
      "legal_entity",
      file("LE-1,Uno,,active,2026-01-01,,MX,", "LE-2,,,archived,2026-02-31,,,SHORT", "LE-1,Otra vez,,active,2026-01-01,,MX,", "LE-3,Tres,,active,2026-05-01,2026-04-30,MX,"),
    );
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.issues).toEqual([
      { line: 3, column: "label_es-MX", message: t.labelRequired },
      { line: 3, column: "status", message: messages.mdf.csv.invalidStatus },
      { line: 3, column: "effective_start", message: t.invalidDate },
      { line: 3, column: "country", message: t.fieldRequired },
      { line: 3, column: "rfc", message: t.textLength(12, 13) },
      { line: 4, column: "code", message: messages.mdf.csv.duplicateInFile(2) },
      { line: 5, column: "effective_end", message: t.invalidWindow },
    ]);
  });

  it("refuses a header that is not exactly the object's, and a row with another number of columns", () => {
    const wrong = parseMdfCsv("legal_entity", enc("code,label_es-MX\r\nLE-1,Uno\r\n"));
    expect(wrong).toEqual({ ok: false, issues: [{ line: 1, column: "", message: messages.mdf.csv.badHeader(columns.join(", ")) }] });
    const short = parseMdfCsv("legal_entity", file("LE-1,Uno,,active"));
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.issues).toEqual([{ line: 2, column: "", message: messages.mdf.csv.columnCount(4, columns.length) }]);
  });
});

describe("the portable form and the transport package (D58, D66)", () => {
  const record = {
    id: ID,
    tenant_id: ID,
    code: "D-1",
    labels: { "es-MX": "Uno", "en-US": "One" } as const,
    status: "active" as const,
    effectiveStart: "2026-01-01",
    effectiveEnd: null,
    fields: { cost_center: "CC-1", parent: "ENG", location: "LOC-1", legal_entity: null, business_unit: null },
  };

  it("carries the codes and leaves ids and the tenant behind, with the fields in the registry's order", () => {
    const portable = toPortable("department", record);
    expect(portable).toEqual({
      object: "department",
      code: "D-1",
      labels: { "es-MX": "Uno", "en-US": "One" },
      status: "active",
      effectiveStart: "2026-01-01",
      effectiveEnd: null,
      fields: { parent: "ENG", legal_entity: null, business_unit: null, location: "LOC-1", cost_center: "CC-1" },
    });
    expect(JSON.stringify(portable)).not.toContain(ID);
    expect(Object.keys(portable.fields)).toEqual(mdfFields("department").map((f) => f.code));
    expect(portableToCsvRow(portable)).toEqual(["D-1", "Uno", "One", "active", "2026-01-01", "", "ENG", "", "", "LOC-1", "CC-1"]);
  });

  it("takes a package of its format and refuses an id, a tenant, an unknown field or object", () => {
    const portable = toPortable("department", record);
    expect(MdfPackage.safeParse({ format: PORTABLE_FORMAT, records: [portable] }).success).toBe(true);
    expect(MdfPackage.safeParse({ format: "scaliahr.mdf/2", records: [portable] }).success).toBe(false);
    expect(MdfPackage.safeParse({ format: PORTABLE_FORMAT, records: [{ ...portable, id: ID }] }).success).toBe(false);
    expect(MdfPackage.safeParse({ format: PORTABLE_FORMAT, records: [portable], tenant_id: ID }).success).toBe(false);
    expect(MdfPackage.safeParse({ format: PORTABLE_FORMAT, records: [{ ...portable, fields: { ...portable.fields, parent_id: ID } }] }).success).toBe(false);
    expect(MdfPackage.safeParse({ format: PORTABLE_FORMAT, records: [{ ...portable, object: "users" }] }).success).toBe(false);
  });
});
