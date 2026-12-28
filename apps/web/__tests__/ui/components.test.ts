// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement, act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** D43: the base components in a DOM. */

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...rest }, children),
}));

import { Button, ButtonLink } from "@/components/ui/button";
import { InputField, SelectField, TextareaField } from "@/components/ui/field";
import { Dialog } from "@/components/ui/dialog";
import { StatCard } from "@/components/ui/stat-card";
import { BADGE_TONES, Badge, ENUM_TONES, badgeTone } from "@/components/ui/badge";
import { Table } from "@/components/ui/table";
import { TOAST_MS, ToastProvider, useToast } from "@/components/ui/toast";
import { SkeletonPage } from "@/components/ui/skeleton";
import { ENUM_LABELS, type EnumName } from "@/lib/i18n/es-MX";
import { contrastPairs } from "@/lib/theme/contrast";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const render = (element: React.ReactElement) => act(() => root.render(element));

beforeAll(() => {
  // jsdom has no <dialog>: the browser behavior (focus trap, Esc, focus return)
  // is checked in Chromium on the production image. Here, open and close.
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  });
  proto.close = vi.fn(function (this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  });
});

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("Button (D43)", () => {
  it("is a primary 44 px button by default, of type button", async () => {
    await render(createElement(Button, null, "Guardar"));
    const b = container.querySelector("button")!;
    expect(b.type).toBe("button");
    expect(b.className).toContain("min-h-11");
    expect(b.className).toContain("bg-accent text-on-accent");
  });

  it("disables itself and sets aria-busy while loading; other variants are not primary", async () => {
    await render(
      createElement("div", null, createElement(Button, { loading: true }, "Enviando"), createElement(Button, { variant: "secondary" }, "Cancelar")),
    );
    const [busy, secondary] = [...container.querySelectorAll("button")];
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect(busy.querySelector("[aria-hidden='true']")).not.toBeNull();
    expect(secondary.className).not.toContain("bg-accent ");
    expect(secondary.hasAttribute("aria-busy")).toBe(false);
  });

  it("ButtonLink is a link with the same look", async () => {
    await render(createElement(ButtonLink, { href: "/x", variant: "secondary" }, "Ir"));
    const a = container.querySelector("a")!;
    expect(a.getAttribute("href")).toBe("/x");
    expect(a.className).toContain("min-h-11");
  });
});

describe("Field (D43)", () => {
  it("ties a visible label, the hint and the error to the control", async () => {
    await render(createElement(InputField, { label: "Correo", name: "email", required: true, hint: "Tu correo de trabajo", error: "Correo inválido" }));
    const input = container.querySelector("input")!;
    const label = container.querySelector("label")!;
    expect(label.getAttribute("for")).toBe(input.id);
    expect(label.textContent).toContain("Correo");
    expect(label.querySelector("[aria-hidden='true']")?.textContent).toContain("*");
    const described = input.getAttribute("aria-describedby")!.split(" ").map((id) => document.getElementById(id)!.textContent);
    expect(described).toEqual(["Tu correo de trabajo", "Correo inválido"]);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.required).toBe(true);
  });

  it("has no aria-describedby or aria-invalid without hint or error, for select and textarea too", async () => {
    await render(
      createElement("form", null,
        createElement(SelectField, { label: "Tipo", name: "t" }, createElement("option", { value: "a" }, "A")),
        createElement(TextareaField, { label: "Notas", name: "n" }),
      ),
    );
    for (const control of container.querySelectorAll("select, textarea")) {
      expect(control.hasAttribute("aria-describedby")).toBe(false);
      expect(control.hasAttribute("aria-invalid")).toBe(false);
      expect(container.querySelector(`label[for='${control.id}']`)).not.toBeNull();
    }
  });
});

