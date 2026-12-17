// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 9c PR 6d: the steps of "Actualizar información personal" in a DOM. The
 * focus goes to each step's title on a step change (not on open), a step only
 * goes forward with valid fields, the errors are announced and shown next to
 * each field, and the server's errors take the form back to their step. The
 * keyboard, the native <dialog> and reduced motion are checked in Chromium on
 * the production image (e2e).
 */

const mockSave = vi.fn();
vi.mock("@/app/(protected)/employees/[id]/actions", () => ({
  createPersonalInfoChange: (...args: unknown[]) => mockSave(...args),
}));
// D59 (PR 7): after a saved change the profile loads in full (the action revalidates no path).
const mockReload = vi.fn();
vi.mock("@/lib/navigation/full-reload", () => ({ fullReload: (notice?: string) => mockReload(notice) }));

import { PersonalInfoSteps } from "@/components/personal-info-steps";
import { messages } from "@/lib/i18n/es-MX";
import { baseConfig, type ObjectConfig } from "@/lib/mdf/config";
import type { FieldAccess } from "@/lib/ec/field-access";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const t = messages.personalInfoForm;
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

// D73: these tests' actor sees and edits every field of the person.
const PERSONAL_COLUMNS = [
  "first_name", "middle_name", "last_name", "date_of_birth", "gender", "marital_status", "nationality", "national_id", "tax_id", "phone",
  "personal_email", "address_line1", "address_line2", "city", "state", "postal_code", "country", "emergency_contact_name", "emergency_contact_phone",
];
const EVERY: FieldAccess = { visible: PERSONAL_COLUMNS, editable: PERSONAL_COLUMNS };

let container: HTMLElement;
let root: Root;

async function renderSteps(
  current: { firstName: string; lastName: string; taxId?: string; city?: string } | null = { firstName: "Ana", lastName: "López" },
  picklists: Record<string, ReturnType<typeof v>[]> = PICKLISTS,
  config: ObjectConfig = baseConfig("ec_personal_information"),
  access: FieldAccess | null = EVERY,
  // PR B of PR 127: what the dialog says about the date (ActionForm reads the values in force on it).
  onDate: { shownOn?: string; onDateChange?: (value: string) => void; dateHint?: string; dateError?: string; held?: boolean; heldReason?: string; announced?: string } = {},
) {
  await act(async () =>
    root.render(
      createElement(PersonalInfoSteps, {
        employeeId: "e1",
        today: "2026-11-27",
        current,
        blocked: false,
        picklists,
        currentCodes: {},
        config,
        access,
        shownOn: "2026-11-27",
        onDateChange: () => {},
        held: false,
        announced: "",
        ...onDate,
      }),
    ),
  );
}
const visibleStep = () => container.querySelector<HTMLElement>("[data-step]:not([hidden])")!;
const input = (name: string) => container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
const select = (name: string) => container.querySelector<HTMLSelectElement>(`select[name="${name}"]`)!;
const submit = async () => act(async () => container.querySelector("form")!.requestSubmit());
const primaryButtons = () =>
  [...container.querySelectorAll("button")].filter((b) => b.className.includes("bg-accent") && b.className.includes("text-on-accent"));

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

