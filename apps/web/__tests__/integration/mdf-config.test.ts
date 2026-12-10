import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5e): the field configuration of the foundation objects
 * and the EC elements (mdf_config_versions, mdf_field_config,
 * mdf_config_publish) and the required-field trigger, against the local
 * database, with the role that would break each rule: prisma_app (a real
 * session with a person's claims), authenticated (the Data API) and postgres
 * (the platform). Two tenants: nothing crosses.
 *
 * - A draft is read only with admin.manage_object_config (view or edit) and
 *   written only by prisma_app with edit and AAL2; the published version and
 *   its labels are read by every member of the tenant.
 * - Publishing is mdf_config_publish(): it checks the key and AAL2 itself,
 *   only prisma_app executes it, and it retires the published version in the
 *   same transaction. A published or retired version never changes; a draft
 *   is discarded with deleted_at.
 * - A field the tenant makes required is refused empty by the database, even
 *   when the write skips the app (the Data API's insert_effective_record and
 *   prisma_app's direct writes), back-dated records included.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");

let a: TestTenant;
let b: TestTenant;
/** admin.manage_object_config (view) only, in tenant a. */
let viewer: TestUser;
/** ec.manage_event_reasons (edit) and no admin.manage_object_config, in tenant a: writes records, not their configuration. */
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

type Failure = { code?: string; message: string; detail?: string; hint?: string } | null;

/** The error of one statement, inside a savepoint so the transaction goes on. */
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<Failure> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; message: string; detail?: string; hint?: string };
    return { code: e.code, message: e.message, detail: e.detail, hint: e.hint };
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

/** A new draft of `object` in the session's tenant, by prisma_app. */
async function newDraft(tenantId: string, object: string): Promise<Draft> {
  const { rows } = await app.query<Draft>(
    "INSERT INTO public.mdf_config_versions (tenant_id, object_code) VALUES ($1, $2) RETURNING id, version, updated_at::text AS updated_at",
    [tenantId, object],
  );
  return rows[0];
}

interface FieldConfig {
  required?: boolean;
  visible?: boolean;
  es?: string | null;
}

/** One field of a draft, with the registry's order unless told otherwise. */
async function setField(tenantId: string, draft: Draft, object: string, field: string, config: FieldConfig): Promise<void> {
  await app.query(
    `INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order, label_es_mx)
     SELECT $1, $2, f.object_code, f.field_code, $5, $6, f.sort_order, $7
     FROM public.mdf_fields f WHERE f.object_code = $3 AND f.field_code = $4`,
    [tenantId, draft.id, object, field, config.required ?? false, config.visible ?? true, config.es ?? null],
  );
}

async function currentUpdatedAt(draft: Draft): Promise<string> {
  const { rows } = await app.query<{ updated_at: string }>(
    "SELECT updated_at::text AS updated_at FROM public.mdf_config_versions WHERE id = $1",
    [draft.id],
  );
  return rows[0].updated_at;
}

/** Publishes a new version of `object` in the user's tenant with `fields` (the rest take the registry's defaults); commits. */
async function publish(user: TestUser, tenantId: string, object: string, fields: Record<string, FieldConfig> = {}): Promise<Draft> {
  return committed(user, async () => {
    const draft = await newDraft(tenantId, object);
    for (const [field, config] of Object.entries(fields)) await setField(tenantId, draft, object, field, config);
    await app.query("SELECT public.mdf_config_publish($1, $2::timestamptz)", [draft.id, await currentUpdatedAt(draft)]);
    return draft;
  });
}

const PUBLISH = "SELECT public.mdf_config_publish($1, $2::timestamptz)";
const NOT_ALLOWED = { code: "42501", message: "mdf.config_not_allowed" };
const NOT_DRAFT = { code: "P0001", message: "mdf.config_not_draft" };

let day = 0;
/** A start date no other test of this file uses. */
function nextStart(): string {
  day += 1;
  return new Date(Date.UTC(2031, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
}

function write(user: TestUser, table: string, subject: string, data: Record<string, unknown>, start = nextStart()) {
  return user.client.rpc("insert_effective_record", { p_table: table, p_user_id: subject, p_data: data, p_start: start });
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  viewer = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin_center.access", "view"], ["admin.manage_object_config", "view"]], "self"), viewer.userId);
  noKey = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin_center.access", "view"], ["ec.manage_event_reasons", "edit"]], "self"), noKey.userId);
}, 120_000);

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await db.end();
});

