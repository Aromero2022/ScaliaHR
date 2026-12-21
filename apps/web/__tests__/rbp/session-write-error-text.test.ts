import { describe, expect, it, vi } from "vitest";
import { randomInt } from "node:crypto";
vi.mock("server-only", () => ({}));
const { Prisma } = await import("@/lib/db/tenant-client");
const { errorText, sqlState } = await import("@/lib/rbp/session-write");

/**
 * PR 7e-1 (the editor's pending item from PR 7d): the database's text of a
 * failed write is found in every shape Prisma gives it, so a guard's code is
 * recognized: a raw query's meta.message, a known error without it (its own
 * message), an unknown request error. Anything else has none.
 */

const code = `theme.draft_changed`;
const known = (meta?: Record<string, unknown>, errorCode = "P2010") =>
  new Prisma.PrismaClientKnownRequestError(`Invalid invocation: ${code} (${randomInt(1, 1e6)})`, { code: errorCode, clientVersion: "test", meta });

describe("errorText and sqlState (PR 7e-1)", () => {
  it("reads meta.message first, the error's own message when it has none", () => {
    expect(errorText(known({ message: `ERROR: ${code}`, code: "P0001" }))).toBe(`ERROR: ${code}`);
    expect(errorText(known(undefined, "P2028"))).toContain(code);
    expect(errorText(new Prisma.PrismaClientUnknownRequestError(`deferred: ${code}`, { clientVersion: "test" }))).toContain(code);
    expect(errorText(new Error(code))).toBe("");
  });

  it("reads the SQLSTATE of a raw query only", () => {
    expect(sqlState(known({ code: "23505" }))).toBe("23505");
    expect(sqlState(known({ code: "23505" }, "P2002"))).toBeNull();
  });
});
