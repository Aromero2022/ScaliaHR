import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { toModuleFlags } from "@/lib/tenant/module-flags";

/**
 * D64 (PR 3d, the user's decision 2 of 2026-12-29): with Desempeño off the
 * Inicio and the profile neither read nor show its goals, scores and feedback;
 * nothing is deleted, so they are back with the module.
 */
let pmgm = true;
let failing = false;
const reads: string[] = [];

vi.mock("@/lib/tenant/get-module-flags", () => ({ getModuleFlags: vi.fn(async () => toModuleFlags({ is_ec_active: true, is_pmgm_active: pmgm })) }));
const claims = { userId: "auth-1", tenantId: "tenant-1", appRole: null, aal: "aal2" };
vi.mock("@/lib/supabase/claims", () => ({ requireAuth: vi.fn(async () => claims), getClaims: vi.fn(async () => claims) }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: vi.fn(async () => ({ id: "user-1", tenant_id: "tenant-1" })) }));
vi.mock("@/lib/authz/can", () => ({ can: vi.fn(async () => ({ allowed: false })) }));
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({ getSessionTimeZone: vi.fn(async () => "America/Mexico_City") }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: vi.fn(async (event: string) => `Falló ${event}`) }));
vi.mock("@/app/(protected)/inbox/actions", () => ({ listMyTakeAction: vi.fn(async () => ({ success: true, data: {} })) }));
vi.mock("@/components/workflows/take-action-card", () => ({ TakeActionCard: () => null }));
const ROWS: Record<string, unknown> = {
  users: { id: "user-1", first_name: "Ana", last_name: "Luna", email: "ana@example.com", employee_id: "1", status: "ACTIVE", hire_date: "2026-01-01", ec_job_information: [], departments: null },
  performance_goals: [{ id: "g1", title: "Meta de Ana", status: "NOT_STARTED", period_start: "2026-01-01", period_end: "2026-12-31" }],
  continuous_feedbacks: [{ id: "f1", category: "GENERAL", content: "Buen trabajo, Ana", created_at: "2026-12-01T12:00:00Z" }],
  talent_scores: [{ performance_score: 4, potential_score: 5 }],
};
function query(name: string) {
  reads.push(name);
  const answer = () => (failing && name !== "users" ? { data: null, error: { message: "boom" } } : { data: ROWS[name], error: null });
  const chain: unknown = new Proxy(() => chain, {
    get: (_t, prop) => (prop === "then" ? (resolve: (v: unknown) => void) => resolve(answer()) : () => chain),
  });
  return chain;
}
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ from: query, rpc: query, auth: { getUser: async () => ({ data: { user: { id: "auth-1" } } }) } })),
}));

const PAGES = {
  Inicio: {
    load: () => import("@/app/(protected)/dashboard/page"),
    data: ["performance_goals", "talent_scores"],
    texts: ["Meta de Ana", messages.dashboard.myGoals, messages.dashboard.performanceScore, messages.dashboard.potentialScore],
    kept: messages.dashboard.myInformation,
  },
  Perfil: {
    load: () => import("@/app/(protected)/profile/page"),
    data: ["continuous_feedbacks", "talent_scores"],
    texts: ["Buen trabajo, Ana", messages.profile.talentReview, messages.profile.feedbackReceived, messages.profile.potential],
    kept: messages.profile.personalData,
  },
};

async function open(name: keyof typeof PAGES): Promise<string> {
  reads.length = 0;
  const Page = (await PAGES[name].load()).default as () => Promise<ReactElement>;
  return renderToStaticMarkup(await Page());
}

beforeEach(() => {
  pmgm = true;
  failing = false;
});

describe.each(Object.keys(PAGES) as (keyof typeof PAGES)[])("%s without a module's data (D64, PR 3d)", (name) => {
  const { data, texts, kept } = PAGES[name];

  it("shows Desempeño's data with the module on, and again after it was off", async () => {
    for (const state of [true, false, true]) {
      pmgm = state;
      const html = await open(name);
      expect(html).toContain(kept);
      for (const text of texts) expect(html.includes(text), `${text} with the module ${state ? "on" : "off"}`).toBe(state);
      expect(reads.filter((r) => data.includes(r)).sort()).toEqual(state ? [...data].sort() : []);
    }
  });

  it("shows a failed read as its error with the module on, and nothing of it with the module off", async () => {
    failing = true;
    expect(await open(name)).toContain("Falló");
    pmgm = false;
    expect(await open(name)).not.toContain("Falló");
  });
});
