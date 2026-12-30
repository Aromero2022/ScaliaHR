import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 7): ARCO and performance actions read back what they wrote (no
 * action renders the page again). A read back that fails, or that finds
 * nothing, never turns the saved write into an error: the action succeeds
 * with no row and safeError's message with its request id, and the failure
 * is logged under its own event. The rows read back through the real session
 * are in integration/saved-rows.test.ts.
 */

const reads: Record<string, { data: unknown; error: unknown }> = {};
const inserted = { id: "aa100000-0000-4000-8000-000000000042" };
const from = vi.fn((table: string) => ({
  insert: () => ({ select: () => ({ single: async () => ({ data: inserted, error: null }) }) }),
  select: () => ({ eq: () => ({ maybeSingle: async () => reads[table] }) }),
}));
const safeError = vi.fn(async (_event: string, _error: unknown, fallback?: string) => `${fallback ?? "Error"} Código: req-1`);

vi.mock("@/lib/rate-limit", () => ({ limitWrite: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ from, rpc: vi.fn(async () => ({ data: "2026-12-20", error: null })) })),
}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: vi.fn(async () => ({ userId: "auth-1", tenantId: "a0000000-0000-0000-0000-000000000001", aal: "aal2" })) }));
vi.mock("@/lib/auth/current-user", () => ({
  currentUserOrError: vi.fn(async () => ({ user: { id: "e0000000-0000-0000-0000-000000000004", tenant_id: "a0000000-0000-0000-0000-000000000001" }, error: null })),
}));
vi.mock("@/lib/authz/can", () => ({ can: vi.fn(async () => ({ allowed: true })) }));
// D64 (PR 3d): the module is on; module-actions-guard.test.ts turns it off.
vi.mock("@/lib/tenant/module-enabled", () => ({ isModuleEnabled: async () => true }));
vi.mock("@/lib/audit/log", () => ({ writeAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({ getTenantTimeZone: vi.fn(async () => ({ timeZone: "America/Mexico_City" })) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...a: [string, unknown, string?]) => safeError(...a) }));

import { createArcoRequest } from "@/app/(protected)/admin-center/arco/actions";
import { createGoal, sendFeedback } from "@/app/(protected)/performance/actions";
import { messages } from "@/lib/i18n/es-MX";

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

beforeEach(() => {
  safeError.mockClear();
  for (const key of Object.keys(reads)) delete reads[key];
});

describe("a read back that fails never makes the saved write an error (D59, PR 7)", () => {
  it("ARCO: a failed read, and one that finds nothing, each with its event", async () => {
    const failure = { message: "boom" };
    reads.arco_requests = { data: null, error: failure };
    const input = { subjectId: "e0000000-0000-0000-0000-000000000011", requestType: "acceso" as const, description: "Copia" };
    expect(await createArcoRequest(input)).toEqual({
      success: true,
      data: { id: inserted.id, row: null, viewError: `${messages.arco.viewStale} Código: req-1` },
    });
    expect(safeError).toHaveBeenCalledWith("arco.saved_row", failure, messages.arco.viewStale);

    reads.arco_requests = { data: null, error: null };
    expect(await createArcoRequest(input)).toMatchObject({ success: true, data: { row: null, viewError: expect.stringContaining("req-1") } });
    expect(safeError).toHaveBeenCalledWith("arco.saved_row_missing", expect.any(Error), messages.arco.viewStale);
  });

  it("performance: a goal and a feedback whose read failed are still saved, with the message", async () => {
    const failure = { message: "boom" };
    reads.performance_goals = { data: null, error: failure };
    expect(await createGoal(form({ title: "Cerrar el trimestre", period_start: "2026-10-01", period_end: "2026-12-31" }))).toEqual({
      success: true,
      goal: null,
      viewError: `${messages.performance.viewStale} Código: req-1`,
    });
    expect(safeError).toHaveBeenCalledWith("performance.saved_goal", failure, messages.performance.viewStale);

    reads.continuous_feedbacks = { data: null, error: null };
    expect(await sendFeedback(form({ subject_id: "e0000000-0000-0000-0000-000000000005", content: "Gracias" }))).toEqual({
      success: true,
      feedback: null,
      viewError: `${messages.performance.viewStale} Código: req-1`,
    });
    expect(safeError).toHaveBeenCalledWith("performance.saved_feedback", expect.any(Error), messages.performance.viewStale);
  });
});
