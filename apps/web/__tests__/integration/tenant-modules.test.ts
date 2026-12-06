import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import { setModules, TENANT_MODULES, type TenantModule } from "./helpers/modules";
import { MODULES as SCRIPT_MODULES } from "../../../../scripts/platform-license.mjs";

/**
 * D64, Phase 11 PR 3a: the platform's license and the tenant's switch, held
 * by the database. Every way around the guards is tried against the local
 * database with the role that would take it: prisma_app (the server, with a
 * user's claims), authenticated and service_role (the Data API) and postgres
 * (the platform, migrations and the seed).
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({
  getClaims: (...args: unknown[]) => mockGetClaims(...args),
}));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});
// The cache between requests goes in PR 3c (D64, option A); here every read is fresh.
vi.mock("next/cache", () => ({ unstable_cache: (fn: () => unknown) => fn, revalidateTag: vi.fn() }));

const { can, PERMISSION_MODULE_MAP } = await import("@/lib/authz/can");
const { MODULE_FLAG_KEYS } = await import("@/lib/tenant/module-flags");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;

const claimsOf = (user: TestUser): string => Buffer.from(user.token.split(".")[1], "base64url").toString();

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

/** Runs `fn` as prisma_app with the user's claims, in a transaction that is rolled back. */
async function asApp<T>(user: TestUser, fn: () => Promise<T>): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user)]);
    return await fn();
  } finally {
    await app.query("ROLLBACK");
  }
}

/** Runs `fn` as postgres in a transaction that is rolled back. */
async function asPlatform<T>(fn: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    return await fn();
  } finally {
    await db.query("ROLLBACK");
  }
}

/** The error of one statement, inside a savepoint so the transaction goes on. */
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<{ code?: string; message: string; detail?: string } | null> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; message: string; detail?: string };
    return { code: e.code, message: e.message, detail: e.detail };
  }
}

async function row(client: pg.Client, tenantId: string, module: TenantModule) {
  const { rows } = await client.query<{ licensed: boolean; enabled: boolean; updated_by: string | null }>(
    "SELECT licensed, enabled, updated_by FROM public.tenant_modules WHERE tenant_id = $1 AND module = $2::public.tenant_module",
    [tenantId, module],
  );
  return rows[0] ?? null;
}

async function flag(client: pg.Client, tenantId: string, module: TenantModule): Promise<boolean> {
  const { rows } = await client.query<Record<string, boolean>>("SELECT * FROM public.tenant_module_flags($1)", [tenantId]);
  return rows[0][`is_${module}_active`];
}

