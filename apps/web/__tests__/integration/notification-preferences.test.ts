import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CRITICAL_NOTIFICATION_EVENTS, NOTIFICATION_EVENTS } from "@scaliahr/email/notification-events";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D59 (Phase 10, PR 4): notification_preferences against the local database.
 * ENABLE + FORCE RLS; each person reads and writes only their own rows and
 * reads the company's defaults; only admin.manage_notifications (edit; D66's
 * PR 5f split it from admin.manage_config) writes the
 * defaults; nobody deletes; the unsubscribe version is neither readable nor
 * writable by the app's roles; the critical notice cannot be turned off by
 * anyone, the owner included; foreign keys stay in the tenant. Then the two
 * Server Actions and the page's read, with each person's own session.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
const revalidatePath = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-notification-prefs" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.9" }) }));
vi.mock("next/cache", () => ({ revalidatePath: (...args: unknown[]) => revalidatePath(...args) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { saveMyNotificationPreferences } = await import("@/app/(protected)/profile/notifications/actions");
const { saveNotificationDefaults } = await import("@/app/(protected)/admin-center/actions");
const { loadPreferences } = await import("@/lib/notifications/preferences");
const { prisma } = await import("@/lib/db/tenant-client");
const { messages } = await import("@/lib/i18n/es-MX");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
// prisma_app, as savePreferences writes: since D66's PR 5a only it writes the table.
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let other: TestUser;

function signIn(t: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal1") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: t.id, appRole: null, aal });
}

/** Runs one statement as prisma_app under the person's claims, as savePreferences does, and commits it. */
async function asApp(t: TestTenant, user: TestUser, sql: string, params: unknown[]): Promise<{ rowCount: number | null; code?: string }> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: user.authId, tenant_id: t.id, role: "authenticated" }),
    ]);
    const result = await app.query(sql, params);
    await app.query("COMMIT");
    return { rowCount: result.rowCount };
  } catch (error) {
    await app.query("ROLLBACK");
    return { rowCount: null, code: (error as { code?: string }).code };
  }
}

const INSERT_PREFERENCE =
  "INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled) VALUES ($1, $2, $3, $4, $5)";

async function rows(tenantId: string): Promise<{ user_id: string | null; event_type: string; channel: string; enabled: boolean | null }[]> {
  const { rows: found } = await db.query(
    `SELECT user_id, event_type, channel::text, enabled FROM public.notification_preferences
     WHERE tenant_id = $1 ORDER BY user_id NULLS FIRST, event_type, channel`,
    [tenantId],
  );
  return found;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  other = await world.addMember(a.id, "employee");
  // The notification defaults' permission (D66, PR 5f), as the tenant's admin role holds it.
  await db.query(
    `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
     VALUES ($1, $2, 'admin.manage_notifications', 'edit') ON CONFLICT DO NOTHING`,
    [a.id, a.adminRoleId],
  );
  await db.query(
    `INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled) VALUES
       ($1, NULL, 'workflow.cc', 'email', false),
       ($1, $2, 'workflow.cc', 'push', false),
       ($1, $3, 'workflow.approved', 'email', false),
       ($4, NULL, 'workflow.cc', 'email', true)`,
    [a.id, a.employee.userId, other.userId, b.id],
  );
});

afterAll(async () => {
  try {
    await db.query("DELETE FROM public.notification_preferences WHERE tenant_id = ANY($1)", [[a.id, b.id]]);
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await app.end();
    await db.end();
  }
});

