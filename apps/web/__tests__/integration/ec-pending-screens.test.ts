import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { renderToStaticMarkup } from "react-dom/server";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import { publishedDefinition } from "./helpers/workflows";

/**
 * D66 (Phase 11 PR 5h): the change that waits for approval, through the
 * screens, against the local database. The Server Actions and the pages run
 * with each person's own Supabase client (RLS), the real can() and the real
 * functions (prisma_app with the session's claims); only the session
 * plumbing (claims, module flags, time zone, rate limit) is stubbed.
 *
 *  - «Cambio de puesto» with a reason that has a workflow is sent, not
 *    written; the employee file shows «Pendiente de aprobación» on the block,
 *    with its date and never its values, and the link to the request only to
 *    the request's participants; the request shows «Cambio propuesto» to its
 *    participants, never to a CC; the final approval writes it, and the
 *    action's read-back says so.
 *  - A reason without a workflow writes at once, as before.
 *  - A rejection writes nothing, and the request says so.
 *  - A record changed after the change was sent: approved but not applied,
 *    and the request says why.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session = vi.hoisted(() => ({ client: null as unknown, authId: "", tenantId: "" }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/supabase/claims", () => {
  const claims = async () => ({ userId: session.authId, email: "", tenantId: session.tenantId, appRole: null, aal: "aal2" });
  return { getClaims: claims, requireAuth: claims };
});
vi.mock("@/lib/tenant/get-module-flags", () => ({ getModuleFlags: async () => ({ is_ec_active: true }) }));
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({ getTenantTimeZone: async () => ({ timeZone: "America/Mexico_City", isFallback: false }) }));
vi.mock("@/lib/rate-limit", () => ({ limitRead: async () => null, limitWrite: async () => null }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-ec-pending-screens" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-ec-pending", "x-forwarded-for": "203.0.113.58" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { createJobChange, createCompensationChange } = await import("@/app/(protected)/employees/[id]/actions");
const { actOnRequest } = await import("@/app/(protected)/inbox/actions");
const { loadRequest } = await import("@/lib/workflows/inbox");
const { default: EmployeeDetailPage } = await import("@/app/(protected)/employees/[id]/page");
const { messages } = await import("@/lib/i18n/es-MX");
const { formatDateOnly } = await import("@/lib/format/dates");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

const EC_KEYS = [
  ["ec.manage_employees", "view"],
  ["ec.manage_employees", "edit"],
  ["ec.manage_compensation", "edit"],
  ["ec.view_compensation", "view"],
] as const;

let t: TestTenant;
/** Sends the changes: the EC keys over everyone. */
let hr: TestUser;
let approver: TestUser;
/** ec.manage_employees view over everyone: reads the block, takes no part in the requests. */
let viewer: TestUser;
/** Copied (CC) on the job route. */
let cc: TestUser;
let viewerName: string;

const p = messages.ecPending;

function signIn(user: TestUser) {
  session.client = user.client as SupabaseClient;
  session.authId = user.authId;
  session.tenantId = t.id;
}

async function file(as: TestUser, employeeId: string): Promise<string> {
  signIn(as);
  return renderToStaticMarkup(await EmployeeDetailPage({ params: Promise.resolve({ id: employeeId }) }));
}

let day = 0;
/** A start date no other test of this file uses, after the fixtures' 2026-01-01. */
function nextStart(): string {
  day += 1;
  return new Date(Date.UTC(2027, 2, 1) + day * 86_400_000).toISOString().slice(0, 10);
}

/** A new employee with a job and a pay record in force since 2026-01-01. */
async function subject(): Promise<TestUser> {
  const person = await world.addMember(t.id, "employee");
  await db.query(
    `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, manager_id)
     VALUES ($1, $2, DATE '2026-01-01', 'Analista', $3)`,
    [t.id, person.userId, t.manager.userId],
  );
  await db.query(
    `INSERT INTO public.ec_compensation (tenant_id, user_id, start_date, base_salary, currency, frequency)
     VALUES ($1, $2, DATE '2026-01-01', 30000, 'MXN', 'monthly')`,
    [t.id, person.userId],
  );
  return person;
}

