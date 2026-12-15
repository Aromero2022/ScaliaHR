import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D68 (Phase 11 PR 6c, item 6): what the sign-in form's identifier may hold
 * (zod .strict()), the bucket each kind of identifier spends (D28), and the
 * address and password the one call to Auth uses, with the lookups mocked.
 * The lookups themselves, and the action with them, run against the local
 * database and Auth in login-employee-number.test.ts.
 */

const queryRaw = vi.fn();
vi.mock("@/lib/db/tenant-client", () => ({ prisma: { $queryRaw: (...args: unknown[]) => queryRaw(...args) } }));

const {
  FAILED_SIGN_IN_FLOOR_MS,
  PasswordResetRequestInput,
  RESERVED_ACCOUNT_DOMAIN,
  SignInCredentials,
  loginBucket,
  passwordResetTarget,
  signInTarget,
} = await import("@/lib/auth/sign-in-identifier");

const identifierOf = (identifier: unknown) => SignInCredentials.safeParse({ identifier, password: "secreto" });
/** The SQL text and the values of the lookup the last call ran. */
const lastLookup = () => {
  const [strings, ...values] = queryRaw.mock.calls.at(-1) as [TemplateStringsArray, ...unknown[]];
  return { sql: strings.join("?"), values };
};

beforeEach(() => queryRaw.mockReset());

