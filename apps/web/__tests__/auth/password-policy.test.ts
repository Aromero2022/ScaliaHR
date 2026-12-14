import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PASSWORD_MAX_BYTES,
  PASSWORD_RULES,
  PLATFORM_PASSWORD_FLOOR,
  effectivePasswordPolicy,
  failedPasswordRules,
  newPasswordSchema,
  passwordRuleCodes,
  passwordRulesFor,
} from "@/lib/auth/password-policy";
import { messages } from "@/lib/i18n/es-MX";

/** D68 (Phase 11 PR 6b-2, decision 7): the rules of a password, from the platform's floor and the tenant's policy. */

const floor = PLATFORM_PASSWORD_FLOOR;
const strict = { minLength: 12, requireSymbol: true };

describe("the platform's floor", () => {
  it("is supabase/config.toml's: Auth enforces it on every path, so the app's floor is the same", () => {
    const config = readFileSync(path.resolve(__dirname, "../../../../supabase/config.toml"), "utf-8");
    expect(config).toMatch(/^minimum_password_length = 8$/m);
    expect(config).toMatch(/^password_requirements = "lower_upper_letters_digits"$/m);
    expect(floor).toEqual({ minLength: 8, requireSymbol: false });
    expect(Object.isFrozen(floor)).toBe(true);
  });

  it("is never lowered by a tenant's policy, only raised", () => {
    expect(effectivePasswordPolicy(null)).toEqual(floor);
    expect(effectivePasswordPolicy({ minLength: 6, requireSymbol: false })).toEqual(floor);
    expect(effectivePasswordPolicy(strict)).toEqual(strict);
  });
});

describe("the rules of a policy", () => {
  it("lists the symbol only when the policy asks for one, in a fixed order", () => {
    expect(passwordRulesFor(floor)).toEqual(["min_length", "lower", "upper", "digit", "max_bytes"]);
    expect(passwordRulesFor(strict)).toEqual([...PASSWORD_RULES]);
  });

  it("has a text for every rule, in the hint and after a failure", () => {
    const t = messages.passwordChange;
    for (const rule of PASSWORD_RULES) expect(t.failed[rule]).toMatch(/\S/);
    expect(t.rule.min_length(12)).toBe("al menos 12 caracteres");
    // The failure says which rule, not the tenant's minimum: the hint already shows it.
    expect(t.failed.min_length).not.toMatch(/\d/);
  });
});

describe("failedPasswordRules", () => {
  it("passes a password that meets the floor, and names each rule another one fails", () => {
    expect(failedPasswordRules("Abcdefg1", floor)).toEqual([]);
    expect(failedPasswordRules("abc", floor)).toEqual(["min_length", "upper", "digit"]);
    expect(failedPasswordRules("ABCDEFG1", floor)).toEqual(["lower"]);
    expect(failedPasswordRules("Abcdefg1", strict)).toEqual(["min_length", "symbol"]);
  });

  it("uses Auth's ASCII classes: «ñ» is no lower-case letter and «Ñ» no upper-case one, but both are symbols", () => {
    expect(failedPasswordRules("ñandú123A", floor)).toEqual([]);
    expect(failedPasswordRules("ÑÚÑÚÑ123a", floor)).toEqual(["upper"]);
    expect(failedPasswordRules("ñÑñÑñÑ12", floor)).toEqual(["lower", "upper"]);
    expect(failedPasswordRules("Abcdefghijk1ñ", strict)).toEqual([]);
    expect(failedPasswordRules("Abcdefghijk1 ", strict)).toEqual([]);
  });

  it("counts the minimum in characters (code points), not in UTF-16 units", () => {
    expect(failedPasswordRules("Abcdef1😀", floor)).toEqual([]);
    expect(failedPasswordRules("Abcde1😀", floor)).toEqual(["min_length"]);
  });

  it("refuses more than 72 bytes, as Auth does, counting the bytes of accents and emojis", () => {
    expect(PASSWORD_MAX_BYTES).toBe(72);
    expect(failedPasswordRules(`Aa1${"a".repeat(69)}`, floor)).toEqual([]);
    expect(failedPasswordRules(`Aa1${"a".repeat(70)}`, floor)).toEqual(["max_bytes"]);
    // 3 + 35 × 2 bytes = 73: only 38 characters.
    expect(failedPasswordRules(`Aa1${"é".repeat(35)}`, floor)).toEqual(["max_bytes"]);
    expect(failedPasswordRules(`Aa1${"😀".repeat(18)}`, floor)).toEqual(["max_bytes"]);
  });
});

describe("newPasswordSchema", () => {
  it("answers the codes of the failed rules, in order and without repeats, never the policy's numbers", () => {
    const result = newPasswordSchema({ minLength: 14, requireSymbol: true }).safeParse("abc");
    expect(result.success).toBe(false);
    if (result.success) return;
    const codes = passwordRuleCodes(result.error);
    expect(codes).toEqual(["min_length", "upper", "digit", "symbol"]);
    expect(JSON.stringify(result.error.issues.map((issue) => issue.message))).not.toMatch(/14/);
  });

  it("takes a password that meets the policy", () => {
    expect(newPasswordSchema(strict).safeParse("Abcdefghij1!").success).toBe(true);
  });
});
