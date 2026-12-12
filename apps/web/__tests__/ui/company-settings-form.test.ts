// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D68 (Phase 11, PR 6a): the form of «Configuración de la empresa». A saved
 * zone loads the page in full (the action revalidated the tenant's cached
 * zone, D59), with the message as the notice; a saved language alone, an
 * unchanged save or a refusal is said in place. The filter narrows the list
 * and never drops the chosen zone. View shows the values without a control.
 */

const action = vi.fn();
const fullReload = vi.fn();
vi.mock("@/app/(protected)/admin-center/company-settings/actions", () => ({ updateCompanySettingsAction: (...a: unknown[]) => action(...a) }));
vi.mock("@/lib/navigation/full-reload", () => ({ fullReload: (...a: unknown[]) => fullReload(...a) }));

import { CompanySettingsForm } from "@/components/company-settings-form";
import { messages } from "@/lib/i18n/es-MX";
import type { CompanySettings } from "@/lib/tenant/company-settings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.companySettings;
const ZONES = ["America/Mexico_City", "America/Monterrey", "Asia/Tokyo", "Europe/Madrid"];
const settings: CompanySettings = { timeZone: "America/Mexico_City", locale: "es" };
let container: HTMLElement;
let root: Root;

async function show(canEdit = true, current: CompanySettings = settings) {
  await act(() => root.render(createElement(CompanySettingsForm, { settings: current, zones: ZONES, canEdit })));
}
const select = (label: string) => {
  const id = [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.htmlFor;
  return container.querySelector<HTMLSelectElement>(`#${CSS.escape(id)}`)!;
};
async function choose(label: string, value: string) {
  const element = select(label);
  await act(async () => {
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function filter(text: string) {
  const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function save() {
  await act(async () => container.querySelector("form")!.requestSubmit());
}
const options = () => [...select(t.timeZone.label).options].map((o) => o.value);
const filterBlock = () => container.querySelector('input[type="search"]')!.closest("div")!.parentElement!;
/** The filter's count as said: the status region right after it. */
const count = () => filterBlock().querySelector('[role="status"]')!.textContent;
/** The filter's count as shown, hidden from screen readers (the status says it). */
const shown = () => filterBlock().querySelector('[aria-hidden="true"]')!.textContent;

beforeEach(() => {
  action.mockReset();
  fullReload.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("«Configuración de la empresa»: the form (D68, PR 6a)", () => {
  it("sends both settings, and a saved zone loads the page in full with the message", async () => {
    action.mockResolvedValue({ success: true, data: { changed: true, timeZoneChanged: true, message: t.saved } });
    await show();
    await choose(t.timeZone.label, "Asia/Tokyo");
    await save();
    expect(action).toHaveBeenCalledWith({ timeZone: "Asia/Tokyo", locale: "es" });
    expect(fullReload).toHaveBeenCalledWith(t.saved);
  });

  it("says a saved language in place, without a full load", async () => {
    action.mockResolvedValue({ success: true, data: { changed: true, timeZoneChanged: false, message: t.saved } });
    await show();
    await choose(t.locale.label, "en");
    await save();
    expect(action).toHaveBeenCalledWith({ timeZone: "America/Mexico_City", locale: "en" });
    expect(fullReload).not.toHaveBeenCalled();
    expect(container.querySelector('[role="status"]:not(:empty)')?.textContent).toBe(t.saved);
    expect(container.querySelector("button[type=submit]")!.hasAttribute("disabled")).toBe(false);
  });

  it("says a refusal as an alert, keeps the choice and lets the person try again", async () => {
    action.mockResolvedValue({ success: false, error: `${t.errors.noPermission} Código: req-1` });
    await show();
    await choose(t.timeZone.label, "Europe/Madrid");
    await save();
    expect(fullReload).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(`${t.errors.noPermission} Código: req-1`);
    expect(select(t.timeZone.label).value).toBe("Europe/Madrid");
    // A call that throws (the network) is said the same way.
    action.mockRejectedValue(new Error("offline"));
    await save();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t.errors.saveError);
  });

  it("filters the zones without accents, capitals or underscores, says how many match once the typing settles, and keeps the chosen zone", async () => {
    vi.useFakeTimers();
    try {
      const settle = () => act(async () => void vi.advanceTimersByTime(600));
      await show();
      expect(options()).toEqual(ZONES);
      await filter("MÉXICO");
      await filter("MÉXICO city");
      expect(options()).toEqual(["America/Mexico_City"]);
      // Shown at once; said only once the typing settles, the count of what was typed last.
      expect(shown()).toBe(t.timeZone.matches(1));
      expect(count()).toBe("");
      await settle();
      expect(count()).toBe(t.timeZone.matches(1));
      await filter("Madrid");
      // A new key never leaves the previous query's count said or shown.
      expect(shown()).toBe(`${t.timeZone.matches(1)} ${t.timeZone.keptFirst}`);
      expect(count()).toBe("");
      await settle();
      // The chosen zone stays first, so the value sent is always the one shown; the count says it is there.
      expect(options()).toEqual(["America/Mexico_City", "Europe/Madrid"]);
      expect(count()).toBe(`${t.timeZone.matches(1)} ${t.timeZone.keptFirst}`);
      await filter("Atlantis");
      await settle();
      expect(options()).toEqual(["America/Mexico_City"]);
      expect(count()).toBe(t.timeZone.noMatch);
      expect(select(t.timeZone.label).value).toBe("America/Mexico_City");
      // An emptied filter clears the count at once, and typing again within 600 ms never brings the old one back.
      await filter("");
      expect([shown(), count()]).toEqual(["", ""]);
      await filter("Tokyo");
      expect([shown(), count()]).toEqual([`${t.timeZone.matches(1)} ${t.timeZone.keptFirst}`, ""]);
      await settle();
      expect(count()).toBe(`${t.timeZone.matches(1)} ${t.timeZone.keptFirst}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Enter in the filter only filters: it never saves (WCAG 3.2.2)", async () => {
    action.mockResolvedValue({ success: true, data: { changed: true, timeZoneChanged: true, message: t.saved } });
    await show();
    await filter("tokyo");
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => input.dispatchEvent(enter));
    // The browser submits a form on an unprevented Enter in a text field (implicit submission); jsdom does not, so
    // the prevented default is what this checks.
    expect(enter.defaultPrevented).toBe(true);
    expect(action).not.toHaveBeenCalled();
    // Another key is left alone.
    const letter = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
    await act(async () => input.dispatchEvent(letter));
    expect(letter.defaultPrevented).toBe(false);
  });

  it("keeps a stored zone that is not in the list as an option, so saving the language alone sends it unchanged", async () => {
    action.mockResolvedValue({ success: true, data: { changed: true, timeZoneChanged: false, message: t.saved } });
    await show(true, { timeZone: "Asia/Kolkata", locale: "es" });
    expect(options()[0]).toBe("Asia/Kolkata");
    await choose(t.locale.label, "en");
    await save();
    expect(action).toHaveBeenCalledWith({ timeZone: "Asia/Kolkata", locale: "en" });
  });

  it("shows the values to view without any control that writes", async () => {
    await show(false, { timeZone: "America/Mexico_City", locale: "en" });
    expect(container.querySelector("form, select, input, button")).toBeNull();
    expect(container.textContent).toContain("America/Mexico City");
    expect(container.textContent).toContain(t.locale.names.en);
  });
});
