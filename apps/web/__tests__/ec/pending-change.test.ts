import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";

/**
 * D66 (Phase 11 PR 5h): lib/ec/pending-change.ts sends a change for approval
 * in a transaction with the session's claims (AAL2 included), parses what the
 * database returns with zod, and turns the codes it raises into their text.
 * Every ec_pending.* code the migrations raise has its text, but the submit's
 * own sentinel, which never leaves the database.
 */

const queryRaw = vi.fn();
const asSession = vi.fn((_scope: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: queryRaw, $executeRaw: vi.fn() }));
const safeError = vi.fn(async (_event: string, _error: unknown, fallback?: string) => `${fallback ?? "Error"} Código: req-1`);
const getClaims = vi.fn();
vi.mock("@/lib/workflows/engine", () => ({ asSession: (...a: [unknown, (tx: unknown) => unknown]) => asSession(...a) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...a: [string, unknown, string?]) => safeError(...a) }));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => getClaims() }));
const picklistLabel = vi.fn((picklist: string, code: string) => `${picklist}:${code}`);
const reasonLabel = vi.fn((code: string) => `Motivo ${code}`);
const labelers = { picklistError: null as string | null };
vi.mock("@/lib/picklists/read", () => ({
  getPicklistLabeler: async () => ({ label: (p: string, c: string) => picklistLabel(p, c), error: labelers.picklistError }),
}));
vi.mock("@/lib/event-reasons/read", () => ({ getEventReasonLabeler: async () => ({ label: (c: string) => reasonLabel(c), error: null }) }));

import { Prisma } from "@/lib/db/tenant-client";
import {
  EC_PENDING_ERROR_MESSAGES,
  loadPendingBlocks,
  loadPendingChange,
  pendingChangeView,
  submitPendingChange,
  type PendingChangeRow,
} from "@/lib/ec/pending-change";
import { messages } from "@/lib/i18n/es-MX";

const REQUEST = "a1000000-0000-0000-0000-000000000001";
const PENDING = "a2000000-0000-0000-0000-000000000002";
const input = { table: "ec_job_information" as const, userId: "e0000000-0000-0000-0000-000000000001", data: { job_title: "Gerente" }, startDate: "2027-01-15", event: "ec.job_change" };
const rawError = (code: string, message: string) =>
  new Prisma.PrismaClientKnownRequestError("Raw query failed", { code: "P2010", clientVersion: "test", meta: { code, message } });

beforeEach(() => {
  queryRaw.mockReset();
  asSession.mockClear();
  safeError.mockClear();
  getClaims.mockResolvedValue({ userId: "auth-1", tenantId: "t1", aal: "aal2" });
});

describe("submitPendingChange", () => {
  it("runs the submit with the session's claims and AAL2, and returns the request", async () => {
    queryRaw.mockResolvedValueOnce([{ r: { request_id: REQUEST, pending_id: PENDING } }]);
    expect(await submitPendingChange(input)).toEqual({ kind: "sent", requestId: REQUEST });
    expect(asSession).toHaveBeenCalledWith({ userId: "auth-1", tenantId: "t1", aal: "aal2" }, expect.any(Function));
  });

  it("at AAL1 the claims carry no aal (the database refuses it: ec_pending.aal2_required)", async () => {
    getClaims.mockResolvedValue({ userId: "auth-1", tenantId: "t1", aal: "aal1" });
    queryRaw.mockRejectedValueOnce(rawError("42501", "ec_pending.aal2_required"));
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: `${messages.ecPending.aal2Required} Código: req-1` });
    expect(asSession).toHaveBeenCalledWith({ userId: "auth-1", tenantId: "t1" }, expect.any(Function));
  });

  it("without a tenant in the session, nothing runs", async () => {
    getClaims.mockResolvedValue(null);
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: messages.workflowErrors.noSession });
    expect(asSession).not.toHaveBeenCalled();
  });

  it("a refusal of the write's checks comes back whole, DETAIL and HINT included", async () => {
    const refusal = { code: "42501", message: "Not authorized to write ec_job_information for this person", details: "manager_id", hint: null };
    queryRaw.mockResolvedValueOnce([{ r: { refused: refusal } }]);
    expect(await submitPendingChange(input)).toEqual({ kind: "refused", refusal });
  });

  it("a shape the database does not return is a logged error, never trusted", async () => {
    queryRaw.mockResolvedValueOnce([{ r: { request_id: "not-an-id" } }]);
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: "Error Código: req-1" });
    expect(safeError).toHaveBeenCalledWith("ec.job_change.pending_shape", expect.anything());
  });

  it("the engine's codes and this module's get their text; anything else safeError's generic one", async () => {
    queryRaw.mockRejectedValueOnce(rawError("P0001", "workflow.already_open"));
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: `${messages.workflowErrors.alreadyOpen} Código: req-1` });
    queryRaw.mockRejectedValueOnce(rawError("P0001", "ec_pending.workflow_mismatch"));
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: `${messages.ecPending.workflowMismatch} Código: req-1` });
    queryRaw.mockRejectedValueOnce(rawError("XX000", "boom"));
    expect(await submitPendingChange(input)).toEqual({ kind: "failed", userMessage: "Error Código: req-1" });
  });
});

