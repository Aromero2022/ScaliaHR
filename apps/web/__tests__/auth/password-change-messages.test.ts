import { describe, expect, it } from "vitest";
import { passwordChangeAuthFailure } from "@/lib/auth/messages";

/** D68 (Phase 11 PR 6b-2): Auth's answers to the person's own change of password, as GoTrue v2.199 gives them. */
describe("passwordChangeAuthFailure", () => {
  it.each([
    [{ status: 400, code: "current_password_required" }, "wrong_current"],
    [{ status: 400, code: "current_password_invalid" }, "wrong_current"],
    [{ status: 422, code: "same_password" }, "same_password"],
    [{ status: 422, code: "weak_password" }, "weak_password"],
    [{ status: 401, code: "insufficient_aal" }, "mfa"],
    [{ status: 429, code: "over_request_rate_limit" }, "rate_limited"],
    [{ status: 429 }, "rate_limited"],
    [{ status: 400, code: "validation_failed" }, "unknown"],
    [{ status: 500 }, "unknown"],
    [null, "unknown"],
  ] as const)("maps %j to %s", (error, expected) => {
    expect(passwordChangeAuthFailure(error)).toBe(expected);
  });
});