async function jobTitles(userId: string): Promise<string[]> {
  const { rows } = await db.query<{ job_title: string }>("SELECT job_title FROM public.ec_job_information WHERE user_id = $1 ORDER BY start_date", [userId]);
  return rows.map((r) => r.job_title);
}

beforeAll(async () => {
  t = await world.createTenant();
  hr = await world.addMember(t.id, "employee");
  await world.grantRoleTo(t.id, await world.createCustomRole(t.id, EC_KEYS, "all"), hr.userId);
  approver = await world.addMember(t.id, "employee");
  viewer = await world.addMember(t.id, "employee");
  await world.grantRoleTo(t.id, await world.createCustomRole(t.id, [["ec.manage_employees", "view"]], "all"), viewer.userId);
  cc = await world.addMember(t.id, "employee");
  viewerName = (await db.query<{ n: string }>("SELECT first_name || ' ' || last_name AS n FROM public.users WHERE id = $1", [viewer.userId])).rows[0].n;

  await publishedDefinition(db, {
    tenantId: t.id,
    code: "puesto-pantallas",
    objectType: "ec_job_information",
    steps: [{ type: "person", user: approver.userId, participants: [{ role: "cc", type: "person", user: cc.userId }] }],
  });
  await publishedDefinition(db, { tenantId: t.id, code: "sueldo-pantallas", objectType: "ec_compensation", steps: [{ type: "person", user: approver.userId }] });
  for (const [code, event, workflow] of [
    ["R-PUESTO", "JOB_CHANGE", "puesto-pantallas"],
    ["R-DIRECTO", "JOB_CHANGE", null],
    ["R-SUELDO", "PAY_CHANGE", "sueldo-pantallas"],
  ] as const) {
    await db.query(
      "INSERT INTO public.event_reasons (tenant_id, code, name, event, workflow_code, effective_start) VALUES ($1, $2, $2, $3, $4, DATE '2026-01-01')",
      [t.id, code, event, workflow],
    );
  }
});

afterAll(async () => {
  try {
    await db.query("DELETE FROM public.ec_pending_changes WHERE tenant_id = $1", [t.id]);
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await db.end();
  }
});

