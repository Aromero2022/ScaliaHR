// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D68 (Phase 11 PR 6b-2, item 4): the form of «Cambiar contraseña» and of the
 * required change. The rules are the new password's hint; an error of one
 * field goes under it and takes the focus; any other error is an alert that
 * takes the focus, with the link to the MFA step when the action asks for it
 * and to the login when the session ended. After the change the next page
 * loads in full with the notice, or a message with the link to the login
 * takes the form's place when the session could not be renewed.
 */

const action = vi.fn();
const fullNavigate = vi.fn();
vi.mock("@/lib/navigation/full-reload", () => ({ fullNavigate: (...a: unknown[]) => fullNavigate(...a) }));

import { PasswordChangeForm } from "@/components/auth/password-change-form";
import { messages } from "@/lib/i18n/es-MX";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.passwordChange;
const HINT = "Debe tener al menos 12 caracteres, una letra minúscula (a-z) y un número (0-9).";
let container: HTMLElement;
let root: Root;

async function show(here = "/profile/password", reset = false) {
  await act(() => root.render(createElement(PasswordChangeForm, { action, rulesHint: HINT, email: "ana@example.test", doneHref: "/profile", here, reset })));
}
const input = (label: string) => {
  const id = [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.htmlFor;
  return container.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`)!;
};
async function type(label: string, value: string) {
  const element = input(label);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function fillAndSave() {
  await type(t.current, "Actual-12");
  await type(t.new, "Nueva-123");
  await type(t.confirm, "Nueva-123");
  await act(async () => container.querySelector("form")!.requestSubmit());
}
/** The texts aria-describedby ties to the field, in order. */
const describedBy = (element: HTMLElement) =>
  (element.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => container.querySelector(`#${CSS.escape(id)}`)?.textContent);

beforeEach(() => {
  action.mockReset();
  fullNavigate.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("PasswordChangeForm", () => {
  it("labels three password fields for password managers, with the rules as the new password's hint", async () => {
    await show();
    expect(input(t.current)).toMatchObject({ type: "password", autocomplete: "current-password", required: true });
    expect(input(t.new)).toMatchObject({ type: "password", autocomplete: "new-password", required: true });
    expect(input(t.confirm)).toMatchObject({ type: "password", autocomplete: "new-password", required: true });
    expect(describedBy(input(t.new))).toEqual([HINT]);
    const username = container.querySelector<HTMLInputElement>('input[autocomplete="username"]')!;
    expect(username.value).toBe("ana@example.test");
    expect(username.hidden).toBe(true);
  });

  it("sends the three values, and after the change loads the next page in full with the notice", async () => {
    action.mockResolvedValue({ ok: true, signInAgain: false });
    await show();
    await fillAndSave();
    expect(action).toHaveBeenCalledWith({ currentPassword: "Actual-12", newPassword: "Nueva-123", confirmPassword: "Nueva-123" });
    expect(fullNavigate).toHaveBeenCalledWith("/profile", t.saved);
  });

  it("says the change and links to the login when the session could not be renewed, leaving no notice for later", async () => {
    action.mockResolvedValue({ ok: true, signInAgain: true });
    await show();
    await fillAndSave();
    expect(fullNavigate).not.toHaveBeenCalled();
    expect(container.querySelector("form")).toBeNull();
    const status = container.querySelector<HTMLElement>('[role="status"]')!;
    expect(status.textContent).toContain(t.savedSignInAgain);
    expect(document.activeElement).toBe(status);
    const link = status.querySelector("a")!;
    expect(link.textContent).toBe(t.signInLink);
    expect(link.getAttribute("href")).toBe("/login");
  });

  it("links to the login in the alert when the session ended", async () => {
    action.mockResolvedValue({ ok: false, error: t.noSession, signInAgain: true });
    await show();
    await fillAndSave();
    const alert = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain(t.noSession);
    expect(document.activeElement).toBe(alert);
    expect([...alert.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([[t.signInLink, "/login"]]);
  });

  it("puts a field's error under that field and moves the focus there", async () => {
    action.mockResolvedValue({ ok: false, error: t.wrongCurrent, field: "currentPassword" });
    await show();
    await fillAndSave();
    const current = input(t.current);
    expect(current.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(current)).toEqual([t.wrongCurrent]);
    expect(document.activeElement).toBe(current);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(fullNavigate).not.toHaveBeenCalled();
  });

  it("moves the focus to the field again when it was sent from that field, so its error is read", async () => {
    action.mockResolvedValue({ ok: false, error: t.mismatch, field: "confirmPassword" });
    await show();
    await type(t.current, "Actual-12");
    await type(t.new, "Nueva-123");
    await type(t.confirm, "Nueva-1239");
    const confirm = input(t.confirm);
    confirm.focus();
    const focused = vi.fn();
    confirm.addEventListener("focus", focused);
    // Enter in the field: the form is sent and the focus stays in it.
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(describedBy(confirm)).toEqual([t.mismatch]);
    expect(document.activeElement).toBe(confirm);
    expect(focused).toHaveBeenCalledTimes(1);
  });

  it("says which rules the new password failed, after the hint", async () => {
    action.mockResolvedValue({ ok: false, error: t.rulesError, field: "newPassword", rules: ["min_length", "symbol"] });
    await show();
    await fillAndSave();
    const next = input(t.new);
    expect(describedBy(next)).toEqual([HINT, `${t.rulesError} ${t.failed.min_length} ${t.failed.symbol}`]);
    expect(document.activeElement).toBe(next);
  });

  it("shows any other error as an alert that takes the focus, with the link to the MFA step when asked", async () => {
    action.mockResolvedValue({ ok: false, error: t.mfaNeeded, mfaStep: true });
    await show();
    await fillAndSave();
    const alert = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain(t.mfaNeeded);
    expect(document.activeElement).toBe(alert);
    const link = alert.querySelector("a")!;
    expect(link.textContent).toBe(t.mfaLink);
    expect(link.getAttribute("href")).toBe("/mfa/verify?next=%2Fprofile%2Fpassword");
  });

  it("links the MFA step back only to a path of this origin (D69)", async () => {
    action.mockResolvedValue({ ok: false, error: t.mfaNeeded, mfaStep: true });
    await show("/\t/evil.test");
    await fillAndSave();
    expect(container.querySelector('[role="alert"] a')!.getAttribute("href")).toBe("/mfa/verify?next=%2Fdashboard");
  });

  it("says the change may have happened when the action's answer does not arrive, and the button works again", async () => {
    action.mockRejectedValue(new Error("network"));
    await show();
    await fillAndSave();
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t.unknownOutcome);
    const button = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(button.disabled).toBe(false);
    expect(button.textContent).toContain(t.submit);
  });
});

describe("PasswordChangeForm after a reset link (D68, PR 6d-2)", () => {
  async function fillNew() {
    await type(t.new, "Nueva-123");
    await type(t.confirm, "Nueva-123");
    await act(async () => container.querySelector("form")!.requestSubmit());
  }

  it("asks for no current password and sends only the new one twice", async () => {
    action.mockResolvedValue({ ok: true, signInAgain: false });
    await show("/password-change", true);
    const labels = [...container.querySelectorAll("label")].map((l) => l.textContent);
    expect(labels.some((text) => text?.startsWith(t.current))).toBe(false);
    expect(container.querySelector('input[autocomplete="current-password"]')).toBeNull();
    expect(input(t.new)).toMatchObject({ type: "password", autocomplete: "new-password", required: true });
    expect(describedBy(input(t.new))).toEqual([HINT]);
    await fillNew();
    expect(action).toHaveBeenCalledWith({ newPassword: "Nueva-123", confirmPassword: "Nueva-123" });
    expect(fullNavigate).toHaveBeenCalledWith("/profile", t.resetSaved);
  });

  it("says the reset and links to the login when the session could not be renewed", async () => {
    action.mockResolvedValue({ ok: true, signInAgain: true });
    await show("/password-change", true);
    await fillNew();
    expect(fullNavigate).not.toHaveBeenCalled();
    const status = container.querySelector<HTMLElement>('[role="status"]')!;
    expect(status.textContent).toContain(t.resetSavedSignInAgain);
    expect(document.activeElement).toBe(status);
    expect(status.querySelector("a")).not.toBeNull();
  });

  it("puts an error of the new password under it, as in a change", async () => {
    action.mockResolvedValue({ ok: false, error: t.rulesError, field: "newPassword" });
    await show("/password-change", true);
    await fillNew();
    expect(document.activeElement).toBe(input(t.new));
    expect(describedBy(input(t.new))).toContain(t.rulesError);
  });

  it("shows an error for the current password, which a reset has no field for, in the alert that takes the focus", async () => {
    action.mockResolvedValue({ ok: false, error: t.wrongCurrent, field: "currentPassword" });
    await show("/password-change", true);
    await fillNew();
    const alert = container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain(t.wrongCurrent);
    expect(document.activeElement).toBe(alert);
  });
});
