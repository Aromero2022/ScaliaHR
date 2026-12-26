// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18, D40 (Phase 11, PR 7g-3): the assistant of «Tema»: what each step shows
 * and sends, where the focus goes, and what its confirmation says. In
 * Chromium, with the real server, in theme-assistant.spec.ts; what the server
 * refuses, against the local database, in integration/theme-assistant.test.ts.
 * And the first publication's confirmation in «Tema» itself, which said that
 * a published version would be retired when there was none.
 */

const fullReload = vi.fn();
const fullNavigate = vi.fn();
vi.mock("@/lib/navigation/full-reload", () => ({
  fullReload: (notice?: string) => fullReload(notice),
  fullNavigate: (href: string, notice?: string) => fullNavigate(href, notice),
}));

import { ThemeAssistant, type ThemeAssistantProps } from "@/components/theme-assistant";
import { ThemeManager, type ThemeManagerProps } from "@/components/theme-manager";
import { messages } from "@/lib/i18n/es-MX";
import { suggestPrimary } from "@/lib/theme/brand";
import { withGlassVariant } from "@/lib/theme/glass-variant";
import { THEME_IMAGE_SPACES, type ThemeImageSpace } from "@/lib/theme/image-spaces";
import { PRESETS } from "@/lib/theme/presets";
import { formOf, type ThemeForm } from "@/lib/theme/theme-form";
import type { ThemeImageView } from "@/lib/theme/theme-input";
import { PRESET_IDS } from "@/lib/theme/tokens";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const t = messages.themeManager;
const a = t.assistant;

const DRAFT = { id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-12-26 00:00:00+00", version: 4 };
const SAVED = { ...DRAFT, updatedAt: "2026-12-26 00:01:00+00" };
const refOf = ({ id, updatedAt }: typeof DRAFT) => ({ id, updatedAt });
const CLEAN = formOf(null);
const SOFT: ThemeForm = { ...CLEAN, presetId: "soft" };
const image = (n: number): ThemeImageView => ({ fileId: `2222222${n}-2222-4222-8222-222222222222`, sha256: String(n).repeat(64), url: `/api/files/${n}`, width: 320, height: 80 });
const NONE = Object.fromEntries(THEME_IMAGE_SPACES.map((space) => [space, null])) as Record<ThemeImageSpace, null>;
const PRESET_LIST = PRESET_IDS.map((id) => PRESETS[id]);

const actions = {
  save: vi.fn<ThemeAssistantProps["actions"]["save"]>(),
  publish: vi.fn<ThemeAssistantProps["actions"]["publish"]>(),
  discard: vi.fn<ThemeAssistantProps["actions"]["discard"]>(),
  removeImage: vi.fn<ThemeAssistantProps["actions"]["removeImage"]>(),
};

let container: HTMLElement;
let root: Root;

async function open(props: Partial<ThemeAssistantProps> = {}) {
  await act(async () =>
    root.render(
      createElement(ThemeAssistant, { actions, presets: PRESET_LIST, company: "Acme Corp", published: null, draft: null, images: NONE, everPublished: false, ...props }),
    ),
  );
}

const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)];
/** A visible-by-name control: a button or a link by its text. */
function control(name: string, within: ParentNode = document.body): HTMLElement {
  const found = [...within.querySelectorAll<HTMLElement>("button, a")].filter((el) => el.textContent?.trim() === name);
  if (found.length !== 1) throw new Error(`«${name}»: ${found.length} controls`);
  return found[0]!;
}
const has = (name: string) => all("button, a").some((el) => el.textContent?.trim() === name);
/** As a browser does it: the control pressed has the focus. */
const click = (el: HTMLElement) =>
  act(async () => {
    el.focus();
    el.click();
  });
