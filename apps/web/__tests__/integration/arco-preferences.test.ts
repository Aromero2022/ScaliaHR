import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D10, D18, D59, D62: what each person keeps for themself («Apariencia», the
 * notices they chose and their favorite tools) goes in the ARCO export of an
 * open «acceso» request, and is deleted when the person is anonymized. Against
 * the local database: export_user_data() with real sessions, the action with
 * the tenant's own RBP and its real audit entry, and the trigger on users,
 * counting the rows that are left and not only that nothing failed.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-request-id": "req-arco-export", "user-agent": "vitest-arco" }) }));
vi.mock("next/cache", () => ({ revalidateTag: vi.fn(), unstable_cache: (fn: unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { exportUserData, processArcoRequest } = await import("@/app/(protected)/admin-center/arco/actions");
const { messages } = await import("@/lib/i18n/es-MX");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
let t: TestTenant;
let other: TestTenant;

const TABLES = ["user_display_preferences", "notification_preferences", "admin_tool_favorites"] as const;
const MARKED = "2026-12-01T18:00:00+00:00";
const UNMARKED = "2026-12-05T18:00:00+00:00";

/** The person's rows: «Apariencia» with only «Reducir transparencia» as it was, two notices and two favorites. */
async function choose(tenantId: string, userId: string) {
  await db.query(
    `INSERT INTO public.user_display_preferences (tenant_id, user_id, theme_mode, contrast_mode, font_size, density, motion_mode)
     VALUES ($1, $2, 'dark', 'more', 'extra_large', 'compact', 'reduce')`,
    [tenantId, userId],
  );
  await db.query(
    `INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled, unsubscribe_version)
     VALUES ($1, $2, 'workflow.approved', 'email', false, 7), ($1, $2, 'workflow.commented', 'push', NULL, 0)`,
    [tenantId, userId],
  );
  await db.query(
    `INSERT INTO public.admin_tool_favorites (tenant_id, user_id, tool_id, created_at, deleted_at)
     VALUES ($1, $2, 'arco', $3, NULL), ($1, $2, 'theme', $3::timestamptz + interval '1 minute', $4)`,
    [tenantId, userId, MARKED, UNMARKED],
  );
}

/** How many rows of each table the person has. */
async function rowsOf(userId: string): Promise<Record<(typeof TABLES)[number], number>> {
  const counts = TABLES.map((table) => `(SELECT count(*)::int FROM public.${table} WHERE user_id = $1) AS ${table}`);
  return (await db.query(`SELECT ${counts.join(", ")}`, [userId])).rows[0];
}
const ALL = { user_display_preferences: 1, notification_preferences: 2, admin_tool_favorites: 2 };
const NONE = { user_display_preferences: 0, notification_preferences: 0, admin_tool_favorites: 0 };

async function request(tenant: TestTenant, subject: TestUser, type = "acceso", status = "pending"): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO public.arco_requests (tenant_id, requester_id, subject_id, request_type, status, description, due_date)
     VALUES ($1, $2, $3, $4, $5, 'Integration fixture', DATE '2026-12-31') RETURNING id`,
    [tenant.id, tenant.admin.userId, subject.userId, type, status],
  );
  return rows[0]!.id;
}

/** Runs `run` in a transaction that is always undone. */
async function undone(run: () => Promise<void>) {
  await db.query("BEGIN");
  try {
    await run();
  } finally {
    await db.query("ROLLBACK");
  }
}

const exportOf = (caller: TestUser, subject: TestUser) => caller.client.rpc("export_user_data", { p_user_id: subject.userId });

beforeAll(async () => {
  t = await world.createTenant();
  other = await world.createTenant();
  for (const [tenant, person] of [[t, t.employee], [t, t.manager], [other, other.employee]] as const) await choose(tenant.id, person.userId);
  // What tells the others' rows from the employee's, if one of them slipped into the export.
  await db.query("UPDATE public.user_display_preferences SET theme_mode = 'light', font_size = 'large' WHERE user_id <> $1 AND tenant_id IN ($2, $3)", [t.employee.userId, t.id, other.id]);
  await db.query("UPDATE public.admin_tool_favorites SET tool_id = 'picklists' WHERE tool_id = 'arco' AND user_id <> $1 AND tenant_id IN ($2, $3)", [t.employee.userId, t.id, other.id]);
  await db.query("INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled) VALUES ($1, NULL, 'workflow.rejected', 'push', false)", [t.id]);
}, 60_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
  }
});

beforeEach(async () => {
  await db.query("DELETE FROM public.arco_requests WHERE tenant_id IN ($1, $2)", [t.id, other.id]);
});

describe("export_user_data(): what the person keeps for themself, with stored codes", () => {
  it("brings the three of that person, and nothing of another person, another company or the company's own values", async () => {
    await request(t, t.employee);
    const { data, error } = await exportOf(t.admin, t.employee);
    expect(error).toBeNull();
    // Exact: neither the notice that follows the company nor unsubscribe_version is there.
    expect(data.preferences).toEqual({
      display: { theme: "dark", contrast: "more", fontSize: "extra_large", density: "compact", motion: "reduce", transparency: "system" },
      notifications: [{ event_type: "workflow.approved", channel: "email", enabled: false }],
      favorite_tools: [
        { tool_id: "arco", created_at: MARKED, deleted_at: null },
        { tool_id: "theme", created_at: "2026-12-01T18:01:00+00:00", deleted_at: UNMARKED },
      ],
    });
  });

  it("keeps the other sections as the tables have them", async () => {
    await request(t, t.employee, "acceso", "in_progress");
    const { data } = await exportOf(t.admin, t.employee);
    const { rows } = await db.query(
      `SELECT (SELECT to_jsonb(u) FROM public.users u WHERE u.id = $1) AS "user",
              (SELECT coalesce(jsonb_agg(to_jsonb(j) ORDER BY j.start_date DESC), '[]') FROM public.ec_job_information j WHERE j.user_id = $1) AS job_information,
              (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.start_date DESC), '[]') FROM public.ec_compensation c WHERE c.user_id = $1) AS compensation,
              (SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.start_date DESC), '[]') FROM public.ec_personal_information p WHERE p.user_id = $1) AS personal_information`,
      [t.employee.userId],
    );
    expect(rows[0].job_information).not.toEqual([]);
    expect(data).toEqual({ ...rows[0], preferences: expect.any(Object), exported_at: expect.any(String) });
  });

  it("says so when the person never chose anything", async () => {
    const { data } = await exportOf(t.admin, t.admin);
    expect(data.preferences).toEqual({ display: null, notifications: [], favorite_tools: [] });
  });

  it("reads each value of «Apariencia» from its own column", async () => {
    const { data: before } = await exportOf(t.employee, t.employee);
    await db.query("UPDATE public.user_display_preferences SET contrast_mode = 'auto', motion_mode = 'system', transparency_mode = 'reduce', density = 'comfortable' WHERE user_id = $1", [t.employee.userId]);
    const { data } = await exportOf(t.employee, t.employee);
    await db.query("UPDATE public.user_display_preferences SET contrast_mode = 'more', motion_mode = 'reduce', transparency_mode = 'system', density = 'compact' WHERE user_id = $1", [t.employee.userId]);
    expect(data.preferences.display).toEqual({ ...before.preferences.display, contrast: "auto", motion: "system", transparency: "reduce", density: "comfortable" });
  });

  // A new preference that the export does not name would be missing from the file without a word.
  it("names every value of «Apariencia» that the table has", async () => {
    const { rows } = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_display_preferences'
       AND column_name NOT IN ('tenant_id', 'user_id', 'created_at', 'updated_at')`,
    );
    const { data } = await exportOf(t.employee, t.employee);
    expect(Object.keys(data.preferences.display)).toHaveLength(rows.length);
  });

  it("is refused to whoever is not an administrator, and to the administrator of another company", async () => {
    await request(t, t.employee);
    await request(other, other.employee);
    expect((await exportOf(t.manager, t.employee)).error?.message).toBe("Only the data subject or a tenant admin can export user data");
    expect((await exportOf(other.admin, t.employee)).error?.message).toBe(`User not found: ${t.employee.userId}`);
  });

  it("is refused to the administrator without an open «acceso» request about that person", async () => {
    const refused = async () => expect((await exportOf(t.admin, t.employee)).error?.message).toBe("An open acceso ARCO request for this user is required");
    await refused();
    for (const type of ["rectificacion", "cancelacion", "oposicion"]) await request(t, t.employee, type);
    for (const status of ["completed", "rejected"]) await request(t, t.employee, "acceso", status);
    await request(t, t.manager);
    await refused();
    await request(t, t.employee);
    expect((await exportOf(t.admin, t.employee)).error).toBeNull();
  });

  it("still gives each person their own without a request", async () => {
    const { data, error } = await exportOf(t.employee, t.employee);
    expect(error).toBeNull();
    expect(data.preferences.display.theme).toBe("dark");
  });
});

