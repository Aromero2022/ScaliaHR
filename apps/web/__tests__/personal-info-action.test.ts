import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 9c PR 6d: "Actualizar información personal" is sent once, at the end of its
 * steps, and the Server Action validates the whole object with zod. A failed
 * validation returns the errors by field (messages from the schema only, D27)
 * and never reaches the actor lookup or the RPC.
 */

const USER_ID = "e0000000-0000-0000-0000-000000000001";
const mockGetUser = vi.fn();
const mockFrom = vi.fn();
const mockRpc = vi.fn();
const mockCan = vi.fn();
const mockReadFieldsInForce = vi.fn();
const mockAudit = vi.fn();
const mockLog = vi.fn();
const mockGetClaims = vi.fn();

vi.mock("@/lib/rate-limit", () => ({ limitWrite: vi.fn(async () => null), limitRead: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: mockGetUser }, from: mockFrom, rpc: mockRpc })),
}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => mockGetClaims() }));
vi.mock("@/lib/authz/can", () => ({ can: (...args: unknown[]) => mockCan(...args) }));
// D64 (PR 3d): the module is on; module-actions-guard.test.ts turns it off.
vi.mock("@/lib/tenant/module-enabled", () => ({ isModuleEnabled: async () => true }));
vi.mock("@/lib/ec/fields-in-force", () => ({ readFieldsInForce: (...args: unknown[]) => mockReadFieldsInForce(...args) }));
vi.mock("@/lib/audit/log", () => ({ writeAuditLog: (...args: unknown[]) => mockAudit(...args) }));
vi.mock("@/lib/log/logger", () => ({ log: (...args: unknown[]) => mockLog(...args) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { createCompensationChange, createJobChange, createPersonalInfoChange } from "@/app/(protected)/employees/[id]/actions";
import { messages } from "@/lib/i18n/es-MX";
import { ecFields, type EcTable } from "@/lib/ec/effective-record";

const t = messages.personalInfoForm;
const valid = {
  userId: USER_ID,
  startDate: "2026-11-27",
  firstName: "Ana",
  lastName: "López",
  personalEmail: "ana@example.com",
  country: "MX",
  eventReason: "Cambio de domicilio",
};

/** One row read with .select().eq().maybeSingle(). */
const single = (data: unknown, error: unknown = null) => ({
  select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data, error }) }) }),
});
// D66 (PR 5c): the event of the chosen reason, read by the action under RLS.
let reasonRead: ReturnType<typeof single>;

/**
 * D73: the record in force as ec_fields_in_force() gives it (lib/ec/fields-in-force.ts): the values of the
 * fields the actor sees and which they may edit. Every field seen and editable unless a test says otherwise.
 */
let recordInForce: Record<string, unknown> = {};
let readOnly: string[] = [];
let hidden: string[] = [];
function fieldsInForce(table: EcTable) {
  const columns = ecFields(table).map((f) => f.column);
  const visible = columns.filter((c) => !hidden.includes(c));
  const values = Object.fromEntries(Object.entries(recordInForce).filter(([c]) => visible.includes(c)));
  return { ok: true, fields: { startDate: null, values, visible: new Set(visible), editable: new Set(visible.filter((c) => !readOnly.includes(c))) } };
}
// D66 (PR 5e): the published configurations, read with .select().eq(): none, so the platform's rules apply.
const noPublishedConfig = () => ({ select: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ data: [], error: null }) }) });

beforeEach(() => {
  vi.clearAllMocks();
  mockGetUser.mockResolvedValue({ data: { user: { id: "auth-1" } } });
  reasonRead = single({ event: "DATA_CHANGE", workflow_code: null });
  recordInForce = {};
  readOnly = [];
  hidden = [];
  mockFrom.mockImplementation((table: string) =>
    table === "event_reasons"
      ? reasonRead
      : table === "mdf_config_versions"
        ? noPublishedConfig()
        : single({ id: "actor-1", tenant_id: "t1" }),
  );
  mockCan.mockResolvedValue({ allowed: true });
  mockReadFieldsInForce.mockImplementation(async (table: EcTable) => fieldsInForce(table));
  mockGetClaims.mockResolvedValue({ userId: "auth-1", tenantId: "t1", aal: "aal2" });
  mockRpc.mockResolvedValue({ data: "rec-1", error: null });
});

