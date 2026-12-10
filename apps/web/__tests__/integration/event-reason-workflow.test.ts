import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { publishedDefinition } from "./helpers/workflows";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5f, decision 11): an event reason names the workflow that
 * will approve its changes, by code, in event_reasons.workflow_code. A
 * composite foreign key by tenant to the published version
 * (workflow_definitions.published_code) refuses a code with no published
 * version in the reason's tenant, whoever writes; publishing a new version
 * keeps the reasons that name its code. «Gestionar datos» offers the tenant's
 * published workflows, zod checks the code's form and the database the rest;
 * the CSV refuses an unpublished code on its row, and the transport's check
 * fails a package whose workflow has no published version in the target (D58).
 * Everything runs against the local database.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-reason-workflow" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-reason-workflow", "x-forwarded-for": "203.0.113.81" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const actions = await import("@/app/(protected)/admin-center/manage-data/actions");
const workflowActions = await import("@/app/(protected)/admin-center/workflows/actions");
const { loadMdfForm } = await import("@/lib/mdf/admin-view");
const { unpublishedWorkflows } = await import("@/lib/mdf/admin");
const { MdfPackage, PORTABLE_FORMAT } = await import("@/lib/mdf/portable");
const { mdfCsvColumns } = await import("@/lib/mdf/csv");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.mdf.errors;
const withId = (text: string) => `${text} Código: req-reason-workflow`;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

const CODE = "aprobar-motivo";
const NAME = "Aprobación de motivos";
const WINDOW = { effectiveStart: "2020-01-01", effectiveEnd: null };

let a: TestTenant;
let b: TestTenant;
let editorA: TestUser;
let viewerA: TestUser;
let editorB: TestUser;

function signIn(tenant: TestTenant, user: TestUser) {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal: "aal2" });
}

function reason(code: string, workflow: string | null) {
  return { object: "event_reason", code, labels: { "es-MX": `Motivo ${code}`, "en-US": "" }, ...WINDOW, fields: { event: "JOB_CHANGE", workflow } };
}

async function workflowOf(tenantId: string, code: string): Promise<string | null | undefined> {
  const { rows } = await db.query<{ workflow_code: string | null }>("SELECT workflow_code FROM public.event_reasons WHERE tenant_id = $1 AND code = $2", [tenantId, code]);
  return rows[0]?.workflow_code;
}