describe("tenant_modules: only the platform licenses (D64)", () => {
  it("prisma_app, even with admin.manage_modules edit, cannot touch licensed or license_note, nor insert a license", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, "UPDATE public.tenant_modules SET licensed = false WHERE tenant_id = $1 AND module = 'pmgm'", [a.id])).toMatchObject({ code: "42501" });
      expect(await failure(app, "UPDATE public.tenant_modules SET license_note = 'x' WHERE tenant_id = $1", [a.id])).toMatchObject({ code: "42501" });
      expect(await failure(app, "INSERT INTO public.tenant_modules (tenant_id, module) VALUES ($1, 'rcm')", [a.id])).toMatchObject({ code: "42501" });
      expect(await failure(app, "DELETE FROM public.tenant_modules WHERE tenant_id = $1 AND module = 'pmgm'", [a.id])).toMatchObject({ code: "42501" });
    });
    expect(await row(db, a.id, "pmgm")).toMatchObject({ licensed: true, enabled: true });
  });

  it("authenticated, through the Data API, can neither license, switch, insert nor delete", async () => {
    const client = a.admin.client;
    const licensed = await client.from("tenant_modules").update({ licensed: false }).eq("module", "pmgm");
    expect(licensed.error?.code).toBe("42501");
    const enabled = await client.from("tenant_modules").update({ enabled: false }).eq("module", "pmgm");
    expect(enabled.error?.code).toBe("42501");
    const inserted = await client.from("tenant_modules").insert({ tenant_id: a.id, module: "rcm" });
    expect(inserted.error?.code).toBe("42501");
    const deleted = await client.from("tenant_modules").delete().eq("module", "pmgm");
    expect(deleted.error?.code).toBe("42501");
    expect(await row(db, a.id, "pmgm")).toMatchObject({ licensed: true, enabled: true });
    expect(await row(db, a.id, "rcm")).toBeNull();
  });

  it("service_role, through the Data API, reads but neither licenses, switches, inserts nor deletes", async () => {
    const read = await world.svc.from("tenant_modules").select("module").eq("tenant_id", a.id);
    expect(read.error).toBeNull();
    const licensed = await world.svc.from("tenant_modules").update({ licensed: false }).eq("tenant_id", a.id).eq("module", "pmgm");
    expect(licensed.error?.code).toBe("42501");
    const enabled = await world.svc.from("tenant_modules").update({ enabled: false }).eq("tenant_id", a.id).eq("module", "pmgm");
    expect(enabled.error?.code).toBe("42501");
    const inserted = await world.svc.from("tenant_modules").insert({ tenant_id: a.id, module: "rcm" });
    expect(inserted.error?.code).toBe("42501");
    const deleted = await world.svc.from("tenant_modules").delete().eq("tenant_id", a.id);
    expect(deleted.error?.code).toBe("42501");
    expect(await row(db, a.id, "pmgm")).toMatchObject({ licensed: true, enabled: true });
  });

  it("a first license starts on, and a row's tenant, module and creation are frozen", async () => {
    await asPlatform(async () => {
      expect(await failure(db, "INSERT INTO public.tenant_modules (tenant_id, module, enabled) VALUES ($1, 'rcm', false)", [a.id])).toMatchObject({
        code: "22023",
        message: "module.first_license_starts_on",
      });
      expect(await failure(db, "UPDATE public.tenant_modules SET module = 'rcm' WHERE tenant_id = $1 AND module = 'pmgm'", [a.id])).toMatchObject({
        code: "42501",
        message: "module.identity_frozen",
      });
      expect(await failure(db, "UPDATE public.tenant_modules SET tenant_id = $2 WHERE tenant_id = $1 AND module = 'pmgm'", [a.id, b.id])).toMatchObject({
        message: expect.stringMatching(/module\.identity_frozen|duplicate key/),
      });
    });
  });
});

