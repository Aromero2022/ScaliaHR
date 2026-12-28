import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18 (PR 7h-1): saveMyDisplayPreferences keeps the chain of «Mis avisos»
 * (D59) in its order: the limiter, zod, the session with a tenant, the
 * person, and only then the write; each refusal stops it there. What the
 * database allows is integration/display-preferences.test.ts's.
 */
const { limitWrite, getClaims, currentUserOrError, saveDisplayPreferences } = vi.hoisted(() => ({
  limitWrite: vi.fn(),
  getClaims: vi.fn(),
  currentUserOrError: vi.fn(),
  saveDisplayPreferences: vi.fn(),
}));
vi.mock("@/lib/rate-limit", () => ({ limitWrite }));
vi.mock("@/lib/supabase/claims", () => ({ getClaims }));
vi.mock("@/lib/auth/current-user", () => ({ currentUserOrError }));
vi.mock("@/lib/preferences/display-preferences", async () => ({
  ...(await vi.importActual<typeof import("@/lib/preferences/display-preferences")>("@/lib/preferences/display-preferences")),
  saveDisplayPreferences,
}));
vi.mock("@/lib/db/tenant-client", () => ({ prisma: {} }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-7h" }) }));

import { saveMyDisplayPreferences } from "@/app/(protected)/profile/appearance/actions";
import { messages } from "@/lib/i18n/es-MX";

const t = messages.appearance;
const err = vi.spyOn(console, "error").mockImplementation(() => {});
const values = { theme: "dark", contrast: "more", motion: "reduce", transparency: "system", fontSize: "large", density: "compact" };
const noSession = messages.workflowErrors.noSession;

beforeEach(() => {
  vi.clearAllMocks();
  limitWrite.mockResolvedValue(null);
  getClaims.mockResolvedValue({ userId: "auth-1", tenantId: "t-1" });
  currentUserOrError.mockResolvedValue({ user: { id: "u-1", tenant_id: "t-1", position_id: null }, error: null });
  saveDisplayPreferences.mockResolvedValue(undefined);
});

describe("saveMyDisplayPreferences", () => {
  it("saves the six values for the session's own person, and takes no one's id", async () => {
    await expect(saveMyDisplayPreferences(values)).resolves.toEqual({});
    expect(saveDisplayPreferences).toHaveBeenCalledExactlyOnceWith({ authUserId: "auth-1", tenantId: "t-1" }, values);
  });

  it("stops at the limiter before reading anything", async () => {
    limitWrite.mockResolvedValue("Demasiadas solicitudes.");
    await expect(saveMyDisplayPreferences(values)).resolves.toEqual({ error: "Demasiadas solicitudes." });
    expect(getClaims).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ["nothing", undefined],
    ["text", "dark"],
    ["a value outside its list", { ...values, theme: "sepia" }],
    ["motion turned on by force", { ...values, motion: "full" }],
    ["a font size outside its list", { ...values, fontSize: "small" }],
    ["a density outside its list", { ...values, density: "tight" }],
    ...Object.keys(values).map((key): [string, unknown] => [`a set without «${key}»`, Object.fromEntries(Object.entries(values).filter(([k]) => k !== key))]),
    ["an extra key", { ...values, user_id: "00000000-0000-4000-8000-000000000001" }],
    ["a tenant", { ...values, tenant_id: "00000000-0000-4000-8000-000000000001" }],
  ])("refuses %s with zod, before the session", async (_, input) => {
    await expect(saveMyDisplayPreferences(input)).resolves.toEqual({ error: t.invalidInput });
    expect(getClaims).not.toHaveBeenCalled();
    expect(saveDisplayPreferences).not.toHaveBeenCalled();
  });

  it.each([
    ["without a session", null],
    ["with a token that has no tenant yet (MFA or a change of password pending)", { userId: "auth-1", tenantId: null }],
  ])("refuses %s", async (_, claims) => {
    getClaims.mockResolvedValue(claims);
    await expect(saveMyDisplayPreferences(values)).resolves.toEqual({ error: noSession });
    expect(currentUserOrError).not.toHaveBeenCalled();
  });

  it("refuses an account without an employee row, and says when the row could not be read", async () => {
    currentUserOrError.mockResolvedValueOnce({ user: null, error: null });
    await expect(saveMyDisplayPreferences(values)).resolves.toEqual({ error: noSession });
    currentUserOrError.mockResolvedValueOnce({ user: null, error: "No se pudo cargar esta página. Código: req-7h" });
    await expect(saveMyDisplayPreferences(values)).resolves.toEqual({ error: "No se pudo cargar esta página. Código: req-7h" });
    expect(saveDisplayPreferences).not.toHaveBeenCalled();
  });

  it("turns a database error into a safe message with the request id, and logs the detail", async () => {
    saveDisplayPreferences.mockRejectedValueOnce(new Error("new row violates row-level security policy"));
    await expect(saveMyDisplayPreferences(values)).resolves.toEqual({ error: `${t.saveError} Código: req-7h` });
    expect(JSON.parse(String(err.mock.calls[0][0]))).toMatchObject({ event: "preferences.save_display", requestId: "req-7h" });
  });
});
