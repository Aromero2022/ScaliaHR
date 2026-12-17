// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 7): the profile's job and compensation changes in their dialog. The
 * action renders the profile again no more: a saved change loads the page in
 * full at once (fullReload), with its message to be said after the load, and
 * the form sends nothing more. An error stays in the dialog, in a live region
 * that is always there (role="alert"), and nothing reloads.
 */

const createJobChange = vi.fn();
const createCompensationChange = vi.fn();
const loadActionOptions = vi.fn();
const fullReload = vi.fn();
vi.mock("@/app/(protected)/employees/[id]/actions", () => ({
  createJobChange: (...a: unknown[]) => createJobChange(...a),
  createCompensationChange: (...a: unknown[]) => createCompensationChange(...a),
  loadActionOptions: (...a: unknown[]) => loadActionOptions(...a),
}));
vi.mock("@/lib/navigation/full-reload", () => ({ fullReload: (notice?: string) => fullReload(notice) }));
vi.mock("@/components/personal-info-steps", () => ({ PersonalInfoSteps: () => null }));

import ActionModal, { type ActionKind } from "@/components/action-modal";
import { messages } from "@/lib/i18n/es-MX";
import { BASE_EC_FORM_CONFIGS, type EcFormConfigs } from "@/lib/ec/form-config";
import type { EcFormAccess } from "@/lib/ec/field-access";
import type { RecordPeriod } from "@/app/(protected)/employees/[id]/actions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const v = (code: string, label: string, start = "1900-01-01", end: string | null = null) => ({ code, label, start, end });
// D65 (PR 4b): the picklists the server sends; a value outside its validity is not offered.
const PICKLISTS = {
  // D66 (PR 5c): each form's reasons travel under their own key, those of the form's events only (getOfferedEventReasons).
  "event_reason:job": [v("DATA_CHANGE", "Cambio de datos"), v("PROMOTION", "Promoción"), v("OLD", "Ya no vigente", "1900-01-01", "2020-12-31")],
  "event_reason:compensation": [v("DATA_CHANGE", "Cambio de datos"), v("PROMOTION", "Promoción"), v("PAY_CHANGE", "Ajuste salarial")],
  "event_reason:personal": [v("DATA_CHANGE", "Cambio de datos")],
  country: [v("MX", "México"), v("US", "Estados Unidos")],
  currency: [v("MXN", "Peso mexicano"), v("USD", "Dólar estadounidense")],
  pay_group: [v("BIWEEKLY", "Nómina quincenal")],
  gender: [v("F", "Femenino")],
  marital_status: [v("SINGLE", "Soltero(a)")],
};

// D73: what RBP lets the actor see and edit; these tests' actor sees and edits every field.
const every = (...columns: string[]) => ({ visible: columns, editable: columns });
const ACCESS: EcFormAccess = {
  job: every("department_id", "job_classification_id", "job_title", "location_id", "manager_id", "position_id"),
  compensation: every("base_salary", "bonus_target", "currency", "frequency", "pay_group"),
  personal: every("first_name", "last_name", "country"),
};

// PR B of PR 127: no record after the dialog's date; a change on it stays open.
const NO_PERIODS = { job: null, compensation: null, personal: null };

let container: HTMLElement;
let root: Root;

async function show(action: ActionKind, picklists: Record<string, ReturnType<typeof v>[]> = PICKLISTS, configs: EcFormConfigs = BASE_EC_FORM_CONFIGS) {
  await act(() =>
    root.render(
      createElement(ActionModal, {
        action,
        onClose: () => {},
        employeeId: "e0000000-0000-0000-0000-000000000013",
        today: "2026-12-02",
        employeeName: "Patricia Castro",
        positions: [],
        departments: [],
        jobClassifications: [],
        managers: [],
        locations: [],
        currentJob: null,
        currentPay: null,
        currentPersonal: null,
        picklists,
        currentCodes: {},
        configs,
        access: ACCESS,
        periods: NO_PERIODS,
      }),
    ),
  );
}
const field = (name: string) => container.querySelector<HTMLInputElement>(`[name='${name}']`)!;
const select = (name: string) => container.querySelector<HTMLSelectElement>(`select[name='${name}']`)!;
const submitButton = () => container.querySelector<HTMLButtonElement>("button[type='submit']")!;
const region = (role: "alert" | "status") => container.querySelector(`dialog [role='${role}']`)?.textContent ?? null;