describe("tenant_modules: the tenant's switch (D64)", () => {
  it("an administrator with admin.manage_modules edit switches a licensed module off and on through prisma_app, and the flag follows in the same transaction", async () => {
    await asApp(a.admin, async () => {
      const off = await app.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'pmgm'", [a.id]);
      expect(off.rowCount).toBe(1);
      expect(await row(app, a.id, "pmgm")).toEqual({ licensed: true, enabled: false, updated_by: a.admin.userId });
      expect(await flag(app, a.id, "pmgm")).toBe(false);
      const on = await app.query("UPDATE public.tenant_modules SET enabled = true WHERE tenant_id = $1 AND module = 'pmgm'", [a.id]);
      expect(on.rowCount).toBe(1);
      expect(await flag(app, a.id, "pmgm")).toBe(true);
    });
    expect(await flag(db, a.id, "pmgm")).toBe(true);
  });

  it("someone without the key reads nothing and switches nothing", async () => {
    await asApp(a.employee, async () => {
      expect((await app.query("SELECT module FROM public.tenant_modules")).rows).toEqual([]);
      const off = await app.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'pmgm'", [a.id]);
      expect(off.rowCount).toBe(0);
    });
    const read = await a.employee.client.from("tenant_modules").select("module");
    expect(read.error).toBeNull();
    expect(read.data).toEqual([]);
    expect(await flag(db, a.id, "pmgm")).toBe(true);
  });

  it("an administrator reads and switches only its own tenant's modules", async () => {
    await asApp(a.admin, async () => {
      const { rows } = await app.query<{ tenant_id: string }>("SELECT DISTINCT tenant_id::text FROM public.tenant_modules");
      expect(rows).toEqual([{ tenant_id: a.id }]);
      const off = await app.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'pmgm'", [b.id]);
      expect(off.rowCount).toBe(0);
    });
    const read = await a.admin.client.from("tenant_modules").select("tenant_id, module");
    expect(read.error).toBeNull();
    expect(new Set((read.data ?? []).map((r) => r.tenant_id))).toEqual(new Set([a.id]));
    expect((read.data ?? []).map((r) => r.module).sort()).toEqual(["ec", "pmgm", "tih"]);
    expect(await flag(db, b.id, "pmgm")).toBe(true);
  });

  it("an administrator cannot license, insert or switch another tenant's modules through the Data API, and B's flags do not move", async () => {
    const before = (await db.query("SELECT * FROM public.tenant_module_flags($1)", [b.id])).rows;
    const licensed = await a.admin.client.from("tenant_modules").update({ licensed: false }).eq("tenant_id", b.id);
    expect(licensed.error?.code).toBe("42501");
    const inserted = await a.admin.client.from("tenant_modules").insert({ tenant_id: b.id, module: "rcm" });
    expect(inserted.error?.code).toBe("42501");
    const read = await a.admin.client.from("tenant_modules").select("module").eq("tenant_id", b.id);
    expect(read.error).toBeNull();
    expect(read.data).toEqual([]);
    // A switch in A, committed, changes nothing in B.
    await app.query("BEGIN");
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(a.admin)]);
    await app.query("UPDATE public.tenant_modules SET enabled = false WHERE module = 'tih'");
    await app.query("COMMIT");
    try {
      expect(await flag(db, a.id, "tih")).toBe(false);
      expect((await db.query("SELECT * FROM public.tenant_module_flags($1)", [b.id])).rows).toEqual(before);
    } finally {
      await db.query("UPDATE public.tenant_modules SET enabled = true WHERE tenant_id = $1 AND module = 'tih'", [a.id]);
    }
  });

  it("EC never goes off, by switch or by license, whoever asks", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, "UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'ec'", [a.id])).toMatchObject({ code: "23514" });
      expect(await failure(app, "UPDATE public.tenant_modules SET licensed = false WHERE tenant_id = $1 AND module = 'ec'", [a.id])).toMatchObject({ code: "42501" });
    });
    const viaApi = await a.admin.client.from("tenant_modules").update({ licensed: false }).eq("module", "ec");
    expect(viaApi.error?.code).toBe("42501");
    const viaService = await world.svc.from("tenant_modules").update({ licensed: false }).eq("tenant_id", a.id).eq("module", "ec");
    expect(viaService.error?.code).toBe("42501");
    await asPlatform(async () => {
      expect(await failure(db, "UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'ec'", [a.id])).toMatchObject({ code: "23514" });
      expect(await failure(db, "UPDATE public.tenant_modules SET licensed = false WHERE tenant_id = $1 AND module = 'ec'", [a.id])).toMatchObject({
        code: "23514",
        message: expect.stringContaining("tenant_modules_ec_enabled"),
      });
    });
    expect(await flag(db, a.id, "ec")).toBe(true);
  });

  it("a module without its license cannot be switched on, by the tenant or the platform", async () => {
    await setModules(db, a.id, { lms: true });
    await db.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'lms'", [a.id]);
    await setModules(db, a.id, { lms: false });
    try {
      await asApp(a.admin, async () => {
        expect(await failure(app, "UPDATE public.tenant_modules SET enabled = true WHERE tenant_id = $1 AND module = 'lms'", [a.id])).toMatchObject({
          code: "P0001",
          message: "module.not_licensed",
        });
      });
      await asPlatform(async () => {
        expect(await failure(db, "UPDATE public.tenant_modules SET enabled = true WHERE tenant_id = $1 AND module = 'lms'", [a.id])).toMatchObject({
          message: "module.not_licensed",
        });
      });
      expect(await flag(db, a.id, "lms")).toBe(false);
    } finally {
      await setModules(db, a.id, { lms: true });
    }
  });

  it("a license taken away and given back keeps the tenant's last choice", async () => {
    await setModules(db, b.id, { rcm: true });
    await app.query("BEGIN");
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(b.admin)]);
    await app.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'rcm'", [b.id]);
    await app.query("COMMIT");
    await db.query("UPDATE public.tenant_modules SET licensed = false WHERE tenant_id = $1 AND module = 'rcm'", [b.id]);
    await db.query("UPDATE public.tenant_modules SET licensed = true WHERE tenant_id = $1 AND module = 'rcm'", [b.id]);
    expect(await row(db, b.id, "rcm")).toEqual({ licensed: true, enabled: false, updated_by: null });
    expect(await flag(db, b.id, "rcm")).toBe(false);
  });
});

