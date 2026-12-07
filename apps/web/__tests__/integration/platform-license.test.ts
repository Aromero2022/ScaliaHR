import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";
import { applyLicense, parseLicenseArgs } from "../../../../scripts/platform-license.mjs";

/**
 * D64, Phase 11 PR 3a: scripts/platform-license.mjs, the platform's tool to
 * license a tenant's module, against the local database as the platform
 * (postgres, ADMIN_DATABASE_URL).
 */

const env = integrationEnv();
process.env.ADMIN_DATABASE_URL = env.dbUrl;
const { adminPrisma: platform } = await import("@/lib/db/admin-client");
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;

beforeAll(async () => {
  tenant = await world.createTenant();
});

afterAll(async () => {
  try {
    await db.query("DELETE FROM public.tenant_module_dependencies WHERE module = 'onb' AND requires = 'rcm'");
    await world.cleanup();
  } finally {
    await platform.$disconnect();
    await db.end();
  }
});

async function row(module: string) {
  const { rows } = await db.query<{ licensed: boolean; enabled: boolean; license_note: string | null }>(
    "SELECT licensed, enabled, license_note FROM public.tenant_modules WHERE tenant_id = $1 AND module = $2::public.tenant_module",
    [tenant.id, module],
  );
  return rows[0] ?? null;
}

async function flag(module: string): Promise<boolean> {
  const { rows } = await db.query<Record<string, boolean>>(`SELECT is_${module}_active AS on FROM public.tenants WHERE id = $1`, [tenant.id]);
  return rows[0].on;
}

async function audit(): Promise<{ action: string; entity_id: string; actor_kind: string; user_id: string | null; diff: Record<string, unknown> }[]> {
  const { rows } = await db.query(
    `SELECT action, entity_id, actor_kind, user_id, diff FROM public.audit_logs
     WHERE tenant_id = $1 AND action IN ('LICENSE_CHANGED', 'MODULE_DEACTIVATED') ORDER BY created_at, id`,
    [tenant.id],
  );
  return rows;
}

type LicenseArgs = Parameters<typeof applyLicense>[1];
type Module = LicenseArgs["module"];
const grant = (module: Module, extra: { note?: string; tenant?: string } = {}): LicenseArgs => ({ action: "grant", tenant: tenant.id, module, ...extra });
const revoke = (module: Module, extra: { note?: string; cascade?: boolean } = {}): LicenseArgs => ({
  action: "revoke",
  tenant: tenant.id,
  module,
  cascade: false,
  ...extra,
});

describe("platform-license arguments (zod)", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  it("accepts a grant or a revoke, with a note and --cascade on a revoke", () => {
    expect(parseLicenseArgs(["--tenant", id, "--module", "rcm", "--grant"])).toEqual({ action: "grant", tenant: id, module: "rcm" });
    expect(parseLicenseArgs(["--tenant", id, "--module", "rcm", "--revoke"])).toEqual({ action: "revoke", tenant: id, module: "rcm", cascade: false });
    expect(parseLicenseArgs(["--tenant", id, "--module", "rcm", "--revoke", "--cascade", "--note", " contrato 42 "])).toEqual({
      action: "revoke",
      tenant: id,
      module: "rcm",
      cascade: true,
      note: "contrato 42",
    });
  });

  it.each([
    ["no action", ["--tenant", id, "--module", "rcm"]],
    ["both actions", ["--tenant", id, "--module", "rcm", "--grant", "--revoke"]],
    ["EC revoked", ["--tenant", id, "--module", "ec", "--revoke"]],
    ["--cascade on a grant", ["--tenant", id, "--module", "rcm", "--grant", "--cascade"]],
    ["a tenant that is no uuid", ["--tenant", "acme", "--module", "rcm", "--grant"]],
    ["an unknown module", ["--tenant", id, "--module", "payroll", "--grant"]],
    ["an empty note", ["--tenant", id, "--module", "rcm", "--grant", "--note", "  "]],
    ["a note over 500 characters", ["--tenant", id, "--module", "rcm", "--grant", "--note", "x".repeat(501)]],
    ["an unknown option", ["--tenant", id, "--module", "rcm", "--grant", "--force"]],
    ["a positional argument", ["--tenant", id, "--module", "rcm", "--grant", "extra"]],
  ])("refuses %s", (_name, argv) => {
    expect(() => parseLicenseArgs(argv)).toThrow();
  });
});