describe("Dialog (D43)", () => {
  function Harness({ onClose }: { onClose: () => void }) {
    const [open, setOpen] = useState(false);
    return createElement(
      "div",
      null,
      createElement("button", { id: "opener", onClick: () => setOpen(true) }, "Abrir"),
      createElement(
        Dialog,
        {
          open,
          title: "Nuevo objetivo",
          onClose: () => {
            onClose();
            setOpen(false);
          },
        } as React.ComponentProps<typeof Dialog>,
        createElement("input", { name: "x" }),
      ),
    );
  }

  it("opens with showModal, is named by its title, and renders content only while open", async () => {
    const onClose = vi.fn();
    await render(createElement(Harness, { onClose }));
    const dialog = container.querySelector("dialog")!;
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(dialog.querySelector("input")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>("#opener")!.click());
    expect(HTMLDialogElement.prototype.showModal).toHaveBeenCalled();
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent).toBe("Nuevo objetivo");
    expect(dialog.querySelector("input")).not.toBeNull();
  });

  it("the close button and Esc (the native close event) both close it", async () => {
    const onClose = vi.fn();
    await render(createElement(Harness, { onClose }));
    const dialog = container.querySelector("dialog")!;
    await act(async () => container.querySelector<HTMLButtonElement>("#opener")!.click());
    const close = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Cerrar")!;
    expect(close.className).toContain("h-11 w-11");
    await act(async () => close.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(dialog.querySelector("input")).toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>("#opener")!.click());
    await act(async () => dialog.close()); // what the browser does on Esc
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(dialog.querySelector("input")).toBeNull();
  });

  it("Esc tells the parent once: the native closing is held back, or its late close event is ignored", async () => {
    const onClose = vi.fn();
    await render(createElement(Harness, { onClose }));
    const dialog = container.querySelector("dialog")!;
    const esc = async (cancelable: boolean) => {
      await act(async () => {
        // The browser: «cancel» first; if it was not held back, the modal closes and «close» follows.
        if (dialog.dispatchEvent(new Event("cancel", { cancelable })) || !cancelable) dialog.close();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    await act(async () => container.querySelector<HTMLButtonElement>("#opener")!.click());
    await esc(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialog.hasAttribute("open")).toBe(false);

    await act(async () => container.querySelector<HTMLButtonElement>("#opener")!.click());
    await esc(false); // a second Esc with no user activation in between cannot be held back
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(dialog.hasAttribute("open")).toBe(false);
  });

  // D68 (PR 6e-1): the temporary password's dialog shows it once; only its own button closes it.
  it("dismissible={false}: no X, Esc does nothing, and a native closing it could not hold back opens it again", async () => {
    const onClose = vi.fn();
    function Kept() {
      const [open, setOpen] = useState(true);
      return createElement(
        Dialog,
        { open, title: "Contraseña temporal", dismissible: false, onClose: () => (onClose(), setOpen(false)) } as React.ComponentProps<
          typeof Dialog
        >,
        createElement("button", { id: "done", onClick: () => setOpen(false) }, "Listo"),
      );
    }
    await render(createElement(Kept));
    const dialog = container.querySelector("dialog")!;
    expect(dialog.hasAttribute("open")).toBe(true);
    expect([...dialog.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Listo"]);

    const keydown = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => dialog.dispatchEvent(keydown));
    expect(keydown.defaultPrevented).toBe(true);
    await act(async () => {
      if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
    });
    expect(dialog.hasAttribute("open")).toBe(true);
    await act(async () => dialog.close()); // a second Esc with no user activation in between
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(dialog.querySelector("#done")).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => container.querySelector<HTMLButtonElement>("#done")!.click());
    expect(dialog.hasAttribute("open")).toBe(false);
  });

  /**
   * D63 (PR 2a), «Copy dialog focus»: a native modal <dialog> sends Tab past
   * its last control to the browser's own interface. In a dialog of four
   * controls («Copiar rol») that is one press in five with nothing of the
   * page focused (dialogs.spec.ts measured 20 of 25). The Dialog keeps Tab
   * inside, as the APG modal dialog pattern asks: from the last control to
   * the first, and Shift+Tab from the first to the last.
   */
  it("keeps Tab inside: from the last control to the first and Shift+Tab back, skipping what is disabled", async () => {
    function Four() {
      const [open, setOpen] = useState(false);
      return createElement(
        "div",
        null,
        createElement("button", { id: "opener", onClick: () => setOpen(true) }, "Abrir"),
        createElement(
          Dialog,
          { open, title: "Copiar rol", onClose: () => setOpen(false) } as React.ComponentProps<typeof Dialog>,
          createElement("input", { name: "nombre" }),
          createElement("button", { id: "submit" }, "Copiar rol"),
          createElement("button", { id: "cancel" }, "Cancelar"),
          createElement("button", { id: "off", disabled: true }, "Apagado"),
        ),
      );
    }
    await render(createElement(Four));
    await act(async () => container.querySelector<HTMLButtonElement>("#opener")!.click());
    const dialog = container.querySelector("dialog")!;
    const close = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Cerrar")!;
    const cancel = dialog.querySelector<HTMLButtonElement>("#cancel")!;
    const tab = (target: HTMLElement, shiftKey = false) => {
      const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    // The last control that takes the focus is «Cancelar» (the disabled one does not): Tab goes to the first.
    cancel.focus();
    expect(tab(cancel)).toBe(true);
    expect(document.activeElement).toBe(close);
    // Shift+Tab on the first goes to the last.
    expect(tab(close, true)).toBe(true);
    expect(document.activeElement).toBe(cancel);
    // Anywhere else, the browser moves the focus as usual.
    const input = dialog.querySelector("input")!;
    input.focus();
    expect(tab(input)).toBe(false);
    expect(tab(input, true)).toBe(false);
    expect(document.activeElement).toBe(input);
  });
});

describe("Badge (D43)", () => {
  it("always shows the enumLabel() text, never color alone (WCAG 1.4.1)", async () => {
    await render(createElement(Badge, { enumName: "GoalStatus", value: "ON_TRACK" }));
    const badge = container.querySelector("span")!;
    expect(badge.textContent).toBe("En curso");
    expect(badge.className).toContain("bg-success-subtle text-success-fg");
  });

  it("every tone is a D40 contrast pair (checked in light, dark and high contrast by the contrast test)", () => {
    const pairs = contrastPairs().filter((p) => p.kind === "text");
    for (const [tone, { fg, bg, className }] of Object.entries(BADGE_TONES)) {
      expect(pairs.some((p) => p.fg === fg && p.bg === bg && p.min >= 4.5), `${tone}: ${fg} on ${bg}`).toBe(true);
      expect(className.split(" ").sort(), tone).toEqual([`bg-${bg}`, `text-${fg}`].sort());
    }
  });

  it("maps only real enum values, and anything else to neutral", () => {
    for (const [name, tones] of Object.entries(ENUM_TONES)) {
      const labels = ENUM_LABELS[name as EnumName] as Record<string, string>;
      for (const [value, tone] of Object.entries(tones!)) {
        expect(labels[value], `${name}.${value}`).toBeDefined();
        expect(BADGE_TONES[tone]).toBeDefined();
      }
    }
    expect(badgeTone("GoalStatus", "SOMETHING_NEW")).toBe("neutral");
    expect(badgeTone("pay_frequency", "monthly")).toBe("neutral");
  });
});

describe("StatCard (D43)", () => {
  it("shows the label and the figure; an icon is decorative", async () => {
    await render(createElement(StatCard, { label: "Pendientes", value: 3, tone: "warning", icon: createElement("svg") }));
    expect(container.textContent).toContain("Pendientes");
    expect(container.textContent).toContain("3");
    expect(container.querySelector("[aria-hidden='true'] svg")).not.toBeNull();
  });
});

describe("Table (D43)", () => {
  const columns = [
    { key: "name", header: "Empleado", cell: (r: { id: string; name: string }) => r.name },
    { key: "link", header: "Acciones", action: true, cell: (r: { id: string; name: string }) => createElement("a", { href: `/e/${r.id}` }, "Ver perfil") },
  ];

  // Classes and roles only: jsdom applies no CSS, so the layout at each width is checked in the e2e (table.spec.ts).
  it("renders each row once, in one markup with the table and card classes and explicit table roles", async () => {
    const withClass = [...columns.slice(0, 1), { key: "number", header: "Número", className: "px-card py-row text-right", cell: (r: { id: string; name: string }) => `E-${r.id}` }, ...columns.slice(1)];
    await render(createElement(Table<{ id: string; name: string }>, { caption: "Empleados", columns: withClass, rows: [{ id: "1", name: "Ana" }, { id: "2", name: "Luis" }], rowKey: (r) => r.id, empty: "Nadie" }));
    // One markup for both layouts (D36, 2026-11-28): no native table or list markup, and each row's text once.
    expect(container.querySelector("table, ul, li, dl")).toBeNull();
    expect(container.textContent!.split("Ana")).toHaveLength(2);
    expect(container.querySelectorAll("a")).toHaveLength(2);

    const table = container.querySelector("[role='table']")!;
    expect(table.getAttribute("aria-label")).toBe("Empleados");
    expect(table.className.split(" ")).toEqual(expect.arrayContaining(["md:table"]));

    const [head, body] = [...table.querySelectorAll(":scope > [role='rowgroup']")];
    // The header row keeps sr-only under md and the table layout from md (its visibility is checked in the e2e).
    expect(head.className.split(" ")).toEqual(expect.arrayContaining(["sr-only", "md:not-sr-only", "md:table-header-group"]));
    expect(head.querySelector("[role='row']")!.className).toContain("md:table-row");
    const headers = [...head.querySelectorAll("[role='row'] > [role='columnheader']")];
    expect(headers.map((h) => h.textContent)).toEqual(["Empleado", "Número", "Acciones"]);
    expect(headers.every((h) => h.className.includes("md:table-cell"))).toBe(true);
    expect(headers[2].querySelector(".sr-only")!.textContent).toBe("Acciones");

    expect(body.className).toContain("md:table-row-group");
    const rows = [...body.querySelectorAll(":scope > [role='row']")];
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.className.includes("md:table-row"))).toBe(true);
    const [employee, number, action] = [...rows[0].querySelectorAll(":scope > [role='cell']")];
    expect(employee.className.split(" ")).toEqual(expect.arrayContaining(["block", "md:table-cell", "max-md:break-words"]));
    // Each card shows its label under md (hidden from md, where the header row names the cell).
    const label = employee.querySelector("span")!;
    expect(label.textContent).toBe("Empleado");
    expect(label.className).toContain("md:hidden");
    expect(label.getAttribute("aria-hidden")).toBeNull();
    expect(employee.textContent).toBe("EmpleadoAna");
    // A column's className is for the table layout; the card resets its padding and alignment.
    expect(number.className.split(" ")).toEqual(expect.arrayContaining(["px-card", "py-row", "text-right", "max-md:p-0", "max-md:text-left"]));
    expect(action.querySelector("span:not(.sr-only)")).toBeNull();
    expect(action.className).toContain("max-md:empty:hidden");
    expect(action.querySelector("a")!.getAttribute("href")).toBe("/e/1");
  });

  // /employees renders no link when the profile cannot be viewed: the action cell must stay without children for max-md:empty:hidden to apply.
  it("leaves an action cell with no content without children, so the card shows no empty gap", async () => {
    const noLink = [columns[0], { ...columns[1], cell: () => null }];
    await render(createElement(Table<{ id: string; name: string }>, { caption: "Empleados", columns: noLink, rows: [{ id: "1", name: "Ana" }], rowKey: (r) => r.id, empty: "Nadie" }));
    const [employee, action] = [...container.querySelectorAll("[role='row'] > [role='cell']")];
    expect(employee.textContent).toBe("EmpleadoAna");
    expect(action.childNodes).toHaveLength(0);
    expect(action.className).toContain("max-md:empty:hidden");
  });

  it("shows the empty text without a table", async () => {
    await render(createElement(Table<{ id: string; name: string }>, { caption: "Empleados", columns, rows: [], rowKey: (r) => r.id, empty: "No hay empleados registrados." }));
    expect(container.querySelector("table")).toBeNull();
    expect(container.textContent).toBe("No hay empleados registrados.");
  });
});

describe("Toast (D43)", () => {
  function Sender() {
    const toast = useToast();
    return createElement("button", { id: "send", onClick: () => toast.success("Objetivo creado correctamente") }, "Enviar");
  }
  const send = () => act(async () => container.querySelector<HTMLButtonElement>("#send")!.click());
  const toast = () => container.querySelector<HTMLElement>("[data-toast]");
  // The surface the pointer is over: the toast's motion wrapper (D51) holds no handlers.
  const surface = () => toast()!.firstElementChild!;

  it("announces in a polite status region and closes by itself after TOAST_MS", async () => {
    vi.useFakeTimers();
    await render(createElement(ToastProvider, null, createElement(Sender)));
    const region = container.querySelector("[role='status']")!;
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.children).toHaveLength(0);
    await send();
    // Phase 11, PR 0: the region says the text alone, not «…correctamenteCerrar mensaje»; the close button sits
    // outside it, described by that text, and the card's own copy of the text is hidden from the reader.
    expect(region.textContent).toBe("Objetivo creado correctamente");
    expect(region.querySelector("button")).toBeNull();
    const close = toast()!.querySelector("button")!;
    expect(region.contains(close)).toBe(false);
    expect(document.getElementById(close.getAttribute("aria-describedby")!)!.textContent).toBe("Objetivo creado correctamente");
    expect(toast()!.querySelector("p")!.getAttribute("aria-hidden")).toBe("true");
    await act(async () => vi.advanceTimersByTime(TOAST_MS - 1));
    expect(toast()).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(toast()).toBeNull();
    expect(region.children).toHaveLength(0);
  });

  it("pauses while hovered or focused (WCAG 2.2.1), and Esc or its button closes it", async () => {
    vi.useFakeTimers();
    await render(createElement(ToastProvider, null, createElement(Sender)));
    await send();
    await act(async () => {
      surface().dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTime(TOAST_MS * 3));
    expect(toast()).not.toBeNull();
    await act(async () => {
      surface().dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
    });
    await act(async () => vi.advanceTimersByTime(TOAST_MS));
    expect(toast()).toBeNull();

    await send();
    const close = toast()!.querySelector("button")!;
    await act(async () => close.focus());
    await act(async () => vi.advanceTimersByTime(TOAST_MS * 3));
    expect(toast()).not.toBeNull();
    await act(async () => {
      close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(toast()).toBeNull();

    await send();
    await act(async () => toast()!.querySelector("button")!.click());
    expect(toast()).toBeNull();
  });
});

describe("Skeleton (D43)", () => {
  it("announces loading once and draws decorative blocks", async () => {
    await render(createElement(SkeletonPage));
    const region = container.querySelector("[role='status']")!;
    expect(region.className).toContain("skeleton-region");
    expect(region.querySelector(".sr-only")!.textContent).toBe("Cargando…");
    expect(region.querySelectorAll(".skeleton-block[aria-hidden='true']").length).toBeGreaterThan(3);
  });

  it("appears after 400 ms with CSS alone, and has no shimmer with reduced motion", () => {
    const css = readFileSync(path.resolve(__dirname, "../../src/app/globals.css"), "utf-8");
    const region = css.slice(css.indexOf(".skeleton-region {"), css.indexOf("}", css.indexOf(".skeleton-region {")));
    expect(region).toContain("opacity: 0;");
    expect(region).toMatch(/animation: skeleton-reveal [^;]* 400ms forwards;/);
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce) {\n    .skeleton-block"));
    expect(reduced).toMatch(/\.skeleton-block \{\s*background-image: none;\s*animation: none;/);
  });
});
