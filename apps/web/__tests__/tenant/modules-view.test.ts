import { describe, expect, it, vi } from "vitest";
import { MODULE_FLAG_KEYS, TENANT_MODULES, moduleFlagKey } from "@/lib/tenant/module-flags";

/**
 * D64 (Phase 11, PR 3b): what «Módulos activos» shows of each module, with the
 * rule of the database's trigger (licensed, enabled, every requirement
 * effective), and the guard's codes read back from a Prisma error. The same
 * rule against the database is in __tests__/integration/module-actions.test.ts.
 */

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/db/tenant-client", () => ({ prisma: {}, Prisma: { PrismaClientKnownRequestError: class {} } }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));

const { toModulesView } = await import("@/lib/tenant/modules-view");
const { moduleGuardRefusal, SetModule } = await import("@/lib/tenant/modules-admin");

const row = (module: string, licensed: boolean, enabled: boolean) => ({ module, licensed, enabled });

describe("the module list (D64)", () => {
  it("mirrors the flag columns, one per module, in order", () => {
    expect(TENANT_MODULES.map(moduleFlagKey)).toEqual([...MODULE_FLAG_KEYS]);
  });

  it("shows the twelve modules with their states: active, inactive (licensed, off) and without license", () => {
    const view = toModulesView([row("ec", true, true), row("pmgm", true, false), row("lms", true, true), row("rcm", false, false)], []);
    expect(view.map((m) => m.module)).toEqual([...TENANT_MODULES]);
    const state = Object.fromEntries(view.map((m) => [m.module, m.state]));
    expect(state).toMatchObject({ ec: "active", pmgm: "inactive", lms: "active", rcm: "unlicensed", sdm: "unlicensed" });
    expect(view.find((m) => m.module === "ec")).toMatchObject({ base: true, name: "Employee Central" });
    expect(view.filter((m) => m.base)).toHaveLength(1);
  });

  it("follows the trigger's rule for a chain of requirements, and names what must change first", () => {
    const deps = [
      { module: "sdm", requires: "pmgm" },
      { module: "onb", requires: "sdm" },
    ];
    // pmgm off: sdm and onb are switched on but not active, each blocked by its own requirement.
    const off = toModulesView([row("ec", true, true), row("pmgm", true, false), row("sdm", true, true), row("onb", true, true)], deps);
    const by = (m: string) => off.find((v) => v.module === m)!;
    expect([by("sdm").state, by("onb").state]).toEqual(["inactive", "inactive"]);
    expect(by("sdm").blockedBy).toEqual(["pmgm"]);
    expect(by("onb").blockedBy).toEqual(["sdm"]);
    // pmgm cannot be turned off while sdm is licensed and on; sdm not while onb is.
    expect(by("pmgm").neededBy).toEqual(["sdm"]);
    expect(by("sdm").neededBy).toEqual(["onb"]);

    const on = toModulesView([row("ec", true, true), row("pmgm", true, true), row("sdm", true, true), row("onb", true, true)], deps);
    expect(on.filter((v) => v.state === "active").map((v) => v.module)).toEqual(["ec", "pmgm", "sdm", "onb"]);
    // A dependent without license does not hold its requirement on.
    const unlicensed = toModulesView([row("ec", true, true), row("pmgm", true, true), row("sdm", false, true)], deps);
    expect(unlicensed.find((v) => v.module === "pmgm")!.neededBy).toEqual([]);
  });
});

describe("the guard's codes in a Prisma error (D64)", () => {
  const p2010 = (message: string) => ({ code: "P2010", meta: { code: "P0001", message } });

  it("reads the code and names the modules of its DETAIL in es-MX", () => {
    expect(moduleGuardRefusal(p2010("ERROR: module.requires_inactive\nDETAIL: pmgm, sdm"))).toEqual({
      code: "module.requires_inactive",
      names: "Desempeño y metas, Sucesión y desarrollo",
    });
    expect(moduleGuardRefusal(p2010("ERROR: module.required_by_active\nDETAIL: onb"))).toEqual({
      code: "module.required_by_active",
      names: "Incorporación",
    });
    expect(moduleGuardRefusal(p2010("ERROR: module.not_licensed"))).toEqual({ code: "module.not_licensed", names: "" });
  });

  it("recognizes nothing else", () => {
    const otherState = { code: "P2010", meta: { code: "42501", message: "ERROR: module.not_licensed" } };
    const notRaw = { code: "P2002", meta: { code: "P0001", message: "ERROR: module.not_licensed" } };
    for (const error of [null, "module.not_licensed", new Error("module.not_licensed"), p2010("ERROR: rbp.not_held"), p2010("ERROR: module.flags_derived"), otherState, notRaw]) {
      expect(moduleGuardRefusal(error)).toBeNull();
    }
  });
});

describe("the switch's input (zod, D31)", () => {
  it("takes a switchable module and a boolean, and nothing else", () => {
    expect(SetModule.safeParse({ module: "pmgm", enabled: false }).success).toBe(true);
    for (const input of [
      { module: "ec", enabled: false },
      { module: "payroll", enabled: true },
      { module: "pmgm", enabled: "true" },
      { module: "pmgm" },
      { module: "pmgm", enabled: true, tenantId: "x" },
    ]) {
      expect(SetModule.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
  });
});