describe("ec_pending codes (D66, PR 5h)", () => {
  it("map exactly the codes the migrations raise, but the submit's sentinel", () => {
    const migrations = path.resolve(__dirname, "../../../../supabase/migrations");
    const raised = new Set<string>();
    for (const file of fs.readdirSync(migrations).filter((f) => f.endsWith(".sql"))) {
      const sql = fs.readFileSync(path.join(migrations, file), "utf8");
      for (const match of sql.matchAll(/MESSAGE\s*=\s*'(ec_pending\.[a-z_0-9]+)'/g)) raised.add(match[1]);
    }
    expect(raised.has("ec_pending.dry_run")).toBe(true);
    raised.delete("ec_pending.dry_run");
    expect(Object.keys(EC_PENDING_ERROR_MESSAGES).sort()).toEqual([...raised].sort());
  });
});

const p = messages.ecPending;
const row = (overrides: Partial<PendingChangeRow> = {}): PendingChangeRow => ({
  object_type: "ec_job_information",
  start_date: "2027-01-15",
  data: { event_reason: "R-PUESTO", manager_id: "e0000000-0000-0000-0000-000000000009", job_title: "Gerente", location_id: null },
  labels: { manager_id: "Laura Díaz" },
  status: "pending",
  outcome_reason: null,
  outcome_detail: null,
  ...overrides,
});
const label = (picklist: string, code: string) => `${picklist}:${code}`;
const reason = (code: string) => `Motivo ${code}`;

describe("pendingChangeView (the request's «Cambio propuesto»)", () => {
  it("names the fields as the forms do, in their order, with the reason last; references by name, a cleared field as such", () => {
    expect(pendingChangeView(row(), label, reason, null)).toEqual({
      effectiveDate: "15 ene 2027",
      rows: [
        { column: "job_title", field: messages.fields.jobTitle, value: "Gerente" },
        { column: "manager_id", field: messages.fields.manager, value: "Laura Díaz" },
        { column: "location_id", field: messages.fields.location, value: p.cleared },
        { column: "event_reason", field: messages.fields.reason, value: "Motivo R-PUESTO" },
      ],
      status: "pending",
      outcome: p.status.pending,
      labelsError: null,
    });
  });

  it("labels picklist codes, the pay frequency, the bonus and a birth date; a reference without a name shows its id", () => {
    const pay = pendingChangeView(
      row({ object_type: "ec_compensation", data: { base_salary: 52000.5, currency: "MXN", frequency: "biweekly", bonus_target: 10 }, labels: {} }),
      label,
      reason,
      null,
    );
    expect(pay.rows).toEqual([
      { column: "base_salary", field: messages.fields.baseSalary, value: "52,000.5" },
      { column: "currency", field: messages.fields.currency, value: "currency:MXN" },
      { column: "frequency", field: messages.fields.payFrequency, value: "Quincenal" },
      { column: "bonus_target", field: messages.fields.bonusTarget, value: "10%" },
    ]);
    const personal = pendingChangeView(row({ object_type: "ec_personal_information", data: { date_of_birth: "1990-05-02", gender: "F" }, labels: {} }), label, reason, null);
    expect(personal.rows).toEqual([
      { column: "date_of_birth", field: messages.fields.birthDate, value: "2 may 1990" },
      { column: "gender", field: messages.fields.gender, value: "gender:F" },
    ]);
    const unnamed = pendingChangeView(row({ data: { department_id: "d1" }, labels: {} }), label, reason, null);
    expect(unnamed.rows).toEqual([{ column: "department_id", field: messages.fields.department, value: "d1" }]);
  });

  it("says what became of it, and why a change that was approved was not applied, naming the fields", () => {
    expect(pendingChangeView(row({ status: "applied" }), label, reason, null).outcome).toBe(p.status.applied);
    expect(pendingChangeView(row({ status: "rejected" }), label, reason, null).outcome).toBe(p.status.rejected);
    expect(pendingChangeView(row({ status: "cancelled" }), label, reason, null).outcome).toBe(p.status.cancelled);
    const notApplied = (outcome_reason: PendingChangeRow["outcome_reason"], outcome_detail: string | null = null) =>
      pendingChangeView(row({ status: "not_applied", outcome_reason, outcome_detail }), label, reason, null).outcome;
    expect(notApplied("conflict")).toBe(p.notApplied(p.outcome.conflict));
    expect(notApplied("initiator_unavailable")).toBe(p.notApplied(p.outcome.initiator_unavailable));
    expect(notApplied("fields_not_permitted", "job_title, manager_id")).toBe(
      p.notApplied(p.outcome.fields_not_permitted(`${messages.fields.jobTitle}, ${messages.fields.manager}`)),
    );
    // The configuration names its fields by code (department), the writes by column (location_id).
    expect(notApplied("field_required", "department")).toBe(p.notApplied(p.outcome.field_required(messages.fields.department)));
    expect(notApplied("reference_not_valid", "location_id")).toBe(p.notApplied(p.outcome.reference_not_valid(messages.fields.location)));
    expect(notApplied("code_not_offered", null)).toBe(p.notApplied(p.outcome.invalid));
    expect(notApplied(null)).toBe(p.notApplied(p.outcome.invalid));
  });
});

