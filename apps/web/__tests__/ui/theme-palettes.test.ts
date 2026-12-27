// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18, D40 (Phase 11, PR 7g-4; the user's answers of 2026-12-25 to 2026-12-27): the colors in the assistant's first
 * step: what is offered, which one is chosen after a new logo or another step, what is saved, and what the logo says of
 * them. What is read of a logo and the palettes themselves are in theme/logo-palettes.test.ts; with real logos, in
 * Chromium, in theme-wizard.spec.ts.
 */
const logoColorsOf = vi.fn<(src: string) => Promise<LogoColors>>();
vi.mock("@/lib/theme/logo-pixels", () => ({ logoColorsOf: (src: string) => logoColorsOf(src) }));
vi.mock("@/lib/navigation/full-reload", () => ({ fullReload: vi.fn(), fullNavigate: vi.fn() }));

import { ThemeAssistant, type ThemeAssistantProps } from "@/components/theme-assistant";
import { usePaletteChoice } from "@/components/theme-palettes";
import { messages } from "@/lib/i18n/es-MX";
import { NO_BRAND } from "@/lib/theme/brand";
import { THEME_IMAGE_SPACES, type ThemeImageSpace } from "@/lib/theme/image-spaces";
import { type LogoColors, UNREAD } from "@/lib/theme/logo-palettes";
import { PRESETS } from "@/lib/theme/presets";
import { formOf, type ThemeForm } from "@/lib/theme/theme-form";
import type { ThemeImageView } from "@/lib/theme/theme-input";
import { PRESET_IDS } from "@/lib/theme/tokens";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const t = messages.themeManager;
const a = t.assistant;
const c = a.colors;