describe("tenants.is_*_active: written only by the derivation (D64)", () => {
  it("refuses a direct write from the platform, a migration or the seed (postgres)", async () => {
    await asPlatform(async () => {
      expect(await failure(db, "UPDATE public.tenants SET is_lms_active = NOT is_lms_active WHERE id = $1", [a.id])).toMatchObject({
        code: "42501",
        message: "module.flags_derived",
      });
      expect(await failure(db, "UPDATE public.tenants SET is_rcm_active = true WHERE id = $1", [a.id])).toMatchObject({ message: "module.flags_derived" });
      expect(
        await failure(db, "INSERT INTO public.tenants (name, slug, is_lms_active) VALUES ('D64', 'it-d64-flags', true)"),
      ).toMatchObject({ message: "module.flags_derived" });
    });
  });

  it("refuses it from prisma_app and from the Data API, authenticated or service_role", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, "UPDATE public.tenants SET is_lms_active = false WHERE id = $1", [a.id])).toMatchObject({ code: "42501" });
    });
    const asAdmin = await a.admin.client.from("tenants").update({ is_lms_active: false }).eq("id", a.id);
    expect(asAdmin.error?.code).toBe("42501");
    const asService = await world.svc.from("tenants").update({ is_tih_active: false }).eq("id", a.id);
    expect(asService.error?.code).toBe("42501");
    const inserted = await world.svc.from("tenants").insert({ name: "D64", slug: "it-d64-svc", is_lms_active: true });
    expect(inserted.error?.code).toBe("42501");
    expect(await flag(db, a.id, "tih")).toBe(true);
  });
});

