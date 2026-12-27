// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D68 (Phase 11 PR 6c, item 6): the login form's identifier field. An employee
 * number signs in only once the company is named (D21): on a tenant subdomain
 * the host names it, so the field asks for an email or a number from the start;
 * on the app host it asks for an email until a company code is typed. The page
 * never reads the tenant (tenant-host.test.ts), so the field cannot follow the
 * tenant's policy: the server applies it, with one message for every refusal.
 * The form sends the identifier as typed, under one key.
 */

const signIn = vi.fn();
const rememberCompanyCode = vi.fn();
vi.mock("@/app/login/actions", () => ({
  signIn: (...a: unknown[]) => signIn(...a),
  rememberCompanyCode: (...a: unknown[]) => rememberCompanyCode(...a),
}));
const push = vi.fn();
const fullNavigate = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: (...a: unknown[]) => push(...a), refresh: vi.fn() }) }));
vi.mock("@/lib/navigation/full-reload", () => ({ fullNavigate: (...a: unknown[]) => fullNavigate(...a) }));

import LoginForm from "@/app/login/login-form";
import { messages } from "@/lib/i18n/es-MX";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.login;
let container: HTMLElement;
let root: Root;

async function show(showCompanyCode: boolean) {
  await act(() => root.render(createElement(LoginForm, { showCompanyCode })));
}
const labels = () => [...container.querySelectorAll("label")].map((l) => l.textContent?.replace(/\s*\*$/, "").trim());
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
/** What the identifier field shows: its label, type and placeholder, and what browsers may do with it. */
const identifierField = () => {
  const element = container.querySelector<HTMLInputElement>('input[autocomplete="username"]')!;
  const label = [...container.querySelectorAll("label")].find((l) => l.htmlFor === element.id)?.textContent?.replace(/\s*\*$/, "").trim();
  return {
    label,
    type: element.type,
    placeholder: element.placeholder,
    autocomplete: element.getAttribute("autocomplete"),
    autocapitalize: element.getAttribute("autocapitalize"),
    spellcheck: element.getAttribute("spellcheck"),
    required: element.required,
  };
};
const forEmail = { label: t.email, type: "email", placeholder: t.emailPlaceholder };
const forEither = { label: t.identifier, type: "text", placeholder: t.identifierPlaceholder };
const browserHints = { autocomplete: "username", autocapitalize: "none", spellcheck: "false", required: true };

beforeEach(() => {
  signIn.mockReset().mockResolvedValue({ error: "Correo, número de empleado o contraseña incorrectos." });
  rememberCompanyCode.mockReset().mockResolvedValue({});
  push.mockReset();
  fullNavigate.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
});

