// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D68 (Phase 11 PR 6b-3): the form of «Contraseña e inicio de sesión». A save
 * that changed something loads the page in full with its message as the
 * notice (fullReload, D70); an unchanged save or a refusal is said in place.
 * Turning MFA on for everyone asks first, with the count of accounts without a
 * factor read when the confirmation opens; «Pedir a todos cambiar de
 * contraseña» asks first with the count it reaches, and cannot confirm at 0.
 * View shows the values without a control. Both say what a direct call to
 * Auth asks (D68's limit). The focus never falls to the page: an invalid save
 * goes to the first wrong field, a refused one back to its button, which names
 * the refusal; a count that answers after its confirmation closed is dropped.
 * What a save from the MFA confirmation says goes in only once it has closed,
 * never into the page its modal keeps inert.
 */

const update = vi.fn();
const requestAll = vi.fn();
const readCount = vi.fn();
const fullReload = vi.fn();
vi.mock("@/app/(protected)/admin-center/login-policy/actions", () => ({
  updateLoginPolicyAction: (...a: unknown[]) => update(...a),
  requestPasswordChangeAllAction: (...a: unknown[]) => requestAll(...a),
  readLoginPolicyCountAction: (...a: unknown[]) => readCount(...a),
}));
vi.mock("@/lib/navigation/full-reload", () => ({ fullReload: (...a: unknown[]) => fullReload(...a) }));

import { LoginPolicyForm, type WithoutNumber } from "@/components/login-policy-form";
import { messages } from "@/lib/i18n/es-MX";
import type { LoginPolicySettings } from "@/lib/auth/login-policy-values";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.loginPolicy;
const DEFAULTS: LoginPolicySettings = {
  minLength: 8,
  requireSymbol: false,
  maxAgeDays: null,
  mfaRequiredFor: "admins",
  loginIdentifier: "email",
  lockoutThreshold: 5,
  lockoutStepsMinutes: [1, 5, 15],
  selfServiceResetEnabled: true,
};
let container: HTMLElement;
let root: Root;

async function show(canEdit = true, settings: LoginPolicySettings = DEFAULTS, withoutNumber: WithoutNumber = { count: 0 }) {
  await act(() => root.render(createElement(LoginPolicyForm, { settings, canEdit, withoutNumber: canEdit ? withoutNumber : null })));
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

/** The input a visible label names (InputField's label and its htmlFor). */
const field = (label: string) => {
  const id = [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.htmlFor;
  return container.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`)!;
};
/** The checkbox or radio inside the label that says `text`. */
const choice = (text: string) =>
  [...container.querySelectorAll("label")].find((l) => l.textContent?.trim() === text)!.querySelector<HTMLInputElement>("input")!;
const button = (text: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);
const openDialog = () => document.querySelector<HTMLDialogElement>("dialog[open]");

async function type(input: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function click(element: HTMLElement) {
  await act(async () => element.click());
  await settle();
}
async function save() {
  await act(async () => container.querySelector("form")!.requestSubmit());
  await settle();
}
const statusText = () => container.querySelector("form [role='status']")!.textContent;
const alertText = () => container.querySelector("form [role='alert']")?.textContent ?? null;
/** The text a button's aria-describedby points at, or null without one. */
const describedBy = (b: HTMLElement) => {
  const id = b.getAttribute("aria-describedby");
  return id === null ? null : (document.getElementById(id)?.textContent ?? "");
};
// What the form said under its button each time a confirmation closed: the page is inert until then.
let saidAtClose: string[] = [];

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  proto.close = function (this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    saidAtClose.push((alertText() ?? "") + (statusText() ?? ""));
    this.removeAttribute("open");
    setTimeout(() => this.dispatchEvent(new Event("close")), 0);
  };
});

beforeEach(() => {
  for (const mock of [update, requestAll, readCount, fullReload]) mock.mockReset();
  saidAtClose = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("«Contraseña e inicio de sesión»: saving the rules (D68, PR 6b-3)", () => {
  it("sends the four settings, and a change loads the page in full with the message (D70), never a notice before it", async () => {
    update.mockResolvedValue({ success: true, data: { changed: true, message: t.saved } });
    await show();
    await type(field(t.password.minLength), "12");
    await click(choice(t.password.requireSymbol));
    await click(choice(t.password.expires));
    await type(field(t.password.maxAgeDays), "60");
    await save();
    expect(update).toHaveBeenCalledWith({
      minLength: 12,
      requireSymbol: true,
      maxAgeDays: 60,
      mfaRequiredFor: "admins",
      loginIdentifier: "email",
      lockoutThreshold: 5,
      lockoutStepsMinutes: [1, 5, 15],
      selfServiceResetEnabled: true,
    });
    expect(fullReload).toHaveBeenCalledWith(t.saved);
    expect(statusText()).toBe("");
  });

  it("sends no expiry while «expires» is off, whatever the days field held", async () => {
    update.mockResolvedValue({ success: true, data: { changed: true, message: t.saved } });
    await show(true, { ...DEFAULTS, maxAgeDays: 90 });
    await click(choice(t.password.expires));
    expect(container.querySelector("form")!.textContent).not.toContain(t.password.maxAgeDays);
    await save();
    expect(update).toHaveBeenCalledWith({ ...DEFAULTS, maxAgeDays: null });
  });

  it("says in place that nothing changed, and a refusal, without reloading; a refusal gives the focus back to the save", async () => {
    update.mockResolvedValue({ success: true, data: { changed: false, message: t.unchanged } });
    await show();
    expect(button(t.save, container)!.hasAttribute("aria-describedby"), "nothing said yet").toBe(false);
    await save();
    expect(statusText()).toBe(t.unchanged);
    expect(describedBy(button(t.save, container)!)).toBe(t.unchanged);
    expect(fullReload).not.toHaveBeenCalled();
    await click(choice(t.password.requireSymbol));
    expect(statusText(), "a change clears the last save's message").toBe("");
    update.mockResolvedValue({ success: false, error: t.errors.needsMfa });
    await save();
    expect(alertText()).toBe(t.errors.needsMfa);
    expect(document.activeElement).toBe(button(t.save, container));
    expect(describedBy(button(t.save, container)!), "the focused button names the refusal").toBe(t.errors.needsMfa);
    expect(fullReload).not.toHaveBeenCalled();
    await type(field(t.password.minLength), "10");
    expect(alertText(), "a change clears the refusal").toBeNull();
    update.mockRejectedValue(new Error("network"));
    await save();
    expect(alertText()).toBe(t.errors.saveError);
  });

  it("says which number is out of bounds next to it, puts the focus on it, and sends nothing", async () => {
    await show();
    for (const text of ["7", "65", "12.5", "doce", ""]) {
      await type(field(t.password.minLength), text);
      await act(async () => button(t.save, container)!.focus());
      await save();
      expect(container.textContent, text).toContain(t.errors.invalidMinLength);
      expect(document.activeElement, text).toBe(field(t.password.minLength));
    }
    await type(field(t.password.minLength), "10");
    expect(container.textContent, "a change clears the field's error").not.toContain(t.errors.invalidMinLength);
    await click(choice(t.password.expires));
    for (const text of ["29", "366", "-1"]) {
      await type(field(t.password.maxAgeDays), text);
      await act(async () => button(t.save, container)!.focus());
      await save();
      expect(container.textContent, text).toContain(t.errors.invalidMaxAge);
      expect(document.activeElement, text).toBe(field(t.password.maxAgeDays));
    }
    // Both wrong: the first one gets the focus.
    await type(field(t.password.minLength), "7");
    await save();
    expect(document.activeElement).toBe(field(t.password.minLength));
    expect(update).not.toHaveBeenCalled();
  });

  it("says what a direct call to Auth asks (D68's limit)", async () => {
    await show();
    expect(container.textContent).toContain(t.password.apiLimit);
    expect(container.textContent).toContain(t.password.floor);
  });
});

describe("MFA for everyone: the confirmation (D68, PR 6b-3, decision 11)", () => {
  it("asks first with the count of accounts without a factor; cancelling saves nothing", async () => {
    readCount.mockResolvedValue({ success: true, data: { count: 7 } });
    await show();
    await click(choice(t.mfa.everyone));
    await save();
    expect(readCount).toHaveBeenCalledWith({ count: "accounts_without_mfa" });
    expect(update).not.toHaveBeenCalled();
    const dialog = openDialog()!;
    // Both sentences in the one live region, so the second is read out with the count.
    expect(dialog.querySelector("[role='status']")!.textContent).toBe(t.mfa.withoutFactor(7) + t.mfa.withFactor);
    await click(button(t.cancel, dialog)!);
    expect(openDialog()).toBeNull();
    expect(update).not.toHaveBeenCalled();
    expect(fullReload).not.toHaveBeenCalled();
  });

  it("confirmed, saves «everyone» and loads the page in full with the message", async () => {
    readCount.mockResolvedValue({ success: true, data: { count: 0 } });
    update.mockResolvedValue({ success: true, data: { changed: true, message: t.saved } });
    await show();
    await click(choice(t.mfa.everyone));
    await save();
    await click(button(t.mfa.confirm, openDialog()!)!);
    expect(update).toHaveBeenCalledWith({ ...DEFAULTS, mfaRequiredFor: "everyone" });
    expect(fullReload).toHaveBeenCalledWith(t.saved);
  });

  it("cannot confirm while the count is unread or failed, and a refused save closes it to show the error", async () => {
    readCount.mockResolvedValue({ success: false, error: t.errors.countError });
    await show();
    await click(choice(t.mfa.everyone));
    await save();
    expect(openDialog()!.querySelector("[role='alert']")!.textContent).toBe(t.errors.countError);
    expect(button(t.mfa.confirm, openDialog()!)!.disabled).toBe(true);
    await click(button(t.cancel, openDialog()!)!);

    readCount.mockResolvedValue({ success: true, data: { count: 3 } });
    update.mockResolvedValue({ success: false, error: t.errors.noPermission });
    await save();
    await click(button(t.mfa.confirm, openDialog()!)!);
    expect(openDialog()).toBeNull();
    expect(alertText()).toBe(t.errors.noPermission);
    expect(saidAtClose.filter(Boolean), "the refusal goes in only after the confirmation closed").toEqual([]);
    expect(document.activeElement).toBe(button(t.save, container));
    expect(describedBy(button(t.save, container)!)).toBe(t.errors.noPermission);
    expect(fullReload).not.toHaveBeenCalled();
  });

  it("drops a count that answers after the confirmation was closed", async () => {
    let answer: (value: unknown) => void = () => {};
    readCount.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await show();
    await click(choice(t.mfa.everyone));
    await save();
    expect(openDialog()!.querySelector("[role='status']")!.textContent).toBe(t.mfa.loading);
    await click(button(t.cancel, openDialog()!)!);
    await act(async () => answer({ success: true, data: { count: 4 } }));
    await settle();
    expect(openDialog()).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it("a confirmed save that changed nothing closes the confirmation and says so in place", async () => {
    readCount.mockResolvedValue({ success: true, data: { count: 1 } });
    update.mockResolvedValue({ success: true, data: { changed: false, message: t.unchanged } });
    await show();
    await click(choice(t.mfa.everyone));
    await save();
    await click(button(t.mfa.confirm, openDialog()!)!);
    expect(openDialog()).toBeNull();
    expect(statusText()).toBe(t.unchanged);
    expect(saidAtClose, "the message goes in only after the confirmation closed").toEqual([""]);
    expect(describedBy(button(t.save, container)!)).toBe(t.unchanged);
    expect(fullReload).not.toHaveBeenCalled();
  });

  it("asks nothing when MFA goes back to administrators only, or stays as it was", async () => {
    update.mockResolvedValue({ success: true, data: { changed: true, message: t.saved } });
    await show(true, { ...DEFAULTS, mfaRequiredFor: "everyone" });
    await click(choice(t.mfa.admins));
    await save();
    expect(readCount).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(DEFAULTS);
  });
});

describe("«Pedir a todos cambiar de contraseña» (D68, PR 6b-3, item 4)", () => {
  it("asks first with the count it reaches, then asks everyone and loads the page in full with how many", async () => {
    readCount.mockResolvedValue({ success: true, data: { count: 12 } });
    requestAll.mockResolvedValue({ success: true, data: { marked: 12, message: t.requestAll.done(12) } });
    await show();
    await click(button(t.requestAll.open)!);
    expect(readCount).toHaveBeenCalledWith({ count: "password_change_reach" });
    const dialog = openDialog()!;
    expect(dialog.textContent).toContain(t.requestAll.reach(12));
    expect(requestAll).not.toHaveBeenCalled();
    await click(button(t.requestAll.confirm, dialog)!);
    expect(requestAll).toHaveBeenCalledWith({ confirmed: true });
    expect(fullReload).toHaveBeenCalledWith(t.requestAll.done(12));
  });

  it("cannot confirm at 0 or with the count failed; a refusal stays in the confirmation", async () => {
    readCount.mockResolvedValue({ success: true, data: { count: 0 } });
    await show();
    await click(button(t.requestAll.open)!);
    expect(button(t.requestAll.confirm, openDialog()!)!.disabled).toBe(true);
    await click(button(t.cancel, openDialog()!)!);

    readCount.mockResolvedValue({ success: false, error: t.errors.countError });
    await click(button(t.requestAll.open)!);
    expect(button(t.requestAll.confirm, openDialog()!)!.disabled).toBe(true);
    expect(openDialog()!.querySelector("[role='alert']")!.textContent).toBe(t.errors.countError);
    await click(button(t.cancel, openDialog()!)!);

    readCount.mockResolvedValue({ success: true, data: { count: 2 } });
    requestAll.mockResolvedValue({ success: false, error: t.errors.requestError });
    await click(button(t.requestAll.open)!);
    await click(button(t.requestAll.confirm, openDialog()!)!);
    expect(openDialog()!.querySelector("[role='alert']")!.textContent).toBe(t.errors.requestError);
    expect(document.activeElement, "the focus goes back to the confirm, enabled again").toBe(button(t.requestAll.confirm, openDialog()!));
    expect(describedBy(button(t.requestAll.confirm, openDialog()!)!), "and it names the refusal").toBe(t.errors.requestError);
    expect(fullReload).not.toHaveBeenCalled();
    expect(requestAll).toHaveBeenCalledTimes(1);
  });

  it("drops a reach that answers after the confirmation was closed", async () => {
    let answer: (value: unknown) => void = () => {};
    readCount.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await show();
    await click(button(t.requestAll.open)!);
    expect(openDialog()!.querySelector("[role='status']")!.textContent).toBe(t.requestAll.loading);
    await click(button(t.cancel, openDialog()!)!);
    await act(async () => answer({ success: true, data: { count: 9 } }));
    await settle();
    expect(openDialog()).toBeNull();
    expect(requestAll).not.toHaveBeenCalled();
  });
});

describe("the lockout (D68, PR 6d-1, item 7a)", () => {
  it("sends the attempts and the minutes as typed, spaces or not around the commas", async () => {
    update.mockResolvedValue({ success: true, data: { changed: true, message: t.saved } });
    await show();
    expect(choice(t.lockout.enabled).checked, "on by default (decision 13)").toBe(true);
    expect(field(t.lockout.steps).value).toBe("1, 5, 15");
    await type(field(t.lockout.threshold), "8");
    await type(field(t.lockout.steps), "2,10 , 30");
    await save();
    expect(update).toHaveBeenCalledWith({ ...DEFAULTS, lockoutThreshold: 8, lockoutStepsMinutes: [2, 10, 30] });
    expect(fullReload).toHaveBeenCalledWith(t.saved);
  });

  it("off, sends no attempts and the minutes as they were stored, whatever the fields held", async () => {
    update.mockResolvedValue({ success: true, data: { changed: true, message: t.saved } });
    await show(true, { ...DEFAULTS, lockoutStepsMinutes: [2, 4] });
    await type(field(t.lockout.steps), "nada");
    await click(choice(t.lockout.enabled));
    expect(container.querySelector("form")!.textContent).not.toContain(t.lockout.threshold);
    expect(container.querySelector("form")!.textContent).not.toContain(t.lockout.steps);
    await save();
    expect(update).toHaveBeenCalledWith({ ...DEFAULTS, lockoutThreshold: null, lockoutStepsMinutes: [2, 4] });
  });

  it("turned on from off, starts from 5 attempts and the stored minutes", async () => {
    update.mockResolvedValue({ success: true, data: { changed: true, message: t.saved } });
    await show(true, { ...DEFAULTS, lockoutThreshold: null, lockoutStepsMinutes: [3, 9] });
    expect(choice(t.lockout.enabled).checked).toBe(false);
    await click(choice(t.lockout.enabled));
    expect(field(t.lockout.threshold).value).toBe("5");
    expect(field(t.lockout.steps).value).toBe("3, 9");
    await save();
    expect(update).toHaveBeenCalledWith({ ...DEFAULTS, lockoutThreshold: 5, lockoutStepsMinutes: [3, 9] });
  });

  it("says which value is out of bounds next to it, puts the focus on it, and sends nothing", async () => {
    await show();
    for (const text of ["2", "21", "5.5", "cinco", ""]) {
      await type(field(t.lockout.threshold), text);
      await act(async () => button(t.save, container)!.focus());
      await save();
      expect(container.textContent, text).toContain(t.errors.invalidLockoutThreshold);
      expect(document.activeElement, text).toBe(field(t.lockout.threshold));
    }
    await type(field(t.lockout.threshold), "5");
    expect(container.textContent, "a change clears the field's error").not.toContain(t.errors.invalidLockoutThreshold);
    for (const text of ["", "0", "61", "5, 5", "15, 5", "1, 2, 3, 4, 5, 6", "1,,5", "1.5", "1 5", "-1"]) {
      await type(field(t.lockout.steps), text);
      await act(async () => button(t.save, container)!.focus());
      await save();
      expect(container.textContent, text).toContain(t.errors.invalidLockoutSteps);
      expect(document.activeElement, text).toBe(field(t.lockout.steps));
    }
    expect(update).not.toHaveBeenCalled();
  });

  it("says what the account-wide lock does and that the login page never tells", async () => {
    await show();
    expect(container.textContent).toContain(t.lockout.account);
  });
});

describe("«¿Olvidaste tu contraseña?» (D68, PR 6d-2, item 7c, decision 16)", () => {
  it("shows the switch on by default, described by what the link does, and sends it off; the page loads in full", async () => {
    update.mockResolvedValue({ success: true, data: { changed: true, message: t.saved } });
    await show();
    const toggle = choice(t.selfServiceReset.enabled);
    expect(toggle.checked, "on by default (decision 16)").toBe(true);
    expect(describedBy(toggle), "the checkbox names its hint").toBe(t.selfServiceReset.hint);
    const section = toggle.closest("section")!;
    expect(document.getElementById(section.getAttribute("aria-labelledby")!)!.textContent).toBe(t.selfServiceReset.heading);
    await click(toggle);
    expect(toggle.checked).toBe(false);
    await save();
    expect(update).toHaveBeenCalledWith({ ...DEFAULTS, selfServiceResetEnabled: false });
    expect(fullReload).toHaveBeenCalledWith(t.saved);
  });

  it("shows it off as stored and sends it on", async () => {
    update.mockResolvedValue({ success: true, data: { changed: true, message: t.saved } });
    await show(true, { ...DEFAULTS, selfServiceResetEnabled: false });
    expect(choice(t.selfServiceReset.enabled).checked).toBe(false);
    await click(choice(t.selfServiceReset.enabled));
    await save();
    expect(update).toHaveBeenCalledWith(DEFAULTS);
  });

  it("a change of the switch clears the last save's message and refusal; a refusal gives the focus back to the save", async () => {
    update.mockResolvedValue({ success: true, data: { changed: false, message: t.unchanged } });
    await show();
    await save();
    expect(statusText()).toBe(t.unchanged);
    await click(choice(t.selfServiceReset.enabled));
    expect(statusText(), "a change clears the last save's message").toBe("");
    update.mockResolvedValue({ success: false, error: t.errors.noPermission });
    await save();
    expect(update).toHaveBeenLastCalledWith({ ...DEFAULTS, selfServiceResetEnabled: false });
    expect(alertText()).toBe(t.errors.noPermission);
    expect(document.activeElement).toBe(button(t.save, container));
    expect(fullReload).not.toHaveBeenCalled();
    await click(choice(t.selfServiceReset.enabled));
    expect(alertText(), "a change clears the refusal").toBeNull();
  });
});

describe("view only (D68, PR 6b-3)", () => {
  it("shows the eight values and the limit, with no control and no request to everyone", async () => {
    await show(false, {
      minLength: 12,
      requireSymbol: true,
      maxAgeDays: 90,
      mfaRequiredFor: "everyone",
      loginIdentifier: "both",
      lockoutThreshold: 8,
      lockoutStepsMinutes: [2, 10, 30],
      selfServiceResetEnabled: false,
    });
    expect(container.querySelector("form, input, button")).toBeNull();
    const text = container.textContent!;
    for (const value of [
      "12",
      t.password.symbolYes,
      t.password.days(90),
      t.mfa.everyone,
      t.signIn.both,
      t.password.apiLimit,
      t.lockout.attempts(8),
      t.lockout.minutes([2, 10, 30]),
      t.lockout.account,
      t.selfServiceReset.hint,
    ]) {
      expect(text, value).toContain(value);
    }
    // PR 6d-2: the switch, said next to its own label.
    const switchValue = () =>
      [...container.querySelectorAll("dt")].find((dt) => dt.textContent === t.selfServiceReset.enabled)!.nextElementSibling!.textContent;
    expect(switchValue()).toBe(t.selfServiceReset.no);
    await show(false, DEFAULTS);
    expect(switchValue()).toBe(t.selfServiceReset.yes);
    await show(false, { ...DEFAULTS, lockoutThreshold: null });
    expect(container.textContent).toContain(t.password.never);
    expect(container.textContent).toContain(t.password.symbolNo);
    expect(container.textContent).toContain(t.lockout.off);
    expect(container.textContent, "no minutes while the lockout is off").not.toContain(t.lockout.steps);
    expect(container.textContent).not.toContain(t.requestAll.heading);
  });

  it("says the minutes in the singular only for a single step of one minute (PR 6d-1)", () => {
    expect(t.lockout.minutes([1])).toBe("1 minuto");
    expect(t.lockout.minutes([1, 5, 15])).toBe("1, 5, 15 minutos");
    expect(t.lockout.minutes([2])).toBe("2 minutos");
  });
});