describe("the download and its audit entry", () => {
  const entries = async () =>
    (await db.query("SELECT * FROM public.audit_logs WHERE tenant_id = $1 AND action = 'arco.data_exported' ORDER BY created_at", [t.id])).rows;

  beforeEach(async () => {
    mockGetClaims.mockResolvedValue({ userId: t.admin.authId, email: "", tenantId: t.id, appRole: null, aal: "aal2" as const });
    session.client = t.admin.client;
  });

  it("delivers «preferencias» with the screens' texts and records who, about whom, the request and the file's hash", async () => {
    const id = await request(t, t.employee);
    const before = (await entries()).length;
    const result = await exportUserData(id);
    if (!result.success) throw new Error(result.error);
    const { json, hash } = result.data;
    expect(JSON.parse(json).preferencias).toEqual({
      apariencia: {
        "Claro u oscuro": "Oscuro",
        "Más contraste": "Siempre",
        "Tamaño de letra": "Muy grande",
        "Densidad": "Compacta",
        "Reducir movimiento": "Reducir siempre",
      },
      avisos: [{ aviso: "Solicitudes aprobadas", canal: "Correo", elección: "Desactivado" }],
      herramientas_favoritas: [
        { herramienta: "Derechos ARCO", marcada: "1 dic 2026", quitada: null },
        { herramienta: "Tema", marcada: "1 dic 2026", quitada: "5 dic 2026" },
      ],
    });
    expect(hash).toBe(createHash("sha256").update(json).digest("hex"));

    const logged = (await entries()).slice(before);
    expect(logged).toHaveLength(1);
    const { id: entryId, created_at, ...entry } = logged[0];
    expect([entryId, created_at]).toEqual([expect.any(String), expect.any(Date)]);
    // Every column, so nothing the file says can hide in one of them.
    expect(entry).toEqual({
      ...Object.fromEntries(Object.keys(entry).map((column) => [column, null])),
      tenant_id: t.id,
      user_id: t.admin.userId,
      actor_kind: "user",
      action: "arco.data_exported",
      entity: "users",
      entity_id: t.employee.userId,
      diff: { exportHash: hash, requestId: id, httpRequestId: "req-arco-export" },
      user_agent: "vitest-arco",
    });
  });

  it("gives nothing, and records nothing, from a request that is not an open «acceso» of the company", async () => {
    const before = (await entries()).length;
    for (const id of [await request(t, t.employee, "oposicion"), await request(t, t.employee, "acceso", "completed"), await request(t, t.employee, "acceso", "rejected")]) {
      expect(await exportUserData(id)).toEqual({ success: false, error: messages.arco.exportNeedsRequest });
    }
    expect(await exportUserData(await request(other, other.employee))).toEqual({ success: false, error: "Solicitud no encontrada" });
    expect(await entries()).toHaveLength(before);
  });

  it("approving builds the person's file too, and leaves its hash on the request", async () => {
    const id = await request(t, t.employee);
    const approved = await processArcoRequest({ requestId: id, action: "approve" });
    if (!approved.success) throw new Error(approved.error);
    expect(approved.data.exportHash).toMatch(/^[0-9a-f]{64}$/);
    expect(approved.data.row).toMatchObject({ status: "completed", exportHash: approved.data.exportHash });
  });
});