describe("who reads a configuration (D66, PR 5e, section Versions)", () => {
  let draft: Draft;
  let published: Draft;

  beforeAll(async () => {
    draft = await committed(a.admin, async () => {
      const d = await newDraft(a.id, "location");
      await setField(a.id, d, "location", "city", { required: true, es: "Ciudad del borrador" });
      return d;
    });
    published = await publish(a.admin, a.id, "legal_entity", { rfc: { required: true, es: "RFC fiscal" } });
  });

  it("a draft is invisible without the key: to an employee, to another tenant, through the Data API and prisma_app", async () => {
    for (const user of [a.employee, noKey, b.admin]) {
      const versions = await user.client.from("mdf_config_versions").select("id").eq("id", draft.id);
      expect(versions.error).toBeNull();
      expect(versions.data).toEqual([]);
      const fields = await user.client.from("mdf_field_config").select("field_code").eq("version_id", draft.id);
      expect(fields.error).toBeNull();
      expect(fields.data).toEqual([]);
      await asApp(user, async () => {
        expect((await app.query("SELECT 1 FROM public.mdf_config_versions WHERE id = $1", [draft.id])).rowCount).toBe(0);
        expect((await app.query("SELECT 1 FROM public.mdf_field_config WHERE version_id = $1", [draft.id])).rowCount).toBe(0);
      });
    }
  });

  it("a draft is read with the key, view or edit", async () => {
    for (const user of [a.admin, viewer]) {
      const { data, error } = await user.client.from("mdf_field_config").select("field_code, label_es_mx").eq("version_id", draft.id);
      expect(error).toBeNull();
      expect(data).toEqual([{ field_code: "city", label_es_mx: "Ciudad del borrador" }]);
    }
  });

  it("the published version and its labels are read by every member of the tenant, and by no one of another tenant", async () => {
    for (const user of [a.employee, noKey, viewer, a.admin]) {
      const { data, error } = await user.client
        .from("mdf_field_config")
        .select("field_code, required, label_es_mx")
        .eq("version_id", published.id)
        .eq("field_code", "rfc");
      expect(error).toBeNull();
      expect(data).toEqual([{ field_code: "rfc", required: true, label_es_mx: "RFC fiscal" }]);
    }
    for (const user of [b.admin, b.employee]) {
      const { data } = await user.client.from("mdf_config_versions").select("id").eq("id", published.id);
      expect(data).toEqual([]);
      const fields = await user.client.from("mdf_field_config").select("field_code").eq("version_id", published.id);
      expect(fields.data).toEqual([]);
    }
  });

  it("the Data API writes none of it: no INSERT, UPDATE or DELETE for authenticated, and no EXECUTE on publishing", async () => {
    const insert = await a.admin.client.from("mdf_config_versions").insert({ tenant_id: a.id, object_code: "department" });
    expect(insert.error?.code).toBe("42501");
    const update = await a.admin.client.from("mdf_config_versions").update({ deleted_at: new Date().toISOString() }).eq("id", draft.id);
    expect(update.error?.code).toBe("42501");
    const field = await a.admin.client.from("mdf_field_config").update({ required: false }).eq("version_id", draft.id);
    expect(field.error?.code).toBe("42501");
    const remove = await a.admin.client.from("mdf_config_versions").delete().eq("id", draft.id);
    expect(remove.error?.code).toBe("42501");
    const removeField = await a.admin.client.from("mdf_field_config").delete().eq("version_id", draft.id);
    expect(removeField.error?.code).toBe("42501");
    const rpc = await a.admin.client.rpc("mdf_config_publish", { p_version_id: draft.id, p_expected_updated_at: draft.updated_at });
    expect(rpc.error?.code).toBe("42501");
    // prisma_app holds no DELETE either, even with the key (edit) and AAL2: a draft is discarded with deleted_at.
    await asApp(a.admin, async () => {
      expect((await failure(app, "DELETE FROM public.mdf_field_config WHERE version_id = $1", [draft.id]))?.code).toBe("42501");
      expect((await failure(app, "DELETE FROM public.mdf_config_versions WHERE id = $1", [draft.id]))?.code).toBe("42501");
    });
    const { rows } = await db.query("SELECT status, deleted_at FROM public.mdf_config_versions WHERE id = $1", [draft.id]);
    expect(rows).toEqual([{ status: "draft", deleted_at: null }]);
  });
});

