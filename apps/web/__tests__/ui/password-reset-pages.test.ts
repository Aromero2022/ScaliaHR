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
 * - /auth/confirm: the token leaves the address bar before the action is
 *   called, the action is called once, a link Auth accepts loads the change of
 *   password in full, and any other says why with the way to ask again.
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

describe("/auth/confirm", () => {
  const replaceState = vi.spyOn(window.history, "replaceState");

  async function open(hash: string) {
    window.history.pushState(null, "", `/auth/confirm${hash}`);
    replaceState.mockClear();
    await act(async () => root.render(createElement(ConfirmRecovery)));
  }

  it("takes the token out of the address before asking, asks once, and loads the change of password in full", async () => {
    let addressWhenAsked = "";
    confirmRecovery.mockImplementation(async () => {
      addressWhenAsked = window.location.href;
      return { ok: true };
    });
    await open(`#${TOKEN}`);
    expect(confirmRecovery).toHaveBeenCalledTimes(1);
    expect(confirmRecovery).toHaveBeenCalledWith({ tokenHash: TOKEN });
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(addressWhenAsked).not.toContain(TOKEN);
    expect(window.location.hash).toBe("");
    expect(window.location.pathname).toBe("/auth/confirm");
    expect(fullNavigate).toHaveBeenCalledWith("/password-change");
  });

  it("says it is checking the link while it waits", async () => {
    confirmRecovery.mockImplementation(() => new Promise(() => {}));
    await open(`#${TOKEN}`);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t.checking);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("says why a link was refused in an alert that takes the focus, with the way to ask for a new one", async () => {
    confirmRecovery.mockImplementation(async () => ({ ok: false, error: t.linkInvalid }));
    await open(`#${TOKEN}`);
    const alert = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toBe(t.linkInvalid);
    expect(document.activeElement).toBe(alert);
    expect(container.querySelector<HTMLAnchorElement>('a[href="/login/forgot"]')?.textContent).toBe(t.requestAgain);
    expect(fullNavigate).not.toHaveBeenCalled();
  });

  it("says the link could not be checked when the action's answer does not arrive", async () => {
    confirmRecovery.mockImplementation(async () => {
      throw new Error("network");
    });
    await open(`#${TOKEN}`);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(t.linkError);
  });
});
