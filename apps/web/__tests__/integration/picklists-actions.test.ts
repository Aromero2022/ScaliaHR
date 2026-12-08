import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D65 (Phase 11, PR 4a): the Picklist Center's Server Actions and its read
 * functions against the local database, with each person's own session
 * (claims, Supabase client and prisma_app with the claims). Each write and
 * its audit entry commit in one transaction; AAL1, a person without
 * admin.manage_picklists (edit) and a view-only holder are refused before
 * anything is written; the database's guards answer in Spanish with the
 * request id; nothing crosses to another tenant. The reads offer the active
 * values valid on a date and label any stored code.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-picklists" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-picklists", "x-forwarded-for": "203.0.113.65" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const actions = await import("@/app/(protected)/admin-center/picklists/actions");
const { getPicklistOptions, getPicklistLabeler } = await import("@/lib/picklists/read");
const { loadPicklistList } = await import("@/lib/picklists/admin-view");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.picklistsPage.errors;
/** A refusal as the action answers it: the text with the request id, and the form field it belongs to when there is one. */
const refused = (text: string, field?: string) => ({ success: false, error: `${text} Código: req-picklists`, ...(field ? { field } : {}) });

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

interface AuditRow {
  action: string;
  entity: string;
  entity_id: string;
  user_id: string | null;
  diff: Record<string, unknown>;
}

async function audits(tenantId: string): Promise<AuditRow[]> {
  const { rows } = await db.query<AuditRow>(
    `SELECT action, entity, entity_id, user_id, diff FROM public.audit_logs
     WHERE tenant_id = $1 AND action LIKE 'PICKLIST_%' ORDER BY created_at, id`,
    [tenantId],
  );
  return rows;
}

async function valueId(tenantId: string, code: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM public.picklist_values WHERE tenant_id = $1 AND external_code = $2", [tenantId, code]);
  return rows[0].id;
}

const labels = (es: string, en = "") => ({ "es-MX": es, "en-US": en });
const value = (picklistId: string, externalCode: string, es: string, extra: Record<string, unknown> = {}) => ({
  picklistId,
  externalCode,
  labels: labels(es),
  sortOrder: 10,
  effectiveStart: "2020-01-01",
  effectiveEnd: null,
  parentValueId: null,
  ...extra,
});