describe("module dependencies (D64), with a test list in a rolled-back transaction", () => {
  it("refuses to switch on a module whose requirement is off, and to switch off a requirement in use, naming them", async () => {
    await asPlatform(async () => {
      await db.query("INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('sdm', 'pmgm')");
      // sdm on, pmgm on: both effective.
      await db.query("INSERT INTO public.tenant_modules (tenant_id, module) VALUES ($1, 'sdm')", [a.id]);
      expect(await flag(db, a.id, "sdm")).toBe(true);

      for (const sql of [
        "UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'pmgm'",
        "UPDATE public.tenant_modules SET licensed = false WHERE tenant_id = $1 AND module = 'pmgm'",
      ]) {
        expect(await failure(db, sql, [a.id])).toMatchObject({ code: "P0001", message: "module.required_by_active", detail: "sdm" });
      }

      await db.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'sdm'", [a.id]);
      await db.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'pmgm'", [a.id]);
      expect(await failure(db, "UPDATE public.tenant_modules SET enabled = true WHERE tenant_id = $1 AND module = 'sdm'", [a.id])).toMatchObject({
        code: "P0001",
        message: "module.requires_inactive",
        detail: "pmgm",
      });
      expect(await flag(db, a.id, "sdm")).toBe(false);
    });
  });

  it("derives the flags of every tenant again when the list changes", async () => {
    await asPlatform(async () => {
      // In b, sdm is licensed and on while pmgm is off: effective until sdm requires pmgm.
      await db.query("INSERT INTO public.tenant_modules (tenant_id, module) VALUES ($1, 'sdm')", [b.id]);
      await db.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'pmgm'", [b.id]);
      expect(await flag(db, b.id, "sdm")).toBe(true);
      await db.query("INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('sdm', 'pmgm')");
      expect(await flag(db, b.id, "sdm")).toBe(false);
      expect(await flag(db, a.id, "pmgm")).toBe(true);
      await db.query("DELETE FROM public.tenant_module_dependencies WHERE module = 'sdm'");
      expect(await flag(db, b.id, "sdm")).toBe(true);
    });
  });

  it("follows a chain of requirements to its end, and refuses only the module a switched-on one requires directly", async () => {
    await asPlatform(async () => {
      // onb requires comp, comp requires pmgm.
      await db.query("INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('comp', 'pmgm'), ('onb', 'comp')");
      await db.query("INSERT INTO public.tenant_modules (tenant_id, module) VALUES ($1, 'comp')", [a.id]);
      await db.query("INSERT INTO public.tenant_modules (tenant_id, module) VALUES ($1, 'onb')", [a.id]);
      expect([await flag(db, a.id, "comp"), await flag(db, a.id, "onb")]).toEqual([true, true]);

      expect(await failure(db, "UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'pmgm'", [a.id])).toMatchObject({
        message: "module.required_by_active",
        detail: "comp",
      });
      expect(await failure(db, "UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'comp'", [a.id])).toMatchObject({
        message: "module.required_by_active",
        detail: "onb",
      });

      // pmgm's license taken away in b, where nothing required it yet: the whole chain goes with it once it does.
      await db.query("INSERT INTO public.tenant_modules (tenant_id, module) VALUES ($1, 'comp'), ($1, 'onb')", [b.id]);
      await db.query("DELETE FROM public.tenant_module_dependencies");
      await db.query("UPDATE public.tenant_modules SET licensed = false WHERE tenant_id = $1 AND module = 'pmgm'", [b.id]);
      expect([await flag(db, b.id, "comp"), await flag(db, b.id, "onb")]).toEqual([true, true]);
      await db.query("INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('comp', 'pmgm'), ('onb', 'comp')");
      expect([await flag(db, b.id, "pmgm"), await flag(db, b.id, "comp"), await flag(db, b.id, "onb")]).toEqual([false, false, false]);
      const { rows } = await db.query("SELECT module::text FROM public.tenant_modules WHERE tenant_id = $1 AND licensed AND enabled AND module IN ('comp', 'onb') ORDER BY 1", [b.id]);
      expect(rows).toEqual([{ module: "comp" }, { module: "onb" }]);
    });
  });

  it("refuses a cycle of requirements, and a module that requires itself", async () => {
    await asPlatform(async () => {
      expect(
        await failure(db, "INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('sdm', 'pmgm'), ('pmgm', 'sdm')"),
      ).toMatchObject({ code: "23514", message: "module.dependency_cycle", detail: "pmgm, sdm" });
      expect(
        await failure(db, "INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('sdm', 'pmgm'), ('pmgm', 'comp'), ('comp', 'sdm')"),
      ).toMatchObject({ message: "module.dependency_cycle" });
      expect(await failure(db, "INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('sdm', 'sdm')")).toMatchObject({ code: "23514" });
      expect((await db.query("SELECT count(*)::int AS n FROM public.tenant_module_dependencies")).rows).toEqual([{ n: 0 }]);
    });
  });

  it("is read by the app roles and written by none", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, "INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('sdm', 'pmgm')")).toMatchObject({ code: "42501" });
      expect((await app.query("SELECT * FROM public.tenant_module_dependencies")).rows).toEqual([]);
    });
    const inserted = await world.svc.from("tenant_module_dependencies").insert({ module: "sdm", requires: "pmgm" });
    expect(inserted.error?.code).toBe("42501");
  });
});