describe("PersonalInfoSteps (9c PR 6d)", () => {
  it("opens on step 1 without moving the focus, with one primary button", async () => {
    await renderSteps();
    expect(visibleStep().dataset.step).toBe("nombre");
    expect(visibleStep().querySelector("h3")!.textContent).toBe(t.stepTitle(1, 3, t.steps.name));
    expect(document.activeElement).toBe(document.body);
    expect(primaryButtons().map((b) => b.textContent)).toEqual([t.next]);
    expect(container.querySelectorAll("[data-step]")).toHaveLength(3);
  });

  it("stays on a step with an empty required field, announces it and marks the field", async () => {
    await renderSteps({ firstName: "", lastName: "López" });
    await submit();
    expect(visibleStep().dataset.step).toBe("nombre");
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t.stepErrors(1));
    expect(input("firstName").getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(input("firstName").getAttribute("aria-describedby")!)!.textContent).toBe(t.required);
    expect(document.activeElement).toBe(input("firstName"));
  });

  it("moves to the next step and focuses its title, keeping what was typed", async () => {
    await renderSteps();
    input("middleName").value = "María";
    await submit();
    expect(visibleStep().dataset.step).toBe("contacto");
    expect(document.activeElement).toBe(visibleStep().querySelector("h3"));
    expect(document.activeElement!.textContent).toBe(t.stepTitle(2, 3, t.steps.contact));
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === t.back)!.click());
    expect(visibleStep().dataset.step).toBe("nombre");
    expect(document.activeElement).toBe(visibleStep().querySelector("h3"));
    expect(input("middleName").value).toBe("María");
  });

  it("rejects a malformed email on its step with the form's own message", async () => {
    await renderSteps();
    await submit();
    input("personalEmail").value = "no-es-correo";
    await submit();
    expect(visibleStep().dataset.step).toBe("contacto");
    expect(document.getElementById(input("personalEmail").getAttribute("aria-describedby")!)!.textContent).toBe(t.invalidEmail);
  });

  it("sends the whole object on the last step and goes back to the step of a server error", async () => {
    mockSave.mockResolvedValue({ success: false, error: t.fixFields, fieldErrors: { personalEmail: t.invalidEmail } });
    await renderSteps();
    await submit();
    input("personalEmail").value = "a@b";
    await submit();
    select("eventReason").value = "DATA_CHANGE";
    expect(primaryButtons().map((b) => b.textContent)).toEqual([t.save]);
    await submit();
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][0]).toMatchObject({ userId: "e1", firstName: "Ana", lastName: "López", personalEmail: "a@b", eventReason: "DATA_CHANGE", country: "MX" });
    expect(visibleStep().dataset.step).toBe("contacto");
    expect(document.activeElement).toBe(visibleStep().querySelector("h3"));
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t.fixFields);
    expect(input("personalEmail").getAttribute("aria-invalid")).toBe("true");
    expect(mockReload).not.toHaveBeenCalled();
  });

  it("shows a failure that no field explains, or an action that throws, and stays open", async () => {
    mockSave.mockResolvedValueOnce({ success: false, error: "Demasiadas solicitudes." });
    await renderSteps();
    await submit();
    await submit();
    select("eventReason").value = "DATA_CHANGE";
    await submit();
    const failure = () => container.querySelectorAll('[role="alert"]')[1]!.textContent;
    expect(failure()).toBe("Demasiadas solicitudes.");
    expect(visibleStep().dataset.step).toBe("domicilio");
    mockSave.mockRejectedValueOnce(new Error("network"));
    await submit();
    expect(failure()).toBe(t.saveFailed);
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(mockReload).not.toHaveBeenCalled();
  });

  it("sends nothing more after a save", async () => {
    mockSave.mockResolvedValue({ success: true, data: { id: "rec-1", pending: false } });
    await renderSteps();
    await submit();
    await submit();
    select("eventReason").value = "DATA_CHANGE";
    await submit();
    await submit();
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it("clears the error count when going back", async () => {
    await renderSteps();
    await submit();
    input("personalEmail").value = "no-es-correo";
    await submit();
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t.stepErrors(1));
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === t.back)!.click());
    expect(visibleStep().dataset.step).toBe("nombre");
    expect(container.querySelector('[role="alert"]')!.textContent).toBe("");
  });

  it("a successful save shows the saved message and loads the profile in full at once, leaving it to be said after the load", async () => {
    mockSave.mockResolvedValue({ success: true, data: { id: "rec-1", pending: false } });
    await renderSteps();
    await submit();
    await submit();
    select("eventReason").value = "DATA_CHANGE";
    await submit();
    expect(container.querySelector('[role="status"]')!.textContent).toBe(t.saved);
    // D59 (PR 7): no timer to outlive the dialog; the notice goes with the reload (fullReload, ReloadNotice).
    expect(mockReload).toHaveBeenCalledTimes(1);
    expect(mockReload).toHaveBeenCalledWith(t.saved);
  });

  it("a change sent for approval says so, not that it was saved (D66, PR 5h)", async () => {
    mockSave.mockResolvedValue({ success: true, data: { id: "req-1", pending: true } });
    await renderSteps();
    await submit();
    await submit();
    select("eventReason").value = "DATA_CHANGE";
    await submit();
    expect(container.querySelector('[role="status"]')!.textContent).toBe(messages.ecPending.personalSent);
    expect(mockReload).toHaveBeenCalledWith(messages.ecPending.personalSent);
  });
});

