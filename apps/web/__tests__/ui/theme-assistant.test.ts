// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18, D40 (Phase 11, PR 7g-3): the assistant of «Tema»: what each step shows
 * and sends, where the focus goes, and what its confirmation says. In
 * Chromium, with the real server, in theme-wizard.spec.ts; what the server
 * refuses, against the local database, in integration/theme-assistant.test.ts.
 * And the confirmations of «Tema» itself: publishing and restoring said that
 * a published version would be retired when there was none; and what its
 * «Publicar» sends (PR 7g-4).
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
/** The version published now, as the page hands it over. */
const PUBLISHED_ID = "33333333-3333-4333-8333-333333333333";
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
/** Until the images, read outside of React, are on the screen (or said to have failed). */
const shown = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => undefined);
    check();
  });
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
  vi.stubGlobal("fetch", async () => new Response("imagen", { status: 200, headers: { "content-type": "image/png" } }));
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
    await open({ draft: { ...DRAFT, ...CLEAN }, published: { ...CLEAN, id: PUBLISHED_ID, images: NONE }, everPublished: true });
    await click(control(a.next));
    await click(radio("assistant-style", "soft"));
    await click(control(a.next));
    expect(actions.save.mock.calls).toEqual([[{ draft: refOf(DRAFT), ...SOFT }]]);
    await click(control(t.publish));
    await click(control(t.publishDialog.submit, dialog()!));
    expect(actions.save).toHaveBeenCalledTimes(1);
    expect(actions.publish.mock.calls).toEqual([[{ ...refOf(SAVED), publishedId: PUBLISHED_ID }]]);
    expect(fullNavigate.mock.calls).toEqual([["/admin-center/theme", "Publicada."]]);
  });

  it("the publishing says the version published when the screen opened, though the page is drawn again underneath with another", async () => {
    const seen = { ...SOFT, id: PUBLISHED_ID, images: NONE };
    await open({ draft: { ...DRAFT, ...CLEAN }, published: seen, everPublished: true });
    await open({ draft: { ...DRAFT, ...CLEAN }, published: { ...seen, id: "44444444-4444-4444-8444-444444444444" }, everPublished: true });
    await toReview();
    await click(control(t.publish));
    await click(control(t.publishDialog.submit, dialog()!));
    expect(actions.publish.mock.calls).toEqual([[{ ...refOf(DRAFT), publishedId: PUBLISHED_ID }]]);
  });

  it("the login's checkbox is saved by the publishing, before it", async () => {
    await open({ draft: { ...DRAFT, ...SOFT } });
    await toReview();
    await click(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
    await click(control(t.publish));
    await click(control(t.publishDialog.submit, dialog()!));
    expect(actions.save.mock.calls).toEqual([[{ draft: refOf(DRAFT), ...SOFT, loginBrand: true }]]);
    expect(actions.publish.mock.calls).toEqual([[{ ...refOf(SAVED), publishedId: null }]]);
  });

  it("starts from the theme in use when there is no draft, and a change of it starts one", async () => {
    await open({ published: { ...SOFT, loginBrand: true, id: PUBLISHED_ID, images: NONE }, everPublished: true });
    await click(control(a.next));
    expect(radio("assistant-style", "soft").checked).toBe(true);
    await click(radio("assistant-style", "bento"));
    await click(control(a.next));
    expect(actions.save.mock.calls).toEqual([[{ draft: null, ...SOFT, loginBrand: true, presetId: "bento" }]]);
  });

  it("the second click of a double click does nothing in the step it lands on: neither its buttons, nor its link, nor a style's card", async () => {
    await open({ published: { ...SOFT, id: PUBLISHED_ID, images: NONE }, everPublished: true });
    /** A click as the browser numbers it: 1, and 2 for the second of a double click. */
    const press = async (el: HTMLElement, detail: 1 | 2) => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, detail });
      await act(async () => void el.dispatchEvent(event));
      return event.defaultPrevented;
    };
    await press(control(a.next), 1);
    await press(control(a.next), 2);
    await press(radio("assistant-style", "bento").closest("label")!, 2);
    expect(title().textContent).toBe("Paso 2 de 3: Elige un estilo");
    expect(radio("assistant-style", "soft").checked).toBe(true);
    await press(control(a.next), 1);
    expect(await press(control(a.back), 2), "the link that leaves").toBe(true);
    await press(control(a.previous), 1);
    await press(control(a.previous), 2);
    expect(title().textContent).toBe("Paso 2 de 3: Elige un estilo");
    // One that begins in the step does work there.
    await press(radio("assistant-style", "glass").closest("label")!, 1);
    await press(radio("assistant-style", "bento").closest("label")!, 2);
    expect(radio("assistant-style", "bento").checked).toBe(true);
    await press(control(a.next), 1);
    await press(control(t.publish), 2);
    expect(dialog()).toBeNull();
    await press(control(t.publish), 1);
    expect(dialog()).not.toBeNull();
  });

  it("no choice moves while a step is saved: neither the style nor Glass's variant", async () => {
    let answer: (result: Awaited<ReturnType<ThemeAssistantProps["actions"]["save"]>>) => void = () => undefined;
    actions.save.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await open();
    await click(control(a.next));
    await click(radio("assistant-style", "glass"));
    const choices = () => all('input[name="assistant-style"], input[name="theme-glass-variant"]') as HTMLInputElement[];
    expect(choices().filter((input) => input.disabled)).toEqual([]);
    await click(control(a.next));
    expect(choices()).toHaveLength(PRESET_IDS.length + 3);
    expect(choices().filter((input) => !input.disabled)).toEqual([]);
    await act(async () => answer({ success: true, data: { message: t.saved, draft: SAVED } }));
    expect(title().textContent).toBe("Paso 3 de 3: Revisa y publica");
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

  it("step 1 shows the copies it keeps, not the signed links, which expire while one is in the others", async () => {
    await open({ images: { ...NONE, logo_light: image(1), logo_dark: image(2) } });
    await toReview();
    await click(control(a.previous));
    await click(control(a.previous));
    await shown(() => expect(all("[data-theme-image] img").map((img) => img.getAttribute("src"))).toEqual(["blob:imagen", "blob:imagen"]));
  });

  it("the last step says in words which style the pictures show, for who does not see them", async () => {
    await open({ draft: { ...DRAFT, ...CLEAN, presetId: "glass", glassVariant: "cards" } });
    await toReview();
    expect(container.querySelector("section > p.sr-only")!.textContent).toBe(a.review.shown(`Glass, ${t.glassVariants.cards.name}`));
  });

  it.each([
    ["a logo", { logo_light: image(1) }, {}, a.imagesFailed, a.imagesFailed, a.imagesFailed],
    ["the login's background, with the company's brand", { login_background: image(1) }, { loginBrand: true }, "", "", a.imagesFailed],
    ["Glass's background", { glass_background: image(1) }, { presetId: "glass" as const }, "", t.previewGlassFailed, t.previewGlassFailed],
  ])("%s that cannot be read is said in the steps whose pictures show it, in the region that announces it", async (_, images, form, inColors, inStyle, inReview) => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    await open({ draft: { ...DRAFT, ...CLEAN, ...form }, images: { ...NONE, ...images } });
    const region = container.querySelector("section > [aria-live='polite']")!;
    // Step 1 draws the logos in its palettes (PR 7g-4), and no background.
    await shown(() => expect(region.textContent).toBe(inColors));
    await click(control(a.next));
    await shown(() => expect(region.textContent).toBe(inStyle));
    await click(control(a.next));
    await shown(() => expect(region.textContent).toContain(inReview));
    await click(control(a.previous));
    await click(control(a.previous));
    expect(region.textContent).toBe(inColors);
  });

  it("and nothing is said of an image no picture shows: the login's background without the company's brand", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    await open({ draft: { ...DRAFT, ...CLEAN }, images: { ...NONE, login_background: image(1), glass_background: image(2) } });
    await toReview();
    await click(radio("assistant-mode", "dark"));
    expect(words()).not.toContain(a.imagesFailed);
    expect(words()).not.toContain(t.previewGlassFailed);
    // It had failed all along: the company's brand brings it.
    await click(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
    await shown(() => expect(words()).toContain(a.imagesFailed));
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
    expect(actions.publish.mock.calls).toEqual([[{ ...refOf(SAVED), publishedId: null }]]);
  });

  it.each([
    ["with a published theme", { published: { ...SOFT, id: PUBLISHED_ID, images: NONE } }],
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
    const published = { ...SOFT, id: PUBLISHED_ID, images: { ...NONE, logo_light: image(9), favicon: image(2), glass_background: image(4) } };
    await open({ draft: { ...DRAFT, ...SOFT, presetId: "bento", font: "atkinson-hyperlegible" }, published, images, everPublished: true });
    await toReview();
    await click(control(t.publish));
    expect(dialog()!.textContent).toContain(t.publishDialog.body);
    expect(dialog()!.textContent).toContain("Frente al tema en uso, también cambia: la tipografía, el fondo del inicio de sesión.");
    expect(dialog()!.textContent).toContain("Se quita: el fondo de Glass.");
    expect(dialog()!.textContent).not.toContain("favicon");
  });

  it("and says nothing more when only the logo, the style or the colors change", async () => {
    await open({ draft: { ...DRAFT, ...SOFT }, published: { ...CLEAN, id: PUBLISHED_ID, images: NONE }, images: { ...NONE, logo_light: image(1) }, everPublished: true });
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
    expect(actions.publish.mock.calls).toEqual([[{ ...refOf(SAVED), publishedId: null }], [{ ...refOf(SAVED), publishedId: null }]]);
    expect(fullNavigate).toHaveBeenCalledTimes(1);
  });
});