describe("one effective value: can(), rbp_module_active() and tenant_module_flags() agree (D64)", () => {
  // A key the tenant's admin holds (helpers/world.ts) in each of three modules.
  const KEYS: [TenantModule, string, "view" | "edit"][] = [
    ["ec", "ec.manage_employees", "view"],
    ["pmgm", "pmgm.manage_goal_plans", "edit"],
    ["tih", "tih.employee_skills", "view"],
  ];

  async function views(module: TenantModule, key: string, action: "view" | "edit") {
    mockGetClaims.mockResolvedValue({ userId: a.admin.authId, email: "", tenantId: a.id, appRole: null, aal: "aal1" as const });
    const { rows: active } = await db.query<{ on: boolean }>("SELECT public.rbp_module_active($1, $2) AS on", [a.id, key]);
    const { rows: effective } = await db.query<{ on: boolean }>(
      "SELECT $2::public.tenant_module = ANY (public.tenant_modules_effective($1)) AS on",
      [a.id, module],
    );
    return {
      can: (await can(a.admin.userId, key, action)).allowed,
      rbpModuleActive: active[0].on,
      tenantModuleFlags: await flag(app, a.id, module),
      effective: effective[0].on,
    };
  }

  it("with the module on, with it switched off by the tenant, and with its license taken away", async () => {
    for (const [module, key, action] of KEYS) {
      expect(PERMISSION_MODULE_MAP[key.split(".")[0]]).toBe(`is_${module}_active`);
      const all = (on: boolean) => ({ can: on, rbpModuleActive: on, tenantModuleFlags: on, effective: on });
      expect(await views(module, key, action), `${module} on`).toEqual(all(true));
      if (module === "ec") continue;

      await db.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = $2::public.tenant_module", [a.id, module]);
      expect(await views(module, key, action), `${module} switched off`).toEqual(all(false));
      await db.query("UPDATE public.tenant_modules SET enabled = true WHERE tenant_id = $1 AND module = $2::public.tenant_module", [a.id, module]);

      await setModules(db, a.id, { [module]: false });
      expect(await views(module, key, action), `${module} unlicensed`).toEqual(all(false));
      await setModules(db, a.id, { [module]: true });
      expect(await views(module, key, action), `${module} back on`).toEqual(all(true));
    }
  });
});

describe("one effective value for every module (D64)", () => {
  it("tenant_module_flags(), rbp_module_active() and tenant_modules_effective() agree on all twelve modules, a requirement off included", async () => {
    await asPlatform(async () => {
      // sdm licensed and on, but it requires pmgm, which the tenant switched off: sdm is not effective.
      await db.query("INSERT INTO public.tenant_modules (tenant_id, module) VALUES ($1, 'sdm'), ($1, 'rcm')", [a.id]);
      await db.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'pmgm'", [a.id]);
      await db.query("INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('sdm', 'pmgm')");
      const { rows: stored } = await db.query("SELECT licensed, enabled FROM public.tenant_modules WHERE tenant_id = $1 AND module = 'sdm'", [a.id]);
      expect(stored).toEqual([{ licensed: true, enabled: true }]);

      const { rows: flags } = await db.query<Record<string, boolean>>("SELECT * FROM public.tenant_module_flags($1)", [a.id]);
      const { rows: eff } = await db.query<{ e: string[] }>("SELECT public.tenant_modules_effective($1)::text[] AS e", [a.id]);
      // lms: licensed by "a module without its license cannot be switched on", above.
      const expected: Record<string, boolean> = { ec: true, pmgm: false, sdm: false, rcm: true, lms: true, tih: true };
      for (const m of TENANT_MODULES) {
        const on = expected[m] ?? false;
        expect(flags[0][`is_${m}_active`], `${m} flag`).toBe(on);
        expect(eff[0].e.includes(m), `${m} effective`).toBe(on);
      }
      for (const [prefix, column] of Object.entries(PERMISSION_MODULE_MAP)) {
        const { rows } = await db.query<{ on: boolean }>("SELECT public.rbp_module_active($1, $2) AS on", [a.id, `${prefix}.key`]);
        expect(rows[0].on, prefix).toBe(flags[0][column]);
      }
    });
  });

  it("names the same twelve modules in the enum, the flags, the platform's script and the tests", async () => {
    const { rows } = await db.query<{ label: string }>(
      "SELECT enumlabel AS label FROM pg_enum WHERE enumtypid = 'public.tenant_module'::regtype ORDER BY enumsortorder",
    );
    const labels = rows.map((r) => r.label);
    expect(labels).toHaveLength(12);
    expect([...SCRIPT_MODULES]).toEqual(labels);
    expect([...TENANT_MODULES]).toEqual(labels);
    expect([...MODULE_FLAG_KEYS].sort()).toEqual(labels.map((m) => `is_${m}_active`).sort());
  });
});

