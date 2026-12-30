import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import { publishedDefinition } from "./helpers/workflows";
import { messages } from "@/lib/i18n/es-MX";

/**
 * D66 (Phase 11, PR 5f): the closed list of object types that carry a
 * workflow, against the local database.
 *
 * - workflow_object_types holds exactly the app's list
 *   (messages.workflowRequestTypes, from which the editor's choices and the
 *   zod enum WORKFLOW_OBJECT_TYPES are built);
 *   it is global, read-only for every app role, with RLS enabled and forced
 *   and no delete.
 * - The guard: prisma_app (the app's writes, as an administrator with
 *   admin.manage_workflows) creates a definition only with a listed type; a
 *   workflow stored with a type outside the list keeps it on its next
 *   version; that type does not open the door to another code; the
 *   platform's sessions are not guarded.
 * - workflow_object_type_modules (D64) only names a listed type, with the
 *   same module.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;

/** prisma_app with the user's claims, as the app writes; rolled back. */
async function asApp<T>(t: TestTenant, user: TestUser, run: (q: pg.Client) => Promise<T>): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user.authId, tenant_id: t.id, role: "authenticated" })]);
    return await run(app);
  } finally {
    await app.query("ROLLBACK");
  }
}

const insertDraft = (q: pg.Client, tenantId: string, code: string, objectType: string) =>
  q.query<{ object_type: string }>(
    "INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type) VALUES ($1, $2, $2, $3) RETURNING object_type",
    [tenantId, code, objectType],
  );

beforeAll(async () => {
  a = await world.createTenant();
  await db.query(
    "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin.manage_workflows', 'edit')",
    [a.id, a.adminRoleId],
  );
  // A workflow stored before the list, with a type outside it.
  await publishedDefinition(db, { tenantId: a.id, code: "legado", objectType: "obj_legado", unlisted: true, steps: [{ type: "person", user: a.manager.userId }] });
}, 60_000);

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await db.end();
});

describe("the closed list of workflow object types (D66, PR 5f)", () => {
  it("holds exactly the app's list, every type of EC", async () => {
    const { rows } = await db.query<{ object_type: string; module: string }>(
      "SELECT object_type, module::text AS module FROM public.workflow_object_types ORDER BY 1",
    );
    expect(rows.map((r) => r.object_type)).toEqual(Object.keys(messages.workflowRequestTypes).sort());
    // The app labels their module «Empleados», EC's name.
    for (const row of rows) expect(row.module).toBe("ec");
    for (const { module } of Object.values(messages.workflowRequestTypes)) expect(module).toBe(messages.rbp.modules.ec);
  });

  it("is read by authenticated and prisma_app, written by no app role, with RLS enabled and forced", async () => {
    const { rows: rls } = await db.query("SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE oid = 'public.workflow_object_types'::regclass");
    expect(rls).toEqual([{ enabled: true, forced: true }]);
    const { rows: grants } = await db.query(
      `SELECT r AS role,
              has_table_privilege(r, 'public.workflow_object_types', 'SELECT') AS read,
              has_table_privilege(r, 'public.workflow_object_types', 'INSERT, UPDATE, DELETE, TRUNCATE') AS write
         FROM unnest(ARRAY['anon', 'authenticated', 'prisma_app', 'service_role']) AS r ORDER BY 1`,
    );
    expect(grants).toEqual([
      { role: "anon", read: false, write: false },
      { role: "authenticated", read: true, write: false },
      { role: "prisma_app", read: true, write: false },
      { role: "service_role", read: true, write: false },
    ]);
    const read = await a.employee.client.from("workflow_object_types").select("object_type");
    expect(read.error).toBeNull();
    expect(read.data).toHaveLength(Object.keys(messages.workflowRequestTypes).length);
    await asApp(a, a.admin, async (q) => {
      await expect(q.query("INSERT INTO public.workflow_object_types (object_type, module) VALUES ('obj_nuevo', 'ec')")).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("prisma_app creates a definition only with a listed type", async () => {
    await asApp(a, a.admin, async (q) => {
      expect((await insertDraft(q, a.id, "con-lista", "ec_compensation")).rows).toEqual([{ object_type: "ec_compensation" }]);
    });
    await asApp(a, a.admin, async (q) => {
      await expect(insertDraft(q, a.id, "fuera", "obj_libre")).rejects.toMatchObject({ code: "P0001", message: "workflow.object_type_not_listed" });
    });
  });

  it("a workflow stored with a type outside the list keeps it on its next version, and the type opens nothing to another code", async () => {
    await asApp(a, a.admin, async (q) => {
      const {
        rows: [{ id }],
      } = await q.query<{ id: string }>("SELECT public.workflow_new_version('legado') AS id");
      const { rows } = await q.query("SELECT version, status::text AS status, object_type FROM public.workflow_definitions WHERE id = $1", [id]);
      expect(rows).toEqual([{ version: 2, status: "draft", object_type: "obj_legado" }]);
    });
    await asApp(a, a.admin, async (q) => {
      await expect(insertDraft(q, a.id, "otro", "obj_legado")).rejects.toMatchObject({ code: "P0001", message: "workflow.object_type_not_listed" });
    });
  });

  it("the platform's sessions are not guarded", async () => {
    await db.query("BEGIN");
    try {
      expect((await insertDraft(db, a.id, "plataforma", "obj_plataforma")).rows).toEqual([{ object_type: "obj_plataforma" }]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("workflow_object_type_modules (D64) names only a listed type, with the same module", async () => {
    for (const [type, module] of [
      ["obj_libre", "tih"],
      ["ec_compensation", "tih"],
    ]) {
      await db.query("BEGIN");
      try {
        await expect(db.query("INSERT INTO public.workflow_object_type_modules (object_type, module) VALUES ($1, $2)", [type, module])).rejects.toMatchObject({
          code: "23503",
          constraint: "workflow_object_type_modules_listed_fkey",
        });
      } finally {
        await db.query("ROLLBACK");
      }
    }
  });
});
