import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D18, D40 (Phase 11, PR 7h-1, 7h-2): user_display_preferences against the local
 * database. ENABLE + FORCE RLS; each person reads and writes only their own
 * row, as prisma_app with their session's claims; nobody deletes; anon,
 * authenticated, service_role and worker_app hold nothing (D77). Then the
 * read that comes with the session's person and the Server Action, each with
 * the person's own session.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-display-prefs" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.9" }) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { saveMyDisplayPreferences } = await import("@/app/(protected)/profile/appearance/actions");
const { getCurrentUser, getDisplayPreferences } = await import("@/lib/auth/current-user");
const { DEFAULT_DISPLAY_PREFERENCES, DENSITIES, FONT_SIZES, REDUCE_MODES } = await import("@/lib/preferences/display");
const { CONTRAST_MODES, THEME_MODES } = await import("@/lib/theme/tokens");
const { prisma } = await import("@/lib/db/tenant-client");
const { messages } = await import("@/lib/i18n/es-MX");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

const TABLE = "public.user_display_preferences";
const VALUES = ["theme_mode", "contrast_mode", "motion_mode", "transparency_mode", "font_size", "density"];
const DENIED = "42501";
const chosen = { theme: "dark", contrast: "more", motion: "reduce", transparency: "reduce", fontSize: "extra_large", density: "compact" } as const;

let a: TestTenant;
let b: TestTenant;
let colleague: TestUser;

type Claims = { sub: string; tenant_id?: string; role: "authenticated" };
const claimsOf = (t: TestTenant, user: TestUser): Claims => ({ sub: user.authId, tenant_id: t.id, role: "authenticated" });

function signIn(t: TestTenant | null, user: TestUser, aal: "aal1" | "aal2" = "aal1") {
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: t?.id ?? null, appRole: null, aal });
}

/** Runs one statement as prisma_app under these claims (none: no session) and commits it; rowCount is null when it is refused. */
async function asApp(claims: Claims | null, sql: string, params: unknown[] = [], connection = app): Promise<{ rows: unknown[]; rowCount: number | null; code?: string }> {
  await connection.query("BEGIN");
  try {
    if (claims) await connection.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    const result = await connection.query(sql, params);
    await connection.query("COMMIT");
    return { rows: result.rows, rowCount: result.rowCount };
  } catch (error) {
    await connection.query("ROLLBACK");
    return { rows: [], rowCount: null, code: (error as { code?: string }).code };
  }
}

const INSERT = `INSERT INTO ${TABLE} (tenant_id, user_id, theme_mode) VALUES ($1, $2, 'light')`;

/** The stored rows of both tenants, read with the tests' own connection. */
async function stored(): Promise<Record<string, string>> {
  const { rows } = await db.query<{ user_id: string; row: string }>(
    `SELECT user_id, concat_ws(' ', theme_mode, contrast_mode, motion_mode, transparency_mode, font_size, density) AS row FROM ${TABLE} WHERE tenant_id = ANY($1)`,
    [[a.id, b.id]],
  );
  return Object.fromEntries(rows.map((r) => [r.user_id, r.row]));
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  colleague = await world.addMember(a.id, "employee");
});

beforeEach(async () => {
  vi.clearAllMocks();
  await db.query(`DELETE FROM ${TABLE} WHERE tenant_id = ANY($1)`, [[a.id, b.id]]);
  await db.query(
    `INSERT INTO ${TABLE} (tenant_id, user_id, theme_mode, contrast_mode, motion_mode, transparency_mode, font_size, density) VALUES
       ($1, $2, 'dark', 'more', 'reduce', 'reduce', 'extra_large', 'compact'), ($1, $3, 'light', 'auto', 'system', 'system', 'large', 'comfortable'),
       ($4, $5, 'light', 'more', 'system', 'reduce', 'normal', 'compact')`,
    [a.id, a.employee.userId, colleague.userId, b.id, b.employee.userId],
  );
});

const ORIGINAL = () => ({
  [a.employee.userId]: "dark more reduce reduce extra_large compact",
  [colleague.userId]: "light auto system system large comfortable",
  [b.employee.userId]: "light more system reduce normal compact",
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await app.end();
    await db.end();
  }
});