describe("createPersonalInfoChange validates the whole object (9c PR 6d)", () => {
  it("returns the errors of every step by field, in Spanish, and calls nothing else", async () => {
    const result = await createPersonalInfoChange({ ...valid, firstName: "", personalEmail: "a@b", eventReason: "" });
    expect(result).toEqual({
      success: false,
      error: t.fixFields,
      fieldErrors: { firstName: t.required, personalEmail: t.invalidEmail, eventReason: "Motivo requerido" },
    });
    expect(mockGetUser).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("keeps the earlier single message for an error that no field shows (the employee's id)", async () => {
    const result = await createPersonalInfoChange({ ...valid, userId: "not-an-id" });
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("fieldErrors");
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("leaves out of fieldErrors an error that no field shows when fields fail too", async () => {
    const result = await createPersonalInfoChange({ ...valid, userId: "not-an-id", firstName: "" });
    expect(result).toEqual({ success: false, error: t.fixFields, fieldErrors: { firstName: t.required } });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("asks AAL2 before the permission, whatever the token's rbp_admin says (D63, G4)", async () => {
    mockGetClaims.mockResolvedValue({ userId: "auth-1", tenantId: "t1", aal: "aal1" });
    const result = await createPersonalInfoChange(valid);
    expect(result).toEqual({ success: false, error: "Verifica tu identidad con MFA para cambiar datos de empleados" });
    expect(mockCan).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("saves a valid object with one RPC", async () => {
    const result = await createPersonalInfoChange(valid);
    expect(result).toEqual({ success: true, data: { id: "rec-1", pending: false } });
    expect(mockRpc).toHaveBeenCalledTimes(1);
    expect(mockRpc).toHaveBeenCalledWith("insert_effective_record", expect.objectContaining({ p_table: "ec_personal_information", p_user_id: USER_ID }));
  });
});

describe("every EC write asks AAL2 before the permission (D63, G4)", () => {
  const MFA = "Verifica tu identidad con MFA para cambiar datos de empleados";
  const writes = {
    job: () => createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "Promoción" }),
    pay: () => createCompensationChange({ userId: USER_ID, startDate: "2026-11-27", baseSalary: 1000, currency: "MXN", eventReason: "Ajuste" }),
    personal: () => createPersonalInfoChange(valid),
  };

  for (const [name, write] of Object.entries(writes)) {
    it(`${name}: refused at AAL1 and without a session's claims, before can() and the RPC`, async () => {
      for (const claims of [{ userId: "auth-1", tenantId: "t1", aal: "aal1" }, null]) {
        mockGetClaims.mockResolvedValue(claims);
        expect(await write()).toEqual({ success: false, error: MFA });
      }
      expect(mockCan).not.toHaveBeenCalled();
      expect(mockRpc).not.toHaveBeenCalled();
    });
  }
});

describe("every EC write asks can() for the person before the record in force and the RPC (D63, D73)", () => {
  const writes = {
    job: [() => createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "Promoción" }), "Sin permiso para gestionar empleados"],
    pay: [
      () => createCompensationChange({ userId: USER_ID, startDate: "2026-11-27", baseSalary: 1000, currency: "MXN", eventReason: "Ajuste" }),
      "Sin permiso para gestionar sueldos",
    ],
    personal: [() => createPersonalInfoChange(valid), "Sin permiso para gestionar empleados"],
  } as const;

  for (const [name, [write, refusal]] of Object.entries(writes)) {
    it(`${name}: refused when can() says no, before the record in force and the RPC`, async () => {
      mockCan.mockResolvedValue({ allowed: false });
      expect(await write()).toEqual({ success: false, error: refusal });
      expect(mockCan).toHaveBeenCalledWith(expect.anything(), name === "pay" ? "ec.manage_compensation" : "ec.manage_employees", "edit", USER_ID);
      expect(mockReadFieldsInForce).not.toHaveBeenCalled();
      expect(mockRpc).not.toHaveBeenCalled();
    });
  }
});

describe("every EC write refuses free text as the employee's id", () => {
  const writes = {
    job: () => createJobChange({ userId: "check-any", startDate: "2026-11-27", jobTitle: "Analista", eventReason: "Promoción" }),
    pay: () => createCompensationChange({ userId: "check-any", startDate: "2026-11-27", baseSalary: 1000, currency: "MXN", eventReason: "Ajuste" }),
    personal: () => createPersonalInfoChange({ ...valid, userId: "check-any" }),
  };

  for (const [name, write] of Object.entries(writes)) {
    it(`${name}: refused before can() and the RPC`, async () => {
      expect((await write()).success).toBe(false);
      expect(mockCan).not.toHaveBeenCalled();
      expect(mockRpc).not.toHaveBeenCalled();
    });
  }
});

describe("each form takes the reasons of its events only (D66, PR 5c, decision 10)", () => {
  const job = () => createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "ANNUAL_REVIEW" });
  const pay = () => createCompensationChange({ userId: USER_ID, startDate: "2026-11-27", baseSalary: 1000, currency: "MXN", eventReason: "TRANSFER" });

  it("a job change with a pay reason, and a pay change with a transfer reason, are refused before the RPC", async () => {
    reasonRead = single({ event: "PAY_CHANGE", workflow_code: null });
    expect(await job()).toEqual({ success: false, error: messages.eventReasons.notForThisChange, field: "eventReason" });
    reasonRead = single({ event: "TRANSFER", workflow_code: null });
    expect(await pay()).toEqual({ success: false, error: messages.eventReasons.notForThisChange, field: "eventReason" });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("personal data takes DATA_CHANGE only; another event goes back to the reason's field", async () => {
    reasonRead = single({ event: "PROMOTION", workflow_code: null });
    expect(await createPersonalInfoChange(valid)).toEqual({
      success: false,
      error: t.fixFields,
      fieldErrors: { eventReason: messages.eventReasons.notForThisChange },
    });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("a reason without an event (legacy) and a code that is no reason are refused", async () => {
    reasonRead = single({ event: null, workflow_code: null });
    expect(await job()).toEqual({ success: false, error: messages.eventReasons.notForThisChange, field: "eventReason" });
    reasonRead = single(null);
    expect(await job()).toEqual({ success: false, error: messages.eventReasons.notCurrent, field: "eventReason" });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("a reason that cannot be read is a failure with the request id, never the field's text, and nothing is written", async () => {
    reasonRead = single(null, { message: "boom", code: "XX000" });
    const result = await createPersonalInfoChange(valid);
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("fieldErrors");
    // The job change too: a failed read names no field.
    reasonRead = single(null, { message: "boom", code: "XX000" });
    expect(await job()).not.toHaveProperty("field");
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("the database's refusals read as the reason's: another event (ec.event_not_allowed), not active or valid (mdf.reference_not_valid)", async () => {
    reasonRead = single({ event: "JOB_CHANGE", workflow_code: null });
    mockRpc.mockResolvedValueOnce({ data: null, error: { code: "23514", message: "ec.event_not_allowed", details: "event_reason", hint: "PAY_CHANGE" } });
    expect(await job()).toEqual({ success: false, error: messages.eventReasons.notForThisChange, field: "eventReason" });
    mockRpc.mockResolvedValueOnce({ data: null, error: { code: "23514", message: "mdf.reference_not_valid", details: "event_reason", hint: "event_reason" } });
    expect(await job()).toEqual({ success: false, error: messages.eventReasons.notCurrent, field: "eventReason" });
  });
});

describe("a change sends the fields the actor may edit; the database carries the rest (PR 127, D73)", () => {
  const JOB_IN_FORCE = {
    job_title: "Analista",
    position_id: "aa000000-0000-0000-0000-000000000001",
    department_id: "aa000000-0000-0000-0000-000000000002",
    location_id: "aa000000-0000-0000-0000-000000000003",
    job_classification_id: null,
    manager_id: "aa000000-0000-0000-0000-000000000004",
  };
  const sent = () => (mockRpc.mock.calls[0][1] as { p_data: Record<string, unknown> }).p_data;
  const auditDiff = () => (mockAudit.mock.calls[0][0] as { diff: Record<string, unknown> }).diff;

  it("reads the record in force on the change's date, over the employee", async () => {
    await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "PROMOTION" });
    expect(mockReadFieldsInForce).toHaveBeenCalledWith("ec_job_information", USER_ID, "2026-11-27", "ec.job_change");
  });

  it("a change of title only sends the title and its reason: the database carries every other field", async () => {
    recordInForce = JOB_IN_FORCE;
    const result = await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista Sr", eventReason: "PROMOTION" });
    expect(result).toEqual({ success: true, data: { id: "rec-1", pending: false } });
    expect(sent()).toEqual({ job_title: "Analista Sr", event_reason: "PROMOTION" });
  });

  it("a field the form sends goes on top, and null clears it", async () => {
    recordInForce = JOB_IN_FORCE;
    const manager = "aa000000-0000-0000-0000-000000000009";
    await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", managerId: manager, locationId: null, eventReason: "TRANSFER" });
    expect(sent()).toEqual({ job_title: "Analista", manager_id: manager, location_id: null, event_reason: "TRANSFER" });
  });

  it("a value for a field the actor sees but may not edit is ignored: not sent nor audited, its name (never its value) logged, and the change goes on", async () => {
    recordInForce = JOB_IN_FORCE;
    readOnly = ["manager_id"];
    const forged = "aa000000-0000-0000-0000-000000000099";
    const result = await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", managerId: forged, eventReason: "PROMOTION" });
    expect(result).toEqual({ success: true, data: { id: "rec-1", pending: false } });
    expect(sent()).toEqual({ job_title: "Analista", event_reason: "PROMOTION" });
    expect(auditDiff()).not.toHaveProperty("managerId");
    expect(auditDiff()).toMatchObject({ jobTitle: "Analista", eventReason: "PROMOTION" });
    expect(mockLog).toHaveBeenCalledWith("warn", "ec.job_change.fields_ignored", { userId: USER_ID, fields: ["manager_id"] }, expect.anything());
    expect(JSON.stringify(mockLog.mock.calls)).not.toContain(forged);
  });

  it("a value for a field the actor may not see is ignored the same way", async () => {
    recordInForce = JOB_IN_FORCE;
    hidden = ["position_id"];
    const forged = "aa000000-0000-0000-0000-000000000098";
    expect((await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", positionId: forged, eventReason: "PROMOTION" })).success).toBe(true);
    expect(sent()).not.toHaveProperty("position_id");
    expect(JSON.stringify([mockLog.mock.calls, mockAudit.mock.calls])).not.toContain(forged);
  });

  it("a job title the actor may edit is required; one they may not edit is not, and the one in force stays", async () => {
    recordInForce = JOB_IN_FORCE;
    expect(await createJobChange({ userId: USER_ID, startDate: "2026-11-27", eventReason: "PROMOTION" })).toEqual({ success: false, error: "Título de puesto requerido" });
    expect(mockRpc).not.toHaveBeenCalled();
    readOnly = ["job_title"];
    expect((await createJobChange({ userId: USER_ID, startDate: "2026-11-27", eventReason: "PROMOTION" })).success).toBe(true);
    expect(sent()).toEqual({ event_reason: "PROMOTION" });
  });

  it("a block the actor may not write (no answer from the database) is refused before the RPC", async () => {
    mockReadFieldsInForce.mockResolvedValueOnce({ ok: true, fields: null });
    expect(await createCompensationChange({ userId: USER_ID, startDate: "2026-11-27", baseSalary: 1000, currency: "MXN", eventReason: "Ajuste" })).toEqual({
      success: false,
      error: "Sin permiso para gestionar sueldos",
    });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("the database's refusal of fields (42501 with the columns) reads as the fields'", async () => {
    recordInForce = JOB_IN_FORCE;
    mockRpc.mockResolvedValueOnce({ data: null, error: { code: "42501", message: "Not authorized", details: "manager_id,location_id" } });
    const result = await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "PROMOTION" });
    expect(result).toEqual({ success: false, error: messages.ecFields.notPermitted([messages.fields.manager, messages.fields.location]) });
  });

  it("pay sends the salary and currency; pay group, bonus and frequency stay as the database carries them", async () => {
    recordInForce = { currency: "MXN", base_salary: 1000, frequency: "biweekly", bonus_target: 10, pay_group: "PG1" };
    reasonRead = single({ event: "PAY_CHANGE", workflow_code: null });
    await createCompensationChange({ userId: USER_ID, startDate: "2026-11-27", baseSalary: 2000, currency: "MXN", eventReason: "PAY_CHANGE" });
    expect(sent()).toEqual({ base_salary: 2000, currency: "MXN", event_reason: "PAY_CHANGE" });
  });

  it("salary and currency the actor may not edit are neither required nor sent", async () => {
    recordInForce = { currency: "MXN", base_salary: 1000 };
    readOnly = ["base_salary", "currency"];
    reasonRead = single({ event: "PAY_CHANGE", workflow_code: null });
    expect((await createCompensationChange({ userId: USER_ID, startDate: "2026-11-27", bonusTargetPct: 15, eventReason: "PAY_CHANGE" })).success).toBe(true);
    expect(sent()).toEqual({ bonus_target: 15, event_reason: "PAY_CHANGE" });
  });

  it("personal data sends what the form changed, and an empty text clears the field", async () => {
    recordInForce = { first_name: "Ana", last_name: "López", national_id: "CURP1", tax_id: "RFC1", phone: "555", country: "MX" };
    await createPersonalInfoChange({ ...valid, phone: "" });
    expect(sent()).toEqual({ first_name: "Ana", last_name: "López", personal_email: "ana@example.com", phone: null, country: "MX", event_reason: "Cambio de domicilio" });
  });

  it("a name the actor may edit is required by field; a name or country they may not edit is not", async () => {
    recordInForce = { first_name: "Ana", last_name: "López", country: "MX" };
    const { firstName: _f, country: _c, ...rest } = valid;
    expect(await createPersonalInfoChange(rest)).toEqual({ success: false, error: t.fixFields, fieldErrors: { firstName: t.required, country: t.required } });
    expect(mockRpc).not.toHaveBeenCalled();
    readOnly = ["first_name", "country"];
    expect((await createPersonalInfoChange(rest)).success).toBe(true);
    expect(sent()).not.toHaveProperty("first_name");
    expect(sent()).not.toHaveProperty("country");
  });

  it("a record in force that cannot be read is the read's own text (already logged with the request id), and nothing is written", async () => {
    mockReadFieldsInForce.mockResolvedValueOnce({ ok: false, failed: "No se pudo leer (ref 1234)" });
    const result = await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "PROMOTION" });
    expect(result).toEqual({ success: false, error: "No se pudo leer (ref 1234)" });
    expect(mockRpc).not.toHaveBeenCalled();
  });
});