describe("the reason field (D66, PR 5c)", () => {
  it("an empty reason list says why, tied to the field", async () => {
    await renderSteps(undefined, { ...PICKLISTS, "event_reason:personal": [] });
    const reason = select("eventReason");
    expect(reason.options).toHaveLength(1);
    expect(document.getElementById(reason.getAttribute("aria-describedby")!)!.textContent).toBe(messages.eventReasons.noneOffered);
  });

  it("a list with reasons says nothing more", async () => {
    await renderSteps();
    expect(select("eventReason").hasAttribute("aria-describedby")).toBe(false);
  });
});

describe("the tenant's published configuration (D66, PR 5e)", () => {
  function configured(changes: Record<string, Partial<ObjectConfig["fields"][string]>>): ObjectConfig {
    const base = baseConfig("ec_personal_information");
    const fields = { ...base.fields };
    for (const [code, change] of Object.entries(changes)) fields[code] = { ...fields[code], ...change };
    return { ...base, version: 3, fields };
  }
  const labelText = (name: string) => container.querySelector(`label[for='${input(name).id}']`)?.textContent ?? "";

  it("shows a field the platform hides once the tenant makes it visible and required, with its label; a hidden one is neither shown nor sent", async () => {
    mockSave.mockResolvedValue({ success: true, data: { id: "p1", pending: false } });
    const config = configured({ tax_id: { visible: true, required: true, labelEs: "RFC del empleado" }, city: { visible: false } });
    await renderSteps({ firstName: "Ana", lastName: "López", city: "Puebla" }, PICKLISTS, config);
    // Hidden by the platform and not configured: not in the form.
    expect(container.querySelector("input[name='dateOfBirth']")).toBeNull();
    expect(input("taxId").required).toBe(true);
    expect(labelText("taxId")).toContain("RFC del empleado");

    // Step 1 does not go on without it.
    await submit();
    expect(visibleStep().dataset.step).toBe("nombre");
    expect(input("taxId").getAttribute("aria-invalid")).toBe("true");
    input("taxId").value = "LOAA800101AB1";
    await submit();
    await submit();
    expect(container.querySelector("input[name='city']")).toBeNull();
    select("eventReason").value = "DATA_CHANGE";
    await submit();
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][0]).toMatchObject({ taxId: "LOAA800101AB1" });
    // Not in the form: the server keeps the city in force rather than clearing it.
    expect(mockSave.mock.calls[0][0].city).toBeUndefined();
  });

  it("a required field the server refuses goes back to its step, on its field", async () => {
    const config = configured({ tax_id: { visible: true, required: true } });
    mockSave.mockResolvedValue({ success: false, error: t.fixFields, fieldErrors: { taxId: messages.mdfConfig.fieldRequired("RFC") } });
    await renderSteps({ firstName: "Ana", lastName: "López", taxId: "LOAA800101AB1" }, PICKLISTS, config);
    await submit();
    await submit();
    select("eventReason").value = "DATA_CHANGE";
    await submit();
    expect(visibleStep().dataset.step).toBe("nombre");
    expect(input("taxId").getAttribute("aria-invalid")).toBe("true");
  });
});