describe("SignInCredentials (zod .strict())", () => {
  it("reads an identifier with «@» as an email, in lower case, and any other as an employee number, trimmed", () => {
    expect(identifierOf(" Ana.Perez@Empresa.MX ").data?.identifier).toEqual({ kind: "email", email: "ana.perez@empresa.mx" });
    expect(identifierOf(" EMP-001 ").data?.identifier).toEqual({ kind: "employee_id", number: "EMP-001" });
    expect(identifierOf("Ñúñez 01").data?.identifier).toEqual({ kind: "employee_id", number: "Ñúñez 01" });
    expect(identifierOf("X".repeat(64)).success).toBe(true);
    // The field's trim takes Unicode spaces off the ends (none can be stored, so the number typed is the one stored).
    expect(identifierOf("\u00a0EMP-001\u3000\ufeff").data?.identifier).toEqual({ kind: "employee_id", number: "EMP-001" });
  });

  it("counts the length in code points, as char_length does in the CHECK", () => {
    // 64 characters outside the BMP: 128 UTF-16 units, 64 code points.
    expect(identifierOf("\u{1F600}".repeat(64)).data?.identifier).toEqual({ kind: "employee_id", number: "\u{1F600}".repeat(64) });
    expect(identifierOf("\u{1F600}".repeat(65)).success).toBe(false);
  });

  it("refuses what the CHECK of users.employee_id refuses, and an «@» that is no email", () => {
    for (const identifier of [
      "",
      "   ",
      "X".repeat(65),
      "EMP\t001",
      "EMP\u0000001",
      "EMP\u007f001",
      "EMP\u0085001",
      "EMP\u009f001",
      // Unicode spaces and zero-width characters, anywhere: JavaScript's trim and the database's btrim differ on them.
      "EMP\u00a0001",
      "EMP\u1680001",
      "EMP\u2007001",
      "EMP\u200b001",
      "EMP\u200d001",
      "EMP\u2028001",
      "EMP\u202f001",
      "EMP\u205f001",
      "EMP\u2060001",
      "EMP\u3000001",
      "EMP\ufeff001",
      // A lone surrogate, which no UTF-8 column can hold.
      "EMP\ud800001",
      "EMP\udfff",
      "a@b",
      "@EMP-001",
      "EMP-001@",
      42,
      null,
    ]) {
      expect(identifierOf(identifier).success, JSON.stringify(identifier)).toBe(false);
    }
  });

  it("takes the identifier and the password and nothing else", () => {
    expect(SignInCredentials.safeParse({ identifier: "EMP-001", password: "x" }).success).toBe(true);
    for (const input of [
      { email: "ana@empresa.mx", password: "x" },
      { identifier: "EMP-001", password: "x", tenant: "acme-corp" },
      { identifier: "EMP-001", password: "" },
      { identifier: "EMP-001", password: "x".repeat(257) },
      { identifier: "EMP-001" },
      null,
    ]) {
      expect(SignInCredentials.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
  });
});

describe("loginBucket (D28)", () => {
  it("spends an email by itself, whatever the tenant, and a number by the tenant and the number, in lower case", () => {
    expect(loginBucket({ kind: "email", email: "ana@empresa.mx" }, "acme-corp")).toEqual(["ana@empresa.mx"]);
    expect(loginBucket({ kind: "email", email: "ana@empresa.mx" }, null)).toEqual(["ana@empresa.mx"]);
    expect(loginBucket({ kind: "employee_id", number: "EMP-001" }, " Acme-Corp ")).toEqual(["acme-corp", "emp-001"]);
    expect(loginBucket({ kind: "employee_id", number: "emp-001" }, "acme-corp")).toEqual(["acme-corp", "emp-001"]);
    expect(loginBucket({ kind: "employee_id", number: "EMP-001" }, null)).toEqual(["", "emp-001"]);
  });
});

describe("signInTarget", () => {
  it("keeps an allowed email and its password", async () => {
    queryRaw.mockResolvedValue([{ allowed: true }]);
    await expect(signInTarget({ kind: "email", email: "ana@empresa.mx" }, "secreto", "acme-corp")).resolves.toEqual({
      email: "ana@empresa.mx",
      password: "secreto",
      lookup: "email_allowed",
    });
    expect(lastLookup()).toEqual({ sql: expect.stringContaining("public.login_email_allowed(?)"), values: ["ana@empresa.mx"] });
  });

  it("sends a refused email with a fresh random password, so Auth fails it as a wrong one", async () => {
    queryRaw.mockResolvedValue([{ allowed: false }]);
    const first = await signInTarget({ kind: "email", email: "ana@empresa.mx" }, "secreto", "acme-corp");
    const second = await signInTarget({ kind: "email", email: "ana@empresa.mx" }, "secreto", "acme-corp");
    expect(first.email).toBe("ana@empresa.mx");
    expect(first.password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.password).not.toBe("secreto");
    expect(second.password).not.toBe(first.password);
    expect(first.lookup).toBe("email_refused");
  });

  it("looks a number up in the requested tenant only, and sends a reserved address when it matches nobody", async () => {
    queryRaw.mockResolvedValue([{ email: "ana@empresa.mx" }]);
    await expect(signInTarget({ kind: "employee_id", number: "EMP-001" }, "secreto", "acme-corp")).resolves.toEqual({
      email: "ana@empresa.mx",
      password: "secreto",
      lookup: "number_matched",
    });
    expect(lastLookup()).toEqual({ sql: expect.stringContaining("public.login_email_for(?, ?)"), values: ["acme-corp", "EMP-001"] });

    queryRaw.mockResolvedValue([{ email: null }]);
    const unknown = await signInTarget({ kind: "employee_id", number: "EMP-999" }, "secreto", "acme-corp");
    expect(unknown).toEqual({
      email: expect.stringMatching(/^[0-9a-f-]{36}@accounts\.invalid$/),
      password: "secreto",
      lookup: "number_unmatched",
    });
    expect(RESERVED_ACCOUNT_DOMAIN).toBe("accounts.invalid");

    queryRaw.mockClear();
    const noTenant = await signInTarget({ kind: "employee_id", number: "EMP-001" }, "secreto", null);
    expect(noTenant.email).toMatch(/@accounts\.invalid$/);
    expect(noTenant.email).not.toBe(unknown.email);
    expect(noTenant.lookup).toBe("number_without_tenant");
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("lets a lookup that fails or answers something else throw, for the action to refuse", async () => {
    queryRaw.mockRejectedValue(new Error("permission denied for function login_email_for"));
    await expect(signInTarget({ kind: "employee_id", number: "EMP-001" }, "secreto", "acme-corp")).rejects.toThrow("permission denied");
    queryRaw.mockResolvedValue([{ allowed: "yes" }]);
    await expect(signInTarget({ kind: "email", email: "ana@empresa.mx" }, "secreto", null)).rejects.toThrow();
    queryRaw.mockResolvedValue([{ email: "" }]);
    await expect(signInTarget({ kind: "employee_id", number: "EMP-001" }, "secreto", "acme-corp")).rejects.toThrow();
  });

  it("answers a failure no sooner than half a second", () => {
    expect(FAILED_SIGN_IN_FLOOR_MS).toBe(500);
  });
});

describe("the request of a reset link (D68, PR 6d-2)", () => {
  const T = "11111111-1111-4111-8111-111111111111";
  const U = "22222222-2222-4222-8222-222222222222";

  it("takes the sign-in's identifier and nothing else (zod .strict())", () => {
    expect(PasswordResetRequestInput.safeParse({ identifier: " Ana@Empresa.MX " }).data).toEqual({
      identifier: { kind: "email", email: "ana@empresa.mx" },
    });
    expect(PasswordResetRequestInput.safeParse({ identifier: "EMP-001" }).data).toEqual({ identifier: { kind: "employee_id", number: "EMP-001" } });
    for (const input of [
      {},
      { identifier: "" },
      { identifier: "X".repeat(65) },
      { identifier: "ana@empresa.mx", email: "otra@empresa.mx" },
      { identifier: "ana@empresa.mx", password: "x" },
      { identifier: 7 },
      null,
    ]) {
      expect(PasswordResetRequestInput.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
  });

  it("asks password_reset_target with the email or the number, never both, and the requested tenant", async () => {
    queryRaw.mockResolvedValue([{ user_id: U, tenant_id: T }]);
    await expect(passwordResetTarget({ kind: "email", email: "ana@empresa.mx" }, null)).resolves.toEqual({ tenantId: T, userId: U });
    expect(lastLookup().sql).toContain("public.password_reset_target(");
    expect(lastLookup().values).toEqual([null, "ana@empresa.mx", null]);
    await passwordResetTarget({ kind: "employee_id", number: "EMP-001" }, "acme");
    expect(lastLookup().values).toEqual(["acme", null, "EMP-001"]);
  });

  it("answers null when no account may get a link, and lets a failed lookup or an unexpected answer throw", async () => {
    queryRaw.mockRejectedValue(new Error("db down"));
    await expect(passwordResetTarget({ kind: "email", email: "ana@empresa.mx" }, null)).rejects.toThrow("db down");
    queryRaw.mockResolvedValue([
      { user_id: U, tenant_id: T },
      { user_id: U, tenant_id: T },
    ]);
    await expect(passwordResetTarget({ kind: "email", email: "ana@empresa.mx" }, null)).rejects.toThrow();
    queryRaw.mockResolvedValue([{ user_id: "not-a-uuid", tenant_id: T }]);
    await expect(passwordResetTarget({ kind: "email", email: "ana@empresa.mx" }, null)).rejects.toThrow();
    queryRaw.mockResolvedValue([]);
    await expect(passwordResetTarget({ kind: "email", email: "nadie@empresa.mx" }, null)).resolves.toBeNull();
  });
});
