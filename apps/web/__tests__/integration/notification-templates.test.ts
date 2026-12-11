import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { NOTIFICATION_EVENTS } from "@scaliahr/email/notification-events";
import {
  NotificationTemplateBody,
  NotificationTemplateSubject,
  FORMAT_CHARS,
  PLATFORM_TEMPLATES,
  TEMPLATE_LOCALES,
  normalizeTemplateBody,
  normalizeTemplateSubject,
} from "@scaliahr/email/notification-templates";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5g, section (d) «Notifications»): the texts of the
 * notices (notification_templates, notification_template_publish,
 * notification_template_reset and the worker's notification_template_for),
 * against the local database, with the role that would break each rule:
 * prisma_app (a real session with a person's claims), authenticated (the Data
 * API) and postgres (the platform). Two tenants: nothing crosses.
 *
 * - Drafts and published versions are read only with
 *   admin.manage_notifications (view or edit); prisma_app writes a draft only
 *   with edit and AAL2. The view level neither writes nor publishes.
 * - Publishing and going back to the platform's text check the key and AAL2
 *   themselves, only prisma_app executes them, and each writes its audit entry
 *   with the old and the new text. A published or retired version never
 *   changes, not even for the platform.
 * - The text rules are the same in the database and in @scaliahr/email's zod
 *   schemas: one corpus runs through both.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
/** A second prisma_app connection: two administrators at once. */
const app2 = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app2.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** admin.manage_notifications (edit), in tenant a and in tenant b: the tenants' admins hold no such key. */
let editorA: TestUser;
let editorB: TestUser;
/** admin.manage_notifications (view) only, in tenant a. */
let viewer: TestUser;
/** admin.manage_object_config (edit) and no admin.manage_notifications, in tenant a. */
let noKey: TestUser;

function claimsOf(user: TestUser, aal: "aal1" | "aal2" = "aal2"): string {
  const claims = JSON.parse(Buffer.from(user.token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
  return JSON.stringify({ ...claims, aal });
}

/** Runs `fn` as prisma_app with the user's claims, in a transaction that is rolled back. */
async function asApp<T>(user: TestUser, fn: () => Promise<T>, aal: "aal1" | "aal2" = "aal2"): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user, aal)]);
    return await fn();
  } finally {
    await app.query("ROLLBACK");
  }
}

/** Runs `fn` as prisma_app with the user's claims and commits: what other sessions (the Data API) then see. */
async function committed<T>(user: TestUser, fn: () => Promise<T>): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user)]);
    const out = await fn();
    await app.query("COMMIT");
    return out;
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

type Failure = { code?: string; message: string; constraint?: string } | null;

/** The error of one statement, inside a savepoint so the transaction goes on. */
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<Failure> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; message: string; constraint?: string };
    return { code: e.code, message: e.message, constraint: e.constraint };
  }
}

/** Rows changed by one statement (0 when the policies hide the row). */
async function changed(client: pg.Client, sql: string, params: unknown[] = []): Promise<number> {
  return (await client.query(sql, params)).rowCount ?? 0;
}

interface Draft {
  id: string;
  version: number;
  /** As the database wrote it, to the microsecond: what publishing compares. */
  updated_at: string;
}

const INSERT = "INSERT INTO public.notification_templates (tenant_id, event_type, locale, subject, body) VALUES ($1, $2, $3, $4, $5)";

/** A new draft of (event, locale) in the session's tenant, by prisma_app. */
async function newDraft(tenantId: string, event: string, locale: string, subject = "Aviso de {{empresa}}", body = "Revisa {{liga}}."): Promise<Draft> {
  const { rows } = await app.query<Draft>(`${INSERT} RETURNING id, version, updated_at::text AS updated_at`, [tenantId, event, locale, subject, body]);
  return rows[0];
}

async function currentUpdatedAt(id: string): Promise<string> {
  const { rows } = await app.query<{ updated_at: string }>("SELECT updated_at::text AS updated_at FROM public.notification_templates WHERE id = $1", [id]);
  return rows[0].updated_at;
}

/** Publishes a new version of (event, locale) in the user's tenant; commits. */
async function publish(user: TestUser, tenantId: string, event: string, locale: string, subject: string, body: string): Promise<Draft> {
  return committed(user, async () => {
    const draft = await newDraft(tenantId, event, locale, subject, body);
    await app.query(PUBLISH, [draft.id, await currentUpdatedAt(draft.id)]);
    return draft;
  });
}

const PUBLISH = "SELECT public.notification_template_publish($1, $2::timestamptz)";
const RESET = "SELECT public.notification_template_reset($1, $2, $3)";
const DISCARD = "UPDATE public.notification_templates SET deleted_at = now() WHERE id = $1";
const NOT_ALLOWED = { code: "42501", message: "notification.template_not_allowed" };
const NOT_DRAFT = { code: "P0001", message: "notification.template_not_draft" };

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  editorA = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin_center.access", "view"], ["admin.manage_notifications", "edit"]], "self"), editorA.userId);
  editorB = await world.addMember(b.id, "employee");
  await world.grantRoleTo(b.id, await world.createCustomRole(b.id, [["admin_center.access", "view"], ["admin.manage_notifications", "edit"]], "self"), editorB.userId);
  viewer = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin_center.access", "view"], ["admin.manage_notifications", "view"]], "self"), viewer.userId);
  noKey = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin_center.access", "view"], ["admin.manage_object_config", "edit"]], "self"), noKey.userId);
}, 120_000);

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await app2.end();
  await db.end();
});