describe("the table (D77)", () => {
  it("has RLS enabled and forced, postgres as owner, and three own-row policies of prisma_app: none for DELETE", async () => {
    const { rows } = await db.query(
      `SELECT c.relrowsecurity, c.relforcerowsecurity, r.rolname AS owner FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.oid = '${TABLE}'::regclass`,
    );
    expect(rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true, owner: "postgres" }]);
    const { rows: policies } = await db.query(
      `SELECT cmd, permissive, roles::text[] AS roles FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_display_preferences' ORDER BY cmd`,
    );
    expect(policies).toEqual(["INSERT", "SELECT", "UPDATE"].map((cmd) => ({ cmd, permissive: "PERMISSIVE", roles: ["prisma_app"] })));
  });

  it("grants by column and to prisma_app alone: reads the choice, inserts the person's row, updates only the six values", async () => {
    const { rows } = await db.query<{ grantee: string; privilege_type: string; columns: string[] }>(
      `SELECT grantee::text, privilege_type::text, array_agg(column_name::text ORDER BY ordinal_position) AS columns
       FROM information_schema.column_privileges JOIN information_schema.columns USING (table_schema, table_name, column_name)
       WHERE table_schema = 'public' AND table_name = 'user_display_preferences' AND grantee <> 'postgres'
       GROUP BY grantee, privilege_type ORDER BY grantee, privilege_type`,
    );
    const own = ["tenant_id", "user_id", ...VALUES];
    expect(rows.filter((r) => r.grantee !== "prisma_test")).toEqual([
      { grantee: "prisma_app", privilege_type: "INSERT", columns: own },
      { grantee: "prisma_app", privilege_type: "SELECT", columns: own },
      { grantee: "prisma_app", privilege_type: "UPDATE", columns: VALUES },
    ]);
    for (const role of ["anon", "authenticated", "service_role", "worker_app", "prisma_app"]) {
      const { rows: held } = await db.query(
        `SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p WHERE has_table_privilege($1, '${TABLE}', p)`,
        [role],
      );
      expect(held, `${role} on the whole table`).toEqual([]);
    }
  });

  it("deletes nothing on its own: its foreign key has no CASCADE", async () => {
    const { rows } = await db.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = '${TABLE}'::regclass AND contype = 'f'`,
    );
    expect(rows).toEqual([{ def: "FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)" }]);
    await expect(db.query("DELETE FROM public.users WHERE id = $1", [a.employee.userId])).rejects.toMatchObject({ code: "23503" });
  });

  it("accepts exactly the values of the app's lists", async () => {
    const { rows } = await db.query<{ name: string; def: string }>(
      `SELECT conname::text AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = '${TABLE}'::regclass AND contype = 'c' ORDER BY conname`,
    );
    const lists = Object.fromEntries(rows.map((r) => [/^user_display_preferences_(.+)_check$/.exec(r.name)![1], [...r.def.matchAll(/'([^']+)'::text/g)].map((m) => m[1]).sort()]));
    expect(lists).toEqual({
      theme_mode: [...THEME_MODES].sort(),
      contrast_mode: [...CONTRAST_MODES].sort(),
      motion_mode: [...REDUCE_MODES].sort(),
      transparency_mode: [...REDUCE_MODES].sort(),
      font_size: [...FONT_SIZES].sort(),
      density: [...DENSITIES].sort(),
    });
    const { rows: columns } = await db.query(
      `SELECT DISTINCT is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_display_preferences' AND column_name = ANY($1)`,
      [VALUES],
    );
    expect(columns).toEqual([{ is_nullable: "NO" }]);
    // A row with nothing chosen is the app's default.
    await db.query(`DELETE FROM ${TABLE} WHERE user_id = $1`, [colleague.userId]);
    await db.query(`INSERT INTO ${TABLE} (tenant_id, user_id) VALUES ($1, $2)`, [a.id, colleague.userId]);
    expect((await stored())[colleague.userId]).toBe(Object.values(DEFAULT_DISPLAY_PREFERENCES).join(" "));
  });
});