describe("drafts and publishing (D66, PR 5e, sections Versions and Writes)", () => {
  it("a role without admin.manage_object_config (edit) neither writes a draft nor publishes; the view level does not either", async () => {
    const draft = await committed(a.admin, () => newDraft(a.id, "business_unit"));
    for (const user of [noKey, viewer, a.employee]) {
      await asApp(user, async () => {
        expect((await failure(app, "INSERT INTO public.mdf_config_versions (tenant_id, object_code) VALUES ($1, 'department')", [a.id]))?.code).toBe("42501");
        expect(await changed(app, "UPDATE public.mdf_config_versions SET deleted_at = now() WHERE id = $1", [draft.id])).toBe(0);
        const insertField = await failure(
          app,
          "INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order) VALUES ($1, $2, 'business_unit', 'legal_entity', true, true, 10)",
          [a.id, draft.id],
        );
        expect(insertField?.code).toBe("42501");
        expect(await failure(app, PUBLISH, [draft.id, draft.updated_at])).toMatchObject(NOT_ALLOWED);
      });
    }
    // Discarded, so the next tests may draft the object again.
    await committed(a.admin, () => app.query("UPDATE public.mdf_config_versions SET deleted_at = now() WHERE id = $1", [draft.id]));
  });

  it("publishing asks AAL2 by itself, and so do the draft's writes", async () => {
    await asApp(
      a.admin,
      async () => {
        expect((await failure(app, "INSERT INTO public.mdf_config_versions (tenant_id, object_code) VALUES ($1, 'department')", [a.id]))?.code).toBe("42501");
      },
      "aal1",
    );
    const draft = await committed(a.admin, () => newDraft(a.id, "department"));
    await asApp(
      a.admin,
      async () => {
        expect(await failure(app, PUBLISH, [draft.id, draft.updated_at])).toMatchObject({ code: "42501", message: "mdf.config_aal2_required" });
        expect(await changed(app, "UPDATE public.mdf_config_versions SET deleted_at = now() WHERE id = $1", [draft.id])).toBe(0);
      },
      "aal1",
    );
    await committed(a.admin, () => app.query("UPDATE public.mdf_config_versions SET deleted_at = now() WHERE id = $1", [draft.id]));
  });

  it("another tenant's draft answers like a missing one, and its rows are not reached", async () => {
    const draft = await committed(a.admin, () => newDraft(a.id, "department"));
    await asApp(b.admin, async () => {
      expect(await failure(app, PUBLISH, [draft.id, draft.updated_at])).toMatchObject(NOT_DRAFT);
      expect(await failure(app, PUBLISH, ["00000000-0000-4000-8000-000000000000", draft.updated_at])).toMatchObject(NOT_DRAFT);
      expect(await changed(app, "UPDATE public.mdf_config_versions SET deleted_at = now() WHERE id = $1", [draft.id])).toBe(0);
      // A row naming tenant a, written from tenant b's session.
      const crossed = await failure(
        app,
        "INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order) VALUES ($1, $2, 'department', 'cost_center', true, true, 50)",
        [a.id, draft.id],
      );
      expect(crossed?.code).toBe("42501");
      expect((await failure(app, "INSERT INTO public.mdf_config_versions (tenant_id, object_code) VALUES ($1, 'location')", [a.id]))?.code).toBe("42501");
    });
    await committed(a.admin, () => app.query("UPDATE public.mdf_config_versions SET deleted_at = now() WHERE id = $1", [draft.id]));
  });

  it("one live draft per object; a discarded draft keeps its number, is stamped and then frozen", async () => {
    await asApp(a.admin, async () => {
      const first = await newDraft(a.id, "job_family");
      expect(await failure(app, "INSERT INTO public.mdf_config_versions (tenant_id, object_code) VALUES ($1, 'job_family')", [a.id])).toMatchObject({
        code: "23505",
      });
      expect(await changed(app, "UPDATE public.mdf_config_versions SET deleted_at = now() WHERE id = $1", [first.id])).toBe(1);
      const { rows } = await app.query("SELECT status, deleted_by FROM public.mdf_config_versions WHERE id = $1", [first.id]);
      expect(rows).toEqual([{ status: "draft", deleted_by: a.admin.userId }]);
      // The policies no longer reach it, and a field written into it is refused.
      expect(await changed(app, "UPDATE public.mdf_config_versions SET updated_at = now() WHERE id = $1", [first.id])).toBe(0);
      expect(
        await failure(
          app,
          "INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order) VALUES ($1, $2, 'job_family', 'job_family', false, true, 10)",
          [a.id, first.id],
        ),
      ).toMatchObject(NOT_DRAFT);
      expect(await failure(app, PUBLISH, [first.id, first.updated_at])).toMatchObject(NOT_DRAFT);
      const second = await newDraft(a.id, "job_family");
      expect(second.version).toBe(first.version + 1);
    });
  });

  it("publishing fills the registry's defaults, retires the published version in the same call, and writes MDF_CONFIG_PUBLISHED", async () => {
    const v1 = await publish(a.admin, a.id, "job_role");
    const v2 = await publish(a.admin, a.id, "job_role");
    const { rows } = await db.query(
      `SELECT version, status, published_by, retired_at IS NOT NULL AS retired FROM public.mdf_config_versions
       WHERE tenant_id = $1 AND object_code = 'job_role' ORDER BY version`,
      [a.id],
    );
    expect(rows).toEqual([
      { version: v1.version, status: "retired", published_by: a.admin.userId, retired: true },
      { version: v2.version, status: "published", published_by: a.admin.userId, retired: false },
    ]);
    // Every field of the registry, with its base rule, visibility and order.
    const fields = await db.query(
      `SELECT c.field_code, c.required, c.visible, c.sort_order FROM public.mdf_field_config c WHERE c.version_id = $1 ORDER BY c.sort_order`,
      [v2.id],
    );
    const registry = await db.query(
      "SELECT field_code, base_required AS required, base_visible AS visible, sort_order FROM public.mdf_fields WHERE object_code = 'job_role' ORDER BY sort_order",
    );
    expect(fields.rows).toEqual(registry.rows);
    const audit = await db.query(
      `SELECT user_id, entity, entity_id, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'MDF_CONFIG_PUBLISHED' AND entity = 'job_role' ORDER BY created_at`,
      [a.id],
    );
    expect(audit.rows).toEqual([
      { user_id: a.admin.userId, entity: "job_role", entity_id: v1.id, diff: { object: "job_role", version: v1.version, retired_version: null, fields: 1 } },
      { user_id: a.admin.userId, entity: "job_role", entity_id: v2.id, diff: { object: "job_role", version: v2.version, retired_version: v1.version, fields: 1 } },
    ]);
  });

  it("a published or retired version never changes, not even for the platform; its fields neither", async () => {
    const v1 = await publish(a.admin, a.id, "job_classification", { pay_grade: { es: "Nivel" } });
    const v2 = await publish(a.admin, a.id, "job_classification", { pay_grade: { es: "Banda" } });
    await asApp(a.admin, async () => {
      for (const v of [v1, v2]) {
        expect(await changed(app, "UPDATE public.mdf_config_versions SET deleted_at = now() WHERE id = $1", [v.id])).toBe(0);
        expect(await failure(app, "UPDATE public.mdf_field_config SET label_es_mx = 'Otro' WHERE version_id = $1", [v.id])).toMatchObject(NOT_DRAFT);
        expect(
          await failure(
            app,
            "INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order) VALUES ($1, $2, 'job_classification', 'job_role', true, true, 10)",
            [a.id, v.id],
          ),
        ).toMatchObject(NOT_DRAFT);
      }
    });
    await db.query("BEGIN");
    try {
      expect(await failure(db, "UPDATE public.mdf_config_versions SET updated_at = now() WHERE id = $1", [v2.id])).toMatchObject(NOT_DRAFT);
      expect(await failure(db, "UPDATE public.mdf_config_versions SET status = 'published', retired_at = NULL WHERE id = $1", [v1.id])).toMatchObject(NOT_DRAFT);
      expect(await failure(db, "UPDATE public.mdf_config_versions SET status = 'draft', published_at = NULL, published_by = NULL WHERE id = $1", [v2.id])).toMatchObject(
        NOT_DRAFT,
      );
      expect(await failure(db, "UPDATE public.mdf_field_config SET label_es_mx = 'Otro' WHERE version_id = $1", [v1.id])).toMatchObject(NOT_DRAFT);
    } finally {
      await db.query("ROLLBACK");
    }
    const { rows } = await db.query("SELECT label_es_mx FROM public.mdf_field_config WHERE version_id = ANY($1::uuid[]) AND field_code = 'pay_grade' ORDER BY label_es_mx", [
      [v1.id, v2.id],
    ]);
    expect(rows).toEqual([{ label_es_mx: "Banda" }, { label_es_mx: "Nivel" }]);
  });

  it("a draft changed since it was reviewed is not published (the lock on updated_at)", async () => {
    const draft = await committed(a.admin, () => newDraft(a.id, "ec_job_information"));
    await committed(a.admin, () => app.query("UPDATE public.mdf_config_versions SET updated_at = now() WHERE id = $1", [draft.id]));
    await asApp(a.admin, async () => {
      expect(await failure(app, PUBLISH, [draft.id, draft.updated_at])).toMatchObject({ code: "P0001", message: "mdf.config_draft_changed" });
      expect(await failure(app, PUBLISH, [draft.id, await currentUpdatedAt(draft)])).toBeNull();
    });
    await committed(a.admin, () => app.query("UPDATE public.mdf_config_versions SET deleted_at = now() WHERE id = $1", [draft.id]));
  });

  it("only tightens: a field the platform requires stays required, a required field is visible, labels are trimmed", async () => {
    await asApp(a.admin, async () => {
      const draft = await newDraft(a.id, "ec_compensation");
      expect(await failure(app, `INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order)
        VALUES ($1, $2, 'ec_compensation', 'base_salary', false, true, 10)`, [a.id, draft.id])).toMatchObject({
        code: "23514",
        message: "mdf.config_base_required",
        detail: "base_salary",
      });
      expect(await failure(app, `INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order)
        VALUES ($1, $2, 'ec_compensation', 'bonus_target', true, false, 30)`, [a.id, draft.id])).toMatchObject({ code: "23514" });
      expect(await failure(app, `INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order, label_es_mx)
        VALUES ($1, $2, 'ec_compensation', 'pay_group', false, true, 40, ' Grupo ')`, [a.id, draft.id])).toMatchObject({ code: "23514" });
      // A field of another object.
      expect(await failure(app, `INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order)
        VALUES ($1, $2, 'ec_compensation', 'rfc', false, true, 40)`, [a.id, draft.id])).toMatchObject({ code: "23503" });
    });
  });
});

