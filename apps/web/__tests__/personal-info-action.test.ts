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
const mockCanFields = vi.fn();
const mockGetClaims = vi.fn();

vi.mock("@/lib/rate-limit", () => ({ limitWrite: vi.fn(async () => null), limitRead: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: mockGetUser }, from: mockFrom, rpc: mockRpc })),
}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => mockGetClaims() }));
vi.mock("@/lib/authz/can", () => ({
  can: (...args: unknown[]) => mockCan(...args),
  canFields: (...args: unknown[]) => mockCanFields(...args),
}));
vi.mock("@/lib/audit/log", () => ({ writeAuditLog: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { createCompensationChange, createJobChange, createPersonalInfoChange } from "@/app/(protected)/employees/[id]/actions";
import { messages } from "@/lib/i18n/es-MX";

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

/** #127: the record in force, read with .select().eq().lte().order().order().limit().maybeSingle(). */
const inForce = (data: Record<string, unknown> | null) => {
  const chain = { eq: vi.fn(), lte: vi.fn(), order: vi.fn(), limit: vi.fn(), maybeSingle: vi.fn().mockResolvedValue({ data, error: null }) };
  for (const step of ["eq", "lte", "order", "limit"] as const) chain[step].mockReturnValue(chain);
  return { select: vi.fn().mockReturnValue(chain) };
};
let recordInForce: Record<string, unknown> | null = null;
// D66 (PR 5e): the published configurations, read with .select().eq(): none, so the platform's rules apply.
const noPublishedConfig = () => ({ select: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ data: [], error: null }) }) });
const EC_TABLES = new Set(["ec_job_information", "ec_compensation", "ec_personal_information"]);

