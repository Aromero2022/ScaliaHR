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
const mockGetClaims = vi.fn();

vi.mock("@/lib/rate-limit", () => ({ limitWrite: vi.fn(async () => null), limitRead: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: mockGetUser }, from: mockFrom, rpc: mockRpc })),
}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => mockGetClaims() }));
vi.mock("@/lib/authz/can", () => ({ can: (...args: unknown[]) => mockCan(...args) }));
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

beforeEach(() => {
  vi.clearAllMocks();
  mockGetUser.mockResolvedValue({ data: { user: { id: "auth-1" } } });
  reasonRead = single({ event: "DATA_CHANGE" });
  mockFrom.mockImplementation((table: string) => (table === "event_reasons" ? reasonRead : single({ id: "actor-1", tenant_id: "t1" })));
  mockCan.mockResolvedValue({ allowed: true });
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
    expect(result).toEqual({ success: true, data: { id: "rec-1" } });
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
    reasonRead = single({ event: "PAY_CHANGE" });
    expect(await job()).toEqual({ success: false, error: messages.eventReasons.notForThisChange, field: "eventReason" });
    reasonRead = single({ event: "TRANSFER" });
    expect(await pay()).toEqual({ success: false, error: messages.eventReasons.notForThisChange, field: "eventReason" });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("personal data takes DATA_CHANGE only; another event goes back to the reason's field", async () => {
    reasonRead = single({ event: "PROMOTION" });
    expect(await createPersonalInfoChange(valid)).toEqual({
      success: false,
      error: t.fixFields,
      fieldErrors: { eventReason: messages.eventReasons.notForThisChange },
    });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("a reason without an event (legacy) and a code that is no reason are refused", async () => {
    reasonRead = single({ event: null });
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
    reasonRead = single({ event: "JOB_CHANGE" });
    mockRpc.mockResolvedValueOnce({ data: null, error: { code: "23514", message: "ec.event_not_allowed", details: "event_reason", hint: "PAY_CHANGE" } });
    expect(await job()).toEqual({ success: false, error: messages.eventReasons.notForThisChange, field: "eventReason" });
    mockRpc.mockResolvedValueOnce({ data: null, error: { code: "23514", message: "mdf.reference_not_valid", details: "event_reason", hint: "event_reason" } });
    expect(await job()).toEqual({ success: false, error: messages.eventReasons.notCurrent, field: "eventReason" });
  });
});