describe("notification_preferences: schema and privileges (D59, PR 4)", () => {
  it("has RLS enabled and forced, one policy per command and a restrictive DELETE for everyone", async () => {
    const { rows: rls } = await db.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.notification_preferences'::regclass",
    );
    expect(rls).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    const { rows: policies } = await db.query(
      `SELECT policyname, cmd, permissive, roles::text[] AS roles FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'notification_preferences' ORDER BY policyname`,
    );
    expect(policies).toEqual([
      { policyname: "notification_preferences_insert", cmd: "INSERT", permissive: "PERMISSIVE", roles: ["authenticated"] },
      { policyname: "notification_preferences_no_delete", cmd: "DELETE", permissive: "RESTRICTIVE", roles: ["public"] },
      { policyname: "notification_preferences_select", cmd: "SELECT", permissive: "PERMISSIVE", roles: ["authenticated"] },
      { policyname: "notification_preferences_update", cmd: "UPDATE", permissive: "PERMISSIVE", roles: ["authenticated"] },
    ]);
  });

  it("grants by column: read all but the version, insert the choice, update only enabled; nothing to anon or worker_app", async () => {
    const columns = ["id", "tenant_id", "user_id", "event_type", "channel", "enabled", "unsubscribe_version", "created_at", "updated_at"];
    const privileges = async (role: string) => {
      const out: Record<string, string[]> = {};
      for (const privilege of ["SELECT", "INSERT", "UPDATE"]) {
        const { rows: found } = await db.query<{ col: string }>(
          `SELECT c AS col FROM unnest($1::text[]) AS c
           WHERE has_column_privilege($2, 'public.notification_preferences', c, $3) ORDER BY c`,
          [columns, role, privilege],
        );
        out[privilege] = found.map((r) => r.col);
      }
      const { rows: table } = await db.query(
        `SELECT has_table_privilege($1, 'public.notification_preferences', 'DELETE') AS d,
                has_table_privilege($1, 'public.notification_preferences', 'TRUNCATE') AS t`,
        [role],
      );
      return { ...out, DELETE: table[0].d, TRUNCATE: table[0].t };
    };
    const app = {
      SELECT: ["channel", "created_at", "enabled", "event_type", "id", "tenant_id", "updated_at", "user_id"],
      INSERT: ["channel", "enabled", "event_type", "tenant_id", "user_id"],
      UPDATE: ["enabled"],
      DELETE: false,
      TRUNCATE: false,
    };
    // D66 (PR 5a): the Data API reads; only prisma_app, for the Server Actions, writes.
    expect(await privileges("authenticated")).toEqual({ ...app, INSERT: [], UPDATE: [] });
    expect(await privileges("prisma_app")).toEqual(app);
    for (const role of ["anon", "worker_app", "email_enqueuer"]) {
      expect(await privileges(role), role).toEqual({ SELECT: [], INSERT: [], UPDATE: [], DELETE: false, TRUNCATE: false });
    }
  });

  it("lists the same events as the outbox, the notice texts and the shared catalogue, with one critical notice", async () => {
    const events = async (name: string) => {
      const { rows: found } = await db.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1", [name]);
      return [...found[0].def.matchAll(/'(workflow\.[a-z_]+)'/g)].map((m) => m[1]).sort();
    };
    expect(await events("notification_preferences_event_known")).toEqual([...NOTIFICATION_EVENTS].sort());
    expect(await events("notification_outbox_event_type_known")).toEqual([...NOTIFICATION_EVENTS].sort());
    expect(await events("notification_templates_event_type_known")).toEqual([...NOTIFICATION_EVENTS].sort());
    expect(await events("notification_preferences_critical_on")).toEqual([...CRITICAL_NOTIFICATION_EVENTS]);
  });

  it("never turns the critical notice off, for a person or the company, not even as the owner", async () => {
    for (const userId of [a.employee.userId, null]) {
      for (const channel of ["email", "push"]) {
        await expect(
          db.query(
            "INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled) VALUES ($1, $2, 'workflow.assigned', $3, false)",
            [a.id, userId, channel],
          ),
        ).rejects.toMatchObject({ code: "23514" });
      }
    }
    const asPerson = await asApp(a, a.employee, INSERT_PREFERENCE, [a.id, a.employee.userId, "workflow.assigned", "email", false]);
    expect(asPerson.code).toBe("23514");
  });

  it("keeps a person in their own tenant (foreign key) and each event and channel once per person", async () => {
    await expect(
      db.query(
        "INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled) VALUES ($1, $2, 'workflow.cc', 'email', true)",
        [a.id, b.employee.userId],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      db.query("INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled) VALUES ($1, NULL, 'workflow.cc', 'email', true)", [a.id]),
    ).rejects.toMatchObject({ code: "23505" });
  });
});