async function send() {
  await act(async () => container.querySelector("form")!.requestSubmit());
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  });
  proto.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the profile's changes load the page in full once saved (D59, PR 7)", () => {
  it("a saved job change: its message, the page loaded at once with it, and nothing more is sent", async () => {
    createJobChange.mockResolvedValue({ success: true, data: { id: "rec-1", pending: false } });
    await show("job");
    // The live regions are there before anything is said.
    expect(region("alert")).toBe("");
    expect(region("status")).toBe("");
    field("jobTitle").value = "Líder técnica";
    select("eventReason").value = "PROMOTION";
    await send();
    expect(createJobChange).toHaveBeenCalledWith(expect.objectContaining({ userId: "e0000000-0000-0000-0000-000000000013", jobTitle: "Líder técnica", eventReason: "PROMOTION" }));
    expect(region("status")).toBe("Cambio de puesto registrado");
    expect(fullReload).toHaveBeenCalledTimes(1);
    expect(fullReload).toHaveBeenCalledWith("Cambio de puesto registrado");
    expect(submitButton().disabled).toBe(true);
  });

  it("a saved compensation change, the same", async () => {
    createCompensationChange.mockResolvedValue({ success: true, data: { id: "rec-2", pending: false } });
    await show("compensation");
    field("baseSalary").value = "50000";
    select("eventReason").value = "PAY_CHANGE";
    await send();
    expect(fullReload).toHaveBeenCalledWith("Cambio de compensación registrado");
    expect(submitButton().disabled).toBe(true);
  });

  it("a job change sent for approval says so (D66, PR 5h)", async () => {
    createJobChange.mockResolvedValue({ success: true, data: { id: "req-1", pending: true } });
    await show("job");
    field("jobTitle").value = "Líder técnica";
    select("eventReason").value = "PROMOTION";
    await send();
    expect(region("status")).toBe(messages.ecPending.jobSent);
    expect(fullReload).toHaveBeenCalledWith(messages.ecPending.jobSent);
  });

  it("a pay change sent for approval says so", async () => {
    createCompensationChange.mockResolvedValue({ success: true, data: { id: "req-2", pending: true } });
    await show("compensation");
    field("baseSalary").value = "50000";
    select("eventReason").value = "PAY_CHANGE";
    await send();
    expect(region("status")).toBe(messages.ecPending.compensationSent);
    expect(fullReload).toHaveBeenCalledWith(messages.ecPending.compensationSent);
  });

  it("an error stays in the dialog as an alert with its request id; nothing reloads and it can be sent again", async () => {
    createCompensationChange.mockResolvedValue({ success: false, error: "No se pudo registrar el cambio. Código: req-2" });
    await show("compensation");
    field("baseSalary").value = "50000";
    select("eventReason").value = "PAY_CHANGE";
    await send();
    expect(region("alert")).toBe("No se pudo registrar el cambio. Código: req-2");
    expect(region("status")).toBe("");
    expect(fullReload).not.toHaveBeenCalled();
    expect(submitButton().disabled).toBe(false);
  });
});

describe("each form offers the reasons of its events (D66, PR 5c)", () => {
  const codes = () => [...select("eventReason").options].map((o) => o.value).filter(Boolean);

  it("the job change offers the job form's reasons, never the pay form's", async () => {
    await show("job");
    expect(codes()).toEqual(["DATA_CHANGE", "PROMOTION"]);
    expect(codes()).not.toContain("PAY_CHANGE");
  });

  it("the compensation change offers the pay form's reasons", async () => {
    await show("compensation");
    expect(codes()).toEqual(["DATA_CHANGE", "PROMOTION", "PAY_CHANGE"]);
  });
});