describe("answers that are lost and screens out of date (PR 7g-3)", () => {
  /** Said once, with the theme as it is now to load, and nothing else to write. */
  const outOfDate = (error: string) => {
    expect(dialog()).toBeNull();
    expect(container.querySelector('[role="alert"]')!.textContent).toContain(error);
    expect(document.activeElement).toBe(control(t.errors.reloadCurrent));
    expect(fullNavigate).not.toHaveBeenCalled();
    expect(fullReload).not.toHaveBeenCalled();
  };

  it.each([
    ["a lost answer", () => actions.publish.mockRejectedValue(new Error("network")), t.errors.uncertain],
    ["another person's publication", () => actions.publish.mockResolvedValue({ success: false, error: t.errors.publishedChanged, stale: true }), t.errors.publishedChanged],
  ])("publishing, %s: not said to be published, and not sent again", async (_, answer, error) => {
    answer();
    await open();
    await toReview();
    await click(control(t.publish));
    await click(control(t.publishDialog.submit, dialog()!));
    outOfDate(error);
    expect((control(t.publish) as HTMLButtonElement).disabled).toBe(true);
    // «Atrás» still works, and what happened stays said: only loading the page solves it.
    await click(control(a.previous));
    expect(container.querySelector('[role="alert"]')!.textContent).toContain(error);
    expect((control(a.next) as HTMLButtonElement).disabled).toBe(true);
  });

  it("«Empezar de nuevo», a lost answer", async () => {
    actions.discard.mockRejectedValue(new Error("network"));
    await open({ draft: { ...DRAFT, ...SOFT } });
    await click(control(a.startOver));
    await click(control(t.discardDialog.submit, dialog()!));
    outOfDate(t.errors.uncertain);
    expect((control(a.startOver) as HTMLButtonElement).disabled).toBe(true);
  });

  it("«Quitar» a logo on a draft another person changed: the logo stays shown and nothing more is sent", async () => {
    actions.removeImage.mockResolvedValue({ success: false, error: t.errors.draftChanged, stale: true });
    await open({ draft: { ...DRAFT, ...SOFT }, images: { ...NONE, logo_light: image(1) } });
    const field = all('[data-theme-image="logo_light"]')[0]!;
    await click([...field.querySelectorAll<HTMLElement>("button")].at(-1)!);
    expect(actions.removeImage.mock.calls).toEqual([[{ draft: refOf(DRAFT), space: "logo_light" }]]);
    outOfDate(t.errors.draftChanged);
    expect(field.querySelectorAll("img")).toHaveLength(1);
    expect((control(a.next) as HTMLButtonElement).disabled).toBe(true);
  });

  it("and one that worked: the next save goes on the draft it answered, with the logo gone from the pictures", async () => {
    actions.removeImage.mockResolvedValue({ success: true, data: { message: "Quitada.", draft: SAVED, image: null } });
    await open({ draft: { ...DRAFT, ...CLEAN }, images: { ...NONE, logo_light: image(1) } });
    await click([...all('[data-theme-image="logo_light"]')[0]!.querySelectorAll<HTMLElement>("button")].at(-1)!);
    await click(control(a.next));
    expect(all("label [inert] img")).toHaveLength(0);
    await click(radio("assistant-style", "soft"));
    await click(control(a.next));
    expect(actions.save.mock.calls).toEqual([[{ draft: refOf(SAVED), ...SOFT }]]);
  });

  it("a refusal that is not about the draft does not follow to another step", async () => {
    actions.publish.mockResolvedValue({ success: false, error: t.errors.saveError });
    await open();
    await toReview();
    await click(control(t.publish));
    await click(control(t.publishDialog.submit, dialog()!));
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(t.errors.saveError);
    await click(control(a.previous));
    expect(container.querySelector('[role="alert"]')).toBeNull();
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

describe("the confirmations of «Tema» itself (the user's answer 6 of PR 7g-3, and PR 7g-4)", () => {
  const restore = vi.fn<ThemeManagerProps["actions"]["restore"]>();
  const VERSION = { version: 2, presetLabel: "Soft", loginBrand: false, files: "", brand: null, restoredFrom: null, when: "" };
  const RETIRED = { ...VERSION, id: "44444444-4444-4444-8444-444444444444", version: 1, status: "retired" as const };
  const editor = (published: boolean): ThemeManagerProps => ({
    actions: { ...actions, restore, reset: vi.fn() },
    presets: PRESET_LIST,
    images: NONE,
    published: published ? { ...VERSION, ...SOFT, id: PUBLISHED_ID, status: "published" } : null,
    draft: { ...DRAFT, ...SOFT },
    history: [RETIRED],
    canEdit: true,
  });

  it.each([
    [false, t.publishDialog.firstBody],
    [true, t.publishDialog.body],
  ])("with a published version: %s", async (published, body) => {
    await act(async () => root.render(createElement(ThemeManager, editor(published))));
    await click(control(t.publish));
    expect(dialog()!.querySelector("p")!.textContent).toBe(body);
    expect(/retirada/.test(dialog()!.textContent ?? "")).toBe(published);
  });

  it.each([
    [false, t.restoreDialog.firstBody, null],
    [true, t.restoreDialog.body, PUBLISHED_ID],
  ])("restoring with a published version: %s; what it sends does not change", async (published, body, publishedId) => {
    restore.mockReset().mockResolvedValue({ success: true, data: { message: "Restaurada." } });
    await act(async () => root.render(createElement(ThemeManager, editor(published))));
    await click(control(t.restore(1)));
    expect(dialog()!.querySelector("p")!.textContent).toBe(body);
    expect(/la que se usa ahora|retirada/.test(dialog()!.textContent ?? "")).toBe(published);
    await click(control(t.restoreDialog.submit, dialog()!));
    expect(restore.mock.calls).toEqual([[{ versionId: RETIRED.id, publishedId }]]);
  });

  it.each([
    [false, null],
    [true, PUBLISHED_ID],
  ])("publishing says which version the screen saw published (%s), so another person's is refused and not replaced", async (published, publishedId) => {
    actions.publish.mockResolvedValue({ success: false, error: t.errors.publishedChanged, stale: true });
    await act(async () => root.render(createElement(ThemeManager, editor(published))));
    await click(control(t.publish));
    await click(control(t.publishDialog.submit, dialog()!));
    expect(actions.publish.mock.calls).toEqual([[{ ...refOf(DRAFT), publishedId }]]);
    expect(container.querySelector('[role="alert"]')!.textContent).toContain(t.errors.publishedChanged);
    expect(has(t.errors.reloadCurrent)).toBe(true);
    // Drawn again underneath with a colleague's version, it still sends the one this person saw.
    await act(async () => root.render(createElement(ThemeManager, { ...editor(true), published: { ...VERSION, ...SOFT, id: RETIRED.id, version: 3, status: "published" } })));
    expect(container.querySelector("#theme-published")!.parentElement!.textContent).not.toContain(t.publishedStatus(3, VERSION.presetLabel));
    // Until the page is loaded again nothing more is sent, and what blocks it is that, not a color.
    for (const name of [t.save, t.publish]) {
      expect(control(name).getAttribute("aria-disabled"), name).toBe("true");
      expect(document.getElementById(control(name).getAttribute("aria-describedby")!)!.textContent, name).toBe(t.errors.publishedChanged);
      await click(control(name));
    }
    expect(dialog()).toBeNull();
    expect(actions.save).not.toHaveBeenCalled();
    expect(actions.publish).toHaveBeenCalledTimes(1);
    expect(words()).not.toContain(t.brandBlocked);
  });
});
