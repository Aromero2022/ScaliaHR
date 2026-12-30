import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D66 (Phase 11 PR 5h, decision 12): the EC actions send a change whose
 * reason has a workflow for approval (ec_pending_change_submit, through
 * lib/ec/pending-change.ts) instead of writing it, and write a change whose
 * reason has none as before. A refusal of the submit is explained as the
 * immediate path's error is; the schemas are strict. The database side is
 * tested against the local database in ec-pending-changes.test.ts.
 */

const USER_ID = "e0000000-0000-0000-0000-000000000001";
const mockGetUser = vi.fn();
const mockFrom = vi.fn();
const mockRpc = vi.fn();
const mockSubmit = vi.fn();
const mockAudit = vi.fn();

vi.mock("@/lib/rate-limit", () => ({ limitWrite: vi.fn(async () => null), limitRead: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: mockGetUser }, from: mockFrom, rpc: mockRpc })),
}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: async () => ({ userId: "auth-1", tenantId: "t1", aal: "aal2" }) }));
vi.mock("@/lib/authz/can", () => ({ can: async () => ({ allowed: true }) }));
// D64 (PR 3d): the module is on; module-actions-guard.test.ts turns it off.
vi.mock("@/lib/tenant/module-enabled", () => ({ isModuleEnabled: async () => true }));
// D73: nothing in force, every field seen and editable (the database's own reading is tested in ec-field-carry.test.ts).
vi.mock("@/lib/ec/fields-in-force", async () => {
  const { ecFields } = await import("@/lib/ec/effective-record");
  return {
    readFieldsInForce: async (table: "ec_job_information" | "ec_compensation" | "ec_personal_information") => {
      const columns = new Set(ecFields(table).map((f) => f.column));
      return { ok: true, fields: { startDate: null, values: {}, visible: columns, editable: columns } };
    },
  };
});
vi.mock("@/lib/audit/log", () => ({ writeAuditLog: (...args: unknown[]) => mockAudit(...args) }));
vi.mock("@/lib/ec/pending-change", () => ({ submitPendingChange: (...args: unknown[]) => mockSubmit(...args) }));

import { createCompensationChange, createJobChange, createPersonalInfoChange } from "@/app/(protected)/employees/[id]/actions";
import { messages } from "@/lib/i18n/es-MX";

const single = (data: unknown, error: unknown = null) => ({
  select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data, error }) }) }),
});
const noPublishedConfig = () => ({ select: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ data: [], error: null }) }) });

let reason: { event: string; workflow_code: string | null };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetUser.mockResolvedValue({ data: { user: { id: "auth-1" } } });
  reason = { event: "JOB_CHANGE", workflow_code: "cambio-puesto" };
  mockFrom.mockImplementation((table: string) =>
    table === "event_reasons"
      ? single(reason)
      : table === "mdf_config_versions"
        ? noPublishedConfig()
        : single({ id: "actor-1", tenant_id: "t1" }),
  );
  mockRpc.mockResolvedValue({ data: "rec-1", error: null });
  mockSubmit.mockResolvedValue({ kind: "sent", requestId: "req-1" });
});

const job = (extra: Record<string, unknown> = {}) =>
  createJobChange({ userId: USER_ID, startDate: "2027-01-15", jobTitle: "Gerente", eventReason: "R-PUESTO", ...extra } as Parameters<typeof createJobChange>[0]);