const DRAFT = { id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-12-27 00:00:00+00", version: 4 };
const PRESET_LIST = PRESET_IDS.map((id) => PRESETS[id]);
const NONE = Object.fromEntries(THEME_IMAGE_SPACES.map((space) => [space, null])) as Record<ThemeImageSpace, null>;
/** An image whose copy is `blob:<n>`, which `logos` gives the colors of. */
const image = (n: number): ThemeImageView => ({ fileId: `2222222${n}-2222-4222-8222-222222222222`, sha256: String(n).repeat(64), url: `/api/files/${n}`, width: 320, height: 80 });

const logo = (colors: string[], more: Partial<LogoColors> = {}): LogoColors => ({ main: colors[0]!, parts: colors, pale: null, colors, gray: false, whiteGround: false, ...more });
const YELLOW = logo(["#facc15"]);
const NAVY = logo(["#0b1f4b"]);
const WHITE: LogoColors = { ...UNREAD, main: "#ffffff", parts: ["#ffffff"], pale: "#ffffff" };

const actions = {
  save: vi.fn<ThemeAssistantProps["actions"]["save"]>(),
  publish: vi.fn<ThemeAssistantProps["actions"]["publish"]>(),
  discard: vi.fn<ThemeAssistantProps["actions"]["discard"]>(),
  removeImage: vi.fn<ThemeAssistantProps["actions"]["removeImage"]>(),
};
let container: HTMLElement;
let root: Root;

/** The assistant with these logos, once its colors have been read. */
async function open(logos: { light?: LogoColors; dark?: LogoColors } = {}, form: Partial<ThemeForm> = {}) {
  const read: Record<string, LogoColors | undefined> = { "blob:1": logos.light, "blob:2": logos.dark };
  logoColorsOf.mockImplementation(async (src) => read[src]!);
  const draft = Object.keys(form).length > 0 ? { ...formOf(null), ...form, ...DRAFT } : null;
  await act(async () =>
    root.render(
      createElement(ThemeAssistant, {
        actions,
        presets: PRESET_LIST,
        company: "Acme Corp",
        published: null,
        draft,
        images: { ...NONE, logo_light: logos.light ? image(1) : null, logo_dark: logos.dark ? image(2) : null },
        everPublished: false,
      }),
    ),
  );
  await settled();
}
const settled = () =>
  vi.waitFor(async () => {
    await act(async () => undefined);
    expect(colors().querySelector(".skeleton-block")).toBeNull();
  });

const colors = () => container.querySelector<HTMLFieldSetElement>('fieldset:has(input[name="assistant-colors"])')!;
const options = () => [...colors().querySelectorAll<HTMLInputElement>('input[name="assistant-colors"]')];
const nameOf = (input: HTMLInputElement) => input.nextElementSibling!.textContent;
const offered = () => options().map(nameOf);
const checked = () => options().filter((input) => input.checked).map(nameOf);
/** What is said of the colors, the swatches apart. */
const said = () => [...colors().querySelectorAll('[aria-live="polite"] p')].map((p) => p.textContent);
const click = (el: HTMLElement) => act(async () => el.click());
const pick = (name: string) => click(options().find((input) => nameOf(input) === name)!);
const press = (name: string) => click([...container.querySelectorAll<HTMLElement>("button")].find((el) => (el.getAttribute("aria-label") ?? el.textContent)?.trim() === name)!);
/** The colors of the last save. */
const saved = () => {
  const { primary, secondary } = actions.save.mock.lastCall![0];
  return [primary, secondary];
};

beforeAll(() => {
  // An image's answer is as long as its number, and so is its copy's address.
  Object.assign(URL, { createObjectURL: (blob: Blob) => `blob:${blob.size}`, revokeObjectURL: () => undefined });
});

beforeEach(() => {
  for (const mock of [logoColorsOf, ...Object.values(actions)]) mock.mockReset();
  actions.save.mockResolvedValue({ success: true, data: { message: t.saved, draft: DRAFT } });
  vi.stubGlobal("fetch", async (url: string) => new Response("x".repeat(Number(url.split("/").at(-1))), { status: 200, headers: { "content-type": "image/png" } }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("what is offered and chosen", () => {
  it("without a logo: «Dejar los colores como están» is chosen, then the three fixed palettes, and it says that they do not come from the logo", async () => {
    await open();
    expect(offered()).toEqual(["Dejar los colores como están", "Azul", "Verde azulado", "Vino"]);
    expect(checked()).toEqual(["Dejar los colores como están"]);
    expect(said()).toEqual(["Estos colores no salen de tu logo."]);
    expect(logoColorsOf).not.toHaveBeenCalled();
    await press(a.next);
    expect(actions.save).not.toHaveBeenCalled();
  });

  it("each option is a picture without words, and says to a screen reader whether its bar is light or dark", async () => {
    await open({ light: NAVY });
    for (const picture of colors().querySelectorAll("[inert]")) expect(picture.textContent).toBe("");
    const described = options().map((input) => document.getElementById(input.getAttribute("aria-describedby")!)!.textContent);
    expect(described).toEqual(options().map(() => c.bar.light));
    await act(async () => root.unmount());
    root = createRoot(container);
    await open({ light: YELLOW });
    expect(options().map((input) => document.getElementById(input.getAttribute("aria-describedby")!)!.textContent)).toEqual([c.bar.light, c.bar.dark, c.bar.dark]);
  });

  it("saves the palette with «Siguiente» and nothing else of the theme; back, «Dejar los colores como están» saves the colors of when the assistant opened", async () => {
    const own = { presetId: "soft", primary: "#0f766e", secondary: null, font: "inter" } as const;
    await open({ light: NAVY }, own);
    await pick("Neutra");
    expect(actions.save).not.toHaveBeenCalled();
    await press(a.next);
    expect(actions.save.mock.lastCall![0]).toMatchObject({ presetId: "soft", font: "inter", primary: "#0b1f4b", secondary: "#e2e8f0" });
    await press(a.previous);
    await settled();
    expect(checked()).toEqual(["Neutra"]);
    await pick("Dejar los colores como están");
    await press(a.next);
    expect(saved()).toEqual(["#0f766e", null]);
    expect(actions.save).toHaveBeenCalledTimes(2);
  });

  it("with the opening colors equal to a palette's, only the one that was picked is marked", async () => {
    await open({ light: NAVY }, { primary: "#0b1f4b", secondary: null });
    expect(checked()).toEqual(["Dejar los colores como están"]);
    await pick("Color del logo");
    expect(checked()).toEqual(["Color del logo"]);
    await press(a.next);
    expect(actions.save).not.toHaveBeenCalled();
  });

  it("a logo removed after choosing: the colors stay, as «Los colores que elegiste», the new palettes are offered, and one can try another and come back", async () => {
    actions.removeImage.mockResolvedValue({ success: true, data: { message: "Quitamos.", draft: DRAFT, image: null } });
    await open({ light: NAVY });
    await pick("Neutra");
    await press(`Quitar: ${t.images.spaces.logo_light.label}`);
    await vi.waitFor(() => expect(offered()).toContain("Azul"));
    expect(offered()).toEqual(["Dejar los colores como están", "Azul", "Verde azulado", "Vino", "Los colores que elegiste"]);
    expect(checked()).toEqual(["Los colores que elegiste"]);
    await pick("Vino");
    expect(checked()).toEqual(["Vino"]);
    await pick("Los colores que elegiste");
    await press(a.next);
    expect(saved()).toEqual(["#0b1f4b", "#e2e8f0"]);
  });

  it("cannot be changed while «Siguiente» saves", async () => {
    let answer!: (value: Awaited<ReturnType<ThemeAssistantProps["actions"]["save"]>>) => void;
    actions.save.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await open();
    await pick("Azul");
    await press(a.next);
    expect(options().every((input) => input.disabled)).toBe(true);
    await act(async () => answer({ success: false, error: "No se guardó." }));
    expect(options().every((input) => !input.disabled)).toBe(true);
    expect(checked()).toEqual(["Azul"]);
  });
});

describe("while a logo is read, and after", () => {
  let choice: ReturnType<typeof usePaletteChoice>;
  function Choice({ copy, failed = false }: { copy: string | null; failed?: boolean }) {
    choice = usePaletteChoice({ presets: PRESET_LIST, light: { copy, failed }, dark: null, opening: NO_BRAND, form: NO_BRAND, onPick: () => undefined });
    return null;
  }
  it("with a logo that no bar shows after colors were chosen, they are offered only while they are the ones chosen", async () => {
    logoColorsOf.mockImplementation(async (src) => (src === "blob:navy" ? NAVY : WHITE));
    const chosen = { primary: "#15803d", secondary: null };
    function Swapped({ form }: { form: typeof chosen | typeof NO_BRAND }) {
      choice = usePaletteChoice({ presets: PRESET_LIST, light: { copy: "blob:white", failed: false }, dark: { copy: "blob:navy", failed: false }, opening: NO_BRAND, form, onPick: () => undefined });
      return null;
    }
    const shows = async (form: typeof chosen | typeof NO_BRAND) => {
      await act(async () => root.render(createElement(Swapped, { form })));
      return [choice.options.map(({ id }) => id), choice.checked];
    };
    expect(await shows(chosen)).toEqual([["keep", "mine"], "mine"]);
    expect(await shows(NO_BRAND)).toEqual([["keep"], "keep"]);
  });

  const show = (copy: string | null, failed = false) => act(async () => root.render(createElement(Choice, { copy, failed })));
  const first = () => choice.options[1];

  it("offers nothing of it yet, keeps the last palettes until a new one is read, and drops an answer that comes late", async () => {
    const answers: Record<string, (colors: LogoColors) => void> = {};
    logoColorsOf.mockImplementation((src) => new Promise((resolve) => (answers[src] = resolve)));
    await show(null);
    expect(choice.read).toBeNull();
    await show("blob:a");
    expect([choice.read, choice.options.map(({ id }) => id)]).toEqual([null, ["keep"]]);
    await act(async () => answers["blob:a"]!(NAVY));
    expect(first()).toMatchObject({ id: "logo", primary: "#0b1f4b" });
    await show("blob:b");
    expect(first()).toMatchObject({ primary: "#0b1f4b" });
    await show("blob:c");
    await act(async () => answers["blob:c"]!(logo(["#15803d"])));
    await act(async () => answers["blob:b"]!(logo(["#b91c1c"])));
    expect(first()).toMatchObject({ primary: "#15803d" });
  });

  it("gives the fixed ones when the logo could not be loaded", async () => {
    await show(null, true);
    expect(choice.options.map(({ id }) => id)).toEqual(["keep", "blue", "teal", "wine"]);
    expect(logoColorsOf).not.toHaveBeenCalled();
  });
});

describe("what the logo says of the colors", () => {
  const swatches = () => [...colors().querySelectorAll<HTMLElement>('[aria-live="polite"] [style]')].map((el) => el.style.backgroundColor);

  it("a color that had to be moved, with the two samples, once for both palettes that have it", async () => {
    await open({ light: YELLOW });
    expect(said()).toEqual([c.fromLogo, "Ajustamos un color de tu logo para que se distinga bien.", c.loss.main("none")]);
    expect(swatches()).toEqual(["rgb(250, 204, 21)", "rgb(160, 131, 13)"]);
    await act(async () => root.unmount());
    root = createRoot(container);
    await open({ light: logo(["#facc15", "#f97316"]) });
    expect(said()).toContain("Ajustamos los colores de tu logo para que se distingan bien.");
    expect(swatches()).toHaveLength(4);
  });

  it("is written again, so it is announced again, when the palettes or the bar change and the words do not", async () => {
    actions.removeImage.mockResolvedValue({ success: true, data: { message: "Quitamos.", draft: DRAFT, image: null } });
    // The one for light backgrounds goes, and the palettes are the ones of the other.
    await open({ light: NAVY, dark: logo(["#38bdf8", "#facc15"]) });
    const line = (text: string) => [...colors().querySelectorAll('[aria-live="polite"] p')].find((p) => p.textContent === text);
    const before = line(c.fromLogo)!;
    await press(`Quitar: ${t.images.spaces.logo_light.label}`);
    await vi.waitFor(() => expect(offered()).toContain("Dos colores"));
    expect(line(c.fromLogo)).toBeDefined();
    expect(line(c.fromLogo)).not.toBe(before);
    await act(async () => root.unmount());
    root = createRoot(container);
    await open({ light: logo(["#f97316"], { parts: ["#f97316", "#111111"] }) });
    await pick("Color del logo");
    const lost = line(c.loss.part("add"))!;
    await pick("Barra de color");
    expect(line(c.loss.part("add"))).toBeDefined();
    expect(line(c.loss.part("add"))).not.toBe(lost);
  });

  it("nothing when no color moved and the logo is seen", async () => {
    await open({ light: NAVY });
    expect(said()).toEqual([c.fromLogo]);
  });

  it.each([
    ["its main color, on the light bar there was", { light: YELLOW }, [c.loss.main("none"), null, null], "Tu logo no se distingue bien en la barra de arriba. Elige otros colores."],
    ["a part of it, on the dark bar of a palette", { light: logo(["#f97316"], { parts: ["#f97316", "#111111"] }) }, [c.loss.main("none"), c.loss.part("add"), c.loss.part("add")], "Una parte de tu logo se pierde en la barra oscura. Agrega un logo para fondos oscuros."],
    ["its white letters, on the light bars and not on the dark one", { light: logo(["#15803d"], { pale: "#ffffff" }) }, [c.loss.part("none"), c.loss.part("none"), null, c.loss.part("none")], "Una parte de tu logo se pierde en la barra clara. Sube otro para fondos claros, con colores oscuros."],
    ["the same with a logo for dark backgrounds, where that one is what the dark bar shows", { light: logo(["#15803d"], { pale: "#ffffff" }), dark: WHITE }, [c.loss.part("none"), c.loss.part("none"), null, null], "Una parte de tu logo se pierde en la barra clara. Sube otro para fondos claros, con colores oscuros."],
    ["its white ground, on a bar that is not white", { light: logo(["#0b1f4b"], { whiteGround: true }) }, [null, null, c.loss.box("none"), c.loss.box("none")], "El fondo blanco de tu logo se ve como un recuadro. Súbelo con fondo transparente."],
  ])("why the logo is not seen whole, with each option it happens in, and it blocks nothing: %s", async (_, logos, losses, sentence) => {
    await open(logos);
    const loss = () => said().find((text) => Object.values(c.loss).some((of) => (["add", "another", "none"] as const).some((dark) => of(dark) === text))) ?? null;
    const found = [];
    for (const name of offered()) {
      await pick(name!);
      found.push(loss());
    }
    expect(found).toEqual(losses);
    expect(found.filter(Boolean)).toContain(sentence);
    await press(a.next);
    expect(container.querySelector("h2")!.textContent).toContain(a.steps.style);
  });

  it("says it of «Los colores que elegiste» too: a dark bar whose logo was removed", async () => {
    actions.removeImage.mockResolvedValue({ success: true, data: { message: "Quitamos.", draft: DRAFT, image: null } });
    await open({ light: NAVY, dark: WHITE });
    await pick("Neutra");
    expect(said()).toEqual([c.fromLogo]);
    await press(`Quitar: ${t.images.spaces.logo_dark.label}`);
    await vi.waitFor(() => expect(checked()).toEqual(["Los colores que elegiste"]));
    expect(said()).toEqual([c.fromLogo, "Tu logo no se distingue bien en la barra de arriba. Elige otros colores o agrega un logo para fondos oscuros."]);
    await pick("Neutra");
    expect(said()).toEqual([c.fromLogo]);
  });

  it("with the logo for dark backgrounds there, asks for another one or for other colors, not to add it", async () => {
    await open({ light: NAVY, dark: logo(["#facc15"], { parts: ["#facc15", "#111111"] }) });
    await pick("Neutra");
    expect(said()).toContain("Una parte de tu logo se pierde en la barra oscura. Sube otro logo para fondos oscuros, con colores claros.");
  });

  it("the logos in each other's place: only «Dejar los colores como están», and to check whether they are swapped", async () => {
    await open({ light: WHITE, dark: NAVY });
    expect(offered()).toEqual(["Dejar los colores como están"]);
    expect(checked()).toEqual(["Dejar los colores como están"]);
    expect(said()).toEqual(["Ningún color deja ver bien tus dos logos. Revisa si están al revés: el más claro va en el espacio para fondos oscuros."]);
    await press(a.next);
    expect(container.querySelector("h2")!.textContent).toContain(a.steps.style);
  });
});