describe("a change that waits, through the screens (D66, PR 5h)", () => {
  it("is sent, not written; the file shows the block waiting; the request shows it to its participants; the final approval writes it", async () => {
    const person = await subject();
    const start = nextStart();
    signIn(hr);
    const sent = await createJobChange({ userId: person.userId, startDate: start, jobTitle: "Jefa de área", managerId: viewer.userId, eventReason: "R-PUESTO" });
    expect(sent).toMatchObject({ success: true, data: { pending: true } });
    const requestId = sent.success ? sent.data.id : "";
    expect(await jobTitles(person.userId)).toEqual(["Analista"]);

    // The employee file: the block waits, with its date, never its values; the request's link only for its participants.
    const asHr = await file(hr, person.userId);
    expect(asHr).toContain(messages.employeeDetail.jobInformation);
    expect(asHr).toContain(p.badge);
    expect(asHr).toContain(p.effectiveOn(formatDateOnly(start)));
    expect(asHr).toContain(`href="/inbox/${requestId}"`);
    expect(asHr).not.toContain("Jefa de área");
    const asViewer = await file(viewer, person.userId);
    expect(asViewer).toContain(p.badge);
    expect(asViewer).not.toContain(`/inbox/${requestId}`);
    expect(asViewer).not.toContain("Jefa de área");

    // The request: «Cambio propuesto» for its approver, with the names of what it points to; nothing for a CC.
    signIn(approver);
    const read = await loadRequest(approver.userId, requestId);
    expect(read.failure).toBeNull();
    expect(read.data?.change).toMatchObject({ effectiveDate: formatDateOnly(start), status: "pending", outcome: p.status.pending, labelsError: null });
    expect(read.data?.change?.rows).toEqual([
      { column: "job_title", field: messages.fields.jobTitle, value: "Jefa de área" },
      { column: "manager_id", field: messages.fields.manager, value: viewerName },
      { column: "event_reason", field: messages.fields.reason, value: "R-PUESTO" },
    ]);
    signIn(cc);
    const ccRead = await loadRequest(cc.userId, requestId);
    expect(ccRead.failure).toBeNull();
    expect(ccRead.data).toMatchObject({ ccOnly: true, change: null });

    // The final approval writes it, in the same transaction, and the read-back says so.
    signIn(approver);
    const approved = await actOnRequest("approve", { requestId });
    expect(approved).toMatchObject({ success: true, data: { status: "approved", readBack: { view: "shown" } } });
    expect(approved.success && approved.data.changeNotApplied).toBeFalsy();
    const after = approved.success && approved.data.readBack.view === "shown" ? approved.data.readBack.request.change : null;
    expect(after).toMatchObject({ status: "applied", outcome: p.status.applied });
    expect(await jobTitles(person.userId)).toEqual(["Analista", "Jefa de área"]);
    expect(await file(hr, person.userId)).not.toContain(p.badge);
  });

  it("a reason without a workflow writes at once, as before, and nothing waits", async () => {
    const person = await subject();
    signIn(hr);
    const written = await createJobChange({ userId: person.userId, startDate: nextStart(), jobTitle: "Coordinadora", eventReason: "R-DIRECTO" });
    expect(written).toMatchObject({ success: true, data: { pending: false } });
    expect(await jobTitles(person.userId)).toEqual(["Analista", "Coordinadora"]);
    expect((await db.query("SELECT 1 FROM public.ec_pending_changes WHERE subject_user_id = $1", [person.userId])).rows).toEqual([]);
    expect(await file(hr, person.userId)).not.toContain(p.badge);
  });

  it("a rejection writes nothing, and the request says so", async () => {
    const person = await subject();
    signIn(hr);
    const sent = await createCompensationChange({ userId: person.userId, startDate: nextStart(), baseSalary: 41000, currency: "MXN", eventReason: "R-SUELDO" });
    expect(sent).toMatchObject({ success: true, data: { pending: true } });
    const requestId = sent.success ? sent.data.id : "";
    expect(await file(hr, person.userId)).toContain(p.badge);

    signIn(approver);
    const rejected = await actOnRequest("reject", { requestId, comment: "Fuera de banda" });
    const after = rejected.success && rejected.data.readBack.view === "shown" ? rejected.data.readBack.request.change : null;
    expect(after).toMatchObject({ status: "rejected", outcome: p.status.rejected });
    const { rows } = await db.query<{ base_salary: string }>("SELECT base_salary FROM public.ec_compensation WHERE user_id = $1", [person.userId]);
    expect(rows.map((r) => Number(r.base_salary))).toEqual([30000]);
    expect(await file(hr, person.userId)).not.toContain(p.badge);
  });

  it("a record changed since it was sent: approved but not applied, and the request says why", async () => {
    const person = await subject();
    signIn(hr);
    const sent = await createJobChange({ userId: person.userId, startDate: nextStart(), jobTitle: "Gerente", eventReason: "R-PUESTO" });
    const requestId = sent.success ? sent.data.id : "";
    expect(await createJobChange({ userId: person.userId, startDate: nextStart(), jobTitle: "Supervisora", eventReason: "R-DIRECTO" })).toMatchObject({
      success: true,
      data: { pending: false },
    });

    signIn(approver);
    const approved = await actOnRequest("approve", { requestId });
    // Every screen's toast says so (the request's page, ⌘K and the Home read the same flag).
    expect(approved).toMatchObject({ success: true, data: { status: "approved", changeNotApplied: true } });
    const after = approved.success && approved.data.readBack.view === "shown" ? approved.data.readBack.request.change : null;
    expect(after).toMatchObject({ status: "not_applied", outcome: p.notApplied(p.outcome.conflict) });
    expect(await jobTitles(person.userId)).toEqual(["Analista", "Supervisora"]);
  });
});
