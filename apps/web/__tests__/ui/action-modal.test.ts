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
const fullReload = vi.fn();
vi.mock("@/app/(protected)/employees/[id]/actions", () => ({
  createJobChange: (...a: unknown[]) => createJobChange(...a),
  createCompensationChange: (...a: unknown[]) => createCompensationChange(...a),
}));
vi.mock("@/lib/navigation/full-reload", () => ({ fullReload: (notice?: string) => fullReload(notice) }));
vi.mock("@/components/personal-info-steps", () => ({ PersonalInfoSteps: () => null }));

import ActionModal, { type ActionKind } from "@/components/action-modal";
import { messages } from "@/lib/i18n/es-MX";
import { BASE_EC_FORM_CONFIGS, type EcFormConfigs } from "@/lib/ec/form-config";
import type { EcFormAccess } from "@/lib/ec/field-access";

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
        }),
      ),
    );
    expect(container.querySelector("form")).toBeNull();
    expect(region("alert")).toBe(messages.ecFields.formNotPermitted);
    expect(createCompensationChange).not.toHaveBeenCalled();
  });
});
