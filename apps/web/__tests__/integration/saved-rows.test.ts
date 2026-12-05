import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D59 (Phase 10, PR 7): ARCO and performance actions revalidate no path; each
 * one reads back what it wrote, through the same session (RLS), and answers
 * with the row as its screen shows it. Against the local database, with the
 * test tenant's own RBP (can() for real): the ARCO administrator gets the
 * request it created and the one it rejected; the employee gets the goal it
 * created and the private feedback it sent (as its author). A read back that
 * fails (no row, and safeError's message with its request id, the write itself
 * saved) is in the unit test saved-row-readback.test.ts.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
const revalidatePath = vi.fn();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-saved-rows" }) }));
// The audit entries have their own tests (they need the request's headers).
vi.mock("@/lib/audit/log", () => ({ writeAuditLog: vi.fn(async () => null) }));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePath(...args),
  revalidateTag: (...args: unknown[]) => revalidatePath(...args),
  unstable_cache: (fn: unknown) => fn,
}));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { createArcoRequest, processArcoRequest } = await import("@/app/(protected)/admin-center/arco/actions");
const { createGoal, sendFeedback } = await import("@/app/(protected)/performance/actions");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
let t: TestTenant;

function signIn(user: TestUser) {
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: "", tenantId: t.id, appRole: null, aal: "aal2" as const });
  session.client = user.client;
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

beforeAll(async () => {
  t = await world.createTenant();
  // The employee may set its own goals and give feedback (the seed's Employee Self Service does).
  await db.query(
    `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
     SELECT $1, id, k.key, 'edit' FROM public.permission_roles, (VALUES ('pmgm.view_own_goals'), ('pmgm.give_feedback')) AS k(key)
     WHERE tenant_id = $1 AND name = 'Employee Self Service'`,
    [t.id],
  );
}, 60_000);

afterAll(async () => {
  await world.cleanup();
  await db.end();
});

beforeEach(() => {
  revalidatePath.mockClear();
});

describe("ARCO's actions answer with their row, read back through the session (D59, PR 7)", () => {
  it("creating: the new request as the panel shows it; nothing is revalidated", async () => {
    signIn(t.admin);
    const created = await createArcoRequest({ subjectId: t.employee.userId, requestType: "acceso", description: "Copia de mis datos" });
    expect(created.success).toBe(true);
    if (!created.success) throw new Error("unreachable");
    expect(created.data.viewError).toBeNull();
    expect(created.data.row).toMatchObject({
      id: created.data.id,
      requestType: "acceso",
      status: "pending",
      description: "Copia de mis datos",
      subjectId: t.employee.userId,
      isOverdue: false,
      dueLabel: expect.any(String),
      createdLabel: expect.any(String),
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("rejecting: the row as it is now, with its notes and its end", async () => {
    signIn(t.admin);
    const created = await createArcoRequest({ subjectId: t.employee.userId, requestType: "oposicion", description: "Me opongo" });
    if (!created.success) throw new Error("unreachable");
    const rejected = await processArcoRequest({ requestId: created.data.id, action: "reject", resolutionNotes: "No procede" });
    expect(rejected.success).toBe(true);
    if (!rejected.success) throw new Error("unreachable");
    expect(rejected.data.viewError).toBeNull();
    expect(rejected.data.row).toMatchObject({ id: created.data.id, status: "rejected", resolutionNotes: "No procede", completedLabel: expect.any(String) });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("performance's actions answer with their row, read back through the session (D59, PR 7)", () => {
  it("a goal: the employee's own goal as the dashboard shows it; nothing is revalidated", async () => {
    signIn(t.employee);
    const result = await createGoal(
      form({ title: "Cerrar el trimestre", description: "", metric: "Tickets", target_value: "40", weight: "0.5", due_date: "2026-12-31", period_start: "2026-10-01", period_end: "2026-12-31" }),
    );
    expect("error" in result).toBe(false);
    if ("error" in result) throw new Error(result.error);
    expect(result.viewError).toBeNull();
    expect(result.goal).toMatchObject({ title: "Cerrar el trimestre", metric: "Tickets", target_value: 40, status: "NOT_STARTED", progress_percentage: 0, dueLabel: expect.any(String) });
    const { rows } = await db.query("SELECT user_id FROM public.performance_goals WHERE id = $1", [result.goal?.id]);
    expect(rows).toEqual([{ user_id: t.employee.userId }]);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("a private feedback: its author reads it back, with the names and as its author", async () => {
    signIn(t.employee);
    const result = await sendFeedback(form({ subject_id: t.manager.userId, content: "Gracias por la guía", visibility: "PRIVATE", category: "RECOGNITION" }));
    if ("error" in result) throw new Error(result.error);
    expect(result.viewError).toBeNull();
    expect(result.feedback).toMatchObject({ content: "Gracias por la guía", visibility: "PRIVATE", category: "RECOGNITION", is_author: true, createdLabel: expect.any(String) });
    expect(result.feedback?.author).not.toBeNull();
    expect(result.feedback?.subject).not.toBeNull();
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