describe("the app of before the font size and the density, on this schema (PR 7h-2, while the new one deploys)", () => {
  // Its two statements, as they were at 6b3cb90: they name four columns.
  const UPSERT = `
    INSERT INTO ${TABLE} (tenant_id, user_id, theme_mode, contrast_mode, motion_mode, transparency_mode)
    VALUES (public.requesting_tenant_id(), public.current_app_user_id(), $1, $2, $3, $4)
    ON CONFLICT (tenant_id, user_id) DO UPDATE
    SET theme_mode = EXCLUDED.theme_mode, contrast_mode = EXCLUDED.contrast_mode,
        motion_mode = EXCLUDED.motion_mode, transparency_mode = EXCLUDED.transparency_mode`;

  it("reads and saves: a new row takes the two defaults, and a stored one keeps its font size and density", async () => {
    const save = ["dark", "auto", "reduce", "system"];
    expect((await asApp(claimsOf(a, a.admin), UPSERT, save)).rowCount).toBe(1);
    expect((await asApp(claimsOf(a, a.employee), UPSERT, save)).rowCount).toBe(1);
    expect(await stored()).toEqual({
      ...ORIGINAL(),
      [a.admin.userId]: "dark auto reduce system normal comfortable",
      [a.employee.userId]: "dark auto reduce system extra_large compact",
    });
    const read = await asApp(claimsOf(a, a.employee), `SELECT theme_mode, contrast_mode, motion_mode, transparency_mode FROM ${TABLE}`);
    expect(read.rows).toEqual([{ theme_mode: "dark", contrast_mode: "auto", motion_mode: "reduce", transparency_mode: "system" }]);
  });
});

