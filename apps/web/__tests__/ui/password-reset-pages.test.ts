// @vitest-environment jsdom
import { randomBytes } from "node:crypto";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D68 (Phase 11 PR 6d-2): the two pages of «Olvidé mi contraseña».
 * - /login/forgot: the same answer whatever the server found, in a message that
 *   takes the focus; an error is an alert that takes the focus; the identifier
 *   asks for an email until a tenant is named, as on the login form.
 * - /auth/confirm: the token leaves the address bar at once; nothing is asked
 *   until «Continuar» is pressed (decision 16: a scanner that loads the page
 *   does not spend the link), then once; a link Auth accepts loads the change
 *   of password in full, and any other says why with the way to ask again,
 *   keeping the button only while the same link may still work.
 */

const requestPasswordReset = vi.fn();
const rememberCompanyCode = vi.fn();
const confirmRecovery = vi.fn();
const fullNavigate = vi.fn();
vi.mock("@/app/login/actions", () => ({
  requestPasswordReset: (...a: unknown[]) => requestPasswordReset(...a),
  rememberCompanyCode: (...a: unknown[]) => rememberCompanyCode(...a),
}));
vi.mock("@/app/auth/confirm/actions", () => ({ confirmRecovery: (...a: unknown[]) => confirmRecovery(...a) }));
vi.mock("@/lib/navigation/full-reload", () => ({ fullNavigate: (...a: unknown[]) => fullNavigate(...a) }));

import ForgotPasswordForm from "@/app/login/forgot/forgot-form";
import ConfirmRecovery from "@/app/auth/confirm/confirm-recovery";
import { messages } from "@/lib/i18n/es-MX";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.passwordReset;
const tl = messages.login;
const TOKEN = randomBytes(28).toString("hex");
let container: HTMLElement;
let root: Root;

