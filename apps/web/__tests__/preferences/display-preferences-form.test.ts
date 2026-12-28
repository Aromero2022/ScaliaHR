// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18, D40 (PR 7h-1, 7h-2): the form of «Apariencia». It always sends every value,
 * so a transparency it does not show stays as stored; «Restablecer» saves the
 * defaults of all of them; a saved change loads the page in full, and a
 * refusal is said in place, with the focus back on the button that lost it.
 */
const fullReload = vi.fn();
vi.mock("@/lib/navigation/full-reload", () => ({ fullReload: (...a: unknown[]) => fullReload(...a) }));

import { DisplayPreferencesForm } from "@/components/display-preferences-form";
import { messages } from "@/lib/i18n/es-MX";
import { DEFAULT_DISPLAY_PREFERENCES, type DisplayPreferences } from "@/lib/preferences/display";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.appearance;
const save = vi.fn<(preferences: DisplayPreferences) => Promise<{ error?: string }>>();
let container: HTMLElement;
let root: Root;

const show = (initial: DisplayPreferences = DEFAULT_DISPLAY_PREFERENCES, showTransparency = true) =>
  act(() => root.render(createElement(DisplayPreferencesForm, { initial, showTransparency, save })));
const group = (legend: string) => [...container.querySelectorAll("fieldset")].find((f) => f.querySelector("legend")!.textContent === legend)!;
const option = (legend: string, label: string) => [...group(legend).querySelectorAll("label")].find((l) => l.textContent === label)!.querySelector("input")!;
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
const press = (element: HTMLElement) => act(async () => element.click());
const ALL_CHOSEN: DisplayPreferences = { theme: "dark", contrast: "more", motion: "reduce", transparency: "reduce", fontSize: "extra_large", density: "compact" };
const checked = () => [...container.querySelectorAll<HTMLInputElement>("input:checked")].map((i) => i.value);

beforeEach(() => {
  vi.clearAllMocks();
  save.mockResolvedValue({});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("DisplayPreferencesForm", () => {
  it("shows each preference as a named group of options, with what is stored chosen", async () => {
    await show(ALL_CHOSEN);
    expect([...container.querySelectorAll("legend h2")].map((h) => h.textContent)).toEqual([
      "Claro u oscuro",
      "Más contraste",
      "Tamaño de letra",
      "Densidad",
      "Reducir movimiento",
      "Reducir transparencia",
    ]);
    expect([...group("Claro u oscuro").querySelectorAll("label")].map((l) => l.textContent)).toEqual(["Según mi equipo", "Claro", "Oscuro"]);
    expect([...group("Tamaño de letra").querySelectorAll("label")].map((l) => l.textContent)).toEqual(["Normal", "Grande", "Muy grande"]);
    expect([...group("Densidad").querySelectorAll("label")].map((l) => l.textContent)).toEqual(["Cómoda", "Compacta"]);
    expect(checked()).toEqual(["dark", "more", "extra_large", "compact", "reduce", "reduce"]);
    for (const fieldset of container.querySelectorAll("fieldset")) {
      expect(document.getElementById(fieldset.getAttribute("aria-describedby")!)?.textContent).toBeTruthy();
      expect(new Set([...fieldset.querySelectorAll("input")].map((i) => i.name)).size).toBe(1);
    }
    expect(new Set([...container.querySelectorAll("input")].map((i) => i.name)).size).toBe(Object.keys(DEFAULT_DISPLAY_PREFERENCES).length);
    expect(container.querySelector("form")!.getAttribute("autocomplete")).toBe("off");
  });

  it("saves every value and loads the page in full with its notice", async () => {
    await show();
    await press(option("Claro u oscuro", "Oscuro"));
    await press(option("Reducir movimiento", "Reducir siempre"));
    await press(option("Tamaño de letra", "Grande"));
    await press(option("Densidad", "Compacta"));
    expect(save).not.toHaveBeenCalled();
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(save).toHaveBeenCalledExactlyOnceWith({
      theme: "dark",
      contrast: "auto",
      motion: "reduce",
      transparency: "system",
      fontSize: "large",
      density: "compact",
    });
    expect(fullReload).toHaveBeenCalledExactlyOnceWith(t.saved);
    expect(button(t.save).disabled).toBe(true);
    expect(button(t.reset).disabled).toBe(true);
  });

  it("without Glass hides the transparency and still sends the stored one", async () => {
    await show({ ...DEFAULT_DISPLAY_PREFERENCES, transparency: "reduce" }, false);
    expect(container.textContent).not.toContain("Reducir transparencia");
    await press(option("Claro u oscuro", "Claro"));
    await press(button(t.save));
    expect(save).toHaveBeenCalledExactlyOnceWith({
      theme: "light",
      contrast: "auto",
      motion: "system",
      transparency: "reduce",
      fontSize: "normal",
      density: "comfortable",
    });
  });

  it("«Restablecer» saves the defaults of every preference, whatever is chosen on the page", async () => {
    await show(ALL_CHOSEN, false);
    await press(option("Claro u oscuro", "Claro"));
    await press(button(t.reset));
    expect(save).toHaveBeenCalledExactlyOnceWith({
      theme: "system",
      contrast: "auto",
      motion: "system",
      transparency: "system",
      fontSize: "normal",
      density: "comfortable",
    });
    expect(fullReload).toHaveBeenCalledExactlyOnceWith(t.resetDone);
  });

  it.each([t.save, t.reset])("«%s»: a refusal is said in place, keeps the choices and gives the focus back", async (label) => {
    // A browser takes the focus from a button that becomes disabled; jsdom leaves it there.
    save.mockImplementationOnce(async () => {
      button(label).blur();
      return { error: "No se pudo guardar tu apariencia. Código: req-1" };
    });
    await show();
    await press(option("Claro u oscuro", "Oscuro"));
    button(label).focus();
    await press(button(label));
    expect(container.querySelector("[role='alert']")!.textContent).toBe("No se pudo guardar tu apariencia. Código: req-1");
    expect(fullReload).not.toHaveBeenCalled();
    expect(checked()[0]).toBe("dark");
    expect(document.activeElement).toBe(button(label));
    // The next try clears it.
    await press(button(label));
    expect(container.querySelector("[role='alert']")).toBeNull();
    expect(fullReload).toHaveBeenCalledOnce();
  });

  it("a refusal leaves the focus where the person has it, not on the button", async () => {
    save.mockResolvedValueOnce({ error: "No se pudo guardar tu apariencia." });
    await show();
    option("Más contraste", "Siempre").focus();
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(container.querySelector("[role='alert']")).not.toBeNull();
    expect(document.activeElement).toBe(option("Más contraste", "Siempre"));
  });

  it("while it saves, the options stay as they were sent", async () => {
    let answer!: (result: { error?: string }) => void;
    save.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await show();
    await press(option("Claro u oscuro", "Oscuro"));
    await press(button(t.save));
    await press(option("Claro u oscuro", "Claro"));
    expect(checked()[0]).toBe("dark");
    // Once it is refused, they can change again.
    await act(async () => answer({ error: "No se pudo guardar tu apariencia." }));
    await press(option("Claro u oscuro", "Claro"));
    expect(checked()[0]).toBe("light");
  });

  it("says the generic error when the action cannot be reached", async () => {
    save.mockRejectedValueOnce(new Error("network"));
    await show();
    await press(button(t.save));
    expect(container.querySelector("[role='alert']")!.textContent).toBe(t.saveError);
    expect(fullReload).not.toHaveBeenCalled();
  });
});