describe("rows, as prisma_app with the session's claims", () => {
  it("a person reads only their own row: not a colleague's, not another company's", async () => {
    const mine = await asApp(claimsOf(a, a.employee), `SELECT user_id FROM ${TABLE}`);
    expect(mine.rows).toEqual([{ user_id: a.employee.userId }]);
    // The administrator has no row here, and reads no one's.
    expect(await asApp(claimsOf(a, a.admin), `SELECT user_id FROM ${TABLE}`)).toEqual({ rows: [], rowCount: 0 });
  });

  it("a person writes only their own row", async () => {
    const me = claimsOf(a, a.admin);
    expect((await asApp(me, INSERT, [a.id, a.employee.userId])).code).toBe(DENIED);
    expect((await asApp(me, INSERT, [b.id, b.admin.userId])).code).toBe(DENIED);
    expect((await asApp(claimsOf(a, colleague), `UPDATE ${TABLE} SET theme_mode = 'dark'`)).rowCount).toBe(1);
    expect(await stored()).toEqual({ ...ORIGINAL(), [colleague.userId]: "dark auto system system large comfortable" });
    expect((await asApp(me, INSERT, [a.id, a.admin.userId])).rowCount).toBe(1);
    expect((await asApp(claimsOf(a, colleague), `UPDATE ${TABLE} SET font_size = 'normal', density = 'compact'`)).rowCount).toBe(1);
    expect((await asApp(claimsOf(a, colleague), `UPDATE ${TABLE} SET density = 'comfortable' WHERE user_id = $1`, [a.employee.userId])).rowCount).toBe(0);
    expect(await stored()).toEqual({
      ...ORIGINAL(),
      [colleague.userId]: "dark auto system system normal compact",
      [a.admin.userId]: "light auto system system normal comfortable",
    });
  });

  it.each([
    ["font_size", "'small'", "23514"],
    ["font_size", "NULL", "23502"],
    ["density", "'tight'", "23514"],
    ["density", "NULL", "23502"],
  ])("%s refuses %s", async (column, value, code) => {
    expect((await asApp(claimsOf(a, a.employee), `UPDATE ${TABLE} SET ${column} = ${value}`)).code).toBe(code);
    expect(await stored()).toEqual(ORIGINAL());
  });

  it("claims that mix a person with another company reach nothing", async () => {
    const mixed: Claims = { ...claimsOf(a, a.employee), tenant_id: b.id };
    expect(await asApp(mixed, `SELECT user_id FROM ${TABLE}`)).toEqual({ rows: [], rowCount: 0 });
    expect((await asApp(mixed, `UPDATE ${TABLE} SET theme_mode = 'system'`)).rowCount).toBe(0);
    expect((await asApp(mixed, INSERT, [b.id, a.employee.userId])).code).toBe(DENIED);
    expect(await stored()).toEqual(ORIGINAL());
  });

  it("without a session, and with a token that has no tenant (before the MFA step), there is no row to read or write", async () => {
    // A connection of its own: one that already carried claims is left with empty ones, the next test.
    const fresh = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await fresh.connect();
    try {
      const { tenant_id: _none, ...withoutTenant } = claimsOf(a, a.employee);
      for (const claims of [null, withoutTenant, { ...withoutTenant, tenant_id: "" }]) {
        expect(await asApp(claims, `SELECT user_id FROM ${TABLE}`, [], fresh)).toEqual({ rows: [], rowCount: 0 });
        expect((await asApp(claims, `UPDATE ${TABLE} SET theme_mode = 'system'`, [], fresh)).rowCount).toBe(0);
        expect((await asApp(claims, INSERT, [a.id, a.admin.userId], fresh)).code).toBe(DENIED);
      }
    } finally {
      await fresh.end();
    }
    expect(await stored()).toEqual(ORIGINAL());
  });

  it("a pooled connection keeps nothing of the person before: without new claims every command fails", async () => {
    await asApp(claimsOf(a, a.employee), `SELECT user_id FROM ${TABLE}`);
    for (const sql of [`SELECT user_id FROM ${TABLE}`, `UPDATE ${TABLE} SET theme_mode = 'system'`]) {
      expect(await asApp(null, sql), sql).toEqual({ rows: [], rowCount: null, code: "22P02" });
    }
    expect(await stored()).toEqual(ORIGINAL());
  });

  it("DELETE is refused, and so is changing whose row it is or its dates", async () => {
    const me = claimsOf(a, a.employee);
    expect((await asApp(me, `DELETE FROM ${TABLE}`)).code).toBe(DENIED);
    expect((await asApp(me, `UPDATE ${TABLE} SET user_id = $1`, [colleague.userId])).code).toBe(DENIED);
    expect((await asApp(me, `UPDATE ${TABLE} SET tenant_id = $1`, [b.id])).code).toBe(DENIED);
    expect((await asApp(me, `UPDATE ${TABLE} SET updated_at = now()`)).code).toBe(DENIED);
    expect((await asApp(me, `SELECT created_at FROM ${TABLE}`)).code).toBe(DENIED);
    expect(await stored()).toEqual(ORIGINAL());
  });

  it.each(["anon", "authenticated", "service_role"] as const)("the Data API serves %s nothing: every command is refused with 42501", async (role) => {
    const client = { anon: world.anon, authenticated: a.employee.client, service_role: world.svc }[role];
    const row = { tenant_id: a.id, user_id: a.employee.userId, theme_mode: "light", font_size: "large", density: "compact" };
    const answers = [
      await client.from("user_display_preferences").select("theme_mode"),
      await client.from("user_display_preferences").select("font_size, density"),
      await client.from("user_display_preferences").insert(row),
      await client.from("user_display_preferences").upsert(row),
      await client.from("user_display_preferences").update({ theme_mode: "light" }).eq("tenant_id", a.id),
      await client.from("user_display_preferences").update({ font_size: "large", density: "compact" }).eq("tenant_id", a.id),
      await client.from("user_display_preferences").delete().eq("tenant_id", a.id),
    ];
    expect(answers.map((answer) => answer.error?.code)).toEqual(answers.map(() => DENIED));
    expect(await stored()).toEqual(ORIGINAL());
  });
});