describe("notification_templates: schema and privileges (D66, PR 5g)", () => {
  it("has FORCE RLS, its policies and a RESTRICTIVE USING (false) DELETE policy", async () => {
    const { rows: rls } = await db.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.notification_templates'::regclass",
    );
    expect(rls).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    const { rows: policies } = await db.query(
      `SELECT policyname, cmd, permissive, roles::text[] AS roles, qual FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'notification_templates' ORDER BY policyname`,
    );
    expect(policies.map(({ qual: _qual, ...p }) => p)).toEqual([
      { policyname: "no_hard_delete_authenticated", cmd: "DELETE", permissive: "RESTRICTIVE", roles: ["authenticated", "prisma_app", "service_role"] },
      { policyname: "notification_templates_rbp_insert", cmd: "INSERT", permissive: "PERMISSIVE", roles: ["prisma_app"] },
      { policyname: "notification_templates_rbp_update", cmd: "UPDATE", permissive: "PERMISSIVE", roles: ["prisma_app"] },
      { policyname: "notification_templates_select", cmd: "SELECT", permissive: "PERMISSIVE", roles: ["authenticated", "prisma_app"] },
    ]);
    expect(policies[0].qual).toBe("false");
  });

  it("grants by column to prisma_app only; the Data API and the platform's service_role read; nothing to anon or worker_app", async () => {
    const columns = [
      "id", "tenant_id", "event_type", "locale", "version", "status", "subject", "body", "created_at", "created_by",
      "updated_at", "updated_by", "published_at", "published_by", "retired_at", "deleted_at", "deleted_by",
    ];
    const privileges = async (role: string) => {
      const out: Record<string, string[]> = {};
      for (const privilege of ["SELECT", "INSERT", "UPDATE"]) {
        const { rows: found } = await db.query<{ col: string }>(
          `SELECT c AS col FROM unnest($1::text[]) AS c
           WHERE has_column_privilege($2, 'public.notification_templates', c, $3) ORDER BY c`,
          [columns, role, privilege],
        );
        out[privilege] = found.map((r) => r.col);
      }
      const { rows: table } = await db.query(
        `SELECT has_table_privilege($1, 'public.notification_templates', 'DELETE') AS d,
                has_table_privilege($1, 'public.notification_templates', 'TRUNCATE') AS t`,
        [role],
      );
      return { ...out, DELETE: table[0].d, TRUNCATE: table[0].t };
    };
    const everything = [...columns].sort();
    expect(await privileges("prisma_app")).toEqual({
      SELECT: everything,
      INSERT: ["body", "event_type", "locale", "subject", "tenant_id"],
      UPDATE: ["body", "deleted_at", "subject"],
      DELETE: false,
      TRUNCATE: false,
    });
    expect(await privileges("authenticated")).toEqual({ SELECT: everything, INSERT: [], UPDATE: [], DELETE: false, TRUNCATE: false });
    // As on every tenant table (rls-isolation.test.ts): the platform's server key reads and writes nothing.
    expect(await privileges("service_role")).toEqual({ SELECT: everything, INSERT: [], UPDATE: [], DELETE: false, TRUNCATE: false });
    for (const role of ["anon", "worker_app", "email_enqueuer"]) {
      expect(await privileges(role), role).toEqual({ SELECT: [], INSERT: [], UPDATE: [], DELETE: false, TRUNCATE: false });
    }
  });

  it("publishing and going back are prisma_app's, the worker's read is worker_app's; all SECURITY DEFINER with an empty search_path", async () => {
    const functions = [
      "public.notification_template_publish(uuid, timestamptz)",
      "public.notification_template_reset(text, text, uuid)",
      "public.notification_template_for(uuid, text)",
      "public.notification_template_session()",
      "public.notification_template_guard()",
      "public.tenant_email_locale(uuid)",
    ];
    const { rows } = await db.query<{ fn: string; roles: string[]; definer: boolean; config: string[] }>(
      `SELECT f AS fn,
              ARRAY(SELECT r FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app', 'email_enqueuer']) AS r
                    WHERE has_function_privilege(r, f::regprocedure, 'EXECUTE')) AS roles,
              p.prosecdef AS definer, p.proconfig AS config
       FROM unnest($1::text[]) AS f JOIN pg_proc p ON p.oid = f::regprocedure`,
      [functions],
    );
    expect(rows).toEqual([
      { fn: functions[0], roles: ["prisma_app"], definer: true, config: ['search_path=""'] },
      { fn: functions[1], roles: ["prisma_app"], definer: true, config: ['search_path=""'] },
      { fn: functions[2], roles: ["worker_app"], definer: true, config: ['search_path=""'] },
      { fn: functions[3], roles: [], definer: true, config: ['search_path=""'] },
      { fn: functions[4], roles: [], definer: true, config: ['search_path=""'] },
      { fn: functions[5], roles: ["prisma_app"], definer: true, config: ['search_path=""'] },
    ]);
  });

  it("tells the editor the language of the tenant's notices (platform.locale), to prisma_app only, per tenant", async () => {
    const locale = async (tenantId: string) =>
      (await app.query<{ locale: string | null }>("SELECT public.tenant_email_locale($1) AS locale", [tenantId])).rows[0].locale;
    const before = (await db.query<{ value: unknown }>("SELECT value_json AS value FROM public.system_configurations WHERE tenant_id = $1 AND key = 'platform.locale'", [b.id])).rows;
    await db.query(
      `INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES ($1, 'platform.locale', '"en"'::jsonb)
       ON CONFLICT (tenant_id, key) DO UPDATE SET value_json = EXCLUDED.value_json`,
      [b.id],
    );
    try {
      expect(await locale(b.id)).toBe("en");
      expect(await locale(a.id)).not.toBe("en");
      expect(await locale(randomUUID())).toBeNull();
      // The Data API cannot ask it, for its own tenant or another's.
      const { error } = await editorA.client.rpc("tenant_email_locale", { p_tenant_id: a.id });
      expect(error?.code).toBe("42501");
    } finally {
      if (before.length === 0) await db.query("DELETE FROM public.system_configurations WHERE tenant_id = $1 AND key = 'platform.locale'", [b.id]);
      else await db.query("UPDATE public.system_configurations SET value_json = $2 WHERE tenant_id = $1 AND key = 'platform.locale'", [b.id, JSON.stringify(before[0].value)]);
    }
  });

  it("lists the same events and locales as @scaliahr/email", async () => {
    const def = async (name: string) =>
      (await db.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1", [name])).rows[0].def;
    expect([...(await def("notification_templates_event_type_known")).matchAll(/'(workflow\.[a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual(
      [...NOTIFICATION_EVENTS].sort(),
    );
    expect([...(await def("notification_templates_locale_check")).matchAll(/'([a-z]{2}-[A-Z]{2})'/g)].map((m) => m[1])).toEqual([...TEMPLATE_LOCALES]);
  });
});

describe("who reads and writes a notice text (D66, PR 5g)", () => {
  let draft: Draft;
  let published: Draft;

  beforeAll(async () => {
    published = await publish(editorA, a.id, "workflow.approved", "es-MX", "Aprobada en {{empresa}}", "Tu solicitud de {{workflow}} fue aprobada: {{liga}}");
    draft = await committed(editorA, () => newDraft(a.id, "workflow.rejected", "es-MX", "Borrador de {{empresa}}", "Borrador: {{liga}}"));
  });

  it("drafts and published versions are invisible without the key: to an employee, to another key's holder, to another tenant", async () => {
    for (const user of [a.employee, a.admin, noKey, editorB, b.employee]) {
      for (const id of [draft.id, published.id]) {
        const { data, error } = await user.client.from("notification_templates").select("id").eq("id", id);
        expect(error).toBeNull();
        expect(data).toEqual([]);
        await asApp(user, async () => {
          expect((await app.query("SELECT 1 FROM public.notification_templates WHERE id = $1", [id])).rowCount).toBe(0);
        });
      }
    }
  });

  it("the key, view or edit, reads both, through the Data API and prisma_app", async () => {
    for (const user of [editorA, viewer]) {
      const { data, error } = await user.client.from("notification_templates").select("id, status").in("id", [draft.id, published.id]).order("status");
      expect(error).toBeNull();
      expect(data).toEqual([
        { id: draft.id, status: "draft" },
        { id: published.id, status: "published" },
      ]);
      await asApp(user, async () => {
        expect((await app.query("SELECT 1 FROM public.notification_templates WHERE id = ANY($1::uuid[])", [[draft.id, published.id]])).rowCount).toBe(2);
      });
    }
  });

  it("the Data API writes none of it and executes neither function; prisma_app deletes nothing, even with the key and AAL2", async () => {
    const insert = await editorA.client.from("notification_templates").insert({ tenant_id: a.id, event_type: "workflow.cc", locale: "es-MX", subject: "x", body: "y" });
    expect(insert.error?.code).toBe("42501");
    const update = await editorA.client.from("notification_templates").update({ subject: "Cambiado" }).eq("id", draft.id);
    expect(update.error?.code).toBe("42501");
    const remove = await editorA.client.from("notification_templates").delete().eq("id", draft.id);
    expect(remove.error?.code).toBe("42501");
    const rpc = await editorA.client.rpc("notification_template_publish", { p_id: draft.id, p_expected_updated_at: draft.updated_at });
    expect(rpc.error?.code).toBe("42501");
    const reset = await editorA.client.rpc("notification_template_reset", { p_event: "workflow.approved", p_locale: "es-MX", p_expected_id: published.id });
    expect(reset.error?.code).toBe("42501");
    const read = await editorA.client.rpc("notification_template_for", { p_outbox_id: randomUUID(), p_locale: "es-MX" });
    expect(read.error?.code).toBe("42501");
    await asApp(editorA, async () => {
      expect((await failure(app, "DELETE FROM public.notification_templates WHERE id = $1", [draft.id]))?.code).toBe("42501");
      expect((await failure(app, "SELECT * FROM public.notification_template_for($1, 'es-MX')", [randomUUID()]))?.code).toBe("42501");
    });
    const { rows } = await db.query("SELECT subject, status, deleted_at FROM public.notification_templates WHERE id = $1", [draft.id]);
    expect(rows).toEqual([{ subject: "Borrador de {{empresa}}", status: "draft", deleted_at: null }]);
  });

  it("a role without admin.manage_notifications (edit) writes, publishes and resets nothing; the view level neither", async () => {
    for (const user of [viewer, noKey, a.employee]) {
      await asApp(user, async () => {
        expect((await failure(app, INSERT, [a.id, "workflow.cc", "es-MX", "Hola", "Adiós"]))?.code).toBe("42501");
        expect(await changed(app, "UPDATE public.notification_templates SET subject = 'Otro' WHERE id = $1", [draft.id])).toBe(0);
        expect(await changed(app, DISCARD, [draft.id])).toBe(0);
        expect(await failure(app, PUBLISH, [draft.id, draft.updated_at])).toMatchObject(NOT_ALLOWED);
        expect(await failure(app, RESET, ["workflow.approved", "es-MX", published.id])).toMatchObject(NOT_ALLOWED);
      });
    }
    const { rows } = await db.query("SELECT id, status, subject FROM public.notification_templates WHERE id = ANY($1::uuid[]) ORDER BY status", [[draft.id, published.id]]);
    expect(rows).toEqual([
      { id: draft.id, status: "draft", subject: "Borrador de {{empresa}}" },
      { id: published.id, status: "published", subject: "Aprobada en {{empresa}}" },
    ]);
  });

  it("asks AAL2: the draft's writes, publishing and going back", async () => {
    await asApp(
      editorA,
      async () => {
        expect((await failure(app, INSERT, [a.id, "workflow.cc", "es-MX", "Hola", "Adiós"]))?.code).toBe("42501");
        expect(await changed(app, "UPDATE public.notification_templates SET subject = 'Otro' WHERE id = $1", [draft.id])).toBe(0);
        expect(await failure(app, PUBLISH, [draft.id, draft.updated_at])).toMatchObject({ code: "42501", message: "notification.template_aal2_required" });
        expect(await failure(app, RESET, ["workflow.approved", "es-MX", published.id])).toMatchObject({
          code: "42501",
          message: "notification.template_aal2_required",
        });
      },
      "aal1",
    );
  });

  it("without a session, publishing and going back refuse", async () => {
    await app.query("BEGIN");
    try {
      expect(await failure(app, PUBLISH, [draft.id, draft.updated_at])).toMatchObject({ code: "42501", message: "notification.no_session" });
      expect(await failure(app, RESET, ["workflow.approved", "es-MX", published.id])).toMatchObject({ code: "42501", message: "notification.no_session" });
    } finally {
      await app.query("ROLLBACK");
    }
  });

  it("another tenant's rows are not reached: its draft answers like a missing one, its published text is not reset", async () => {
    await asApp(editorB, async () => {
      expect(await failure(app, PUBLISH, [draft.id, draft.updated_at])).toMatchObject(NOT_DRAFT);
      expect(await failure(app, PUBLISH, [randomUUID(), draft.updated_at])).toMatchObject(NOT_DRAFT);
      expect(await failure(app, RESET, ["workflow.approved", "es-MX", published.id])).toMatchObject({
        code: "P0001",
        message: "notification.template_not_published",
      });
      expect(await changed(app, "UPDATE public.notification_templates SET subject = 'Cruzado' WHERE id = $1", [draft.id])).toBe(0);
      expect(await changed(app, DISCARD, [draft.id])).toBe(0);
      // A row naming tenant a, written from tenant b's session.
      expect((await failure(app, INSERT, [a.id, "workflow.cc", "es-MX", "Hola", "Adiós"]))?.code).toBe("42501");
      // Its own pair is free: tenant a's draft of the same pair does not count.
      expect(await failure(app, INSERT, [b.id, "workflow.rejected", "es-MX", "De b", "Texto de b"])).toBeNull();
    });
  });
});

describe("drafts, publishing and the platform's text (D66, PR 5g)", () => {
  it("one live draft per pair; a discarded draft keeps its number, is stamped and then frozen", async () => {
    await asApp(editorA, async () => {
      const first = await newDraft(a.id, "workflow.contributor", "en-US", "Help at {{empresa}}", "Open {{liga}}");
      expect(await failure(app, INSERT, [a.id, "workflow.contributor", "en-US", "Other", "Other"])).toMatchObject({
        code: "23505",
        constraint: "notification_templates_one_draft_key",
      });
      // The other locale is another pair.
      expect(await failure(app, INSERT, [a.id, "workflow.contributor", "es-MX", "Otro", "Otro"])).toBeNull();
      expect(await changed(app, "UPDATE public.notification_templates SET subject = 'Help now at {{empresa}}' WHERE id = $1", [first.id])).toBe(1);
      expect(await changed(app, DISCARD, [first.id])).toBe(1);
      const { rows } = await app.query("SELECT status, deleted_by, subject FROM public.notification_templates WHERE id = $1", [first.id]);
      expect(rows).toEqual([{ status: "draft", deleted_by: editorA.userId, subject: "Help now at {{empresa}}" }]);
      // The policies no longer reach it, and it is not published.
      expect(await changed(app, "UPDATE public.notification_templates SET subject = 'Again' WHERE id = $1", [first.id])).toBe(0);
      expect(await failure(app, PUBLISH, [first.id, await currentUpdatedAt(first.id)])).toMatchObject(NOT_DRAFT);
      const second = await newDraft(a.id, "workflow.contributor", "en-US");
      expect(second.version).toBe(first.version + 1);
      // prisma_app never names a version, a status or a stamp.
      for (const column of ["version", "status", "published_at", "updated_by", "created_by"]) {
        expect((await failure(app, `UPDATE public.notification_templates SET ${column} = ${column} WHERE id = $1`, [second.id]))?.code, column).toBe("42501");
      }
    });
  });

  it("publishing retires the published version in the same call and writes the old and the new text", async () => {
    const v1 = await publish(editorA, a.id, "workflow.cancelled", "es-MX", "Cancelada en {{empresa}}", "Se canceló {{workflow}}.\n\n{{liga}}");
    const v2 = await publish(editorA, a.id, "workflow.cancelled", "es-MX", "Se canceló una solicitud", "Ya no hace falta actuar: {{liga}}");
    const { rows } = await db.query(
      `SELECT id, version, status, published_by, retired_at IS NOT NULL AS retired FROM public.notification_templates
       WHERE tenant_id = $1 AND event_type = 'workflow.cancelled' AND locale = 'es-MX' ORDER BY version`,
      [a.id],
    );
    expect(rows).toEqual([
      { id: v1.id, version: v1.version, status: "retired", published_by: editorA.userId, retired: true },
      { id: v2.id, version: v2.version, status: "published", published_by: editorA.userId, retired: false },
    ]);
    const audit = await db.query(
      `SELECT user_id, entity, entity_id, diff FROM public.audit_logs
       WHERE tenant_id = $1 AND action = 'NOTIFICATION_TEMPLATE_PUBLISHED' AND entity_id = ANY($2::text[]) ORDER BY created_at`,
      [a.id, [v1.id, v2.id]],
    );
    expect(audit.rows).toEqual([
      {
        user_id: editorA.userId,
        entity: "notification_template",
        entity_id: v1.id,
        diff: {
          event: "workflow.cancelled",
          locale: "es-MX",
          version: v1.version,
          retired_version: null,
          subject: [null, "Cancelada en {{empresa}}"],
          body: [null, "Se canceló {{workflow}}.\n\n{{liga}}"],
        },
      },
      {
        user_id: editorA.userId,
        entity: "notification_template",
        entity_id: v2.id,
        diff: {
          event: "workflow.cancelled",
          locale: "es-MX",
          version: v2.version,
          retired_version: v1.version,
          subject: ["Cancelada en {{empresa}}", "Se canceló una solicitud"],
          body: ["Se canceló {{workflow}}.\n\n{{liga}}", "Ya no hace falta actuar: {{liga}}"],
        },
      },
    ]);
  });

  it("a published or retired version never changes, not for prisma_app and not for the platform", async () => {
    const v1 = await publish(editorA, a.id, "workflow.sent_back", "es-MX", "Te la regresaron", "Revisa {{liga}}");
    const v2 = await publish(editorA, a.id, "workflow.sent_back", "es-MX", "Regresada en {{empresa}}", "Corrige y reenvía: {{liga}}");
    await asApp(editorA, async () => {
      for (const v of [v1, v2]) {
        expect(await changed(app, "UPDATE public.notification_templates SET subject = 'Otro' WHERE id = $1", [v.id])).toBe(0);
        expect(await changed(app, DISCARD, [v.id])).toBe(0);
        expect(await failure(app, PUBLISH, [v.id, await currentUpdatedAt(v.id)])).toMatchObject(NOT_DRAFT);
      }
    });
    await db.query("BEGIN");
    try {
      for (const [sql, id] of [
        ["UPDATE public.notification_templates SET subject = 'Otro' WHERE id = $1", v2.id],
        ["UPDATE public.notification_templates SET body = 'Otro' WHERE id = $1", v1.id],
        ["UPDATE public.notification_templates SET status = 'published', retired_at = NULL WHERE id = $1", v1.id],
        ["UPDATE public.notification_templates SET status = 'draft', published_at = NULL, published_by = NULL WHERE id = $1", v2.id],
        // Retiring is the one change, and the text goes with it unchanged.
        ["UPDATE public.notification_templates SET status = 'retired', retired_at = now(), subject = 'Otro' WHERE id = $1", v2.id],
      ] as const) {
        expect(await failure(db, sql, [id]), sql).toMatchObject(NOT_DRAFT);
      }
      expect(await failure(db, "UPDATE public.notification_templates SET event_type = 'workflow.cc' WHERE id = $1", [v2.id])).toMatchObject({
        code: "42501",
        message: "notification.template_identity_frozen",
      });
    } finally {
      await db.query("ROLLBACK");
    }
    const { rows } = await db.query("SELECT subject, body, status FROM public.notification_templates WHERE id = ANY($1::uuid[]) ORDER BY version", [[v1.id, v2.id]]);
    expect(rows).toEqual([
      { subject: "Te la regresaron", body: "Revisa {{liga}}", status: "retired" },
      { subject: "Regresada en {{empresa}}", body: "Corrige y reenvía: {{liga}}", status: "published" },
    ]);
  });

  it("a draft changed since it was reviewed is not published", async () => {
    const draft = await committed(editorA, () => newDraft(a.id, "workflow.commented", "es-MX"));
    await committed(editorA, () => app.query("UPDATE public.notification_templates SET body = 'Hay un comentario: {{liga}}' WHERE id = $1", [draft.id]));
    await asApp(editorA, async () => {
      expect(await failure(app, PUBLISH, [draft.id, draft.updated_at])).toMatchObject({ code: "P0001", message: "notification.template_draft_changed" });
      expect(await failure(app, PUBLISH, [draft.id, await currentUpdatedAt(draft.id)])).toBeNull();
    });
    await committed(editorA, () => app.query(DISCARD, [draft.id]));
  });

  it("going back to the platform's text retires the published version, keeps a live draft and writes the old text", async () => {
    const v1 = await publish(editorA, a.id, "workflow.assigned", "en-US", "A request for you at {{empresa}}", "Open {{liga}}");
    const draft = await committed(editorA, () => newDraft(a.id, "workflow.assigned", "en-US", "Next text", "Next {{liga}}"));
    await asApp(editorA, async () => {
      // Another version took its place, or none is published: refused.
      expect(await failure(app, RESET, ["workflow.assigned", "en-US", draft.id])).toMatchObject({
        code: "P0001",
        message: "notification.template_published_changed",
      });
      expect(await failure(app, RESET, ["workflow.assigned", "es-MX", v1.id])).toMatchObject({ code: "P0001", message: "notification.template_not_published" });
    });
    const retired = await committed(editorA, async () => (await app.query<{ v: number }>(`${RESET} AS v`, ["workflow.assigned", "en-US", v1.id])).rows[0].v);
    expect(retired).toBe(v1.version);
    const { rows } = await db.query(
      "SELECT id, status FROM public.notification_templates WHERE tenant_id = $1 AND event_type = 'workflow.assigned' AND locale = 'en-US' ORDER BY version",
      [a.id],
    );
    expect(rows).toEqual([
      { id: v1.id, status: "retired" },
      { id: draft.id, status: "draft" },
    ]);
    const audit = await db.query(
      "SELECT user_id, entity, entity_id, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'NOTIFICATION_TEMPLATE_RESET'",
      [a.id],
    );
    expect(audit.rows).toEqual([
      {
        user_id: editorA.userId,
        entity: "notification_template",
        entity_id: v1.id,
        diff: {
          event: "workflow.assigned",
          locale: "en-US",
          retired_version: v1.version,
          subject: ["A request for you at {{empresa}}", null],
          body: ["Open {{liga}}", null],
        },
      },
    ]);
    // A second reset finds nothing published.
    await asApp(editorA, async () => {
      expect(await failure(app, RESET, ["workflow.assigned", "en-US", v1.id])).toMatchObject({ code: "P0001", message: "notification.template_not_published" });
    });
    await committed(editorA, () => app.query(DISCARD, [draft.id]));
  });

  /** One statement as `user` on `client`, in its own transaction: "done", or the error's message. */
  async function alone(client: pg.Client, user: TestUser, sql: string, params: unknown[]): Promise<string> {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user)]);
      await client.query(sql, params);
      await client.query("COMMIT");
      return "done";
    } catch (error) {
      await client.query("ROLLBACK");
      return (error as Error).message;
    }
  }

  async function statuses(tenantId: string, event: string, locale: string): Promise<{ id: string; status: string }[]> {
    const { rows } = await db.query(
      "SELECT id, status FROM public.notification_templates WHERE tenant_id = $1 AND event_type = $2 AND locale = $3 AND deleted_at IS NULL ORDER BY version",
      [tenantId, event, locale],
    );
    return rows;
  }

  it("two administrators publish the same draft at once: one publishes it, the other is refused, one version is published", async () => {
    const v1 = await publish(editorB, b.id, "workflow.approved", "en-US", "Approved", "Open {{liga}}");
    const draft = await committed(editorB, () => newDraft(b.id, "workflow.approved", "en-US", "Approved again", "Open it: {{liga}}"));
    const outcomes = await Promise.all([app, app2].map((client) => alone(client, editorB, PUBLISH, [draft.id, draft.updated_at])));
    expect(outcomes.filter((o) => o === "done")).toHaveLength(1);
    expect(outcomes.find((o) => o !== "done")).toMatch(/^notification\.template_(not_draft|draft_changed)$/);
    expect(await statuses(b.id, "workflow.approved", "en-US")).toEqual([
      { id: v1.id, status: "retired" },
      { id: draft.id, status: "published" },
    ]);
    const { rows } = await db.query("SELECT count(*)::int AS n FROM public.audit_logs WHERE tenant_id = $1 AND action = 'NOTIFICATION_TEMPLATE_PUBLISHED' AND entity_id = $2", [
      b.id,
      draft.id,
    ]);
    expect(rows[0].n).toBe(1);
  });

  it("publishing and going back to the platform's text at once leave one published version, whichever runs first", async () => {
    const v1 = await publish(editorB, b.id, "workflow.cc", "en-US", "Copied", "Open {{liga}}");
    const draft = await committed(editorB, () => newDraft(b.id, "workflow.cc", "en-US", "Copied again", "Open it: {{liga}}"));
    const [published, reset] = await Promise.all([
      alone(app, editorB, PUBLISH, [draft.id, draft.updated_at]),
      alone(app2, editorB, RESET, ["workflow.cc", "en-US", v1.id]),
    ]);
    // Publishing first: going back finds another version published. Going back first: publishing retires nothing.
    expect(published).toBe("done");
    expect(["done", "notification.template_published_changed"]).toContain(reset);
    expect(await statuses(b.id, "workflow.cc", "en-US")).toEqual([
      { id: v1.id, status: "retired" },
      { id: draft.id, status: "published" },
    ]);
  });

  it("one published version per pair is the database's own rule: a second one is refused even for the platform", async () => {
    await publish(editorB, b.id, "workflow.commented", "en-US", "A comment", "Open {{liga}}");
    const draft = await committed(editorB, () => newDraft(b.id, "workflow.commented", "en-US", "Another comment", "Open it: {{liga}}"));
    await db.query("BEGIN");
    try {
      expect(await failure(db, "UPDATE public.notification_templates SET status = 'published', published_at = now() WHERE id = $1", [draft.id])).toMatchObject({
        code: "23505",
        constraint: "notification_templates_one_published_key",
      });
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("what the worker reads (D66, PR 5g; D59: the event and a link, never the change's data)", () => {
  /** A pending outbox row of tenant a, optionally on a request of a published workflow named `workflow`. */
  async function outboxRow(event: string, workflow: string | null): Promise<string> {
    const outboxId = randomUUID();
    let requestId: string | null = null;
    if (workflow !== null) {
      // The engine's guards and foreign keys are not the subject here: the rows are written as the platform.
      const definitionId = randomUUID();
      requestId = randomUUID();
      await db.query("SET LOCAL session_replication_role = replica");
      await db.query(
        `INSERT INTO public.workflow_definitions (id, tenant_id, code, name, object_type, status, published_at)
         VALUES ($1, $2, $3, $4, 'ec_job_information', 'published', now())`,
        [definitionId, a.id, `it-${definitionId.slice(0, 8)}`, workflow],
      );
      await db.query(
        `INSERT INTO public.workflow_requests (id, tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id)
         VALUES ($1, $2, $3, 'ec_job_information', $4, $5, $5)`,
        [requestId, a.id, definitionId, randomUUID(), a.employee.userId],
      );
      await db.query("SET LOCAL session_replication_role = origin");
    }
    await db.query(
      `INSERT INTO public.notification_outbox (id, tenant_id, recipient_user_id, channel, event_type, workflow_request_id)
       VALUES ($1, $2, $3, 'email', $4, $5)`,
      [outboxId, a.id, a.employee.userId, event, requestId],
    );
    return outboxId;
  }

  const read = async (outboxId: string, locale: string) =>
    (await db.query("SELECT * FROM public.notification_template_for($1, $2)", [outboxId, locale])).rows;

  it("hands the published text in the asked locale, the workflow's name, and nothing once the row is closed", async () => {
    await publish(editorA, a.id, "workflow.cc", "es-MX", "Copia de {{workflow}}", "Te copiaron en {{workflow}}: {{liga}}");
    await committed(editorA, () => newDraft(a.id, "workflow.cc", "es-MX", "Borrador sin publicar", "Borrador {{liga}}"));
    await db.query("BEGIN");
    try {
      const withRequest = await outboxRow("workflow.cc", "Alta de puesto");
      expect(await read(withRequest, "es-MX")).toEqual([
        { subject: "Copia de {{workflow}}", body: "Te copiaron en {{workflow}}: {{liga}}", workflow_name: "Alta de puesto" },
      ]);
      // No published text in this locale: the platform's (nulls); the draft is never handed.
      expect(await read(withRequest, "en-US")).toEqual([{ subject: null, body: null, workflow_name: "Alta de puesto" }]);
      // An event with no published text and no request: the platform's text, no workflow name.
      const commented = await outboxRow("workflow.commented", null);
      expect(await read(commented, "es-MX")).toEqual([{ subject: null, body: null, workflow_name: null }]);
      await db.query("UPDATE public.notification_outbox SET status = 'sent', processed_at = now() WHERE id = $1", [withRequest]);
      expect(await read(withRequest, "es-MX")).toEqual([]);
      expect(await read(randomUUID(), "es-MX")).toEqual([]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("hands only the published version: a retired one, or another tenant's, never", async () => {
    await publish(editorB, b.id, "workflow.rejected", "en-US", "Rejected at b", "Tenant b: {{liga}}");
    await publish(editorA, a.id, "workflow.rejected", "en-US", "Rejected, first text", "First {{liga}}");
    await publish(editorA, a.id, "workflow.rejected", "en-US", "Rejected, second text", "Second {{liga}}");
    await db.query("BEGIN");
    try {
      const row = await outboxRow("workflow.rejected", null);
      expect(await read(row, "en-US")).toEqual([{ subject: "Rejected, second text", body: "Second {{liga}}", workflow_name: null }]);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("the text rules: the same in the database and in zod (D66, PR 5g)", () => {
  const astral = "😀";
  /** Each raw text and whether its normalized text is taken: zod and the database must both say so. */
  const SUBJECTS: [string, boolean][] = [
    ["Tienes una solicitud de {{workflow}}", true],
    ["  Aviso   de\t{{empresa}}  ", true],
    ["Línea uno\nlínea dos", true],
    ["Uno\r\ndos", true],
    ["Con\u2028separador", true],
    ["Con\u2029párrafo", true],
    ["Con\u0085NEL", false],
    ["Con\u0007campana", false],
    ["", false],
    ["   ", false],
    ["x".repeat(120), true],
    ["x".repeat(121), false],
    [astral.repeat(60), true],
    [astral.repeat(60) + "x", false],
    ["<b>Hola</b>", false],
    ["a > b", false],
    ["Ver {{liga}}", false],
    ["Hola {{nombre}}", false],
    ["Hola {{ empresa }}", false],
    ["Hola {{EMPRESA}}", false],
    ["{{empresa}} {{workflow}}", true],
    ["{{empresa}} {{workflow}} {{empresa}}", false],
    ["{{{empresa}}}", true],
    ["Llaves sueltas {{", false],
    ["Llaves sueltas }}", false],
    ["Una { y una }", true],
    ["Visita https://ejemplo.com", false],
    ["Visita WWW.ejemplo.com", false],
    ["mailto:alguien", true],
    ["Solicitud ✅ aprobada", true],
    ["Aviso \u202Eetneserp", false],
    ["Hola\u200Bmundo", false],
    ["Hola\u00ADmundo", false],
    ["Hola \u{E0041}", false],
    ["Confirma en miportal-rh.com/login", false],
    ["Escribe a rh@acme.mx", false],
    ["Visita acmé.com", false],
    ["Hola.Adiós", false],
    ["Hola. Adiós", true],
    ["Acme S.A. de C.V.", true],
    ["Hola\u00a0. Bien", true],
  ];
  const BODIES: [string, boolean][] = [
    ["Hola.\n\nAbre {{liga}} en {{empresa}}.", true],
    ["\n\n  Texto con espacios  \n\n", true],
    ["Uno\r\ndos\rtres", true],
    ["Con\ttab", true],
    ["Con\u2028separador", false],
    ["Con\u000bvertical", false],
    ["Con\u001bescape", false],
    ["", false],
    ["\n \n", false],
    ["y".repeat(2000), true],
    ["y".repeat(2001), false],
    [astral.repeat(1000), true],
    [astral.repeat(1000) + "y", false],
    ["<p>Hola</p>", false],
    ["<script>alert(1)</script>", false],
    ["{{liga}} ".repeat(8).trim(), true],
    ["{{liga}} ".repeat(9).trim(), false],
    ["Hola {{nombre}}", false],
    ["Hola {{liga}}}", true],
    ["Abre http://otro.com", false],
    ["Abre ftp://otro.com", false],
    ["Abre www.otro.com", false],
    ["Línea\n\n\n\nmuchas", true],
    ["Fin.\nOtra línea", true],
    ["Uno\u202Edos", false],
    ["Uno\uFEFFdos", false],
    ["Uno\u{E0001}dos", false],
    ["Entra a x.co", false],
    ["Escribe a rh@acme.mx", false],
    ["Paga en {{empresa}}.mx", false],
    ["Con\u00a0espacio duro", true],
  ];

  /** A draft of a pair no other test writes, to probe the UPDATE path; rolled back with the probe. */
  const PROBE = ["workflow.sent_back", "en-US"] as const;

  /**
   * Whether the database takes `text` as the part (the other part a fixed
   * valid text), as prisma_app with the key: by INSERT of a new draft and by
   * UPDATE of a live one, which must agree.
   */
  async function databaseTakes(part: "subject" | "body", text: string): Promise<boolean> {
    const subject = part === "subject" ? text : "Asunto válido";
    const body = part === "body" ? text : "Cuerpo válido {{liga}}";
    const inserted = await failure(app, INSERT, [a.id, "workflow.contributor", "es-MX", subject, body]);
    const draft = await newDraft(a.id, ...PROBE);
    const updated = await failure(app, `UPDATE public.notification_templates SET ${part} = $1 WHERE id = $2`, [text, draft.id]);
    for (const refused of [inserted, updated]) {
      if (refused !== null) expect(refused, text).toMatchObject({ code: "23514", constraint: `notification_templates_${part}_rules` });
    }
    expect(updated === null, `${JSON.stringify(text)}: UPDATE as INSERT`).toBe(inserted === null);
    return inserted === null;
  }

  it("zod and the database take each subject as the corpus says, by its normalized text; the raw text with a line break never", async () => {
    await asApp(editorA, async () => {
      for (const [raw, takes] of SUBJECTS) {
        const parsed = NotificationTemplateSubject.safeParse(raw);
        expect(parsed.success, `zod ${JSON.stringify(raw)}`).toBe(takes);
        await app.query("SAVEPOINT probe");
        expect(await databaseTakes("subject", normalizeTemplateSubject(raw)), `database ${JSON.stringify(raw)}`).toBe(takes);
        await app.query("ROLLBACK TO SAVEPOINT probe");
        if (parsed.success) {
          expect(parsed.data).toBe(normalizeTemplateSubject(raw));
          expect(parsed.data).not.toMatch(/[\r\n\u2028\u2029\u0085]/);
        }
        if (/[\r\n\u2028\u2029]/.test(raw)) {
          await app.query("SAVEPOINT probe");
          expect(await databaseTakes("subject", raw), JSON.stringify(raw)).toBe(false);
          await app.query("ROLLBACK TO SAVEPOINT probe");
        }
      }
    });
  });

  it("zod and the database take each body as the corpus says, by its normalized text", async () => {
    await asApp(editorA, async () => {
      for (const [raw, takes] of BODIES) {
        expect(NotificationTemplateBody.safeParse(raw).success, `zod ${JSON.stringify(raw)}`).toBe(takes);
        await app.query("SAVEPOINT probe");
        expect(await databaseTakes("body", normalizeTemplateBody(raw)), `database ${JSON.stringify(raw)}`).toBe(takes);
        await app.query("ROLLBACK TO SAVEPOINT probe");
      }
    });
  });

  it("the database refuses every format character zod refuses (FORMAT_CHARS)", async () => {
    await asApp(editorA, async () => {
      for (const [from, to] of [...FORMAT_CHARS.matchAll(/(\p{Cf})(?:-(\p{Cf}))?/gu)].map((m) => [m[1], m[2] ?? m[1]])) {
        for (const char of new Set([from, to])) {
          await app.query("SAVEPOINT probe");
          expect(await databaseTakes("subject", `Uno${char}dos`), char.codePointAt(0)!.toString(16)).toBe(false);
          await app.query("ROLLBACK TO SAVEPOINT probe");
        }
      }
    });
  });

  it("the platform's texts pass both: zod and the database", async () => {
    await asApp(editorA, async () => {
      for (const locale of TEMPLATE_LOCALES) {
        for (const event of NOTIFICATION_EVENTS) {
          const text = PLATFORM_TEMPLATES[locale][event];
          expect(NotificationTemplateSubject.parse(text.subject)).toBe(text.subject);
          expect(NotificationTemplateBody.parse(text.body)).toBe(text.body);
          await app.query("SAVEPOINT probe");
          expect(await failure(app, INSERT, [a.id, "workflow.contributor", "es-MX", text.subject, text.body]), `${locale} ${event}`).toBeNull();
          await app.query("ROLLBACK TO SAVEPOINT probe");
        }
      }
    });
  });
});
