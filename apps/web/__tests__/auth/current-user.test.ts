import { beforeEach, describe, expect, it, vi } from "vitest";

// D45: the signed-in person's employee row. No row is a valid case (null); a
// failed read is not, and must never look like "no session". D18 (PR 7h-1):
// their display preferences come in the same statement.

const headerValues = new Map<string, string>();
vi.mock("next/headers", () => ({ headers: vi.fn(async () => headerValues) }));

const getClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => getClaims() }));

type Statement = { sql: string; values: unknown[] };
let answer: () => Promise<unknown[]> = async () => [];
const transaction = vi.fn(async (statements: Statement[]) => [statements.length, await answer()]);
vi.mock("@/lib/db/tenant-client", () => {
  const statement = (strings: TemplateStringsArray, ...values: unknown[]): Statement => ({ sql: strings.join("?").replace(/\s+/g, " ").trim(), values });
  return { prisma: { $executeRaw: statement, $queryRaw: statement, $transaction: (statements: Statement[]) => transaction(statements) } };
});

import { CurrentUserUnavailable, currentUserOrError, getCurrentUser, getDisplayPreferences } from "@/lib/auth/current-user";

const err = vi.spyOn(console, "error").mockImplementation(() => {});
const user = { id: "u-1", tenant_id: "t-1", position_id: null };
const none = { theme: null, contrast: null, motion: null, transparency: null, fontSize: null, density: null };
const chosen = { theme: "dark", contrast: "more", motion: "reduce", transparency: "reduce", fontSize: "extra_large", density: "compact" };
const defaults = { theme: "system", contrast: "auto", motion: "system", transparency: "system", fontSize: "normal", density: "comfortable" };
const denied = Object.assign(new Error("permission denied for table users"), { code: "P2010", meta: { code: "42501" } });
const logged = () => err.mock.calls.map((call) => JSON.parse(String(call[0])));

beforeEach(() => {
  vi.clearAllMocks();
  headerValues.clear();
  headerValues.set("x-request-id", "req-45").set("x-tenant-id", "t-1");
  getClaims.mockResolvedValue({ userId: "auth-1", tenantId: "t-1" });
  answer = async () => [{ ...user, ...none }];
});

describe("getCurrentUser (D35, D45)", () => {
  it("reads the row of the signed-in account in one transaction that carries the session's claims", async () => {
    await expect(getCurrentUser()).resolves.toEqual(user);
    expect(transaction).toHaveBeenCalledOnce();
    const [claims, read] = transaction.mock.calls[0][0];
    expect(claims.sql).toBe("SELECT set_config('request.jwt.claims', ?, true)");
    expect(claims.values).toEqual([JSON.stringify({ sub: "auth-1", tenant_id: "t-1", role: "authenticated" })]);
    expect(read.sql).toMatch(/FROM public\.users u LEFT JOIN public\.user_display_preferences p ON p\.tenant_id = u\.tenant_id AND p\.user_id = u\.id WHERE u\.auth_uid = \?::uuid$/);
    expect(read.values).toEqual(["auth-1"]);
    // Each preference under its own name, so the row is what the zod schema reads.
    const names = { theme: "theme_mode", contrast: "contrast_mode", motion: "motion_mode", transparency: "transparency_mode", fontSize: "font_size", density: "density" };
    for (const [key, column] of Object.entries(names)) expect(read.sql).toMatch(key === column ? new RegExp(`p\\.${column} `) : new RegExp(`p\\.${column} AS "?${key}"?[, ]`));
  });

  it("is null without a session or without a tenant in it, asking nothing, and null for an account without an employee row", async () => {
    for (const session of [null, { userId: "auth-1", tenantId: null }, { userId: "auth-1", tenantId: "" }]) {
      getClaims.mockResolvedValueOnce(session);
      await expect(getCurrentUser()).resolves.toBeNull();
    }
    expect(transaction).not.toHaveBeenCalled();
    answer = async () => [];
    await expect(getCurrentUser()).resolves.toBeNull();
    expect(err).not.toHaveBeenCalled();
  });

  it("throws CurrentUserUnavailable with the generic message and request id when the read fails, and logs the detail", async () => {
    answer = async () => {
      throw denied;
    };

    const thrown = await getCurrentUser().catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(CurrentUserUnavailable);
    expect((thrown as CurrentUserUnavailable).userMessage).toBe("No se pudo cargar esta página. Código: req-45");
    expect((thrown as CurrentUserUnavailable).userMessage).not.toMatch(/permission|users/);
    expect(logged()[0]).toMatchObject({ level: "error", event: "auth.current_user", requestId: "req-45", tenantId: "t-1", error: { code: "P2010" } });
  });

  it("currentUserOrError gives Server Actions and routes the message instead of throwing", async () => {
    await expect(currentUserOrError()).resolves.toEqual({ user, error: null });
    answer = async () => {
      throw denied;
    };
    await expect(currentUserOrError()).resolves.toEqual({ user: null, error: "No se pudo cargar esta página. Código: req-45" });
  });
});

describe("getDisplayPreferences (D18, D40, PR 7h-1)", () => {
  it("gives the person's choices, read with their row", async () => {
    answer = async () => [{ ...user, ...chosen }];
    await expect(getDisplayPreferences()).resolves.toEqual(chosen);
    expect(transaction).toHaveBeenCalledOnce();
    await expect(getCurrentUser()).resolves.toEqual(user);
  });

  it("gives the defaults to a person who chose nothing, without a session, without a tenant and without an employee row", async () => {
    await expect(getDisplayPreferences()).resolves.toEqual(defaults);
    getClaims.mockResolvedValueOnce(null);
    await expect(getDisplayPreferences()).resolves.toEqual(defaults);
    getClaims.mockResolvedValueOnce({ userId: "auth-1", tenantId: null });
    await expect(getDisplayPreferences()).resolves.toEqual(defaults);
    answer = async () => [];
    await expect(getDisplayPreferences()).resolves.toEqual(defaults);
    expect(err).not.toHaveBeenCalled();
  });

  it("is null, never the defaults, when the read fails: the reason is logged once", async () => {
    answer = async () => {
      throw denied;
    };
    await expect(getDisplayPreferences()).resolves.toBeNull();
    expect(logged().map((line) => line.event)).toEqual(["auth.current_user"]);
  });

  it.each([
    ["a value outside its list", { ...chosen, theme: "sepia" }],
    ["a value missing beside others", { ...chosen, motion: null }],
    ["a font size outside its list", { ...chosen, fontSize: "small" }],
    ["a density outside its list", { ...chosen, density: "tight" }],
  ])("is null and logged with %s, and the person is still read", async (_, stored) => {
    answer = async () => [{ ...user, ...stored }];
    await expect(getDisplayPreferences()).resolves.toBeNull();
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatchObject({ event: "preferences.display_unreadable", requestId: "req-45" });
    await expect(getCurrentUser()).resolves.toEqual(user);
  });

  it("lets anything else through: only the failed read has a fallback", async () => {
    getClaims.mockRejectedValueOnce(new Error("no request"));
    await expect(getDisplayPreferences()).rejects.toThrow("no request");
  });
});
