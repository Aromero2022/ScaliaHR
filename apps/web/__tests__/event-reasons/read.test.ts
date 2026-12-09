import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D66 (Phase 11 PR 5c, decision 10): what each EC form offers from the
 * tenant's event reasons, and the label of a stored code. The rows come from
 * a stub of PostgREST; RLS and the database's event check are tested against
 * the local database (__tests__/integration).
 */

let rows: unknown;
let readError: { message: string } | null;
// The filters each read asks PostgREST for.
let filters: string[] = [];
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    from: (table: string) => {
      if (table !== "event_reasons") throw new Error(`unexpected table ${table}`);
      const query = {
        eq: (column: string, value: unknown) => (filters.push(`${column}=${String(value)}`), query),
        in: (column: string, values: unknown[]) => (filters.push(`${column} in ${values.join(",")}`), query),
        order: () => query,
        // The read awaits the builder itself, after its filters.
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: rows, error: readError }).then(resolve),
      };
      return { select: () => query };
    },
  }),
}));
const queryErrorMessage = vi.fn(async (event: string) => `No se pudo leer (${event}). Código: req-1`);
vi.mock("@/lib/errors/query-error", () => ({ queryErrorMessage: (event: string) => queryErrorMessage(event) }));

import { EVENT_REASON_FORMS, EC_EVENTS, eventFitsForm, reasonsKey } from "@/lib/event-reasons/forms";
import { getEventReasonLabeler, getOfferedEventReasons } from "@/lib/event-reasons/read";

const row = (code: string, event: string | null, label: string, overrides: Record<string, unknown> = {}) => ({
  code,
  name: label,
  event,
  status: "active",
  effective_start: "1900-01-01",
  effective_end: null,
  event_reason_labels: [{ locale: "es-MX", label }],
  ...overrides,
});

beforeEach(() => {
  readError = null;
  filters = [];
  queryErrorMessage.mockClear();
  rows = [
    row("PROMOTION", "PROMOTION", "Promoción"),
    row("TRANSFER", "TRANSFER", "Transferencia"),
    row("ANNUAL_REVIEW", "PAY_CHANGE", "Revisión anual"),
    row("ADDRESS", "DATA_CHANGE", "Cambio de domicilio", { event_reason_labels: [{ locale: "es-MX", label: "Cambio de domicilio" }, { locale: "en-US", label: "Address change" }] }),
    row("HIRE", "HIRE", "Contratación"),
    row("OLD", "DATA_CHANGE", "Ya no se usa", { status: "inactive" }),
    row("Legado", null, "Legado", { status: "inactive" }),
    row("ENDED", "JOB_CHANGE", "Terminado", { effective_end: "2020-12-31" }),
  ];
});

describe("the events each form offers (decision 10)", () => {
  it("job, pay and personal data, as D66 sets them", () => {
    expect(EVENT_REASON_FORMS).toEqual({
      job: ["JOB_CHANGE", "PROMOTION", "TRANSFER", "DATA_CHANGE"],
      compensation: ["PAY_CHANGE", "PROMOTION", "JOB_CHANGE", "DATA_CHANGE"],
      personal: ["DATA_CHANGE"],
    });
    expect(EC_EVENTS).toEqual(["HIRE", "REHIRE", "JOB_CHANGE", "PROMOTION", "TRANSFER", "DATA_CHANGE", "PAY_CHANGE", "TERMINATION"]);
  });

  it("no form offers a reason without an event, nor HIRE, REHIRE or TERMINATION (Phase 14)", () => {
    for (const form of ["job", "compensation", "personal"] as const) {
      expect(eventFitsForm(form, null)).toBe(false);
      for (const event of ["HIRE", "REHIRE", "TERMINATION"] as const) expect(eventFitsForm(form, event)).toBe(false);
    }
  });
});

describe("getOfferedEventReasons", () => {
  it("asks only for the active reasons of the forms' events", async () => {
    await getOfferedEventReasons();
    expect(filters).toEqual(["status=active", "event in JOB_CHANGE,PROMOTION,TRANSFER,DATA_CHANGE,PAY_CHANGE"]);
  });

  it("each form gets the active reasons of its events, with their validity, by label", async () => {
    const { values, error } = await getOfferedEventReasons();
    expect(error).toBeNull();
    const codes = (form: "job" | "compensation" | "personal") => values[reasonsKey(form)]!.map((o) => o.code);
    expect(codes("job")).toEqual(["ADDRESS", "PROMOTION", "ENDED", "TRANSFER"]);
    expect(codes("compensation")).toEqual(["ADDRESS", "PROMOTION", "ANNUAL_REVIEW", "ENDED"]);
    expect(codes("personal")).toEqual(["ADDRESS"]);
    // The validity travels with the option: the form offers those valid on the date the person chose.
    expect(values[reasonsKey("job")]!.find((o) => o.code === "ENDED")).toEqual({ code: "ENDED", label: "Terminado", start: "1900-01-01", end: "2020-12-31" });
  });

  it("a failed read is an error with the request id and offers nothing, never an empty list that looks fine", async () => {
    readError = { message: "boom" };
    const { values, error } = await getOfferedEventReasons();
    expect(error).toContain("req-1");
    expect(values[reasonsKey("job")]).toEqual([]);
  });

  it("a read that fills PostgREST's cap may have lost rows: an error, never a shorter list", async () => {
    rows = Array.from({ length: 1000 }, (_, i) => row(`R${i}`, "DATA_CHANGE", `Motivo ${i}`));
    const { values, error } = await getOfferedEventReasons();
    expect(error).toContain("req-1");
    expect(queryErrorMessage).toHaveBeenCalledWith("event_reasons.read_offered_truncated");
    expect(values[reasonsKey("personal")]).toEqual([]);
  });
});

describe("getEventReasonLabeler", () => {
  it("reads every reason, with no filter", async () => {
    await getEventReasonLabeler();
    expect(filters).toEqual([]);
  });

  it("the label of any stored code, inactive or without an event included; an unknown code as it is", async () => {
    const { label } = await getEventReasonLabeler();
    expect(label("OLD")).toBe("Ya no se usa");
    expect(label("Legado")).toBe("Legado");
    expect(label("NOT_A_REASON")).toBe("NOT_A_REASON");
  });

  it("the person's locale when the reason has it, es-MX when not", async () => {
    const { label } = await getEventReasonLabeler("en-US");
    expect(label("ADDRESS")).toBe("Address change");
    expect(label("PROMOTION")).toBe("Promoción");
    const { values } = await getOfferedEventReasons("en-US");
    expect(values[reasonsKey("personal")]![0].label).toBe("Address change");
  });

  it("a failed read is an error with the request id; a stored code then shows as it is", async () => {
    readError = { message: "boom" };
    const { label, error } = await getEventReasonLabeler();
    expect(error).toContain("req-1");
    expect(label("PROMOTION")).toBe("PROMOTION");
  });

  it("a row of another shape, or an event that is no ec_event value, is an error, never a guess", async () => {
    rows = [{ code: "X" }];
    expect((await getEventReasonLabeler()).error).toContain("req-1");
    expect(queryErrorMessage).toHaveBeenCalledWith("event_reasons.read_all_shape");
    rows = [row("ODD", "PAYCHANGE", "Raro")];
    expect((await getEventReasonLabeler()).error).toContain("req-1");
  });
});