describe("applyLicense (D64)", () => {
  it("a first license inserts the row on, derives the flag and writes LICENSE_CHANGED by the platform", async () => {
    expect(await row("rcm")).toBeNull();
    expect(await applyLicense(platform, grant("rcm", { note: "contrato" }))).toEqual({ changed: true, switchedOff: [] });
    expect(await row("rcm")).toEqual({ licensed: true, enabled: true, license_note: "contrato" });
    expect(await flag("rcm")).toBe(true);
    expect(await audit()).toEqual([
      {
        action: "LICENSE_CHANGED",
        entity_id: "rcm",
        actor_kind: "platform",
        user_id: null,
        diff: { module: "rcm", before: null, after: { licensed: true, enabled: true }, note: "contrato", previous_note: null },
      },
    ]);
  });

  it("a license already held changes nothing and writes nothing", async () => {
    expect(await applyLicense(platform, grant("rcm", { note: "otra" }))).toEqual({
      changed: false,
      switchedOff: [],
      reason: "already_licensed",
    });
    expect(await row("rcm")).toMatchObject({ license_note: "contrato" });
    expect(await audit()).toHaveLength(1);
  });

  it("a license taken away and given back keeps the tenant's last choice", async () => {
    await db.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'rcm'", [tenant.id]);
    expect(await applyLicense(platform, revoke("rcm"))).toEqual({ changed: true, switchedOff: [] });
    // A revoke without a note keeps the row's note.
    expect(await row("rcm")).toEqual({ licensed: false, enabled: false, license_note: "contrato" });
    expect(await applyLicense(platform, revoke("rcm"))).toEqual({ changed: false, switchedOff: [], reason: "not_licensed" });
    expect(await applyLicense(platform, revoke("wfa"))).toEqual({ changed: false, switchedOff: [], reason: "not_licensed" });
    expect(await applyLicense(platform, grant("rcm"))).toEqual({ changed: true, switchedOff: [] });
    expect(await row("rcm")).toMatchObject({ licensed: true, enabled: false });
    expect(await flag("rcm")).toBe(false);
    const entries = await audit();
    expect(entries.slice(1).map((e) => e.diff)).toEqual([
      {
        module: "rcm",
        before: { licensed: true, enabled: false },
        after: { licensed: false, enabled: false },
        note: null,
        previous_note: "contrato",
        switched_off: [],
      },
      { module: "rcm", before: { licensed: false, enabled: false }, after: { licensed: true, enabled: false }, note: null, previous_note: "contrato" },
    ]);
    await db.query("UPDATE public.tenant_modules SET enabled = true WHERE tenant_id = $1 AND module = 'rcm'", [tenant.id]);
  });

  it("refuses to revoke a module a switched-on module requires, changing nothing, unless --cascade switches the dependents off first", async () => {
    // A test list: onb requires rcm (committed, removed in afterAll; the files run one at a time).
    await db.query("INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('onb', 'rcm')");
    try {
      expect(await applyLicense(platform, grant("onb"))).toEqual({ changed: true, switchedOff: [] });
      expect(await flag("onb")).toBe(true);
      const before = (await audit()).length;

      await expect(applyLicense(platform, revoke("rcm"))).rejects.toThrow(/module\.required_by_active/);
      expect(await row("rcm")).toMatchObject({ licensed: true, enabled: true });
      expect(await audit()).toHaveLength(before);

      expect(await applyLicense(platform, revoke("rcm", { cascade: true }))).toEqual({ changed: true, switchedOff: ["onb"] });
      expect(await row("onb")).toMatchObject({ licensed: true, enabled: false });
      expect(await row("rcm")).toMatchObject({ licensed: false });
      expect([await flag("onb"), await flag("rcm")]).toEqual([false, false]);
      // One transaction: both rows share created_at, so they are compared by action.
      const added = (await audit()).slice(before).sort((x, y) => x.action.localeCompare(y.action));
      expect(added.map((e) => [e.action, e.entity_id, e.actor_kind])).toEqual([
        ["LICENSE_CHANGED", "rcm", "platform"],
        ["MODULE_DEACTIVATED", "onb", "platform"],
      ]);
      expect(added[0].diff).toMatchObject({ switched_off: ["onb"] });
      expect(added[1].diff).toEqual({ module: "onb", before: { enabled: true }, after: { enabled: false }, cause: { license_revoked: "rcm" } });
    } finally {
      await db.query("DELETE FROM public.tenant_module_dependencies WHERE module = 'onb' AND requires = 'rcm'");
    }
  });

  it("refuses a tenant that does not exist", async () => {
    await expect(applyLicense(platform, grant("rcm", { tenant: "11111111-1111-4111-8111-111111111111" }))).rejects.toThrow(
      /not found/,
    );
  });
});
