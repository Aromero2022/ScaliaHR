import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D66 (Phase 11 PR 5c, decision 10): what each EC form offers from the
 * tenant's event reasons, and the label of a stored code. The rows come from
 * a stub of PostgREST; RLS and the database's event check are tested against
 * the local database (__tests__/integration).
 */

let rows: unknown;
let readError: { message: string } | null;
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    from: (table: string) => {
      if (table !== "event_reasons") throw new Error(`unexpected table ${table}`);
      return { select: () => ({ order: async () => ({ data: rows, error: readError }) }) };
    },
  }),
}));
const queryErrorMessage = vi.fn(async (event: string) => `No se pudo leer (${event}). Código: req-1`);
vi.mock("@/lib/errors/query-error", () => ({ queryErrorMessage: (event: string) => queryErrorMessage(event) }));

import { EVENT_REASON_FORMS, EC_EVENTS, eventFitsForm, reasonsKey } from "@/lib/event-reasons/forms";
import { getEventReasons } from "@/lib/event-reasons/read";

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
      for (const event of ["HIRE", "REHIRE", "TERMINATION"]) expect(eventFitsForm(form, event)).toBe(false);
    }
  });
});

describe("getEventReasons", () => {
  it("each form gets the active reasons of its events, with their validity, by label", async () => {
    const { values, error } = await getEventReasons();
    expect(error).toBeNull();
    const codes = (form: "job" | "compensation" | "personal") => values[reasonsKey(form)]!.map((o) => o.code);
    expect(codes("job")).toEqual(["ADDRESS", "PROMOTION", "ENDED", "TRANSFER"]);
    expect(codes("compensation")).toEqual(["ADDRESS", "PROMOTION", "ANNUAL_REVIEW", "ENDED"]);
    expect(codes("personal")).toEqual(["ADDRESS"]);
    // The validity travels with the option: the form offers those valid on the date the person chose.
    expect(values[reasonsKey("job")]!.find((o) => o.code === "ENDED")).toEqual({ code: "ENDED", label: "Terminado", start: "1900-01-01", end: "2020-12-31" });
  });

  it("the label of any stored code, inactive or without an event included; an unknown code as it is", async () => {
    const { label } = await getEventReasons();
    expect(label("OLD")).toBe("Ya no se usa");
    expect(label("Legado")).toBe("Legado");
    expect(label("NOT_A_REASON")).toBe("NOT_A_REASON");
  });

  it("the person's locale when the reason has it, es-MX when not", async () => {
    const { label, values } = await getEventReasons("en-US");
    expect(label("ADDRESS")).toBe("Address change");
    expect(label("PROMOTION")).toBe("Promoción");
    expect(values[reasonsKey("personal")]![0].label).toBe("Address change");
  });

  it("a failed read is an error with the request id and offers nothing, never an empty list that looks fine", async () => {
    readError = { message: "boom" };
    const { values, error } = await getEventReasons();
    expect(error).toContain("req-1");
    expect(values[reasonsKey("job")]).toEqual([]);
  });

  it("a row of another shape is an error, never a guess", async () => {
    rows = [{ code: "X" }];
    const { error } = await getEventReasons();
    expect(error).toContain("req-1");
    expect(queryErrorMessage).toHaveBeenCalledWith("event_reasons.read_shape");
  });
});
