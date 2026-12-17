import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D73 (PR 127, PR A): lib/ec/fields-in-force.ts reads the record in force through ec_fields_in_force() in a
 * transaction with the session's claims, and trusts nothing of its answer it does not understand: a shape
 * it cannot parse, a field the app does not know, a value of a field the actor does not see, or no row at
 * all fail the read with our own text and the request id, and nothing reaches the form. A null answer is
 * «may not write», not a failure. PR B: it reads on the dialog's date, gives until when a change on it
 * applies (the next record's start), and a field the actor may edit but not see fails it (edit implies view).
 */

const queryRaw = vi.fn();
const asSession = vi.fn((_scope: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: queryRaw }));
const safeError = vi.fn(async (_event: string, _error: unknown) => "Error. Código: req-1");
const getClaims = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/workflows/engine", () => ({ asSession: (...a: [unknown, (tx: unknown) => unknown]) => asSession(...a) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...a: [string, unknown]) => safeError(...a) }));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => getClaims() }));

const { readFieldsInForce } = await import("@/lib/ec/fields-in-force");
const { messages } = await import("@/lib/i18n/es-MX");

const PERSON = "e0000000-0000-0000-0000-000000000001";
const ON = "2026-06-01";
const read = () => readFieldsInForce("ec_job_information", PERSON, ON, "ec.load_options");
const answer = (r: unknown) => queryRaw.mockResolvedValueOnce([{ r }]);

beforeEach(() => {
  queryRaw.mockReset();
  asSession.mockClear();
  safeError.mockClear();
  getClaims.mockResolvedValue({ userId: "auth-1", tenantId: "t1", aal: "aal2" });
});

describe("readFieldsInForce", () => {
  it("reads with the session's claims and gives the values, what the actor sees and what they may edit", async () => {
    answer({ start_date: "2026-01-01", until: null, values: { job_title: "Analista", manager_id: "m1" }, visible: ["job_title", "manager_id"], editable: ["job_title"] });
    expect(await read()).toEqual({
      ok: true,
      fields: {
        startDate: "2026-01-01",
        until: null,
        values: { job_title: "Analista", manager_id: "m1" },
        visible: new Set(["job_title", "manager_id"]),
        editable: new Set(["job_title"]),
      },
    });
    expect(asSession).toHaveBeenCalledWith({ userId: "auth-1", tenantId: "t1" }, expect.any(Function));
    // The date goes to the database as a parameter of the query, never in its text.
    expect(queryRaw.mock.calls[0]).toContain(ON);
  });

  it("PR B: gives the next record's start, and a date before the first record (nothing in force, one later)", async () => {
    answer({ start_date: "2026-01-01", until: "2026-09-01", values: {}, visible: ["job_title"], editable: ["job_title"] });
    expect(await read()).toMatchObject({ ok: true, fields: { startDate: "2026-01-01", until: "2026-09-01" } });
    answer({ start_date: null, until: "2026-09-01", values: {}, visible: ["job_title"], editable: ["job_title"] });
    expect(await read()).toMatchObject({ ok: true, fields: { startDate: null, until: "2026-09-01" } });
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
    ["a frame it does not know", { start_date: "2026-01-01", until: null, values: {}, visible: [], editable: [], extra: 1 }],
    ["a frame without until", { start_date: "2026-01-01", values: {}, visible: [], editable: [] }],
    ["a malformed date", { start_date: "01/01/2026", until: null, values: {}, visible: [], editable: [] }],
    ["a malformed until", { start_date: "2026-01-01", until: "01/09/2026", values: {}, visible: [], editable: [] }],
    ["a field the app does not know", { start_date: null, until: null, values: { salary_grade: "A" }, visible: ["salary_grade"], editable: [] }],
    ["a value of the wrong type", { start_date: null, until: null, values: { job_title: 7 }, visible: ["job_title"], editable: [] }],
    ["an unknown field it may edit", { start_date: null, until: null, values: {}, visible: [], editable: ["salary_grade"] }],
    ["a value of a field the actor does not see", { start_date: null, until: null, values: { job_title: "Analista", manager_id: "m1" }, visible: ["job_title"], editable: [] }],
    // PR B: edit implies view; an answer that lets the actor edit a field blind is not one the app understands.
    ["a field the actor may edit but not see", { start_date: null, until: null, values: {}, visible: [], editable: ["job_title"] }],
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