describe("a value picked, then left out by a new effective date (D65, PR 4b)", () => {
  // React listens to the native value setter and the input event, as a person typing does.
  const setValue = async (el: HTMLInputElement | HTMLSelectElement, value: string) => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
  };
  const options = () => [...select("eventReason").options].map((o) => `${o.value}=${o.textContent}`);

  it("stays picked and listed as not valid on that date, never blank without a word", async () => {
    await show("job");
    expect(options()).not.toContain("OLD=Ya no vigente");
    await setValue(field("startDate"), "2019-06-01");
    expect(options()).toContain("OLD=Ya no vigente");
    await setValue(select("eventReason"), "OLD");

    await setValue(field("startDate"), "2026-12-02");
    expect(select("eventReason").value).toBe("OLD");
    expect(options()).toContain("OLD=Ya no vigente (no vigente en la fecha efectiva)");
    // The others are offered as before, and choosing one of them drops the mark.
    await setValue(select("eventReason"), "PROMOTION");
    expect(options()).not.toContain("OLD=Ya no vigente (no vigente en la fecha efectiva)");
    expect(options().filter((o) => o.startsWith("OLD="))).toEqual([]);
  });
});

describe("the reason field (D66, PR 5c)", () => {
  const describedBy = (el: Element) =>
    (el.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent);

  it("a refused reason is the field's error: marked invalid, described, focused; the alert says to check the fields", async () => {
    createCompensationChange.mockResolvedValue({ success: false, error: "Ese motivo no corresponde a este cambio. Elige otro de la lista.", field: "eventReason" });
    await show("compensation");
    field("baseSalary").value = "50000";
    select("eventReason").value = "PROMOTION";
    await send();
    expect(region("alert")).toBe("Revisa los campos marcados.");
    expect(select("eventReason").getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(select("eventReason"))).toEqual(["Ese motivo no corresponde a este cambio. Elige otro de la lista."]);
    expect(document.activeElement).toBe(select("eventReason"));
    expect(fullReload).not.toHaveBeenCalled();
    // The error is the field's description, not part of its name: the <label> holds the label only.
    expect(select("eventReason").labels?.[0]?.textContent).toBe("Motivo *");
    // Picking another reason clears the error, as in the personal data form.
    select("eventReason").value = "TRANSFER";
    await act(async () => {
      select("eventReason").dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select("eventReason").hasAttribute("aria-invalid")).toBe(false);
    expect(select("eventReason").hasAttribute("aria-describedby")).toBe(false);
  });

  it("an error of no field stays in the alert, and the reason is not marked", async () => {
    createJobChange.mockResolvedValue({ success: false, error: "No se pudo guardar. Código: req-1" });
    await show("job");
    field("jobTitle").value = "Líder técnica";
    select("eventReason").value = "PROMOTION";
    await send();
    expect(region("alert")).toBe("No se pudo guardar. Código: req-1");
    expect(select("eventReason").hasAttribute("aria-invalid")).toBe(false);
  });

  it("an empty reason list says why, tied to the field; a list with reasons says nothing", async () => {
    await show("job", { ...PICKLISTS, "event_reason:job": [] });
    expect(select("eventReason").options).toHaveLength(1);
    expect(describedBy(select("eventReason"))).toEqual([
      "No hay motivos activos para este cambio en la fecha efectiva. Pide a quien administra los motivos del evento que active uno.",
    ]);
    await show("compensation");
    expect(select("eventReason").hasAttribute("aria-describedby")).toBe(false);
  });
});

describe("the tenant's published configuration (D66, PR 5e)", () => {
  /** A configuration with these settings changed, as the server sends it. */
  function configured(base: EcFormConfigs["job"], changes: Record<string, Partial<EcFormConfigs["job"]["fields"][string]>>): EcFormConfigs["job"] {
    const fields = { ...base.fields };
    for (const [code, change] of Object.entries(changes)) fields[code] = { ...fields[code], ...change };
    return { ...base, version: 2, fields };
  }
  const labelOf = (name: string) => container.querySelector(`[name='${name}']`)?.closest("label")?.querySelector("span")?.textContent ?? null;

  it("the job change shows the tenant's labels, leaves out a hidden field and asks for a required one; the hidden one keeps its value", async () => {
    createJobChange.mockResolvedValue({ success: true, data: { id: "rec-3", pending: false } });
    const job = configured(BASE_EC_FORM_CONFIGS.job, {
      department: { labelEs: "Área" },
      location: { visible: false },
      job_classification: { required: true, visible: true },
    });
    await act(() =>
      root.render(
        createElement(ActionModal, {
          action: "job",
          onClose: () => {},
          employeeId: "e0000000-0000-0000-0000-000000000013",
          today: "2026-12-02",
          employeeName: "Patricia Castro",
          positions: [],
          departments: [{ id: "d1", label: "Ventas" }],
          jobClassifications: [{ id: "c1", label: "Analista" }],
          managers: [],
          locations: [{ id: "l1", label: "CDMX" }],
          currentJob: { jobTitle: "Analista", positionId: null, departmentId: "d1", jobClassificationId: "c1", managerId: null, locationId: "l1" },
          currentPay: null,
          currentPersonal: null,
          picklists: PICKLISTS,
          currentCodes: {},
          configs: { ...BASE_EC_FORM_CONFIGS, job },
          access: ACCESS,
          periods: NO_PERIODS,
        }),
      ),
    );
    expect(labelOf("departmentId")).toBe("Área");
    expect(labelOf("jobTitle")).toContain("Título del Puesto");
    expect(container.querySelector("[name='locationId']")).toBeNull();
    expect(select("jobClassificationId").required).toBe(true);
    expect(labelOf("jobClassificationId")).toContain("*");

    select("eventReason").value = "PROMOTION";
    await send();
    // Not in the form, so nothing is sent for it: the server keeps the location in force.
    expect(createJobChange.mock.calls[0][0].locationId).toBeUndefined();
    expect(createJobChange.mock.calls[0][0]).toMatchObject({ jobTitle: "Analista", eventReason: "PROMOTION" });
  });

  it("the compensation change leaves out a hidden bonus without clearing it, and marks a required pay group", async () => {
    createCompensationChange.mockResolvedValue({ success: true, data: { id: "rec-4", pending: false } });
    const compensation = configured(BASE_EC_FORM_CONFIGS.compensation, {
      bonus_target: { visible: false },
      pay_group: { required: true, visible: true, labelEs: "Nómina" },
    });
    await show("compensation", PICKLISTS, { ...BASE_EC_FORM_CONFIGS, compensation });
    expect(container.querySelector("[name='bonusTargetPct']")).toBeNull();
    expect(select("payGroup").required).toBe(true);
    expect(container.querySelector(`label[for='${select("payGroup").id}']`)?.textContent).toContain("Nómina");
    field("baseSalary").value = "50000";
    select("payGroup").value = "BIWEEKLY";
    select("eventReason").value = "PAY_CHANGE";
    await send();
    expect(createCompensationChange.mock.calls[0][0].bonusTargetPct).toBeUndefined();
    expect(createCompensationChange.mock.calls[0][0]).toMatchObject({ payGroup: "BIWEEKLY", eventReason: "PAY_CHANGE" });
  });

  it("with no configuration published, the platform's labels, as before", async () => {
    await show("compensation");
    expect(container.querySelector("[name='bonusTargetPct']")).not.toBeNull();
    expect(labelOf("bonusTargetPct")).toBe("Bono Objetivo (%)");
    expect(select("payGroup").required).toBe(false);
  });
});

describe("fields the actor may see but not edit, or not see at all (D73, PR 127)", () => {
  const readOnlyInput = (label: string) =>
    [...container.querySelectorAll<HTMLInputElement>("input[readonly]")].find((i) => container.querySelector(`label[for='${i.id}']`)?.textContent === label) ?? null;

  async function showJob(access: EcFormAccess, currentJob = { jobTitle: "Analista", positionId: "p1", departmentId: "d1", jobClassificationId: null, managerId: "m1", locationId: null }) {
    await act(() =>
      root.render(
        createElement(ActionModal, {
          action: "job",
          onClose: () => {},
          employeeId: "e0000000-0000-0000-0000-000000000013",
          today: "2026-12-02",
          employeeName: "Patricia Castro",
          positions: [{ id: "p1", label: "Analista (P-1)" }],
          departments: [{ id: "d1", label: "Ventas" }],
          jobClassifications: [],
          managers: [{ id: "m1", label: "Laura Méndez" }],
          locations: [],
          currentJob,
          currentPay: null,
          currentPersonal: null,
          picklists: PICKLISTS,
          currentCodes: {},
          configs: BASE_EC_FORM_CONFIGS,
          access,
          periods: NO_PERIODS,
        }),
      ),
    );
  }

  it("a field seen but not editable shows its value in force by name, read only, described and reachable; it is never sent", async () => {
    createJobChange.mockResolvedValue({ success: true, data: { id: "rec-5", pending: false } });
    await showJob({
      ...ACCESS,
      job: { visible: ["department_id", "job_classification_id", "job_title", "location_id", "manager_id"], editable: ["job_title", "location_id"] },
    });
    // The manager is seen, not edited: its name, in an input with no name (never in the form's data).
    const manager = readOnlyInput("Manager")!;
    expect(manager.value).toBe("Laura Méndez");
    expect(manager.name).toBe("");
    expect(manager.readOnly).toBe(true);
    expect(manager.tabIndex).not.toBe(-1);
    expect(document.getElementById(manager.getAttribute("aria-describedby")!)!.textContent).toBe(messages.ecFields.readOnlyHint);
    expect(container.querySelector("select[name='managerId']")).toBeNull();
    // Without a value in force, it says so instead of an empty box.
    expect(readOnlyInput("Clasificación")?.value).toBe(messages.ecFields.readOnlyEmpty);
    // The position is not seen: not in the dialog at all, not even read only.
    expect(container.querySelector("select[name='positionId']")).toBeNull();
    expect(readOnlyInput("Posición")).toBeNull();
    expect(container.textContent).not.toContain("Analista (P-1)");

    select("eventReason").value = "PROMOTION";
    await send();
    const sent = createJobChange.mock.calls[0][0];
    expect(sent.managerId).toBeUndefined();
    expect(sent.positionId).toBeUndefined();
    expect(sent.departmentId).toBeUndefined();
    expect(sent).toMatchObject({ jobTitle: "Analista", eventReason: "PROMOTION" });
  });

  it("a job title the actor may not edit is shown read only and not sent, so the server keeps the one in force", async () => {
    createJobChange.mockResolvedValue({ success: true, data: { id: "rec-6", pending: false } });
    await showJob({ ...ACCESS, job: { visible: ["job_title", "manager_id"], editable: ["manager_id"] } });
    expect(container.querySelector("input[name='jobTitle']")).toBeNull();
    expect(readOnlyInput("Título del Puesto")?.value).toBe("Analista");
    select("managerId").value = "";
    select("eventReason").value = "PROMOTION";
    await send();
    expect(createJobChange.mock.calls[0][0].jobTitle).toBeUndefined();
    // An editable list emptied is still cleared.
    expect(createJobChange.mock.calls[0][0].managerId).toBeNull();
  });

  it("salary and currency the actor may not edit show their values in force and are not sent", async () => {
    createCompensationChange.mockResolvedValue({ success: true, data: { id: "rec-7", pending: false } });
    await act(() =>
      root.render(
        createElement(ActionModal, {
          action: "compensation",
          onClose: () => {},
          employeeId: "e0000000-0000-0000-0000-000000000013",
          today: "2026-12-02",
          employeeName: "Patricia Castro",
          positions: [],
          departments: [],
          jobClassifications: [],
          managers: [],
          locations: [],
          currentJob: null,
          currentPay: { baseSalary: 25000, frequency: "biweekly", bonusTargetPct: 10 },
          currentPersonal: null,
          picklists: PICKLISTS,
          currentCodes: { currency: { code: "MXN", label: "Peso mexicano" } },
          configs: BASE_EC_FORM_CONFIGS,
          access: { ...ACCESS, compensation: { visible: ["base_salary", "bonus_target", "currency", "frequency"], editable: ["bonus_target"] } },
          periods: NO_PERIODS,
        }),
      ),
    );
    expect(container.querySelector("[name='baseSalary']")).toBeNull();
    expect(container.querySelector("[name='currency']")).toBeNull();
    expect(container.querySelector("[name='payFrequency']")).toBeNull();
    const values = [...container.querySelectorAll<HTMLInputElement>("input[readonly]")].map((i) => i.value);
    expect(values).toEqual(["25000", "Peso mexicano", "Quincenal"]);
    // The pay group is not seen: not in the dialog.
    expect(container.querySelector("[name='payGroup']")).toBeNull();
    field("bonusTargetPct").value = "12";
    select("eventReason").value = "PAY_CHANGE";
    await send();
    const sent = createCompensationChange.mock.calls[0][0];
    expect(sent.baseSalary).toBeUndefined();
    expect(sent.currency).toBeUndefined();
    expect(sent.payFrequency).toBeUndefined();
    expect(sent.payGroup).toBeUndefined();
    expect(sent).toMatchObject({ bonusTargetPct: 12, eventReason: "PAY_CHANGE" });
  });

  it("a block the actor may not write offers no form and says why", async () => {
    await show("compensation");
    expect(container.querySelector("form")).not.toBeNull();
    await act(() => root.unmount());
    root = createRoot(container);
    await act(() =>
      root.render(
        createElement(ActionModal, {
          action: "compensation",
          onClose: () => {},
          employeeId: "e0000000-0000-0000-0000-000000000013",
          today: "2026-12-02",
          employeeName: "Patricia Castro",
          positions: [],
          departments: [],
          jobClassifications: [],
          managers: [],
          locations: [],
          currentJob: null,
          currentPay: null,
          currentPersonal: null,
          picklists: PICKLISTS,
          currentCodes: {},
          configs: BASE_EC_FORM_CONFIGS,
          access: { ...ACCESS, compensation: null },
          periods: NO_PERIODS,
        }),
      ),
    );
    expect(container.querySelector("form")).toBeNull();
    expect(region("alert")).toBe(messages.ecFields.formNotPermitted);
    expect(createCompensationChange).not.toHaveBeenCalled();
  });
});

describe("the values in force on the dialog's date (PR B of PR 127)", () => {
  // React listens to the native value setter and the input event, as a person typing does.
  const setValue = async (el: HTMLInputElement | HTMLSelectElement, value: string) => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
  };
  const wait = async (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const describedBy = (el: Element) =>
    (el.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent);
  const busy = () => container.querySelector("[aria-busy='true']");
  /** The text right after the button that sends: why it waits (HeldReason); null when nothing follows it. */
  const heldReason = () => {
    const next = submitButton().nextElementSibling;
    return next instanceof HTMLParagraphElement && next.getAttribute("role") === null ? next.textContent : null;
  };
  const announced = () => container.querySelector("form [role='status']")?.textContent ?? null;

  const MANAGERS = [
    { id: "m1", label: "Laura Méndez" },
    { id: "m2", label: "Óscar Ruiz" },
  ];
  const JOB_ON_OPEN = { jobTitle: "Analista", positionId: null, departmentId: null, jobClassificationId: null, managerId: "m1", locationId: null };
  const UNTIL = { lastDay: "28 feb 2027", nextStart: "1 mar 2027" };
  /** The options the server sends for another date: the record in force there, and until when it applies. */
  const onAnotherDate = (job: typeof JOB_ON_OPEN, period: RecordPeriod | null) => ({
    success: true,
    data: {
      positions: [],
      departments: [],
      jobClassifications: [],
      managers: MANAGERS,
      locations: [],
      employeeName: "Patricia Castro",
      picklists: PICKLISTS,
      current: {},
      currentJob: job,
      currentPay: null,
      currentPersonal: null,
      access: ACCESS,
      configs: BASE_EC_FORM_CONFIGS,
      periods: { ...NO_PERIODS, job: period },
    },
  });

  async function showJob(period: RecordPeriod | null = null) {
    await act(() =>
      root.render(
        createElement(ActionModal, {
          action: "job",
          onClose: () => {},
          employeeId: "e0000000-0000-0000-0000-000000000013",
          today: "2026-12-02",
          employeeName: "Patricia Castro",
          positions: [],
          departments: [],
          jobClassifications: [],
          managers: MANAGERS,
          locations: [],
          currentJob: JOB_ON_OPEN,
          currentPay: null,
          currentPersonal: null,
          picklists: PICKLISTS,
          currentCodes: {},
          configs: BASE_EC_FORM_CONFIGS,
          access: ACCESS,
          periods: { ...NO_PERIODS, job: period },
        }),
      ),
    );
  }

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opening reads nothing: the dialog starts from today's values, sent with the menu's options", async () => {
    await showJob();
    await wait(2000);
    expect(loadActionOptions).not.toHaveBeenCalled();
    expect(field("jobTitle").value).toBe("Analista");
    expect(select("managerId").value).toBe("m1");
  });

  it("a new date is read after a pause, once; the fields show the values in force there, and what the person typed stays", async () => {
    loadActionOptions.mockResolvedValue(onAnotherDate({ ...JOB_ON_OPEN, jobTitle: "Analista Sr.", managerId: "m2" }, { beforeFirst: false, until: UNTIL }));
    await showJob();
    // The person changed the title before changing the date: their text stays; the manager, untouched, follows the date.
    await setValue(field("jobTitle"), "Líder técnica");
    await setValue(field("startDate"), "2027-01");
    await setValue(field("startDate"), "2027-01-15");
    expect(busy()).not.toBeNull();
    expect(submitButton().disabled).toBe(true);
    expect(describedBy(field("startDate"))).toEqual([messages.ecFields.reloading]);
    expect(heldReason()).toBe(messages.ecFields.reloading);
    await wait(399);
    expect(loadActionOptions).not.toHaveBeenCalled();
    await wait(1);
    expect(loadActionOptions).toHaveBeenCalledTimes(1);
    expect(loadActionOptions).toHaveBeenCalledWith({ employeeId: "e0000000-0000-0000-0000-000000000013", on: "2027-01-15" });
    expect(busy()).toBeNull();
    expect(field("jobTitle").value).toBe("Líder técnica");
    expect(select("managerId").value).toBe("m2");
    // «Aplica hasta»: the date's description, and what a screen reader hears.
    const until = messages.ecFields.appliesUntil(UNTIL.lastDay, UNTIL.nextStart);
    expect(until).toBe("Aplica hasta el 28 feb 2027; el 1 mar 2027 empieza el registro siguiente, que conserva sus valores.");
    expect(describedBy(field("startDate"))).toEqual([until]);
    expect(announced()).toBe(`${messages.ecFields.reloaded} ${until}`);
    expect(submitButton().disabled).toBe(false);
    expect(heldReason()).toBeNull();
  });

  it("the values on the new date are what a field left as it started compares with, so it sends nothing", async () => {
    createJobChange.mockResolvedValue({ success: true, data: { id: "rec-8", pending: false } });
    loadActionOptions.mockResolvedValue(onAnotherDate({ ...JOB_ON_OPEN, managerId: "m2" }, null));
    await showJob();
    await setValue(field("startDate"), "2027-01-15");
    await wait(400);
    select("eventReason").value = "PROMOTION";
    await send();
    const sent = createJobChange.mock.calls[0][0];
    // The manager in force on 2027-01-15 is m2, shown and left as it started: the server carries it.
    expect(sent.managerId).toBeUndefined();
    expect(sent).toMatchObject({ startDate: "2027-01-15", jobTitle: "Analista" });
  });

  it("only the last of several quick dates is read, and an answer for a date already left is dropped", async () => {
    let answer: (v: unknown) => void = () => {};
    loadActionOptions.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    loadActionOptions.mockResolvedValueOnce(onAnotherDate({ ...JOB_ON_OPEN, managerId: "m2" }, null));
    await showJob();
    await setValue(field("startDate"), "2027-01-10");
    await setValue(field("startDate"), "2027-01-11");
    await wait(400);
    expect(loadActionOptions).toHaveBeenCalledTimes(1);
    expect(loadActionOptions).toHaveBeenLastCalledWith(expect.objectContaining({ on: "2027-01-11" }));
    // Another date while that read is on its way: its answer is dropped when it arrives.
    await setValue(field("startDate"), "2027-02-01");
    await act(async () => answer(onAnotherDate({ ...JOB_ON_OPEN, jobTitle: "Ya no", managerId: "m1" }, null)));
    expect(field("jobTitle").value).toBe("Analista");
    await wait(400);
    expect(loadActionOptions).toHaveBeenLastCalledWith(expect.objectContaining({ on: "2027-02-01" }));
    expect(select("managerId").value).toBe("m2");
  });

  it("a year still being typed (0002-…, 0202-…) is not read, and a date emptied drops the read on its way", async () => {
    loadActionOptions.mockResolvedValue(onAnotherDate({ ...JOB_ON_OPEN, jobTitle: "Ya no", managerId: "m2" }, null));
    await showJob();
    // What a date input yields while the year 2027 is typed digit by digit.
    for (const partial of ["0002-01-15", "0020-01-15", "0202-01-15"]) {
      await setValue(field("startDate"), partial);
      await wait(400);
    }
    expect(loadActionOptions).not.toHaveBeenCalled();
    expect(busy()).toBeNull();
    expect(describedBy(field("startDate"))).toEqual([]);
    // The values shown are today's, not the date's in the field: nothing can be sent, and the button says why.
    expect(submitButton().disabled).toBe(true);
    expect(heldReason()).toBe(messages.ecFields.dateIncomplete);
    await setValue(field("startDate"), "2027-01-15");
    await setValue(field("startDate"), "");
    await wait(1000);
    expect(loadActionOptions).not.toHaveBeenCalled();
    expect(busy()).toBeNull();
    expect(field("jobTitle").value).toBe("Analista");
    expect(submitButton().disabled).toBe(true);
    // Back on the date shown: the form can be sent again.
    await setValue(field("startDate"), "2026-12-02");
    expect(submitButton().disabled).toBe(false);
    expect(heldReason()).toBeNull();
  });

  it("back to the date shown before the read: nothing is read and the form can be sent", async () => {
    await showJob();
    await setValue(field("startDate"), "2027-01-15");
    await setValue(field("startDate"), "2026-12-02");
    await wait(1000);
    expect(loadActionOptions).not.toHaveBeenCalled();
    expect(submitButton().disabled).toBe(false);
  });

  it("a date before the person's first record is the date's error, and nothing can be sent", async () => {
    loadActionOptions.mockResolvedValue(onAnotherDate({ ...JOB_ON_OPEN }, { beforeFirst: true, until: { lastDay: "2 mar 2025", nextStart: "3 mar 2025" } }));
    await showJob();
    await setValue(field("startDate"), "2025-01-01");
    await wait(400);
    expect(field("startDate").getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(field("startDate"))).toEqual([messages.ecFields.beforeFirstRecord("3 mar 2025")]);
    expect(submitButton().disabled).toBe(true);
    // The disabled button cannot take the focus to say why: the reason is shown next to it.
    expect(heldReason()).toBe(messages.ecFields.beforeFirstRecord("3 mar 2025"));
    select("eventReason").value = "PROMOTION";
    await send();
    expect(createJobChange).not.toHaveBeenCalled();
  });

  it("a read that fails is the date's error, with the request id, and nothing can be sent until another date reads", async () => {
    loadActionOptions.mockResolvedValueOnce({ success: false, error: "No se pudo cargar. Código: req-9" });
    loadActionOptions.mockRejectedValueOnce(new Error("network"));
    await showJob();
    await setValue(field("startDate"), "2027-01-15");
    await wait(400);
    expect(describedBy(field("startDate"))).toEqual(["No se pudo cargar. Código: req-9"]);
    expect(announced()).toBe("No se pudo cargar. Código: req-9");
    expect(submitButton().disabled).toBe(true);
    expect(heldReason()).toBe("No se pudo cargar. Código: req-9");
    // A thrown action (network) says our own text, never the error's. While the new date reads, the error of the
    // one before is gone.
    await setValue(field("startDate"), "2027-01-16");
    expect(describedBy(field("startDate"))).toEqual([messages.ecFields.reloading]);
    await wait(400);
    expect(describedBy(field("startDate"))).toEqual([messages.ecFields.reloadFailed]);
    expect(submitButton().disabled).toBe(true);
  });

  it("a date opened before the first record (an employee who starts later) says so at once", async () => {
    await showJob({ beforeFirst: true, until: { lastDay: "31 dic 2026", nextStart: "1 ene 2027" } });
    expect(describedBy(field("startDate"))).toEqual([messages.ecFields.beforeFirstRecord("1 ene 2027")]);
    expect(submitButton().disabled).toBe(true);
  });

  it("the field that had the focus keeps it when the fields start again on the new date", async () => {
    loadActionOptions.mockResolvedValue(onAnotherDate({ ...JOB_ON_OPEN, managerId: "m2" }, null));
    await showJob();
    await setValue(field("startDate"), "2027-01-15");
    await act(async () => field("jobTitle").focus());
    await wait(400);
    expect(document.activeElement).toBe(field("jobTitle"));
  });
});