describe("the reads of a change that waits", () => {
  it("loadPendingChange: null when the request carries none for the person (a CC, another request); the view otherwise", async () => {
    queryRaw.mockResolvedValueOnce([]);
    expect(await loadPendingChange(REQUEST)).toEqual({ data: null, failure: null });
    queryRaw.mockResolvedValueOnce([row()]);
    const read = await loadPendingChange(REQUEST);
    expect(read.failure).toBeNull();
    expect(read.data?.rows[0]).toEqual({ column: "job_title", field: messages.fields.jobTitle, value: "Gerente" });
    expect(asSession).toHaveBeenLastCalledWith({ userId: "auth-1", tenantId: "t1" }, expect.any(Function));
  });

  it("loadPendingChange: labels that could not be read say so; a failed read or a shape it does not expect is a failure, never «no change»", async () => {
    labelers.picklistError = "No se pudieron leer las listas. Código: req-1";
    queryRaw.mockResolvedValueOnce([row()]);
    expect((await loadPendingChange(REQUEST)).data?.labelsError).toBe(labelers.picklistError);
    labelers.picklistError = null;
    queryRaw.mockRejectedValueOnce(new Error("boom"));
    expect(await loadPendingChange(REQUEST)).toMatchObject({ data: null, failure: { event: "inbox.pending_change" } });
    queryRaw.mockResolvedValueOnce([{ ...row(), extra: 1 }]);
    expect(await loadPendingChange(REQUEST)).toMatchObject({ data: null, failure: { event: "inbox.pending_change_shape" } });
    getClaims.mockResolvedValueOnce(null);
    expect(await loadPendingChange(REQUEST)).toMatchObject({ data: null, failure: { event: "inbox.pending_change_session" } });
  });

  it("loadPendingBlocks: each block with its date and its request (or none); a failed read is the error, never «nothing waits»", async () => {
    queryRaw.mockResolvedValueOnce([
      { object_type: "ec_job_information", start_date: "2027-01-15", request_id: REQUEST },
      { object_type: "ec_compensation", start_date: "2027-02-01", request_id: null },
    ]);
    const read = await loadPendingBlocks("e0000000-0000-0000-0000-000000000001");
    expect(read.error).toBeNull();
    expect(read.blocks.get("ec_job_information")).toEqual({ objectType: "ec_job_information", effectiveDate: "15 ene 2027", requestId: REQUEST });
    expect(read.blocks.get("ec_compensation")).toEqual({ objectType: "ec_compensation", effectiveDate: "1 feb 2027", requestId: null });
    expect(read.blocks.has("ec_personal_information")).toBe(false);

    queryRaw.mockRejectedValueOnce(new Error("boom"));
    const failed = await loadPendingBlocks("e0000000-0000-0000-0000-000000000001");
    expect(failed.blocks.size).toBe(0);
    expect(failed.error).toBe("Error Código: req-1");
    expect(safeError).toHaveBeenLastCalledWith("employee_detail.pending_blocks", expect.any(Error));
  });
});