const radio = (name: string, value: string) => document.body.querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`)!;
const title = () => container.querySelector("h2")!;
const dialog = () => document.body.querySelector<HTMLDialogElement>("dialog[open]");
/** The step's own words: the pictures' are theirs. */
function words(): string {
  const copy = container.cloneNode(true) as HTMLElement;
  for (const picture of copy.querySelectorAll("[inert], [aria-hidden=true]")) picture.remove();
  return copy.textContent ?? "";
}
/** To the last step, choosing nothing. */
async function toReview() {
  await click(control(a.next));
  await click(control(a.next));
}

beforeAll(() => {
  // jsdom has no showModal().
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
  Object.assign(URL, { createObjectURL: () => "blob:imagen", revokeObjectURL: () => undefined });
});

beforeEach(() => {
  for (const mock of [fullReload, fullNavigate, ...Object.values(actions)]) mock.mockReset();
  actions.save.mockResolvedValue({ success: true, data: { message: t.saved, draft: SAVED } });
  actions.publish.mockResolvedValue({ success: true, data: { message: "Publicada." } });
  vi.stubGlobal("fetch", async () => new Response(new Blob(["imagen"]), { status: 200 }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("the steps (PR 7g-3)", () => {
  it("says which step it is, moves the focus to its title on each change and not when it opens, and saves nothing without a change", async () => {
    await open();
    expect(title().textContent).toBe("Paso 1 de 3: Sube tu logo");
    expect(document.activeElement).toBe(document.body);
    await click(control(a.next));
    expect(title().textContent).toBe("Paso 2 de 3: Elige un estilo");
    expect(document.activeElement).toBe(title());
    await click(control(a.next));
    expect(title().textContent).toBe("Paso 3 de 3: Revisa y publica");
    expect(document.activeElement).toBe(title());
    await click(control(a.previous));
    expect(title().textContent).toBe("Paso 2 de 3: Elige un estilo");
    expect(document.activeElement).toBe(title());
    expect(actions.save).not.toHaveBeenCalled();
  });

  it("«Siguiente» saves what changed on the draft as it is, and the publishing sends the draft the save answered", async () => {
    await open({ draft: { ...DRAFT, ...CLEAN }, published: { ...CLEAN, images: NONE }, everPublished: true });
    await click(control(a.next));
    await click(radio("assistant-style", "soft"));
    await click(control(a.next));
    expect(actions.save.mock.calls).toEqual([[{ draft: refOf(DRAFT), ...SOFT }]]);
    await click(control(t.publish));
    await click(control(t.publishDialog.submit, dialog()!));
    expect(actions.save).toHaveBeenCalledTimes(1);
    expect(actions.publish.mock.calls).toEqual([[refOf(SAVED)]]);
    expect(fullNavigate.mock.calls).toEqual([["/admin-center/theme", "Publicada."]]);
  });

  it("the login's checkbox is saved by the publishing, before it", async () => {
    await open({ draft: { ...DRAFT, ...SOFT } });
    await toReview();
    await click(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
    await click(control(t.publish));
    await click(control(t.publishDialog.submit, dialog()!));
    expect(actions.save.mock.calls).toEqual([[{ draft: refOf(DRAFT), ...SOFT, loginBrand: true }]]);
    expect(actions.publish.mock.calls).toEqual([[refOf(SAVED)]]);
  });

  it("«Atrás» keeps the choice and saves nothing", async () => {
    await open();
    await click(control(a.next));
    await click(radio("assistant-style", "bento"));
    await click(control(a.previous));
    expect(actions.save).not.toHaveBeenCalled();
    await click(control(a.next));
    expect(actions.save.mock.calls).toEqual([[{ draft: null, ...CLEAN, presetId: "bento" }]]);
    expect(radio("assistant-style", "bento").checked).toBe(true);
  });

  it("the logo for dark backgrounds opens with its button, which gives it the focus, and is there from the start when there is one", async () => {
    await open();
    expect(all("[data-theme-image]").map((el) => el.dataset.themeImage)).toEqual(["logo_light"]);
    await click(control(a.logo.addDark));
    expect(all("[data-theme-image]").map((el) => el.dataset.themeImage)).toEqual(["logo_light", "logo_dark"]);
    expect(document.activeElement).toBe(all('[data-theme-image="logo_dark"]')[0]);
    expect(has(a.logo.addDark)).toBe(false);
    await act(async () => root.unmount());
    root = createRoot(container);
    await open({ images: { ...NONE, logo_dark: image(1) } });
    expect(all("[data-theme-image]")).toHaveLength(2);
  });
});

describe("the pictures (PR 7g-3)", () => {
  it("are inert and hidden from assistive technology, name the company and draw its logo; the styles' names carry words of their own", async () => {
    await open({ images: { ...NONE, logo_light: image(1) } });
    await click(control(a.next));
    const pictures = all("label [inert]");
    expect(pictures).toHaveLength(PRESET_IDS.length);
    for (const picture of pictures) {
      expect(picture.getAttribute("aria-hidden")).toBe("true");
      expect(picture.textContent).toContain("Acme Corp");
      expect(picture.querySelectorAll("img")).toHaveLength(1);
    }
    for (const id of PRESET_IDS) {
      const words = document.getElementById(radio("assistant-style", id).getAttribute("aria-describedby")!);
      expect(words?.textContent, id).toBe(a.style.looks[id]);
    }
  });

  it("Glass's variants appear with it, and its card changes at once", async () => {
    await open();
    await click(control(a.next));
    const card = () => radio("assistant-style", "glass").closest("label")!.querySelector<HTMLElement>("[data-glass-preview]")!;
    expect(all('input[name="theme-glass-variant"]')).toHaveLength(0);
    expect(card().dataset.glassPreviewVariant).toBe("panel");
    expect(card().querySelectorAll("[data-glass-preview-card]")).toHaveLength(0);
    await click(radio("assistant-style", "glass"));
    await click(radio("theme-glass-variant", "cards"));
    expect(card().dataset.glassPreviewVariant).toBe("cards");
    expect(card().querySelectorAll("[data-glass-preview-card]")).toHaveLength(2);
    await click(radio("assistant-style", "soft"));
    expect(all('input[name="theme-glass-variant"]')).toHaveLength(0);
  });

  it("the login is Scalia's until the company's brand is chosen, and then it has the company's logo", async () => {
    await open({ draft: { ...DRAFT, ...SOFT }, images: { ...NONE, logo_light: image(1) } });
    await toReview();
    const login = () => all("figure")[0]!;
    expect(login().textContent).toContain(messages.app.name);
    expect(login().querySelectorAll("img")).toHaveLength(0);
    await click(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
    expect(login().textContent).not.toContain(messages.app.name);
    expect(login().querySelectorAll("img")).toHaveLength(1);
  });

  it("says that a bar will use the other logo when one is missing, in the mode shown or not", async () => {
    await open({ draft: { ...DRAFT, ...CLEAN }, images: { ...NONE, logo_light: image(1) } });
    await toReview();
    expect(words()).toContain(t.images.barLogoFallback("dark"));
    await act(async () => root.unmount());
    root = createRoot(container);
    await open({ draft: { ...DRAFT, ...CLEAN }, images: { ...NONE, logo_light: image(1), logo_dark: image(2) } });
    await toReview();
    expect(words()).not.toContain(t.images.barLogoFallback("dark"));
  });
});

describe("the company's own color (PR 7g-3)", () => {
  const RED = "#dc2626";

  it("that falls short with the style chosen is said there, holds «Siguiente» back and is fixed with the suggestion", async () => {
    await open({ draft: { ...DRAFT, ...CLEAN, presetId: "glass", primary: RED } });
    await click(control(a.next));
    await click(radio("theme-glass-variant", "intense"));
    const problem = document.getElementById("assistant-primary-problem")!;
    expect(problem.textContent).toContain(a.style.primaryLow);
    expect(control(a.next).getAttribute("aria-disabled")).toBe("true");
    expect(control(a.next).getAttribute("aria-describedby")).toBe(problem.id);
    await click(control(a.next));
    expect(title().textContent).toBe("Paso 2 de 3: Elige un estilo");
    expect(actions.save).not.toHaveBeenCalled();
    await click(control(t.applySuggestion));
    expect(problem.textContent).toBe("");
    expect(document.activeElement).toBe(radio("assistant-style", "glass"));
    await click(control(a.next));
    const primary = suggestPrimary(withGlassVariant(PRESETS.glass, "intense"), RED);
    expect(primary).not.toBeNull();
    expect(actions.save.mock.calls).toEqual([[{ draft: refOf(DRAFT), ...CLEAN, presetId: "glass", glassVariant: "intense", primary }]]);
  });

  it("waits for step 2 when it is step 1 that leaves with it: nothing is saved and nothing is refused", async () => {
    await open({ draft: { ...DRAFT, ...CLEAN, presetId: "glass", primary: RED } });
    await click(control(a.next));
    await click(radio("theme-glass-variant", "intense"));
    await click(control(a.previous));
    await click(control(a.next));
    expect(title().textContent).toBe("Paso 2 de 3: Elige un estilo");
    expect(actions.save).not.toHaveBeenCalled();
  });
});

describe("what there is to publish (the user's answers of 2026-12-26)", () => {
  it("a company that never published may publish Clean as it is", async () => {
    await open();
    await toReview();
    await click(control(t.publish));
    expect(dialog()!.textContent).toContain(t.publishDialog.firstBody);
    expect(dialog()!.textContent).not.toMatch(/retirada/);
    await click(control(t.publishDialog.submit, dialog()!));
    expect(actions.save.mock.calls).toEqual([[{ draft: null, ...CLEAN }]]);
    expect(actions.publish.mock.calls).toEqual([[refOf(SAVED)]]);
  });

  it.each([
    ["with a published theme", { published: { ...SOFT, images: NONE } }],
    ["with one published before, back to Scalia's theme", { published: null }],
  ])("nothing %s and no change: no «Publicar», says so and offers to go back", async (_, props) => {
    await open({ ...props, everPublished: true });
    await toReview();
    expect(has(t.publish)).toBe(false);
    expect(words()).toContain(a.review.noChanges);
    expect(all(`section a[href="/admin-center/theme"]`)).toHaveLength(1);
    // A change brings it.
    await click(control(a.previous));
    await click(radio("assistant-style", "bento"));
    await click(control(a.next));
    expect(has(t.publish)).toBe(true);
    expect(words()).not.toContain(a.review.noChanges);
  });

  it("the confirmation names only what the steps do not show and changes against the theme in use, and what goes away", async () => {
    const images = { ...NONE, logo_light: image(1), favicon: image(2), login_background: image(3) };
    const published = { ...SOFT, images: { ...NONE, logo_light: image(9), favicon: image(2), glass_background: image(4) } };
    await open({ draft: { ...DRAFT, ...SOFT, presetId: "bento", font: "atkinson-hyperlegible" }, published, images, everPublished: true });
    await toReview();
    await click(control(t.publish));
    expect(dialog()!.textContent).toContain(t.publishDialog.body);
    expect(dialog()!.textContent).toContain("Frente al tema en uso, también cambia: la tipografía, el fondo del inicio de sesión.");
    expect(dialog()!.textContent).toContain("Se quita: el fondo de Glass.");
    expect(dialog()!.textContent).not.toContain("favicon");
  });

  it("and says nothing more when only the logo, the style or the colors change", async () => {
    await open({ draft: { ...DRAFT, ...SOFT }, published: { ...CLEAN, images: NONE }, images: { ...NONE, logo_light: image(1) }, everPublished: true });
    await toReview();
    await click(control(t.publish));
    expect(dialog()!.querySelectorAll("p")).toHaveLength(1);
  });
});

describe("the draft and the refusals (PR 7g-3)", () => {
  it("says there was a draft and «Empezar de nuevo» discards it with its confirmation, then loads the page", async () => {
    actions.discard.mockResolvedValue({ success: true, data: { message: "Descartado." } });
    await open({ draft: { ...DRAFT, ...SOFT } });
    expect(words()).toContain(a.draftFound(4));
    await click(control(a.startOver));
    expect(dialog()!.textContent).toContain(t.discardDialog.body);
    expect(actions.discard).not.toHaveBeenCalled();
    await click(control(t.discardDialog.submit, dialog()!));
    expect(actions.discard.mock.calls).toEqual([[refOf(DRAFT)]]);
    expect(fullReload.mock.calls).toEqual([["Descartado."]]);
  });

  it("does not say it of a draft its own steps start", async () => {
    await open();
    await click(control(a.next));
    await click(radio("assistant-style", "soft"));
    await click(control(a.next));
    await click(control(a.previous));
    await click(control(a.previous));
    expect(has(a.startOver)).toBe(false);
  });

  it.each([
    ["another person's change", () => actions.save.mockResolvedValue({ success: false, error: t.errors.draftChanged, stale: true }), t.errors.draftChanged],
    ["a lost answer", () => actions.save.mockRejectedValue(new Error("network")), t.errors.uncertain],
  ])("%s stops the assistant where it is and offers the theme as it is now", async (_, answer, error) => {
    answer();
    await open({ draft: { ...DRAFT, ...CLEAN } });
    await click(control(a.next));
    await click(radio("assistant-style", "soft"));
    await click(control(a.next));
    expect(title().textContent).toBe("Paso 2 de 3: Elige un estilo");
    expect(container.querySelector('[role="alert"]')!.textContent).toContain(error);
    expect(document.activeElement).toBe(control(t.errors.reloadCurrent));
    expect((control(a.next) as HTMLButtonElement).disabled).toBe(true);
    await click(control(t.errors.reloadCurrent));
    expect(fullReload).toHaveBeenCalledTimes(1);
  });

  it("a refusal that is not about the draft is said, and the same step may be tried again", async () => {
    actions.save.mockResolvedValueOnce({ success: false, error: t.errors.saveError });
    await open();
    await click(control(a.next));
    await click(radio("assistant-style", "soft"));
    await click(control(a.next));
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t.errors.saveError);
    expect(document.activeElement).toBe(control(a.next));
    await click(control(a.next));
    expect(title().textContent).toBe("Paso 3 de 3: Revisa y publica");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("a refused publishing closes its confirmation and says why; the draft it saved is sent the next time", async () => {
    actions.publish.mockResolvedValueOnce({ success: false, error: t.errors.saveError });
    await open();
    await toReview();
    for (const attempt of [1, 2]) {
      await click(control(t.publish));
      await click(control(t.publishDialog.submit, dialog()!));
      expect(actions.publish).toHaveBeenCalledTimes(attempt);
      if (attempt === 1) {
        expect(dialog()).toBeNull();
        expect(container.querySelector('[role="alert"]')!.textContent).toBe(t.errors.saveError);
      }
    }
    expect(actions.save).toHaveBeenCalledTimes(1);
    expect(actions.publish.mock.calls).toEqual([[refOf(SAVED)], [refOf(SAVED)]]);
    expect(fullNavigate).toHaveBeenCalledTimes(1);
  });
});

describe("its words (D43)", () => {
  it("never say «preset» nor a contrast ratio", () => {
    const texts = (value: unknown): string[] =>
      typeof value === "string" ? [value] : typeof value === "function" ? [String(value("x"))] : value !== null && typeof value === "object" ? Object.values(value).flatMap(texts) : [];
    const said = texts(a);
    expect(said.length).toBeGreaterThan(40);
    expect(said.filter((text) => /preset|:1\b|ratio|contraste/i.test(text))).toEqual([]);
  });
});

describe("the first publication in «Tema» itself (the user's answer 6)", () => {
  const editor = (published: boolean): ThemeManagerProps => {
    const version = { id: DRAFT.id, version: 1, presetId: "soft" as const, label: "Soft", hasLogo: false, hasBackground: false, hasGlassBackground: false, status: "published" as const, restoredFrom: null, when: "" };
    return {
      actions: { ...actions, restore: vi.fn(), reset: vi.fn() },
      presets: PRESET_LIST,
      images: NONE,
      published: published ? ({ ...SOFT, ...version } as unknown as ThemeManagerProps["published"]) : null,
      draft: { ...DRAFT, ...SOFT },
      history: [],
      canEdit: true,
    };
  };

  it.each([
    [false, t.publishDialog.firstBody],
    [true, t.publishDialog.body],
  ])("with a published version: %s", async (published, body) => {
    await act(async () => root.render(createElement(ThemeManager, editor(published))));
    await click(control(t.publish));
    expect(dialog()!.querySelector("p")!.textContent).toBe(body);
    expect(/retirada/.test(dialog()!.textContent ?? "")).toBe(published);
  });
});