describe("the identifier field (D68, PR 6c)", () => {
  it("asks for an email or a number on a tenant subdomain, with no company code field", async () => {
    await show(false);
    expect(labels()).toEqual([t.identifier, t.password]);
    expect(identifierField()).toEqual({ ...forEither, ...browserHints });
  });

  it("asks for an email on the app host until a company code is typed, and again once it is cleared", async () => {
    await show(true);
    expect(labels()).toEqual([t.companyCode, t.email, t.password]);
    expect(identifierField()).toEqual({ ...forEmail, ...browserHints });

    await type(t.companyCode, "   ");
    expect(identifierField()).toEqual({ ...forEmail, ...browserHints });

    await type(t.companyCode, "acme-corp");
    expect(identifierField()).toEqual({ ...forEither, ...browserHints });

    await type(t.companyCode, "");
    expect(identifierField()).toEqual({ ...forEmail, ...browserHints });
  });

  it("keeps what was typed when the label changes, and sends it under one key with the password", async () => {
    await show(true);
    await type(t.email, "EMP-001");
    await type(t.companyCode, "acme-corp");
    expect(field(t.identifier).value).toBe("EMP-001");
    await type(t.password, "secreto-123");
    await act(async () => container.querySelector("form")!.requestSubmit());

    expect(rememberCompanyCode).toHaveBeenCalledWith("acme-corp");
    expect(signIn.mock.calls).toEqual([[{ identifier: "EMP-001", password: "secreto-123" }]]);
    // The refusal is announced as it appears (WCAG 4.1.3).
    expect(container.querySelector("[role='alert']")?.textContent).toBe("Correo, número de empleado o contraseña incorrectos.");
  });

  it("clears a remembered company code when the field is empty, so the server's tenant is the one the field shows", async () => {
    await show(true);
    await type(t.email, "ana@empresa.mx");
    await type(t.password, "secreto-123");
    await act(async () => container.querySelector("form")!.requestSubmit());

    expect(rememberCompanyCode.mock.calls).toEqual([[""]]);
    expect(rememberCompanyCode.mock.invocationCallOrder[0]).toBeLessThan(signIn.mock.invocationCallOrder[0]!);
    expect(signIn.mock.calls).toEqual([[{ identifier: "ana@empresa.mx", password: "secreto-123" }]]);
  });

  it("does not sign in when the company code is refused", async () => {
    rememberCompanyCode.mockResolvedValue({ error: "Código de empresa no válido." });
    await show(true);
    await type(t.companyCode, "Acme Corp");
    await type(t.identifier, "EMP-001");
    await type(t.password, "secreto-123");
    await act(async () => container.querySelector("form")!.requestSubmit());

    expect(signIn).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Código de empresa no válido.");
  });

  it("links to «Olvidé mi contraseña» after the submit button, as a full load (D68, PR 6d-2)", async () => {
    await show(false);
    const link = container.querySelector<HTMLAnchorElement>('a[href="/login/forgot"]')!;
    expect(link.textContent).toBe(t.forgotLink);
    const submit = container.querySelector('button[type="submit"]')!;
    expect(submit.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("where a sign-in goes (D68, PRs 6b-2 and 6e-3)", () => {
  async function signInWith(result: Awaited<ReturnType<typeof signIn>>) {
    signIn.mockResolvedValue(result);
    await show(false);
    await type(t.identifier, "EMP-001");
    await type(t.password, `p-${crypto.randomUUID()}`);
    await act(async () => container.querySelector("form")!.requestSubmit());
  }

  it("loads /dashboard in full when there is nothing more to do (D18, PR 7h-1), never through the router", async () => {
    await signInWith({});
    expect(fullNavigate.mock.calls).toEqual([["/dashboard"]]);
    expect(push).not.toHaveBeenCalled();
  });

  it("loads the change in full when one is required", async () => {
    await signInWith({ passwordChange: true });
    expect(fullNavigate.mock.calls).toEqual([["/password-change"]]);
    expect(push).not.toHaveBeenCalled();
  });

  it("loads in full the first page the server named, which says the notice of an MFA reset once", async () => {
    await signInWith({ notice: { text: t.mfaResetNotice, path: "/mfa/enroll" } });
    expect(fullNavigate.mock.calls).toEqual([["/mfa/enroll", t.mfaResetNotice]]);
    expect(push).not.toHaveBeenCalled();
  });

  it("goes where the notice says even with a required change: the server already chose that page", async () => {
    await signInWith({ passwordChange: true, notice: { text: t.mfaResetNotice, path: "/password-change" } });
    expect(fullNavigate.mock.calls).toEqual([["/password-change", t.mfaResetNotice]]);
  });
});

describe("the login's brand and privacy notice (D18, PR 7c)", () => {
  const brand = {
    tenantName: "Acme Corp",
    presetId: "soft" as const,
    logoLight: `/login/brand/0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/${"a".repeat(64)}`,
    logoDark: `/login/brand/1f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/${"b".repeat(64)}`,
    background: `/login/brand/2f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/${"c".repeat(64)}`,
    // PR 7e-2a: the favicon is the page's (layout.tsx), never the form's.
    favicon: null,
    theme: { primary: null, secondary: null, font: null },
  };
  const privacy = () => container.querySelector("[data-dpcs-slot]");

  it("shows Scalia HR's name and the privacy notice's place without a brand", async () => {
    await show(true);
    expect(container.querySelector("h1")?.textContent).toBe(messages.app.name);
    expect(container.querySelector("img")).toBeNull();
    expect(privacy()?.textContent).toBe(t.privacyNotice);
    // After the form, so the keyboard reaches the form first.
    expect(container.querySelector("form")!.compareDocumentPosition(privacy()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the company's logos with its name as text alternative, its background as decoration, and the notice", async () => {
    await act(() => root.render(createElement(LoginForm, { showCompanyCode: false, brand })));
    const logos = [...container.querySelectorAll<HTMLImageElement>("h1 img")];
    expect(logos.map((img) => [img.getAttribute("src"), img.alt, img.dataset.brandLogo])).toEqual([
      [brand.logoLight, "Acme Corp", "light"],
      [brand.logoDark, "Acme Corp", "dark"],
    ]);
    const background = container.querySelector<HTMLImageElement>("[data-brand-background]")!;
    expect([background.getAttribute("src"), background.alt, background.getAttribute("aria-hidden")]).toEqual([brand.background, "", "true"]);
    expect(privacy()?.textContent).toBe(t.privacyNotice);
  });

  it("uses one logo for both modes when the version has only one, and Scalia HR's name when it has none", async () => {
    await act(() => root.render(createElement(LoginForm, { showCompanyCode: false, brand: { ...brand, logoLight: null } })));
    const only = [...container.querySelectorAll<HTMLImageElement>("h1 img")];
    expect(only.map((img) => [img.getAttribute("src"), img.dataset.brandLogo])).toEqual([[brand.logoDark, undefined]]);
    await act(() => root.render(createElement(LoginForm, { showCompanyCode: false, brand: { ...brand, logoLight: null, logoDark: null, background: null } })));
    expect(container.querySelector("h1")?.textContent).toBe(messages.app.name);
    expect(container.querySelector("img")).toBeNull();
    expect(privacy()).not.toBeNull();
  });
});