let country: string;
let state: string;

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  // a's managers may see the Picklist Center (view) and nothing more.
  await db.query(
    `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
     VALUES ($1, $2, 'admin_center.access', 'view'), ($1, $2, 'admin.manage_picklists', 'view')`,
    [a.id, a.managerRoleId],
  );
  for (const tenant of [a, b]) {
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600`,
      [tenant.id],
    );
  }
}, 120_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("Picklist Center: the writes (D65, PR 4a)", () => {
  it("creates a picklist and a child picklist, each with its name and its audit entry", async () => {
    signIn(a, a.admin);
    const created = await actions.createPicklistAction({ code: "colors", labels: labels("Colores", "Colors"), parentPicklistId: null });
    expect(created).toEqual({ success: true, data: { code: "colors" } });
    const { rows } = await db.query<{ id: string; updated_by: string }>("SELECT id, updated_by FROM public.picklists WHERE tenant_id = $1 AND code = 'colors'", [a.id]);
    country = rows[0].id;
    expect(rows[0].updated_by).toBe(a.admin.userId);

    const child = await actions.createPicklistAction({ code: "shades", labels: labels("Tonos"), parentPicklistId: country });
    expect(child).toEqual({ success: true, data: { code: "shades" } });
    state = (await db.query<{ id: string }>("SELECT id FROM public.picklists WHERE tenant_id = $1 AND code = 'shades'", [a.id])).rows[0].id;

    const entries = await audits(a.id);
    expect(entries.map((e) => [e.action, e.entity, e.user_id])).toEqual([
      ["PICKLIST_CREATED", "picklist", a.admin.userId],
      ["PICKLIST_CREATED", "picklist", a.admin.userId],
    ]);
    expect(entries[0].diff).toEqual({
      code: "colors",
      parentPicklistId: null,
      labels: { "es-MX": { old: null, new: "Colores" }, "en-US": { old: null, new: "Colors" } },
    });
  });

  it("adds values, a child's under its parent, and returns the picklist as saved", async () => {
    signIn(a, a.admin);
    const red = await actions.createValueAction(value(country, "RED", "Rojo"));
    expect(red.success).toBe(true);
    const blue = await actions.createValueAction(value(country, "BLUE", "Azul", { sortOrder: 20 }));
    expect(blue.success).toBe(true);
    if (!blue.success) return;
    expect(blue.data.detail?.picklist.values.map((v) => v.externalCode).sort()).toEqual(["BLUE", "RED"]);

    const redId = await valueId(a.id, "RED");
    const dark = await actions.createValueAction(value(state, "DARK-RED", "Rojo oscuro", { parentValueId: redId }));
    expect(dark.success).toBe(true);
    if (!dark.success) return;
    expect(dark.data.detail?.picklist.values[0]).toMatchObject({ externalCode: "DARK-RED", parentValueId: redId, parentCode: "RED" });
    expect(dark.data.detail?.parent?.code).toBe("colors");
  });

  it("answers the cascade's guard in Spanish: a child value needs its parent", async () => {
    signIn(a, a.admin);
    expect(await actions.createValueAction(value(state, "LIGHT", "Claro"))).toEqual(refused(t["picklist.parent_required"], "parentValueId"));
    expect(await actions.createValueAction(value(country, "RED", "Otro rojo"))).toEqual(refused(t.duplicateValue, "externalCode"));
    expect(await actions.createPicklistAction({ code: "colors", labels: labels("Otra"), parentPicklistId: null })).toEqual(refused(t.duplicatePicklist, "code"));
  });

  it("refuses an invalid input with zod before anything else", async () => {
    signIn(a, a.admin);
    expect(await actions.createValueAction(value(country, "lower", "x"))).toEqual({ success: false, error: t.invalidValueCode, field: "externalCode" });
    expect(await actions.createValueAction(value(country, "OK", "x", { effectiveEnd: "2019-01-01" }))).toEqual({
      success: false,
      error: t.invalidWindow,
      field: "effectiveEnd",
    });
    expect(await actions.createValueAction(value(country, "OK", "a\u0007b"))).toEqual({ success: false, error: t.labelInvalid, field: "labelEs" });
    // An optional label is checked as a label too, with its own message: blank is no label, too long is refused.
    expect(await actions.createValueAction(value(country, "OK", "x", { labels: { "es-MX": "x", "en-US": "y".repeat(201) } }))).toEqual({
      success: false,
      error: t.labelTooLong,
      field: "labelEn",
    });
    // A blank order is refused, not saved as 0.
    expect(await actions.createValueAction(value(country, "OK", "x", { sortOrder: Number.NaN }))).toEqual({
      success: false,
      error: t.invalidSortOrder,
      field: "sortOrder",
    });
    expect(await actions.createPicklistAction({ code: "Bad Code", labels: labels("x"), parentPicklistId: null })).toEqual({
      success: false,
      error: t.invalidPicklistCode,
      field: "code",
    });
  });

  it("updates a value's labels, order and validity, auditing each change with its old and new value", async () => {
    signIn(a, a.admin);
    const redId = await valueId(a.id, "RED");
    const updated = await actions.updateValueAction(
      { valueId: redId, labels: labels("Rojo vivo", "Bright red"), sortOrder: 5, effectiveStart: "2020-01-01", effectiveEnd: "2030-12-31", parentValueId: null },
    );
    expect(updated).toMatchObject({ success: true, data: { changed: true } });
    const entry = (await audits(a.id)).filter((e) => e.action === "PICKLIST_VALUE_UPDATED").at(-1);
    expect(entry).toMatchObject({ entity: "picklist_value", entity_id: redId, user_id: a.admin.userId });
    expect(entry?.diff).toEqual({
      externalCode: "RED",
      sortOrder: { old: 10, new: 5 },
      effectiveEnd: { old: null, new: "2030-12-31" },
      labels: { "es-MX": { old: "Rojo", new: "Rojo vivo" }, "en-US": { old: null, new: "Bright red" } },
    });

    // The same again: nothing written, nothing audited.
    const before = (await audits(a.id)).length;
    const same = await actions.updateValueAction(
      { valueId: redId, labels: labels("Rojo vivo", "Bright red"), sortOrder: 5, effectiveStart: "2020-01-01", effectiveEnd: "2030-12-31", parentValueId: null },
    );
    expect(same).toMatchObject({ success: true, data: { changed: false } });
    expect(await audits(a.id)).toHaveLength(before);
    // A label once written cannot be emptied (no DELETE).
    expect(
      await actions.updateValueAction(
        { valueId: redId, labels: labels("Rojo vivo"), sortOrder: 5, effectiveStart: "2020-01-01", effectiveEnd: "2030-12-31", parentValueId: null },
      ),
    ).toEqual(refused(t.labelCannotClear, "labelEn"));
  });

  it("deactivates and activates a value, each with its own audit entry", async () => {
    signIn(a, a.admin);
    const blueId = await valueId(a.id, "BLUE");
    expect(await actions.setValueStatusAction({ valueId: blueId, status: "inactive" })).toMatchObject({ success: true, data: { changed: true } });
    expect(await actions.setValueStatusAction({ valueId: blueId, status: "active" })).toMatchObject({ success: true, data: { changed: true } });
    const entries = (await audits(a.id)).filter((e) => e.entity_id === blueId).map((e) => [e.action, e.diff.status]);
    expect(entries.slice(-2)).toEqual([
      ["PICKLIST_VALUE_DEACTIVATED", { old: "active", new: "inactive" }],
      ["PICKLIST_VALUE_ACTIVATED", { old: "inactive", new: "active" }],
    ]);
  });

  it("renames and deactivates a customer picklist, audited; a system picklist is never deactivated", async () => {
    signIn(a, a.admin);
    const result = await actions.updatePicklistAction({ picklistId: state, labels: labels("Tonalidades"), status: "inactive" });
    expect(result).toMatchObject({ success: true, data: { changed: true } });
    const entry = (await audits(a.id)).filter((e) => e.action === "PICKLIST_UPDATED").at(-1);
    expect(entry?.diff).toEqual({
      code: "shades",
      labels: { "es-MX": { old: "Tonos", new: "Tonalidades" } },
      status: { old: "active", new: "inactive" },
    });

    await db.query("BEGIN");
    const sys = (
      await db.query<{ id: string }>("INSERT INTO public.picklists (tenant_id, code, is_system) VALUES ($1, 'it_system', true) RETURNING id", [a.id])
    ).rows[0].id;
    await db.query("INSERT INTO public.picklist_labels (tenant_id, picklist_id, locale, label) VALUES ($1, $2, 'es-MX', 'Del sistema')", [a.id, sys]);
    await db.query("COMMIT");
    expect(await actions.updatePicklistAction({ picklistId: sys, labels: labels("Del sistema"), status: "inactive" })).toEqual(
      refused(t["picklist.system_active"]),
    );
    // Its name, though, the tenant can change.
    expect(await actions.updatePicklistAction({ picklistId: sys, labels: labels("Sistema"), status: "active" })).toMatchObject({ success: true });
  });

  it("refuses a locked value's status (decision 12) with the guard's text", async () => {
    signIn(a, a.admin);
    await db.query("BEGIN");
    const locked = (
      await db.query<{ id: string }>(
        "INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code, is_locked, effective_start) VALUES ($1, $2, 'LOCKED', true, '2020-01-01') RETURNING id",
        [a.id, country],
      )
    ).rows[0].id;
    await db.query("INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label) VALUES ($1, $2, 'es-MX', 'Bloqueado')", [a.id, locked]);
    await db.query("COMMIT");
    expect(await actions.setValueStatusAction({ valueId: locked, status: "inactive" })).toEqual(refused(t["picklist.value_locked"]));
    const { rows } = await db.query("SELECT status FROM public.picklist_values WHERE id = $1", [locked]);
    expect(rows[0].status).toBe("active");
  });

  it("refuses AAL1, a person without the permission and a view-only holder before writing anything", async () => {
    const before = (await audits(a.id)).length;
    const redId = await valueId(a.id, "RED");
    signIn(a, a.admin, "aal1");
    expect(await actions.setValueStatusAction({ valueId: redId, status: "inactive" })).toEqual({ success: false, error: t.needsMfa });
    signIn(a, a.employee);
    expect(await actions.setValueStatusAction({ valueId: redId, status: "inactive" })).toEqual({ success: false, error: t.noPermission });
    signIn(a, a.manager);
    expect(await actions.createPicklistAction({ code: "manager_list", labels: labels("x"), parentPicklistId: null })).toEqual({
      success: false,
      error: t.noPermission,
    });
    const { rows } = await db.query("SELECT status FROM public.picklist_values WHERE id = $1", [redId]);
    expect(rows[0].status).toBe("active");
    expect(await audits(a.id)).toHaveLength(before);
  });

  it("the admin of another tenant cannot reach this tenant's values: not found, nothing changed, nothing audited", async () => {
    signIn(b, b.admin);
    const redId = await valueId(a.id, "RED");
    expect(await actions.setValueStatusAction({ valueId: redId, status: "inactive" })).toEqual(refused(t.notFound));
    expect(
      await actions.updateValueAction(
        { valueId: redId, labels: labels("Robado"), sortOrder: 1, effectiveStart: "2020-01-01", effectiveEnd: null, parentValueId: null },
      ),
    ).toEqual(refused(t.notFound));
    // A child value of b under a's parent: the composite key refuses it.
    const own = await actions.createPicklistAction({ code: "b_child", labels: labels("Hija"), parentPicklistId: country });
    expect(own).toEqual(refused(t.notFound));
    const { rows } = await db.query("SELECT status FROM public.picklist_values WHERE id = $1", [redId]);
    expect(rows[0].status).toBe("active");
    expect(await audits(b.id)).toEqual([]);
  });
});

describe("Picklist Center: the reads (D65, PR 4a)", () => {
  it("offers the active values valid on a date, in order, with the cascade's parent codes", async () => {
    signIn(a, a.employee);
    const blueId = await valueId(a.id, "BLUE");
    signIn(a, a.admin);
    await actions.setValueStatusAction({ valueId: blueId, status: "inactive" });
    signIn(a, a.employee);

    const today = await getPicklistOptions(["colors", "shades", "missing"], "2026-12-07");
    expect(today.error).toBeNull();
    // BLUE is inactive; LOCKED (order 0) is active; RED (order 5) is valid until 2030.
    expect(today.options.colors.map((o) => o.code)).toEqual(["LOCKED", "RED"]);
    expect(today.options.colors[1]).toEqual({ code: "RED", label: "Rojo vivo", parentCode: null });
    expect(today.options.shades).toEqual([{ code: "DARK-RED", label: "Rojo oscuro", parentCode: "RED" }]);
    expect(today.options.missing).toEqual([]);

    // After RED's validity ends it is no longer offered; before its start neither.
    expect((await getPicklistOptions(["colors"], "2031-01-01")).options.colors.map((o) => o.code)).toEqual(["LOCKED"]);
    expect((await getPicklistOptions(["colors"], "2019-12-31")).options.colors).toEqual([]);
    // en-US where there is one, es-MX otherwise.
    const en = await getPicklistOptions(["colors"], "2026-12-07", "en-US");
    expect(en.options.colors.map((o) => o.label)).toEqual(["Bloqueado", "Bright red"]);
  });

  it("labels a stored code whatever its status; an unknown code shows as it is", async () => {
    signIn(a, a.employee);
    const { label, error } = await getPicklistLabeler(["colors"]);
    expect(error).toBeNull();
    expect(label("colors", "BLUE")).toBe("Azul"); // inactive, still shown
    expect(label("colors", "RED")).toBe("Rojo vivo");
    expect(label("colors", "Texto libre")).toBe("Texto libre");
    expect(label("unknown_list", "X")).toBe("X");
  });

  it("reads nothing of another tenant", async () => {
    signIn(b, b.admin);
    expect((await getPicklistOptions(["colors"], "2026-12-07")).options.colors).toEqual([]);
    const list = await loadPicklistList();
    expect(list.error).toBeNull();
    expect(list.picklists.map((p) => p.code)).not.toContain("colors");
  });

  it("lists the tenant's picklists with their parent's name and number of values", async () => {
    signIn(a, a.admin);
    const list = await loadPicklistList();
    expect(list.error).toBeNull();
    expect(list.picklists.find((p) => p.code === "shades")).toMatchObject({ name: "Tonalidades", parentName: "Colores", valueCount: 1, status: "inactive" });
    expect(list.picklists.find((p) => p.code === "colors")).toMatchObject({ isSystem: false, valueCount: 3, status: "active" });
  });
});

describe("Picklist Center: the library's own guarantees, called without the action (D65, PR 4a)", () => {
  const lib = () => import("@/lib/picklists/admin");
  const scopeOf = (tenant: TestTenant, user: TestUser) => ({ userId: user.authId, tenantId: tenant.id, aal: "aal2" as const });

  it("a write and its audit entry commit together: a value without es-MX leaves neither", async () => {
    const { createValue } = await lib();
    const before = (await audits(a.id)).length;
    const result = await createValue(scopeOf(a, a.admin), {
      picklistId: country,
      externalCode: "NO-ES",
      // Past the type on purpose: the database's deferred es-MX check is what is tried here.
      labels: { "en-US": "No Spanish" } as unknown as { "es-MX": string },
      sortOrder: 1,
      effectiveStart: "2020-01-01",
      effectiveEnd: null,
      parentValueId: null,
    });
    expect(result).toEqual(refused(t.labelRequired, "labelEs"));
    const { rows } = await db.query("SELECT 1 FROM public.picklist_values WHERE tenant_id = $1 AND external_code = 'NO-ES'", [a.id]);
    expect(rows).toEqual([]);
    expect(await audits(a.id)).toHaveLength(before);
  });

  it("the database refuses a scope without the key, or without AAL2, and nothing is written or audited", async () => {
    const { createValue, updateValue, setValueStatus } = await lib();
    const redId = await valueId(a.id, "RED");
    const { rows: before } = await db.query("SELECT sort_order, status FROM public.picklist_values WHERE id = $1", [redId]);
    const auditsBefore = (await audits(a.id)).length;
    const lost = [
      scopeOf(a, a.employee),
      // A caller that lies about AAL2 in the type: RLS reads the claims asSession sets, not the type.
      { ...scopeOf(a, a.admin), aal: "aal1" } as unknown as ReturnType<typeof scopeOf>,
    ];
    for (const scope of lost) {
      // The value is readable (every member reads the tenant's picklists); the UPDATE's policy hides it: no permission.
      expect(await setValueStatus(scope, { valueId: redId, status: "inactive" })).toEqual(refused(t.noPermission));
      expect(
        await updateValue(scope, { valueId: redId, labels: labels("Rojo vivo", "Bright red"), sortOrder: 99, effectiveStart: "2020-01-01", effectiveEnd: "2030-12-31", parentValueId: null }),
      ).toEqual(refused(t.noPermission));
      expect(await createValue(scope, value(country, "LOST", "Perdido"))).toEqual(refused(t.noPermission));
    }
    const { rows: after } = await db.query("SELECT sort_order, status FROM public.picklist_values WHERE id = $1", [redId]);
    expect(after).toEqual(before);
    expect(await db.query("SELECT 1 FROM public.picklist_values WHERE tenant_id = $1 AND external_code = 'LOST'", [a.id]).then((r) => r.rows)).toEqual([]);
    expect(await audits(a.id)).toHaveLength(auditsBefore);
  });
});