/** A row the owner writes, in a transaction rolled back: the error the database raises, or null. */
async function ownerWrite(sql: string, params: unknown[]): Promise<{ code: string; constraint?: string } | null> {
  await db.query("BEGIN");
  try {
    await db.query(sql, params);
    return null;
  } catch (error) {
    const e = error as { code: string; constraint?: string };
    return e.constraint ? { code: e.code, constraint: e.constraint } : { code: e.code };
  } finally {
    await db.query("ROLLBACK");
  }
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  for (const tenant of [a, b]) {
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds)
       VALUES ($1, 'write', 600, 60), ($1, 'api', 600, 60), ($1, 'import', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600, window_seconds = 60`,
      [tenant.id],
    );
    // The tenant's admin publishes workflows (D66, PR 5f: admin.manage_workflows).
    await db.query(
      "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin.manage_workflows', 'edit') ON CONFLICT DO NOTHING",
      [tenant.id, tenant.adminRoleId],
    );
  }
  // The reasons' editors hold ec.manage_event_reasons and nothing of the workflow configuration.
  const editRole = await world.createCustomRole(a.id, [["ec.manage_event_reasons", "edit"], ["admin_center.access", "view"]], "all");
  await world.grantRoleTo(a.id, editRole, a.manager.userId);
  editorA = a.manager;
  const viewRole = await world.createCustomRole(a.id, [["ec.manage_event_reasons", "view"], ["admin_center.access", "view"]], "all");
  viewerA = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, viewRole, viewerA.userId);
  const editRoleB = await world.createCustomRole(b.id, [["ec.manage_event_reasons", "edit"], ["admin_center.access", "view"]], "all");
  await world.grantRoleTo(b.id, editRoleB, b.manager.userId);
  editorB = b.manager;

  // Tenant A publishes the workflow; tenant B has a draft of the same code and a published workflow of its own.
  await publishedDefinition(db, { tenantId: a.id, code: CODE, name: NAME, objectType: "ec_job_information", steps: [{ type: "direct_manager" }] });
  await db.query("INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type) VALUES ($1, $2, 'Borrador', 'ec_job_information')", [b.id, CODE]);
  await publishedDefinition(db, { tenantId: b.id, code: "solo-b", objectType: "ec_compensation", steps: [{ type: "direct_manager" }] });
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("event_reasons.workflow_code: a composite foreign key by tenant to a published version", () => {
  it("the schema: the generated key, the deferrable foreign key, its index and the column grants to prisma_app only", async () => {
    const { rows: generated } = await db.query(
      "SELECT attgenerated FROM pg_attribute WHERE attrelid = 'public.workflow_definitions'::regclass AND attname = 'published_code'",
    );
    expect(generated).toEqual([{ attgenerated: "s" }]);
    const { rows: fk } = await db.query(
      `SELECT pg_get_constraintdef(oid) AS def, condeferrable, condeferred FROM pg_constraint
        WHERE conrelid = 'public.event_reasons'::regclass AND conname = 'event_reasons_workflow_fkey'`,
    );
    expect(fk).toEqual([
      {
        def: "FOREIGN KEY (tenant_id, workflow_code) REFERENCES workflow_definitions(tenant_id, published_code) DEFERRABLE",
        condeferrable: true,
        condeferred: false,
      },
    ]);
    const { rows: unique } = await db.query(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.workflow_definitions'::regclass AND conname = 'workflow_definitions_one_published_key'",
    );
    expect(unique).toEqual([{ def: "UNIQUE (tenant_id, published_code)" }]);
    const { rows: index } = await db.query("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'event_reasons_workflow_idx'");
    expect(index).toEqual([{ indexdef: "CREATE INDEX event_reasons_workflow_idx ON public.event_reasons USING btree (tenant_id, workflow_code)" }]);
    const { rows: grants } = await db.query(
      `SELECT grantee, privilege_type FROM information_schema.column_privileges
        WHERE table_schema = 'public' AND table_name = 'event_reasons' AND column_name = 'workflow_code'
          AND privilege_type IN ('INSERT', 'UPDATE') AND grantee IN ('anon', 'authenticated', 'prisma_app', 'service_role')
        ORDER BY grantee, privilege_type`,
    );
    expect(grants).toEqual([
      { grantee: "prisma_app", privilege_type: "INSERT" },
      { grantee: "prisma_app", privilege_type: "UPDATE" },
    ]);
  });

  it("refuses a code with no published version in the reason's tenant: unknown, a draft, another tenant's, malformed; keeps a published one", async () => {
    const insert = "INSERT INTO public.event_reasons (tenant_id, code, name, event, workflow_code) VALUES ($1, $2, 'Motivo', 'JOB_CHANGE', $3)";
    expect(await ownerWrite(insert, [a.id, "R-OK", CODE])).toBeNull();
    expect(await ownerWrite(insert, [a.id, "R-NONE", null])).toBeNull();
    const refused = { code: "23503", constraint: "event_reasons_workflow_fkey" };
    expect(await ownerWrite(insert, [a.id, "R-UNKNOWN", "no-existe"])).toEqual(refused);
    // Tenant B has only a draft of the code, and A's published version is not B's.
    expect(await ownerWrite(insert, [b.id, "R-DRAFT", CODE])).toEqual(refused);
    // B's published workflow is not A's.
    expect(await ownerWrite(insert, [a.id, "R-OTHER", "solo-b"])).toEqual(refused);
    expect(await ownerWrite(insert, [a.id, "R-BAD", "Mal Codigo"])).toEqual({ code: "23514", constraint: "event_reasons_workflow_code_check" });
  });

  it("a published version that reasons name cannot be retired without a new one (the key is checked at once outside workflow_publish)", async () => {
    await db.query("INSERT INTO public.event_reasons (tenant_id, code, name, event, workflow_code) VALUES ($1, 'R-KEEP', 'Se queda', 'JOB_CHANGE', $2)", [a.id, CODE]);
    expect(
      await ownerWrite("UPDATE public.workflow_definitions SET status = 'retired', retired_at = now() WHERE tenant_id = $1 AND code = $2 AND status = 'published'", [
        a.id,
        CODE,
      ]),
    ).toEqual({ code: "23503", constraint: "event_reasons_workflow_fkey" });
  });

  it("publishing a new version keeps the reasons that name its code: workflow_publish defers the check across the swap", async () => {
    signIn(a, a.admin);
    const created = await workflowActions.createWorkflowVersion({ code: CODE });
    expect(created).toMatchObject({ success: true, data: { version: 2 } });
    const v2 = created.success ? created.data.definitionId : "";
    const { rows: [seen] } = await db.query<{ u: string }>("SELECT to_jsonb(updated_at) #>> '{}' AS u FROM public.workflow_definitions WHERE id = $1", [v2]);
    expect(await workflowActions.publishWorkflow({ definitionId: v2, updatedAt: seen.u })).toMatchObject({ success: true, data: { version: 2 } });
    const { rows } = await db.query("SELECT version, status::text, published_code FROM public.workflow_definitions WHERE tenant_id = $1 AND code = $2 ORDER BY version", [
      a.id,
      CODE,
    ]);
    expect(rows).toEqual([
      { version: 1, status: "retired", published_code: null },
      { version: 2, status: "published", published_code: CODE },
    ]);
    expect(await workflowOf(a.id, "R-KEEP")).toBe(CODE);
  });
});

describe("«Gestionar datos»: the workflow field of a reason", () => {
  it("creates and edits a reason with a published workflow; an unpublished code is refused on the field by the database, a malformed one by zod", async () => {
    signIn(a, editorA);
    expect(await actions.createMdfRecordAction(reason("R-APRUEBA", CODE))).toMatchObject({ success: true });
    expect(await workflowOf(a.id, "R-APRUEBA")).toBe(CODE);

    expect(await actions.createMdfRecordAction(reason("R-SINPUB", "no-publicado"))).toEqual({
      success: false,
      error: withId(t["event_reason.workflow_unpublished"]),
      field: "fields.workflow",
    });
    expect(await actions.createMdfRecordAction(reason("R-AJENO", "solo-b"))).toEqual({
      success: false,
      error: withId(t["event_reason.workflow_unpublished"]),
      field: "fields.workflow",
    });
    expect(await actions.createMdfRecordAction(reason("R-MAL", "Mal Codigo"))).toEqual({ success: false, error: t.workflowInvalid, field: "fields.workflow" });
    expect(await workflowOf(a.id, "R-SINPUB")).toBeUndefined();
    expect(await workflowOf(a.id, "R-AJENO")).toBeUndefined();

    // Emptied: the reason asks no approval.
    const { rows: [row] } = await db.query<{ id: string; updated_at: string }>(
      "SELECT id, updated_at::text AS updated_at FROM public.event_reasons WHERE tenant_id = $1 AND code = 'R-APRUEBA'",
      [a.id],
    );
    const edit = { object: "event_reason", recordId: row.id, updatedAt: row.updated_at, labels: { "es-MX": "Motivo R-APRUEBA", "en-US": "" }, ...WINDOW };
    expect(await actions.updateMdfRecordAction({ ...edit, fields: { event: "JOB_CHANGE", workflow: null } })).toMatchObject({ success: true, data: { changed: true } });
    expect(await workflowOf(a.id, "R-APRUEBA")).toBeNull();
    const { rows: audit } = await db.query("SELECT diff FROM public.audit_logs WHERE tenant_id = $1 AND entity_id = $2 AND action = 'MDF_RECORD_UPDATED'", [a.id, row.id]);
    expect(audit).toEqual([{ diff: expect.objectContaining({ changes: { workflow: { old: CODE, new: null } } }) }]);
  });

  it("the form offers the tenant's published workflows, by name, to whoever manages the reasons", async () => {
    signIn(a, editorA);
    const form = await loadMdfForm("event_reason");
    expect(form.error).toBeNull();
    expect(form.workflows).toEqual([{ code: CODE, name: NAME }]);
    signIn(b, editorB);
    expect((await loadMdfForm("event_reason")).workflows).toEqual([{ code: "solo-b", name: "solo-b" }]);
  });

  it("workflow_published_codes(): the reasons' key (view or edit) reads them, anyone else reads none, and only authenticated and prisma_app execute it", async () => {
    const read = async (user: TestUser) => {
      const { data, error } = await user.client.rpc("workflow_published_codes");
      if (error) throw error;
      return data;
    };
    expect(await read(editorA)).toEqual([{ code: CODE, name: NAME }]);
    expect(await read(viewerA)).toEqual([{ code: CODE, name: NAME }]);
    expect(await read(a.employee)).toEqual([]);
    const { rows } = await db.query(
      `SELECT r.rolname, has_function_privilege(r.rolname, 'public.workflow_published_codes()', 'EXECUTE') AS can
         FROM pg_roles r WHERE r.rolname IN ('anon', 'authenticated', 'prisma_app', 'service_role') ORDER BY r.rolname`,
    );
    expect(rows).toEqual([
      { rolname: "anon", can: false },
      { rolname: "authenticated", can: true },
      { rolname: "prisma_app", can: true },
      { rolname: "service_role", can: false },
    ]);
  });
});

describe("the CSV and the transport (D58)", () => {
  function csv(rows: string[][]): string {
    return [mdfCsvColumns("event_reason"), ...rows].map((r) => r.join(",")).join("\r\n") + "\r\n";
  }

  async function upload(content: string) {
    const form = new FormData();
    form.set("object", "event_reason");
    form.set("file", new File([content], "event_reason.csv", { type: "text/csv" }));
    return actions.importMdfCsvAction(form);
  }

  it("the import refuses a code with no published version on its row and column, writes nothing, and imports a published one", async () => {
    signIn(a, editorA);
    const rejected = await upload(csv([
      ["CSV-W1", "Con workflow", "", "active", "2020-01-01", "", "JOB_CHANGE", CODE],
      ["CSV-W2", "Sin publicar", "", "active", "2020-01-01", "", "JOB_CHANGE", "solo-b"],
    ]));
    expect(rejected).toMatchObject({ success: false, issues: [{ line: 3, column: "workflow", message: messages.mdf.csv.workflowUnpublished("solo-b") }] });
    expect(await workflowOf(a.id, "CSV-W1")).toBeUndefined();

    expect(await upload(csv([["CSV-W1", "Con workflow", "", "active", "2020-01-01", "", "JOB_CHANGE", CODE]]))).toEqual({
      success: true,
      data: { created: 1, updated: 0, unchanged: 0 },
    });
    expect(await workflowOf(a.id, "CSV-W1")).toBe(CODE);
  });

  it("a reason whose workflow has no published version in the target fails the simulation; once the target publishes it, it passes", async () => {
    const pkg = MdfPackage.parse({
      format: PORTABLE_FORMAT,
      records: [
        { object: "event_reason", code: "R-APRUEBA", labels: { "es-MX": "Motivo con workflow" }, status: "active", ...WINDOW, fields: { event: "JOB_CHANGE", workflow: CODE } },
        { object: "event_reason", code: "R-LIBRE", labels: { "es-MX": "Motivo sin workflow" }, status: "active", ...WINDOW, fields: { event: "JOB_CHANGE", workflow: null } },
      ],
    });
    const target = { userId: editorB.authId, tenantId: b.id, aal: "aal2" as const };
    // B has only a draft of the code: the simulation fails on the reason that names it.
    expect(await unpublishedWorkflows(target, pkg.records)).toEqual([{ object: "event_reason", code: "R-APRUEBA", field: "workflow", workflow: CODE }]);
    // Whoever cannot read B's published workflows fails closed: every code counts as missing.
    expect(await unpublishedWorkflows({ userId: b.employee.authId, tenantId: b.id, aal: "aal2" }, pkg.records)).toHaveLength(1);

    await db.query("DELETE FROM public.workflow_definitions WHERE tenant_id = $1 AND code = $2 AND status = 'draft'", [b.id, CODE]);
    await publishedDefinition(db, { tenantId: b.id, code: CODE, objectType: "ec_job_information", steps: [{ type: "direct_manager" }] });
    expect(await unpublishedWorkflows(target, pkg.records)).toEqual([]);
  });
});