describe("fields the actor may see but not edit, or not see at all (D73, PR 127)", () => {
  it("a field seen but not editable is read only and not sent; a step with no field seen is skipped", async () => {
    mockSave.mockResolvedValue({ success: true, data: { id: "p2", pending: false } });
    const contact = ["phone", "personal_email", "emergency_contact_name", "emergency_contact_phone"];
    const seen = PERSONAL_COLUMNS.filter((c) => !contact.includes(c));
    await renderSteps({ firstName: "Ana", lastName: "López", city: "Puebla" }, PICKLISTS, baseConfig("ec_personal_information"), {
      visible: seen,
      editable: seen.filter((c) => c !== "first_name" && c !== "country"),
    });
    // Two steps: the contact step has no field the person sees.
    expect(visibleStep().querySelector("h3")!.textContent).toBe(t.stepTitle(1, 2, t.steps.name));
    expect(container.querySelector("[data-step='contacto']")).toBeNull();
    expect(container.querySelector("input[name='firstName']")).toBeNull();
    const firstName = [...container.querySelectorAll<HTMLInputElement>("input[readonly]")].find((i) => i.value === "Ana")!;
    expect(firstName.name).toBe("");
    expect(document.getElementById(firstName.getAttribute("aria-describedby")!)!.textContent).toBe(messages.ecFields.readOnlyHint);
    await submit();
    expect(visibleStep().dataset.step).toBe("domicilio");
    expect(visibleStep().querySelector("h3")!.textContent).toBe(t.stepTitle(2, 2, t.steps.address));
    expect(container.querySelector("select[name='country']")).toBeNull();
    select("eventReason").value = "DATA_CHANGE";
    await submit();
    expect(mockSave).toHaveBeenCalledTimes(1);
    const sent = mockSave.mock.calls[0][0];
    expect(sent.firstName).toBeUndefined();
    expect(sent.country).toBeUndefined();
    expect(sent.phone).toBeUndefined();
    expect(sent).toMatchObject({ lastName: "López", eventReason: "DATA_CHANGE" });
  });

  it("the server's error on a field the person may not edit (a required value empty in force) shows on that read-only field", async () => {
    const editable = PERSONAL_COLUMNS.filter((c) => c !== "first_name");
    mockSave.mockResolvedValue({ success: false, error: t.fixFields, fieldErrors: { firstName: messages.mdfConfig.fieldRequired("Nombre") } });
    await renderSteps({ firstName: "", lastName: "López" }, PICKLISTS, baseConfig("ec_personal_information"), { visible: PERSONAL_COLUMNS, editable });
    await submit();
    await submit();
    select("eventReason").value = "DATA_CHANGE";
    await submit();
    expect(visibleStep().dataset.step).toBe("nombre");
    const readOnly = visibleStep().querySelector<HTMLInputElement>("input[readonly]")!;
    expect(readOnly.getAttribute("aria-invalid")).toBe("true");
    const described = readOnly.getAttribute("aria-describedby")!.split(" ").map((id) => document.getElementById(id)!.textContent);
    expect(described).toEqual([messages.ecFields.readOnlyHint, messages.mdfConfig.fieldRequired("Nombre")]);
  });
});

describe("the values in force on the effective date (PR B of PR 127)", () => {
  const setValue = async (el: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const described = (el: Element) => (el.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean).map((id) => document.getElementById(id)!.textContent);

  it("a new date goes to the dialog; the fields start again from the values on it, and what the person typed stays", async () => {
    const onDateChange = vi.fn();
    await renderSteps({ firstName: "Ana", lastName: "López" }, PICKLISTS, undefined, EVERY, { onDateChange });
    await setValue(input("firstName"), "Ana María");
    await setValue(input("startDate"), "2027-01-15");
    expect(onDateChange).toHaveBeenLastCalledWith("2027-01-15");
    // The dialog read the record in force on 2027-01-15: another last name, and until when the change applies.
    const until = messages.ecFields.appliesUntil("28 feb 2027", "1 mar 2027");
    await renderSteps({ firstName: "Ana", lastName: "López Ruiz" }, PICKLISTS, undefined, EVERY, { onDateChange, shownOn: "2027-01-15", dateHint: until });
    expect(input("firstName").value).toBe("Ana María");
    expect(input("lastName").value).toBe("López Ruiz");
    expect(input("startDate").value).toBe("2027-01-15");
    expect(described(input("startDate"))).toEqual([until]);
  });

  it("a date before the first record is the date's error and the first step does not go on", async () => {
    const error = messages.ecFields.beforeFirstRecord("3 mar 2025");
    await renderSteps(undefined, PICKLISTS, undefined, EVERY, { dateError: error, held: true });
    expect(input("startDate").getAttribute("aria-invalid")).toBe("true");
    expect(described(input("startDate"))).toEqual([error]);
    await submit();
    expect(visibleStep().dataset.step).toBe("nombre");
    expect(document.activeElement).toBe(input("startDate"));
  });

  it("while the values on the date are not in, the last step does not save, and says why by its button", async () => {
    await renderSteps(undefined, PICKLISTS, undefined, EVERY, { held: true, heldReason: messages.ecFields.reloading, dateHint: messages.ecFields.reloading });
    // The text right after a step's buttons, when it is HeldReason's (DateStatus, the live region, has a role).
    const reasonBy = (button: HTMLButtonElement) => {
      const next = button.closest("div")!.nextElementSibling;
      return next instanceof HTMLParagraphElement && !next.hasAttribute("role") ? next.textContent : null;
    };
    // The date is on the first step: the reason shows only by the last step's button, which is the one held.
    expect(reasonBy(primaryButtons().at(-1)!)).toBeNull();
    await submit();
    await submit();
    select("eventReason").value = "DATA_CHANGE";
    const save = primaryButtons().at(-1)!;
    expect(save.disabled).toBe(true);
    expect(reasonBy(save)).toBe(messages.ecFields.reloading);
    await submit();
    expect(mockSave).not.toHaveBeenCalled();
  });
});