describe("audit_logs.actor_kind (D64)", () => {
  it("holds the pair of actor_kind and user_id by its CHECK", async () => {
    await asPlatform(async () => {
      for (const [kind, user] of [
        ["user", null],
        ["platform", a.admin.userId],
        ["robot", null],
        ["robot", a.admin.userId],
      ] as const) {
        expect(
          await failure(db, "INSERT INTO public.audit_logs (tenant_id, user_id, actor_kind, action) VALUES ($1, $2, $3, 'D64_TEST')", [a.id, user, kind]),
          `${kind} with ${user ? "a user" : "no user"}`,
        ).toMatchObject({ code: "23514" });
      }
      expect(await failure(db, "INSERT INTO public.audit_logs (tenant_id, user_id, action) VALUES ($1, $2, 'D64_TEST')", [a.id, a.admin.userId])).toBeNull();
    });
  });

  it("lets only the platform write a platform row, through platform_write_audit_log", async () => {
    await asPlatform(async () => {
      const { rows } = await db.query<{ id: string }>(
        "SELECT public.platform_write_audit_log($1, 'LICENSE_CHANGED', 'tenant_module', 'rcm', '{}'::jsonb) AS id",
        [a.id],
      );
      const { rows: written } = await db.query("SELECT actor_kind, user_id, action FROM public.audit_logs WHERE id = $1", [rows[0].id]);
      expect(written).toEqual([{ actor_kind: "platform", user_id: null, action: "LICENSE_CHANGED" }]);
      expect(await failure(db, "SELECT public.platform_write_audit_log($1, 'not an action')", [a.id])).toMatchObject({
        code: "22023",
        message: "audit.platform_invalid_entry",
      });
    });

    await asApp(a.admin, async () => {
      expect(await failure(app, "SELECT public.platform_write_audit_log($1, 'LICENSE_CHANGED')", [a.id])).toMatchObject({ code: "42501" });
      expect(
        await failure(app, "INSERT INTO public.audit_logs (tenant_id, user_id, actor_kind, action) VALUES ($1, NULL, 'platform', 'D64_TEST')", [a.id]),
      ).toMatchObject({ code: "42501" });
    });
    for (const client of [a.admin.client, world.svc]) {
      const { error } = await client.rpc("platform_write_audit_log", { p_tenant_id: a.id, p_action: "LICENSE_CHANGED" });
      expect(error?.code).toBe("42501");
      const inserted = await client.from("audit_logs").insert({ tenant_id: a.id, actor_kind: "platform", action: "D64_TEST" });
      expect(inserted.error?.code).toBe("42501");
    }
    const { rows: leaked } = await db.query("SELECT 1 FROM public.audit_logs WHERE tenant_id = $1 AND action = 'D64_TEST'", [a.id]);
    expect(leaked).toEqual([]);
  });
});