describe("a required field, refused by the database (D66, PR 5e, section Writes)", () => {
  beforeAll(async () => {
    await publish(a.admin, a.id, "event_reason", { event: { required: true } });
    await publish(a.admin, a.id, "ec_compensation", { bonus_target: { required: true } });
  });

  // An active reason needs its event by a CHECK (PR 5c); the tenant's rule reaches the inactive ones.
  it("prisma_app writing a foundation record without the field is refused, with the field and the object", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, "INSERT INTO public.event_reasons (tenant_id, code, name, status) VALUES ($1, 'IT_NO_EVENT', 'Sin evento', 'inactive')", [a.id])).toEqual({
        code: "23514",
        message: "mdf.field_required",
        detail: "event",
        hint: "event_reason",
      });
      expect(await failure(app, "INSERT INTO public.event_reasons (tenant_id, code, name, event) VALUES ($1, 'IT_WITH_EVENT', 'Con evento', 'JOB_CHANGE')", [a.id])).toBeNull();
      // Clearing it is refused; an UPDATE that does not touch it passes, even on a record saved without it.
      expect(await failure(app, "UPDATE public.event_reasons SET event = NULL, status = 'inactive' WHERE tenant_id = $1 AND code = 'IT_WITH_EVENT'", [a.id])).toMatchObject({
        message: "mdf.field_required",
      });
    });
  });

  it("the platform is not checked, and an UPDATE that leaves the field alone passes", async () => {
    await db.query("INSERT INTO public.event_reasons (tenant_id, code, name, status) VALUES ($1, 'IT_PLATFORM', 'De la plataforma', 'inactive')", [a.id]);
    await asApp(a.admin, async () => {
      expect(await failure(app, "UPDATE public.event_reasons SET effective_end = '2040-12-31' WHERE tenant_id = $1 AND code = 'IT_PLATFORM'", [a.id])).toBeNull();
    });
  });

  it("the Data API (insert_effective_record) is refused without the field, back-dated records too; with it, saved", async () => {
    const fresh = await world.addMember(a.id, "employee");
    const missing = await write(a.admin, "ec_compensation", fresh.userId, { base_salary: 1000, currency: "MXN", event_reason: "ANNUAL_REVIEW" }, "2019-03-01");
    expect(missing.error).toMatchObject({ code: "23514", message: "mdf.field_required", details: "bonus_target", hint: "ec_compensation" });
    const blank = await write(a.admin, "ec_compensation", fresh.userId, { base_salary: 1000, currency: "MXN", event_reason: "ANNUAL_REVIEW", bonus_target: null });
    expect(blank.error).toMatchObject({ message: "mdf.field_required" });
    const saved = await write(a.admin, "ec_compensation", fresh.userId, { base_salary: 1000, currency: "MXN", event_reason: "ANNUAL_REVIEW", bonus_target: 10 }, "2019-03-01");
    expect(saved.error).toBeNull();
  });

  it("another tenant's configuration does not apply, and a row of another tenant is refused by RLS first", async () => {
    const other = await write(b.admin, "ec_compensation", b.employee.userId, { base_salary: 1000, currency: "MXN", event_reason: "ANNUAL_REVIEW" });
    expect(other.error).toBeNull();
    await asApp(a.admin, async () => {
      expect((await failure(app, "INSERT INTO public.event_reasons (tenant_id, code, name, status) VALUES ($1, 'IT_CROSS', 'Cruzado', 'inactive')", [b.id]))?.code).toBe("42501");
    });
    await asApp(b.admin, async () => {
      expect(await failure(app, "INSERT INTO public.event_reasons (tenant_id, code, name, status) VALUES ($1, 'IT_B', 'Sin evento en b', 'inactive')", [b.id])).toBeNull();
    });
  });

  it("a hidden field is still read and written under RBP (visible is not a permission)", async () => {
    await publish(a.admin, a.id, "ec_personal_information", { middle_name: { visible: false } });
    const fresh = await world.addMember(a.id, "employee");
    const saved = await write(a.admin, "ec_personal_information", fresh.userId, {
      first_name: "Ana",
      middle_name: "Luz",
      last_name: "Prueba",
      event_reason: "DATA_CHANGE",
    });
    expect(saved.error).toBeNull();
    const { data, error } = await a.admin.client.from("ec_personal_information").select("middle_name").eq("user_id", fresh.userId);
    expect(error).toBeNull();
    expect(data).toEqual([{ middle_name: "Luz" }]);
  });

  it("an EC element written directly by prisma_app is refused without the field: job information, with the field and the object", async () => {
    await publish(a.admin, a.id, "ec_job_information", { location: { required: true } });
    const fresh = await world.addMember(a.id, "employee");
    await asApp(a.admin, async () => {
      expect(
        await failure(
          app,
          "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, event_reason) VALUES ($1, $2, DATE '2031-06-01', 'Analista', 'JOB_CHANGE')",
          [a.id, fresh.userId],
        ),
      ).toEqual({ code: "23514", message: "mdf.field_required", detail: "location", hint: "ec_job_information" });
    });
    // The Data API's path too, back-dated.
    const missing = await write(a.admin, "ec_job_information", fresh.userId, { job_title: "Analista", event_reason: "JOB_CHANGE" }, "2019-03-01");
    expect(missing.error).toMatchObject({ code: "23514", message: "mdf.field_required", details: "location", hint: "ec_job_information" });
  });

  // The right to erasure comes first: anonymize_user() marks the person in users, then clears their record.
  it("an ARCO cancellation (anonymize_user) clears a required field; for anyone else, clearing it is refused", async () => {
    await publish(a.admin, a.id, "ec_personal_information", { phone: { required: true } });
    const subject = await world.addMember(a.id, "employee");
    const saved = await write(a.admin, "ec_personal_information", subject.userId, {
      first_name: "Ana",
      last_name: "Prueba",
      phone: "+52 55 1234 5678",
      event_reason: "DATA_CHANGE",
    });
    expect(saved.error).toBeNull();

    await asApp(a.admin, async () => {
      expect(await failure(app, "UPDATE public.ec_personal_information SET phone = NULL WHERE tenant_id = $1 AND user_id = $2", [a.id, subject.userId])).toEqual({
        code: "23514",
        message: "mdf.field_required",
        detail: "phone",
        hint: "ec_personal_information",
      });
      // The mark the exemption reads is not writable by a session.
      expect((await failure(app, "UPDATE public.users SET is_anonymized = true WHERE id = $1", [subject.userId]))?.code).toBe("42501");
    });

    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO public.arco_requests (tenant_id, requester_id, subject_id, request_type, description, due_date)
       VALUES ($1, $2, $2, 'cancelacion', 'Integration fixture', DATE '2031-12-31') RETURNING id`,
      [a.id, subject.userId],
    );
    const erased = await a.admin.client.rpc("anonymize_user", { p_user_id: subject.userId, p_arco_request_id: rows[0].id });
    expect(erased.error).toBeNull();
    const { rows: after } = await db.query("SELECT phone, last_name FROM public.ec_personal_information WHERE user_id = $1", [subject.userId]);
    expect(after).toEqual([{ phone: null, last_name: "ANONIMIZADO" }]);
  });
});

describe("the database objects of PR 5e (D66)", () => {
  it("every foundation object and EC element carries the required-field trigger", async () => {
    const { rows } = await db.query<{ table_name: string; trigger: string | null }>(
      `SELECT o.table_name, t.tgname AS trigger
       FROM public.mdf_objects o
       LEFT JOIN pg_trigger t ON t.tgrelid = ('public.' || o.table_name)::regclass AND NOT t.tgisinternal
         AND t.tgfoid = 'public.mdf_required_fields_check()'::regprocedure AND t.tgenabled = 'O'
       WHERE o.kind IN ('foundation', 'element') ORDER BY o.table_name`,
    );
    expect(rows.length).toBeGreaterThan(10);
    for (const row of rows) expect(row.trigger).toBe(`${row.table_name}_mdf_required`);
  });

  it("publishing and the trigger are SECURITY DEFINER with an empty search_path; only prisma_app executes publishing", async () => {
    const { rows } = await db.query<{ name: string; definer: boolean; config: string[] | null; acl: string }>(
      `SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config, array_to_string(p.proacl, ',') AS acl
       FROM pg_proc p WHERE p.oid IN ('public.mdf_config_publish(uuid, timestamptz)'::regprocedure, 'public.mdf_required_fields_check()'::regprocedure)
       ORDER BY 1`,
    );
    expect(rows.map((r) => [r.name, r.definer, r.config])).toEqual([
      ["mdf_config_publish", true, ['search_path=""']],
      ["mdf_required_fields_check", true, ['search_path=""']],
    ]);
    const grantees = (acl: string) =>
      acl
        .split(",")
        .map((entry) => entry.split("=")[0])
        .filter((who) => who !== "postgres" && who !== "")
        .sort();
    expect(grantees(rows[0].acl)).toEqual(["prisma_app"]);
    expect(grantees(rows[1].acl)).toEqual([]);
    for (const role of ["anon", "authenticated", "service_role", "PUBLIC"]) {
      const { rows: can } = await db.query<{ ok: boolean }>(
        role === "PUBLIC"
          ? "SELECT has_function_privilege('public', 'public.mdf_config_publish(uuid, timestamptz)', 'EXECUTE') AS ok"
          : "SELECT has_function_privilege($1, 'public.mdf_config_publish(uuid, timestamptz)', 'EXECUTE') AS ok",
        role === "PUBLIC" ? [] : [role],
      );
      expect(can[0].ok).toBe(false);
    }
  });

  it("the registry hides at base only the personal fields the platform's dialog does not capture", async () => {
    const { rows } = await db.query(
      "SELECT object_code, field_code FROM public.mdf_fields WHERE NOT base_visible ORDER BY object_code, sort_order",
    );
    expect(rows).toEqual([
      { object_code: "ec_personal_information", field_code: "date_of_birth" },
      { object_code: "ec_personal_information", field_code: "national_id" },
      { object_code: "ec_personal_information", field_code: "tax_id" },
      { object_code: "ec_personal_information", field_code: "address_line2" },
    ]);
  });
});

describe("the key's migration (D66, PR 5e, decision 6)", () => {
  const SQL = readFileSync(path.join(MIGRATIONS, "20261218000100_d66_object_config_key.sql"), "utf-8");
  const BACKFILL = (() => {
    const match = /-- backfill:begin\n([\s\S]*?)-- backfill:end/.exec(SQL);
    if (!match) throw new Error("the backfill markers are gone");
    return match[1];
  })();
  const CHECK = SQL.slice(SQL.indexOf("-- backfill:end") + "-- backfill:end".length);

  it("is in the catalog with view and edit, module platform, and counts in safeguard 4", async () => {
    const { rows } = await db.query(
      `SELECT action::text AS action, module::text AS module, category, requires_admin_center, sensitive
         FROM public.rbp_permission_catalog WHERE key = 'admin.manage_object_config' ORDER BY 1`,
    );
    expect(rows).toEqual([
      { action: "edit", module: "platform", category: "admin", requires_admin_center: true, sensitive: false },
      { action: "view", module: "platform", category: "admin", requires_admin_center: true, sensitive: false },
    ]);
  });

  it("gives edit to each live Owner and HR Administrator role and to no other; idempotent; the existing keys are untouched", async () => {
    const t = await world.createTenant();
    const role = async (name: string, deleted = false) => {
      const {
        rows: [r],
      } = await db.query<{ id: string }>("INSERT INTO public.permission_roles (tenant_id, name) VALUES ($1, $2) RETURNING id", [t.id, name]);
      for (const [key, action] of [
        ["admin_center.access", "view"],
        ["admin.manage_config", "edit"],
      ]) {
        await db.query("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, $4)", [t.id, r.id, key, action]);
      }
      if (deleted) await db.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [r.id]);
      return r.id;
    };
    const gone = await role("HR Administrator", true);
    const owner = await role("Owner");
    const hr = await role("HR Administrator");
    const other = await role("Payroll");
    const keysOf = async (roleId: string, key: string) =>
      (
        await db.query<{ action: string }>(
          "SELECT action::text AS action FROM public.role_permissions WHERE role_id = $1 AND permission_key = $2 AND deleted_at IS NULL ORDER BY 1",
          [roleId, key],
        )
      ).rows.map((r) => r.action);
    for (let run = 0; run < 2; run++) {
      await db.query("BEGIN");
      const { rowCount } = await db.query(BACKFILL);
      await db.query("COMMIT");
      if (run === 0) expect(rowCount).toBeGreaterThanOrEqual(2);
      else expect(rowCount).toBe(0);
      expect(await keysOf(owner, "admin.manage_object_config")).toEqual(["edit"]);
      expect(await keysOf(hr, "admin.manage_object_config")).toEqual(["edit"]);
      expect(await keysOf(other, "admin.manage_object_config")).toEqual([]);
      expect(await keysOf(gone, "admin.manage_object_config")).toEqual([]);
      // admin.manage_config keeps edit only (its split is PR 5f).
      expect(await keysOf(owner, "admin.manage_config")).toEqual(["edit"]);
    }
    await db.query(CHECK);
  });

  it("the seed's Owner and HR Administrator roles hold it (the tenants of the integration suites aside)", async () => {
    const { rows } = await db.query<{ name: string; holds: boolean }>(
      `SELECT pr.name, EXISTS (
         SELECT 1 FROM public.role_permissions rp WHERE rp.role_id = pr.id AND rp.permission_key = 'admin.manage_object_config'
           AND rp.action = 'edit' AND rp.deleted_at IS NULL) AS holds
       FROM public.permission_roles pr
       JOIN public.tenants t ON t.id = pr.tenant_id
       WHERE pr.deleted_at IS NULL AND pr.name IN ('Owner', 'HR Administrator') AND t.slug NOT LIKE 'it-%'`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.holds).toBe(true);
  });
});