const field = (label: string) => {
  const id = [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.htmlFor;
  return container.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`)!;
};
async function type(label: string, value: string) {
  const element = field(label);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submit = () => act(async () => container.querySelector("form")!.requestSubmit());

beforeEach(() => {
  vi.clearAllMocks();
  rememberCompanyCode.mockImplementation(async () => ({}));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("/login/forgot", () => {
  it("sends the identifier as typed, then says the same answer in a message that takes the focus", async () => {
    requestPasswordReset.mockImplementation(async () => ({ sent: true }));
    await act(() => root.render(createElement(ForgotPasswordForm, { showCompanyCode: false })));
    expect(container.querySelector("h1")?.textContent).toBe(t.heading);
    await type(tl.identifier, " EMP-001 ");
    await submit();
    expect(requestPasswordReset).toHaveBeenCalledWith({ identifier: " EMP-001 " });
    expect(rememberCompanyCode).not.toHaveBeenCalled();
    const status = container.querySelector<HTMLElement>('[role="status"]')!;
    expect(status.textContent).toBe(t.sent);
    expect(document.activeElement).toBe(status);
    expect(container.querySelector("form")).toBeNull();
    expect(container.querySelector<HTMLAnchorElement>('a[href="/login"]')?.textContent).toBe(t.back);
  });

  it("asks for an email until a company code names the tenant, and remembers the code first", async () => {
    requestPasswordReset.mockImplementation(async () => ({ sent: true }));
    await act(() => root.render(createElement(ForgotPasswordForm, { showCompanyCode: true })));
    expect(container.querySelector<HTMLInputElement>('input[autocomplete="username"]')!.type).toBe("email");
    await type(tl.companyCode, "acme");
    expect(container.querySelector<HTMLInputElement>('input[autocomplete="username"]')!.type).toBe("text");
    await type(tl.identifier, "EMP-001");
    await submit();
    expect(rememberCompanyCode).toHaveBeenCalledWith("acme");
    expect(rememberCompanyCode.mock.invocationCallOrder[0]).toBeLessThan(requestPasswordReset.mock.invocationCallOrder[0]!);
  });

  it("shows an error as an alert that takes the focus, and keeps the form", async () => {
    requestPasswordReset.mockImplementation(async () => ({ error: "Demasiados intentos." }));
    await act(() => root.render(createElement(ForgotPasswordForm, { showCompanyCode: false })));
    await type(tl.identifier, "ana@empresa.mx");
    await submit();
    const alert = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toBe("Demasiados intentos.");
    expect(document.activeElement).toBe(alert);
    expect(container.querySelector("form")).not.toBeNull();
  });

  it("says it could not send when the action's answer does not arrive, or the company code is refused", async () => {
    requestPasswordReset.mockImplementation(async () => {
      throw new Error("network");
    });
    await act(() => root.render(createElement(ForgotPasswordForm, { showCompanyCode: true })));
    await type(tl.email, "ana@empresa.mx");
    await submit();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t.notSent);
    rememberCompanyCode.mockImplementation(async () => ({ error: "Código de empresa inválido" }));
    requestPasswordReset.mockClear();
    await submit();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Código de empresa inválido");
    expect(requestPasswordReset).not.toHaveBeenCalled();
  });
});

describe("/login/forgot: the brand and the privacy notice (D18, PR 7c)", () => {
  it("shows the company's logo and background with its brand, Scalia HR's name without, and the notice always", async () => {
    await act(() => root.render(createElement(ForgotPasswordForm, { showCompanyCode: true })));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(messages.app.name);
    expect(container.querySelector("[data-dpcs-slot]")?.textContent).toBe(messages.login.privacyNotice);

    const brand = {
      tenantName: "Acme Corp",
      presetId: "soft" as const,
      logoLight: `/login/brand/0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/${"a".repeat(64)}`,
      logoDark: null,
      background: `/login/brand/2f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/${"c".repeat(64)}`,
      // PR 7e-2a: the favicon is the page's (layout.tsx), never the form's.
      favicon: null,
      theme: { primary: null, secondary: null, font: null },
    };
    await act(() => root.render(createElement(ForgotPasswordForm, { showCompanyCode: false, brand })));
    const logo = container.querySelector<HTMLImageElement>("img[alt]:not([alt=''])")!;
    expect([logo.getAttribute("src"), logo.alt]).toEqual([brand.logoLight, "Acme Corp"]);
    expect(container.querySelector("[data-brand-background]")?.getAttribute("src")).toBe(brand.background);
    expect(container.querySelector("[data-dpcs-slot]")).not.toBeNull();
  });
});

describe("/auth/confirm", () => {
  const replaceState = vi.spyOn(window.history, "replaceState");

  async function open(hash: string) {
    window.history.pushState(null, "", `/auth/confirm${hash}`);
    replaceState.mockClear();
    await act(async () => root.render(createElement(ConfirmRecovery)));
  }
  const button = () => [...container.querySelectorAll("button")].find((b) => b.textContent === t.confirm || b.textContent?.includes(t.checking));
  const press = () => act(async () => button()!.click());

  it("takes the token out of the address at once and asks nothing until «Continuar» is pressed", async () => {
    confirmRecovery.mockImplementation(async () => ({ ok: true }));
    await open(`#${TOKEN}`);
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe("");
    expect(window.location.pathname).toBe("/auth/confirm");
    expect(container.textContent).toContain(t.confirmIntro);
    expect(button()?.textContent).toBe(t.confirm);
    // Loaded, re-rendered and left alone, as a mail scanner would: the link is not used.
    await act(async () => root.render(createElement(ConfirmRecovery)));
    expect(confirmRecovery).not.toHaveBeenCalled();
    expect(fullNavigate).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("asks once with the token when «Continuar» is pressed, and loads the change of password in full", async () => {
    let addressWhenAsked = "";
    confirmRecovery.mockImplementation(async () => {
      addressWhenAsked = window.location.href;
      return { ok: true };
    });
    await open(`#${TOKEN}`);
    await press();
    expect(confirmRecovery).toHaveBeenCalledTimes(1);
    expect(confirmRecovery).toHaveBeenCalledWith({ tokenHash: TOKEN });
    expect(addressWhenAsked).not.toContain(TOKEN);
    expect(fullNavigate).toHaveBeenCalledWith("/password-change");
  });

  it("shows the button busy while it checks, and a second press asks nothing more", async () => {
    confirmRecovery.mockImplementation(() => new Promise(() => {}));
    await open(`#${TOKEN}`);
    await press();
    expect(button()?.getAttribute("aria-busy")).toBe("true");
    expect(button()?.disabled).toBe(true);
    expect(button()?.textContent).toContain(t.checking);
    await press();
    expect(confirmRecovery).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("says why a link was refused in an alert that takes the focus, with the way to ask for a new one and no button", async () => {
    confirmRecovery.mockImplementation(async () => ({ ok: false, error: t.linkInvalid, retry: false }));
    await open(`#${TOKEN}`);
    await press();
    const alert = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toBe(t.linkInvalid);
    expect(document.activeElement).toBe(alert);
    expect(container.querySelector<HTMLAnchorElement>('a[href="/login/forgot"]')?.textContent).toBe(t.requestAgain);
    expect(container.querySelector("button")).toBeNull();
    expect(fullNavigate).not.toHaveBeenCalled();
  });

  it("keeps the button when the same link may still work, and a second press asks again", async () => {
    confirmRecovery.mockImplementationOnce(async () => ({ ok: false, error: "Demasiados intentos.", retry: true }));
    confirmRecovery.mockImplementationOnce(async () => ({ ok: true }));
    await open(`#${TOKEN}`);
    await press();
    const alert = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toBe("Demasiados intentos.");
    expect(document.activeElement).toBe(alert);
    expect(button()?.disabled).toBe(false);
    await press();
    expect(confirmRecovery).toHaveBeenCalledTimes(2);
    expect(fullNavigate).toHaveBeenCalledWith("/password-change");
  });

  it("says the link could not be checked when the action's answer does not arrive, and keeps the button", async () => {
    confirmRecovery.mockImplementation(async () => {
      throw new Error("network");
    });
    await open(`#${TOKEN}`);
    await press();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t.linkError);
    expect(button()?.textContent).toBe(t.confirm);
  });

  it("refuses an address with no token, or not a recovery token, without asking", async () => {
    for (const hash of ["", "#", "#pkce_0123", `#${TOKEN.toUpperCase()}`, `#${TOKEN}0`]) {
      await act(async () => root.unmount());
      root = createRoot(container);
      await open(hash);
      const alert = container.querySelector<HTMLElement>('[role="alert"]');
      expect(alert?.textContent, hash).toBe(t.linkInvalid);
      expect(document.activeElement).toBe(alert);
      expect(container.querySelector("button"), hash).toBeNull();
      expect(window.location.hash).toBe("");
    }
    expect(confirmRecovery).not.toHaveBeenCalled();
  });
});