describe("a reason with a workflow sends the change for approval", () => {
  it("job: submitted with the record built on the server, no immediate write and no audit of its own", async () => {
    expect(await job()).toEqual({ success: true, data: { id: "req-1", pending: true } });
    expect(mockSubmit).toHaveBeenCalledWith({
      table: "ec_job_information",
      userId: USER_ID,
      data: expect.objectContaining({ job_title: "Gerente", event_reason: "R-PUESTO" }),
      startDate: "2027-01-15",
      event: "ec.job_change",
    });
    expect(mockRpc).not.toHaveBeenCalled();
    // The database audits it in the submit's transaction (EC_PENDING_CHANGE_SUBMITTED).
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("pay and personal data: the same", async () => {
    reason = { event: "PAY_CHANGE", workflow_code: "sueldo" };
    expect(await createCompensationChange({ userId: USER_ID, startDate: "2027-01-15", baseSalary: 1000, currency: "MXN", eventReason: "R-SUELDO" })).toEqual({
      success: true,
      data: { id: "req-1", pending: true },
    });
    reason = { event: "DATA_CHANGE", workflow_code: "datos" };
    expect(
      await createPersonalInfoChange({ userId: USER_ID, startDate: "2027-01-15", firstName: "Ana", lastName: "Luna", country: "MX", eventReason: "R-DATOS" }),
    ).toEqual({ success: true, data: { id: "req-1", pending: true } });
    expect(mockSubmit.mock.calls.map(([call]) => (call as { table: string }).table)).toEqual(["ec_compensation", "ec_personal_information"]);
    expect(mockRpc).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("a refusal of the submit is explained as the immediate path's: fields, later record, reason, picklist code", async () => {
    mockSubmit.mockResolvedValueOnce({ kind: "refused", refusal: { code: "42501", message: "Not authorized", details: "manager_id", hint: null } });
    const fields = await job();
    expect(fields).toMatchObject({ success: false });
    expect((fields as { error: string }).error).toContain("«");

    mockSubmit.mockResolvedValueOnce({ kind: "refused", refusal: { code: "22023", message: "A record starts after", details: "later_record", hint: null } });
    expect(await job()).toEqual({ success: false, error: messages.ecFields.startsBeforeARecord });

    mockSubmit.mockResolvedValueOnce({ kind: "refused", refusal: { code: "23514", message: "mdf.reference_not_valid", details: "event_reason", hint: "event_reason" } });
    expect(await job()).toEqual({ success: false, error: messages.eventReasons.notCurrent, field: "eventReason" });

    mockSubmit.mockResolvedValueOnce({ kind: "refused", refusal: { code: "23514", message: "ec.event_not_allowed", details: null, hint: null } });
    expect(await job()).toEqual({ success: false, error: messages.eventReasons.notForThisChange, field: "eventReason" });
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("a failure of the submit shows its own text (an engine's code, or safeError's with the request id)", async () => {
    mockSubmit.mockResolvedValueOnce({ kind: "failed", userMessage: messages.workflowErrors.alreadyOpen });
    expect(await job()).toEqual({ success: false, error: messages.workflowErrors.alreadyOpen });
  });
});

describe("a reason without a workflow writes at once, as before", () => {
  it("one RPC to insert_effective_record and its audit entry; nothing is submitted", async () => {
    reason = { event: "JOB_CHANGE", workflow_code: null };
    expect(await job()).toEqual({ success: true, data: { id: "rec-1", pending: false } });
    expect(mockRpc).toHaveBeenCalledWith("insert_effective_record", expect.objectContaining({ p_table: "ec_job_information", p_user_id: USER_ID }));
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "ec.job_change", entityId: "rec-1" }));
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it("a reason given a workflow after the action read it: the database refuses the write, and the person is told to send it again", async () => {
    reason = { event: "JOB_CHANGE", workflow_code: null };
    mockRpc.mockResolvedValueOnce({ data: null, error: { code: "P0001", message: "ec_pending.approval_required", details: null, hint: null } });
    expect(await job()).toEqual({ success: false, error: messages.ecPending.approvalRequired });
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

describe("the schemas are strict", () => {
  it("an unknown key is refused before anything is read or written", async () => {
    const result = await job({ approved: true });
    expect(result.success).toBe(false);
    expect(mockGetUser).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
    expect((await createCompensationChange({ userId: USER_ID, startDate: "2027-01-15", baseSalary: 1, currency: "MXN", eventReason: "R", extra: 1 } as never)).success).toBe(false);
    expect((await createPersonalInfoChange({ userId: USER_ID, startDate: "2027-01-15", firstName: "A", lastName: "B", country: "MX", eventReason: "R", extra: 1 } as never)).success).toBe(false);
    expect(mockSubmit).not.toHaveBeenCalled();
  });
});