describe("anonymizing deletes the three, inside the database", () => {
  const MIGRATION = readFileSync(path.resolve(__dirname, "../../../../supabase/migrations/20270115000100_d10_arco_personal_preferences.sql"), "utf-8");
  const anonymize = (userId: string) => db.query("UPDATE public.users SET is_anonymized = true WHERE id = $1", [userId]);

  it("an ordinary UPDATE of users deletes nothing, not even one that writes is_anonymized as it was", async () => {
    await undone(async () => {
      await db.query("UPDATE public.users SET first_name = 'Otra', status = 'TERMINATED', deleted_at = now() WHERE id = $1", [t.employee.userId]);
      await db.query("UPDATE public.users SET is_anonymized = false WHERE id = $1", [t.employee.userId]);
      expect(await rowsOf(t.employee.userId)).toEqual(ALL);
      // Neither does one of a person who already was, whatever they have.
      await anonymize(t.employee.userId);
      await choose(t.id, t.employee.userId);
      await anonymize(t.employee.userId);
      await db.query("UPDATE public.users SET is_anonymized = false WHERE id = $1", [t.employee.userId]);
      expect(await rowsOf(t.employee.userId)).toEqual(ALL);
    });
  });

  it("it is the trigger that deletes: without it, the rows stay", async () => {
    await undone(async () => {
      await db.query("DROP TRIGGER users_personal_preferences_anonymize ON public.users");
      await anonymize(t.employee.userId);
      expect(await rowsOf(t.employee.userId)).toEqual(ALL);
    });
    await undone(async () => {
      await anonymize(t.employee.userId);
      expect(await rowsOf(t.employee.userId)).toEqual(NONE);
    });
  });

  it("the migration's own cleaning reaches only whoever was already anonymized", async () => {
    const backfill = /-- backfill:begin\n([\s\S]*?)-- backfill:end/.exec(MIGRATION)?.[1];
    if (!backfill) throw new Error("the backfill markers are gone");
    await undone(async () => {
      await anonymize(t.employee.userId);
      await choose(t.id, t.employee.userId);
      await db.query(backfill);
      expect(await rowsOf(t.employee.userId)).toEqual(NONE);
      expect(await rowsOf(t.manager.userId)).toEqual(ALL);
      expect(await rowsOf(other.employee.userId)).toEqual(ALL);
    });
  });

  // Last: anonymize_user() cannot be undone here.
  it("anonymize_user() leaves no row of the person, and every row of the others", async () => {
    const company = "SELECT to_jsonb(n) AS row FROM public.notification_preferences n WHERE n.tenant_id = $1 AND n.user_id IS NULL";
    const { rows: companyBefore } = await db.query(company, [t.id]);
    expect(companyBefore).toHaveLength(1);
    expect(await rowsOf(t.employee.userId)).toEqual(ALL);

    const { error } = await t.admin.client.rpc("anonymize_user", { p_user_id: t.employee.userId, p_arco_request_id: await request(t, t.employee, "cancelacion") });
    expect(error).toBeNull();

    expect(await rowsOf(t.employee.userId)).toEqual(NONE);
    expect(await rowsOf(t.manager.userId)).toEqual(ALL);
    expect(await rowsOf(other.employee.userId)).toEqual(ALL);
    expect((await db.query(company, [t.id])).rows).toEqual(companyBefore);
  });
});