describe("notification_preferences: who reads and writes what (D59, PR 4)", () => {
  it("shows a person their own rows and the company's, never another person's or another tenant's", async () => {
    const seen = async (user: TestUser) => {
      const { data, error } = await user.client.from("notification_preferences").select("tenant_id, user_id, event_type, channel");
      expect(error).toBeNull();
      return (data ?? []).map((r) => `${r.tenant_id === a.id ? "a" : "b"}:${r.user_id ?? "company"}:${r.event_type}:${r.channel}`).sort();
    };
    expect(await seen(a.employee)).toEqual([`a:${a.employee.userId}:workflow.cc:push`, "a:company:workflow.cc:email"].sort());
    // An administrator does not read other people's choices either.
    expect(await seen(a.admin)).toEqual(["a:company:workflow.cc:email"]);
    expect(await seen(b.employee)).toEqual(["b:company:workflow.cc:email"]);
    const version = await a.employee.client.from("notification_preferences").select("unsubscribe_version");
    expect(version.error?.code).toBe("42501");
  });

  it("lets a person write only their own rows, and only an administrator the company's", async () => {
    // D66 (PR 5a): the Data API writes nothing here; the Server Actions write through prisma_app.
    const direct = await a.employee.client
      .from("notification_preferences")
      .insert({ tenant_id: a.id, user_id: a.employee.userId, event_type: "workflow.rejected", channel: "email", enabled: false });
    expect(direct.error?.code).toBe("42501");

    const own = await asApp(a, a.employee, INSERT_PREFERENCE, [a.id, a.employee.userId, "workflow.rejected", "email", false]);
    expect(own).toEqual({ rowCount: 1 });
    const forOther = await asApp(a, a.employee, INSERT_PREFERENCE, [a.id, other.userId, "workflow.rejected", "email", false]);
    expect(forOther.code).toBe("42501");
    const asCompany = await asApp(a, a.employee, INSERT_PREFERENCE, [a.id, null, "workflow.rejected", "email", false]);
    expect(asCompany.code).toBe("42501");
    const intoB = await asApp(a, a.employee, INSERT_PREFERENCE, [b.id, a.employee.userId, "workflow.rejected", "push", false]);
    expect(intoB.code).toBe("42501");
    const byAdmin = await asApp(a, a.admin, INSERT_PREFERENCE, [a.id, null, "workflow.rejected", "email", false]);
    expect(byAdmin).toEqual({ rowCount: 1 });
    // D66 (PR 5f): admin.manage_config alone no longer writes the company's rows; admin.manage_notifications does.
    const configOnly = await world.addMember(a.id, "employee");
    await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin.manage_config", "edit"]], "self"), configOnly.userId);
    const byConfig = await asApp(a, configOnly, INSERT_PREFERENCE, [a.id, null, "workflow.approved", "email", false]);
    expect(byConfig.code).toBe("42501");

    // Another person's row: invisible, so an update reaches nothing.
    const reachOther = await asApp(a, a.employee, "UPDATE public.notification_preferences SET enabled = true WHERE user_id = $1", [other.userId]);
    expect(reachOther).toEqual({ rowCount: 0 });
    expect((await rows(a.id)).find((r) => r.user_id === other.userId)).toMatchObject({ enabled: false });
    // Only enabled may change, and nobody deletes.
    const moveVersion = await asApp(a, a.employee, "UPDATE public.notification_preferences SET unsubscribe_version = 9 WHERE user_id = $1", [a.employee.userId]);
    expect(moveVersion.code).toBe("42501");
    const moveOwner = await asApp(a, a.employee, "UPDATE public.notification_preferences SET user_id = $1 WHERE user_id = $2", [other.userId, a.employee.userId]);
    expect(moveOwner.code).toBe("42501");
    const removed = await asApp(a, a.employee, "DELETE FROM public.notification_preferences WHERE user_id = $1", [a.employee.userId]);
    expect(removed.code).toBe("42501");
    const removedDirect = await a.employee.client.from("notification_preferences").delete().eq("user_id", a.employee.userId);
    expect(removedDirect.error?.code).toBe("42501");
  });

  it("deletes nothing even with a DELETE grant: the restrictive policy stands", async () => {
    await db.query("BEGIN");
    try {
      await db.query("GRANT DELETE ON public.notification_preferences TO authenticated");
      await db.query("SET LOCAL ROLE authenticated");
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: a.employee.authId, tenant_id: a.id, role: "authenticated" })]);
      const { rowCount } = await db.query("DELETE FROM public.notification_preferences WHERE user_id = $1", [a.employee.userId]);
      expect(rowCount).toBe(0);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("the preferences' Server Actions and read (D59, PR 4)", () => {
  it("saves a person's choices as their own rows, refuses the critical notice and audits the change", async () => {
    signIn(a, other);
    const result = await saveMyNotificationPreferences([
      { eventType: "workflow.approved", channel: "email", choice: "company" },
      { eventType: "workflow.commented", channel: "push", choice: "off" },
      { eventType: "workflow.sent_back", channel: "email", choice: "on" },
    ]);
    expect(result).toEqual({});
    const mine = (await rows(a.id)).filter((r) => r.user_id === other.userId);
    expect(mine).toEqual([
      { user_id: other.userId, event_type: "workflow.approved", channel: "email", enabled: null },
      { user_id: other.userId, event_type: "workflow.commented", channel: "push", enabled: false },
      { user_id: other.userId, event_type: "workflow.sent_back", channel: "email", enabled: true },
    ]);
    const { rows: audit } = await db.query(
      "SELECT action, user_id FROM public.audit_logs WHERE tenant_id = $1 AND action = 'NOTIFICATION_PREFERENCES_UPDATED'",
      [a.id],
    );
    expect(audit).toEqual([{ action: "NOTIFICATION_PREFERENCES_UPDATED", user_id: other.userId }]);
    // PR 7: no revalidation (D59): the form shows what was chosen, and the page reads fresh next time.
    expect(revalidatePath).not.toHaveBeenCalled();

    for (const bad of [
      [{ eventType: "workflow.assigned", channel: "email", choice: "off" }],
      [{ eventType: "workflow.cc", channel: "fax", choice: "off" }],
      [{ eventType: "workflow.cc", channel: "email", choice: "off", userId: a.employee.userId }],
      [
        { eventType: "workflow.cc", channel: "email", choice: "off" },
        { eventType: "workflow.cc", channel: "email", choice: "on" },
      ],
      [],
    ]) {
      expect(await saveMyNotificationPreferences(bad), JSON.stringify(bad)).toEqual({ error: messages.notifications.invalidInput });
    }
  });

  it("saves the company's defaults only for an administrator with MFA", async () => {
    const defaults = [{ eventType: "workflow.commented", channel: "email", choice: "off" }];
    signIn(a, a.employee, "aal2");
    expect(await saveNotificationDefaults(defaults)).toEqual({ error: messages.notifications.noPermission });
    signIn(a, a.admin, "aal1");
    expect(await saveNotificationDefaults(defaults)).toEqual({ error: messages.notifications.needsMfa });
    signIn(a, a.admin, "aal2");
    expect(await saveNotificationDefaults([{ eventType: "workflow.commented", channel: "email", choice: "company" }])).toEqual({
      error: messages.notifications.invalidInput,
    });
    expect(await saveNotificationDefaults(defaults)).toEqual({});
    expect(revalidatePath).not.toHaveBeenCalled();
    expect((await rows(a.id)).filter((r) => r.user_id === null && r.event_type === "workflow.commented")).toEqual([
      { user_id: null, event_type: "workflow.commented", channel: "email", enabled: false },
    ]);
    const { rows: audit } = await db.query(
      "SELECT user_id FROM public.audit_logs WHERE tenant_id = $1 AND action = 'NOTIFICATION_DEFAULTS_UPDATED'",
      [a.id],
    );
    expect(audit).toEqual([{ user_id: a.admin.userId }]);
  });

  it("reads what the company gives and the person's own choice, and reports a failed read as an error", async () => {
    signIn(a, a.employee);
    const read = await loadPreferences(a.employee.userId);
    expect(read.error).toBeNull();
    expect(read.data?.company["workflow.cc"]).toEqual({ email: false, push: true });
    expect(read.data?.company["workflow.commented"]).toEqual({ email: false, push: true });
    expect(read.data?.person["workflow.cc"]).toEqual({ email: "company", push: "off" });
    expect(read.data?.person["workflow.rejected"]).toEqual({ email: "off", push: "company" });
    // Another person's choices never leak into the read.
    expect(read.data?.person["workflow.approved"]).toEqual({ email: "company", push: "company" });

    session.client = world.anon;
    const failed = await loadPreferences(a.employee.userId);
    expect(failed.data).toBeNull();
    expect(failed.error).not.toBeNull();
  });
});