describe("the read that comes with the session's person (current-user.ts)", () => {
  it("gives each person their own choices, and the defaults to whoever has no row", async () => {
    signIn(a, a.employee);
    await expect(getDisplayPreferences()).resolves.toEqual(chosen);
    await expect(getCurrentUser()).resolves.toMatchObject({ id: a.employee.userId, tenant_id: a.id });
    signIn(b, b.employee);
    await expect(getDisplayPreferences()).resolves.toEqual({
      theme: "light",
      contrast: "more",
      motion: "system",
      transparency: "reduce",
      fontSize: "normal",
      density: "compact",
    });
    signIn(a, a.admin);
    await expect(getDisplayPreferences()).resolves.toEqual(DEFAULT_DISPLAY_PREFERENCES);
    await expect(getCurrentUser()).resolves.toMatchObject({ id: a.admin.userId, tenant_id: a.id });
  });

  it("gives the defaults, and no person, with a token that has no tenant", async () => {
    signIn(null, a.employee);
    await expect(getDisplayPreferences()).resolves.toEqual(DEFAULT_DISPLAY_PREFERENCES);
    await expect(getCurrentUser()).resolves.toBeNull();
  });

  it("finds no person when the claims name another company", async () => {
    signIn(b, a.employee);
    await expect(getCurrentUser()).resolves.toBeNull();
    await expect(getDisplayPreferences()).resolves.toEqual(DEFAULT_DISPLAY_PREFERENCES);
  });

  it("is null, not the defaults, when the database refuses the read", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.query(`REVOKE SELECT (motion_mode) ON ${TABLE} FROM prisma_app`);
    try {
      signIn(a, a.employee);
      await expect(getDisplayPreferences()).resolves.toBeNull();
      expect(JSON.parse(String(err.mock.calls[0][0]))).toMatchObject({ event: "auth.current_user", requestId: "req-display-prefs" });
    } finally {
      await db.query(`GRANT SELECT (motion_mode) ON ${TABLE} TO prisma_app`);
      err.mockRestore();
    }
  });
});

describe("saveMyDisplayPreferences", () => {
  it("creates the person's row, changes it, and «Restablecer» leaves it there with the defaults", async () => {
    signIn(a, a.admin);
    await expect(saveMyDisplayPreferences(chosen)).resolves.toEqual({});
    expect(await stored()).toEqual({ ...ORIGINAL(), [a.admin.userId]: "dark more reduce reduce extra_large compact" });
    await expect(saveMyDisplayPreferences({ ...chosen, theme: "light", contrast: "auto", fontSize: "large" })).resolves.toEqual({});
    expect((await stored())[a.admin.userId]).toBe("light auto reduce reduce large compact");
    await expect(getDisplayPreferences()).resolves.toEqual({ ...chosen, theme: "light", contrast: "auto", fontSize: "large" });

    await expect(saveMyDisplayPreferences(DEFAULT_DISPLAY_PREFERENCES)).resolves.toEqual({});
    expect(await stored()).toEqual({ ...ORIGINAL(), [a.admin.userId]: "system auto system system normal comfortable" });
    const { rows } = await db.query<{ touched: boolean }>(`SELECT updated_at > created_at AS touched FROM ${TABLE} WHERE user_id = $1`, [a.admin.userId]);
    expect(rows).toEqual([{ touched: true }]);
  });

  it("needs no AAL2 and no permission, like «Mis avisos»: an employee at AAL1 saves their own", async () => {
    signIn(a, colleague, "aal1");
    await expect(saveMyDisplayPreferences(chosen)).resolves.toEqual({});
    expect(await stored()).toEqual({ ...ORIGINAL(), [colleague.userId]: "dark more reduce reduce extra_large compact" });
  });

  it("refuses a session without a tenant, and one whose person is another company's, writing nothing", async () => {
    signIn(null, a.employee);
    await expect(saveMyDisplayPreferences(DEFAULT_DISPLAY_PREFERENCES)).resolves.toEqual({ error: messages.workflowErrors.noSession });
    signIn(b, a.employee);
    await expect(saveMyDisplayPreferences(DEFAULT_DISPLAY_PREFERENCES)).resolves.toEqual({ error: messages.workflowErrors.noSession });
    mockGetClaims.mockResolvedValue(null);
    await expect(saveMyDisplayPreferences(DEFAULT_DISPLAY_PREFERENCES)).resolves.toEqual({ error: messages.workflowErrors.noSession });
    expect(await stored()).toEqual(ORIGINAL());
  });
});
