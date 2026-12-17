import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D73 (PR 127, PR A): lib/ec/fields-in-force.ts reads the record in force through ec_fields_in_force() in a
 * transaction with the session's claims, and trusts nothing of its answer it does not understand: a shape
 * it cannot parse, a field the app does not know, a value of a field the actor does not see, or no row at
 * all fail the read with our own text and the request id, and nothing reaches the form. A null answer is
 * «may not write», not a failure.
 */

const queryRaw = vi.fn();
const asSession = vi.fn((_scope: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: queryRaw }));
const safeError = vi.fn(async (_event: string, _error: unknown) => "Error. Código: req-1");
const getClaims = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/workflows/engine", () => ({ asSession: (...a: [unknown, (tx: unknown) => unknown]) => asSession(...a) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...a: [string, unknown]) => safeError(...a) }));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => getClaims() }));

const { LAST_RECORD, readFieldsInForce } = await import("@/lib/ec/fields-in-force");
const { messages } = await import("@/lib/i18n/es-MX");

const PERSON = "e0000000-0000-0000-0000-000000000001";
const read = () => readFieldsInForce("ec_job_information", PERSON, LAST_RECORD, "ec.load_options");
const answer = (r: unknown) => queryRaw.mockResolvedValueOnce([{ r }]);

beforeEach(() => {
  queryRaw.mockReset();
  asSession.mockClear();
  safeError.mockClear();
  getClaims.mockResolvedValue({ userId: "auth-1", tenantId: "t1", aal: "aal2" });
});

describe("readFieldsInForce", () => {
  it("reads with the session's claims and gives the values, what the actor sees and what they may edit", async () => {
    answer({ start_date: "2026-01-01", values: { job_title: "Analista", manager_id: "m1" }, visible: ["job_title", "manager_id"], editable: ["job_title"] });
    expect(await read()).toEqual({
      ok: true,
      fields: {
        startDate: "2026-01-01",
        values: { job_title: "Analista", manager_id: "m1" },
        visible: new Set(["job_title", "manager_id"]),
        editable: new Set(["job_title"]),
      },
    });
    expect(asSession).toHaveBeenCalledWith({ userId: "auth-1", tenantId: "t1" }, expect.any(Function));
  });

  it("a null answer is «may not write», not a failure", async () => {
    answer(null);
    expect(await read()).toEqual({ ok: true, fields: null });
    expect(safeError).not.toHaveBeenCalled();
  });

  it("without a session it asks nothing", async () => {
    getClaims.mockResolvedValue(null);
    expect(await read()).toEqual({ ok: false, failed: messages.workflowErrors.noSession });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ["no row", []],
    ["two rows", [{ r: null }, { r: null }]],
  ])("%s fails the read, never «may not write»", async (_name, rows) => {
    queryRaw.mockResolvedValueOnce(rows);
    expect(await read()).toEqual({ ok: false, failed: "Error. Código: req-1" });
    expect(safeError).toHaveBeenCalledWith("ec.load_options.in_force_shape", `rows: ${rows.length}`);
  });

  it.each([
    ["a frame it does not know", { start_date: "2026-01-01", values: {}, visible: [], editable: [], extra: 1 }],
    ["a malformed date", { start_date: "01/01/2026", values: {}, visible: [], editable: [] }],
    ["a field the app does not know", { start_date: null, values: { salary_grade: "A" }, visible: ["salary_grade"], editable: [] }],
    ["a value of the wrong type", { start_date: null, values: { job_title: 7 }, visible: ["job_title"], editable: [] }],
    ["an unknown field it may edit", { start_date: null, values: {}, visible: [], editable: ["salary_grade"] }],
    ["a value of a field the actor does not see", { start_date: null, values: { job_title: "Analista", manager_id: "m1" }, visible: ["job_title"], editable: [] }],
  ])("%s fails the read with our text and the request id, and nothing reaches the form", async (_name, r) => {
    answer(r);
    const result = await read();
    expect(result).toEqual({ ok: false, failed: "Error. Código: req-1" });
    expect(safeError).toHaveBeenCalledWith("ec.load_options.in_force_shape", expect.anything());
  });

  it("a database failure gives our text with the request id, never the error's", async () => {
    queryRaw.mockRejectedValueOnce(new Error("connection reset by peer"));
    expect(await read()).toEqual({ ok: false, failed: "Error. Código: req-1" });
    expect(safeError).toHaveBeenCalledWith("ec.load_options.in_force", expect.any(Error));
  });

  it("a failure to read the claims is caught as well", async () => {
    getClaims.mockRejectedValueOnce(new Error("claims"));
    expect(await read()).toEqual({ ok: false, failed: "Error. Código: req-1" });
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
