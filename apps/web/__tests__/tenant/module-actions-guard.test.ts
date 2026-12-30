import { beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/es-MX";
import { toModuleFlags } from "@/lib/tenant/module-flags";

/**
 * D64 (PR 3d): with its module off, each of the eleven actions of the modules
 * answers «Este módulo no está activo en tu empresa» before the permission and
 * before any write; the order is limiter, zod, AAL2, module, can().
 */
const TENANT = "a0000000-0000-0000-0000-000000000001";
const ID = "e0000000-0000-0000-0000-000000000001";
const calls: string[] = [];
const on = new Set<string>();
let aal = "aal2";

vi.mock("@/lib/rate-limit", () => ({ limitWrite: vi.fn(async () => void calls.push("limit")), limitRead: vi.fn(async () => void calls.push("limit")) }));
vi.mock("@/lib/tenant/get-module-flags", () => ({
  getModuleFlags: vi.fn(async (tenantId: string) => {
    calls.push(`module of ${tenantId}`);
    return toModuleFlags(Object.fromEntries([...on].map((m) => [`is_${m}_active`, true])));
  }),
}));
vi.mock("@/lib/authz/can", () => ({
  can: vi.fn(async () => {
    calls.push("can");
    return { allowed: false };
  }),
}));
const claims = () => ({ userId: "auth-1", tenantId: TENANT, aal });
vi.mock("@/lib/supabase/claims", () => ({ getClaims: vi.fn(async () => claims()) }));
vi.mock("@/lib/auth/current-user", () => ({ currentUserOrError: vi.fn(async () => ({ user: { id: ID, tenant_id: TENANT }, error: null })) }));
const actorRow = { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: ID, tenant_id: TENANT }, error: null }) }) }) };
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "auth-1" } } }) },
    from: (table: string) => {
      if (table !== "users") calls.push(`from ${table}`);
      return actorRow;
    },
    rpc: async (name: string) => void calls.push(`rpc ${name}`),
  })),
}));

import * as ec from "@/app/(protected)/employees/[id]/actions";
import * as pmgm from "@/app/(protected)/performance/actions";
import * as tih from "@/app/(protected)/skills-hub/actions";

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
};
const change = { userId: ID, startDate: "2027-01-15", eventReason: "R-1" };

type Case = { module: string; mfa?: boolean; run: (extra?: Record<string, string>) => Promise<unknown> };
const ACTIONS: Record<string, Case> = {
  loadActionOptions: { module: "ec", run: (x) => ec.loadActionOptions({ employeeId: ID, on: "2027-01-15", ...x } as never) },
  createJobChange: { module: "ec", mfa: true, run: (x) => ec.createJobChange({ ...change, jobTitle: "Gerente", ...x } as never) },
  createCompensationChange: { module: "ec", mfa: true, run: (x) => ec.createCompensationChange({ ...change, baseSalary: 1, currency: "MXN", ...x } as never) },
  createPersonalInfoChange: { module: "ec", mfa: true, run: (x) => ec.createPersonalInfoChange({ ...change, firstName: "Ana", lastName: "Luna", country: "MX", ...x } as never) },
  createGoal: { module: "pmgm", run: (x) => pmgm.createGoal(form({ title: "Meta", period_start: "2027-01-01", period_end: "2027-02-01", ...x })) },
  sendFeedback: { module: "pmgm", run: (x) => pmgm.sendFeedback(form({ subject_id: ID, content: "Gracias", ...x })) },
  updateSelfAssessment: { module: "tih", run: (x) => tih.updateSelfAssessment({ skillId: ID, level: 3, ...x }) },
  setManagerAssessment: { module: "tih", run: (x) => tih.setManagerAssessment({ userId: ID, skillId: ID, level: 3, ...x }) },
  createSkill: { module: "tih", run: (x) => tih.createSkill({ code: "SQL", name: "SQL", category: "TECH", ...x }) },
  updateSkill: { module: "tih", run: (x) => tih.updateSkill({ skillId: ID, name: "SQL", ...x }) },
  updateJobRoleSkill: { module: "tih", run: (x) => tih.updateJobRoleSkill({ jobRoleId: ID, skillId: ID, requiredProficiencyLevel: 3, ...x }) },
};
const OTHERS = ["ec", "pmgm", "tih", "lms", "sdm"];

beforeEach(() => {
  calls.length = 0;
  on.clear();
  aal = "aal2";
});

describe("a module's action with the module off (D64, PR 3d)", () => {
  it("names every action of the three modules", () => {
    expect(Object.keys(ACTIONS).sort()).toEqual([ec, pmgm, tih].flatMap((m) => Object.keys(m)).sort());
    expect(Object.keys(ACTIONS)).toHaveLength(11);
  });

  for (const [name, { module, mfa, run }] of Object.entries(ACTIONS)) {
    it(`${name}: refused with ${module} off and every other one on, before can() and any read or write`, async () => {
      for (const other of OTHERS) if (other !== module) on.add(other);
      expect(await run()).toMatchObject({ error: messages.common.moduleInactive });
      expect(calls).toEqual(["limit", `module of ${TENANT}`]);
    });

    it(`${name}: with only ${module} on it goes on to can()`, async () => {
      on.add(module);
      const result = (await run()) as { error: string };
      expect(result.error).toMatch(/^Sin permiso/);
      expect(calls).toEqual(["limit", `module of ${TENANT}`, "can"]);
    });

    it(`${name}: a field it does not know is refused by zod, before the module`, async () => {
      on.add(module);
      expect(await run({ tenantId: "b0000000-0000-0000-0000-000000000001" })).toHaveProperty("error");
      expect(calls).toEqual(["limit"]);
    });

    if (mfa) {
      it(`${name}: asks for MFA before the module`, async () => {
        aal = "aal1";
        expect(await run()).toMatchObject({ error: expect.stringContaining("MFA") });
        expect(calls).toEqual(["limit"]);
      });
    }
  }
});