beforeEach(() => {
  vi.clearAllMocks();
  mockGetUser.mockResolvedValue({ data: { user: { id: "auth-1" } } });
  reasonRead = single({ event: "DATA_CHANGE", workflow_code: null });
  recordInForce = null;
  mockFrom.mockImplementation((table: string) =>
    table === "event_reasons"
      ? reasonRead
      : table === "mdf_config_versions"
        ? noPublishedConfig()
        : EC_TABLES.has(table)
          ? inForce(recordInForce)
          : single({ id: "actor-1", tenant_id: "t1" }),
  );
  mockCan.mockResolvedValue({ allowed: true });
  // Every field allowed unless a test says otherwise.
  mockCanFields.mockImplementation(async (_actor: string, _key: string, _action: string, _target: string, keys: string[]) => new Set(keys));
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

describe("a change starts from the record in force on its date (#127)", () => {
  const JOB_IN_FORCE = {
    id: "old-1",
    tenant_id: "t1",
    user_id: USER_ID,
    start_date: "2026-01-01",
    end_date: null,
    sequence: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    job_title: "Analista",
    position_id: "aa000000-0000-0000-0000-000000000001",
    department_id: "aa000000-0000-0000-0000-000000000002",
    location_id: "aa000000-0000-0000-0000-000000000003",
    job_classification_id: null,
    manager_id: "aa000000-0000-0000-0000-000000000004",
    event_reason: "HIRE",
  };
  const sent = () => (mockRpc.mock.calls[0][1] as { p_data: Record<string, unknown> }).p_data;

  it("a change of title only keeps the manager and every other field, never the old reason or dates", async () => {
    recordInForce = JOB_IN_FORCE;
    const result = await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista Sr", eventReason: "PROMOTION" });
    expect(result).toEqual({ success: true, data: { id: "rec-1", pending: false } });
    expect(sent()).toEqual({
      job_title: "Analista Sr",
      position_id: JOB_IN_FORCE.position_id,
      department_id: JOB_IN_FORCE.department_id,
      location_id: JOB_IN_FORCE.location_id,
      job_classification_id: null,
      manager_id: JOB_IN_FORCE.manager_id,
      event_reason: "PROMOTION",
    });
  });

  it("a field the form sends goes on top, and null clears it", async () => {
    recordInForce = JOB_IN_FORCE;
    const manager = "aa000000-0000-0000-0000-000000000009";
    await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", managerId: manager, locationId: null, eventReason: "TRANSFER" });
    expect(sent()).toMatchObject({ manager_id: manager, location_id: null, department_id: JOB_IN_FORCE.department_id });
  });

  it("asks can() for each field with its table in front, over the employee", async () => {
    recordInForce = JOB_IN_FORCE;
    await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "PROMOTION" });
    expect(mockCanFields).toHaveBeenCalledWith(
      "actor-1",
      "ec.manage_employees",
      "edit",
      USER_ID,
      expect.arrayContaining(["ec_job_information.manager_id", "ec_job_information.job_title"]),
    );
    expect(mockCanFields.mock.calls[0][4]).not.toContain("ec_job_information.event_reason");
  });

  it("a field the caller may not write is neither carried nor sent: the change is refused before the RPC", async () => {
    recordInForce = JOB_IN_FORCE;
    mockCanFields.mockImplementation(async (_a: string, _k: string, _ac: string, _t: string, keys: string[]) =>
      new Set(keys.filter((key) => key !== "ec_job_information.manager_id")),
    );
    const result = await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "PROMOTION" });
    expect(result).toEqual({ success: false, error: messages.ecFields.notPermitted([messages.fields.manager]) });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("an empty field the caller may not write is left out, and the change goes on", async () => {
    recordInForce = { ...JOB_IN_FORCE, manager_id: null };
    mockCanFields.mockImplementation(async (_a: string, _k: string, _ac: string, _t: string, keys: string[]) =>
      new Set(keys.filter((key) => key !== "ec_job_information.manager_id")),
    );
    expect((await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "PROMOTION" })).success).toBe(true);
    expect(sent()).not.toHaveProperty("manager_id");
  });

  it("the database's refusal of fields (42501 with the columns) reads as the fields'", async () => {
    recordInForce = JOB_IN_FORCE;
    mockRpc.mockResolvedValueOnce({ data: null, error: { code: "42501", message: "Not authorized", details: "manager_id,location_id" } });
    const result = await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "PROMOTION" });
    expect(result).toEqual({ success: false, error: messages.ecFields.notPermitted([messages.fields.manager, messages.fields.location]) });
  });

  it("pay keeps its pay group, bonus and frequency when only the salary changes", async () => {
    recordInForce = { id: "c-1", currency: "MXN", base_salary: 1000, frequency: "biweekly", bonus_target: 10, pay_group: "PG1", event_reason: "HIRE" };
    reasonRead = single({ event: "PAY_CHANGE", workflow_code: null });
    await createCompensationChange({ userId: USER_ID, startDate: "2026-11-27", baseSalary: 2000, currency: "MXN", eventReason: "PAY_CHANGE" });
    expect(sent()).toEqual({ base_salary: 2000, currency: "MXN", frequency: "biweekly", bonus_target: 10, pay_group: "PG1", event_reason: "PAY_CHANGE" });
  });

  it("personal data keeps the fields the form does not show, and an empty text clears the field", async () => {
    recordInForce = { id: "p-1", first_name: "Ana", last_name: "López", national_id: "CURP1", tax_id: "RFC1", phone: "555", country: "MX" };
    await createPersonalInfoChange({ ...valid, phone: "" });
    expect(sent()).toMatchObject({ national_id: "CURP1", tax_id: "RFC1", phone: null, personal_email: "ana@example.com" });
  });

  it("a record in force that cannot be read is a failure with the request id, and nothing is written", async () => {
    mockFrom.mockImplementation((table: string) => {
      if (table === "event_reasons") return reasonRead;
      if (!EC_TABLES.has(table)) return single({ id: "actor-1", tenant_id: "t1" });
      const chain = inForce(null);
      const builder = chain.select();
      builder.maybeSingle.mockResolvedValue({ data: null, error: { message: "boom", code: "XX000" } });
      return chain;
    });
    const result = await createJobChange({ userId: USER_ID, startDate: "2026-11-27", jobTitle: "Analista", eventReason: "PROMOTION" });
    expect(result.success).toBe(false);
    expect(mockRpc).not.toHaveBeenCalled();
  });
});
