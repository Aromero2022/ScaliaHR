// D18, PR 7b: the fonts of the closed list as the production image serves them,
// the heading font, and the presets under prefers-reduced-motion and
// prefers-reduced-transparency.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { PRESETS } from "../../src/lib/theme/presets";
import { clean } from "../../src/lib/theme/presets/clean";
import { FONT_STACKS, type FontId, PRESET_IDS } from "../../src/lib/theme/tokens";
import { storageStatePath } from "./support/env";
import { openProtected, watchPage } from "./support/pages";
import { applyPreset, settle } from "./support/theme";

const FONTS_DIR = path.resolve(__dirname, "../../src/fonts");

/** SHA-256 of each file in src/fonts, by font: the bytes fonts.test.ts ties to each README. */
const FILE_HASHES = Object.fromEntries(
  (Object.keys(FONT_STACKS) as FontId[]).map((id) => [
    id,
    readdirSync(path.join(FONTS_DIR, id))
      .filter((f) => f.endsWith(".woff2"))
      .map((f) => createHash("sha256").update(readFileSync(path.join(FONTS_DIR, id, f))).digest("hex")),
  ]),
) as Record<FontId, string[]>;
const fontOf = (hash: string) => (Object.keys(FILE_HASHES) as FontId[]).find((id) => FILE_HASHES[id].includes(hash));

/** Every font file the page downloads from now on: its origin and the font its bytes are. */
function watchFonts(page: Page) {
  const served: { origin: string; font: FontId | undefined }[] = [];
  const pending: Promise<void>[] = [];
  page.on("response", (response) => {
    if (response.request().resourceType() !== "font") return;
    const origin = new URL(response.url()).origin;
    pending.push(
      response.body().then(
        (body) => {
          served.push({ origin, font: fontOf(createHash("sha256").update(body).digest("hex")) });
        },
        // A body Chromium no longer holds counts as a file that is not one of src/fonts.
        () => {
          served.push({ origin, font: undefined });
        },
      ),
    );
  });
  return async () => {
    await Promise.all(pending);
    return [...served];
  };
}

/** A font-family's first name, without the quotes a custom property keeps. */
const firstFamily = (stack: string) => stack.split(",")[0].trim().replace(/^(["'])(.*)\1$/, "$2");

/** The first family of a --font-<id> variable: the name next/font gave the font ("" if the variable is missing). */
const familyOf = async (page: Page, id: FontId) =>
  firstFamily(await page.evaluate((v) => getComputedStyle(document.documentElement).getPropertyValue(v), `--font-${id}`));

test.describe("fuentes de la lista cerrada (D18)", () => {
  test("se sirven desde el propio origen, con los bytes verificados, y solo Inter se precarga", async ({ page }) => {
    const problems = watchPage(page);
    const fonts = watchFonts(page);
    const origin = new URL(test.info().project.use.baseURL ?? "http://localhost:3000").origin;
    const others: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.protocol.startsWith("http") && url.origin !== origin) others.push(url.origin);
    });
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Inicia sesión en tu cuenta" })).toBeVisible();
    await page.waitForLoadState("networkidle");
    await settle(page);

    // Clean: one preload, Inter's, and no other font file downloaded.
    const preloads = await page.locator('link[rel="preload"][as="font"]').evaluateAll((links) => links.map((l) => (l as HTMLLinkElement).href));
    expect(preloads.length, "font preloads").toBe(1);
    expect((await fonts()).map((f) => f.font)).toEqual(["inter"]);

    // Every other font of the list, as a preset would use it. Atkinson
    // Hyperlegible has no preset until PR 7d: a test-only one puts it in use.
    const uses: { preset: (typeof PRESETS)[keyof typeof PRESETS]; fonts: FontId[] }[] = [
      { preset: PRESETS.soft, fonts: ["source-sans-3"] },
      { preset: PRESETS.editorial, fonts: ["source-sans-3", "source-serif-4"] },
      { preset: { ...clean, font: "atkinson-hyperlegible" }, fonts: ["atkinson-hyperlegible"] },
    ];
    for (const use of uses) {
      await applyPreset(page, use.preset);
      const family = await familyOf(page, use.preset.font);
      expect(family, `--font-${use.preset.font} on <html>`).not.toBe("");
      expect(firstFamily(await page.evaluate(() => getComputedStyle(document.body).fontFamily)), `${use.preset.id}: body font`).toBe(family);
      // The preset's own fonts are downloaded once it is in use (settle waits for document.fonts.ready).
      const downloaded = new Set((await fonts()).map((f) => f.font));
      for (const font of use.fonts) expect(downloaded.has(font), `${use.preset.id}: downloads ${font}`).toBe(true);
    }
    const served = await fonts();
    for (const f of served) expect(f.origin, "font origin").toBe(origin);
    expect(served.every((f) => f.font !== undefined), "every font file is one of src/fonts, byte for byte").toBe(true);
    expect([...new Set(served.map((f) => f.font))].sort()).toEqual(["atkinson-hyperlegible", "inter", "source-sans-3", "source-serif-4"]);
    expect(others, "requests to another origin").toEqual([]);
    expect(problems()).toEqual([]);
  });

  test("los títulos usan la fuente de títulos del preset, o la del cuerpo si no tiene", async ({ page }) => {
    const problems = watchPage(page);
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Inicia sesión en tu cuenta" })).toBeVisible();
    for (const id of PRESET_IDS) {
      const preset = PRESETS[id];
      await applyPreset(page, preset);
      const { headings, body } = await page.evaluate(() => ({
        headings: [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].map((h) => getComputedStyle(h).fontFamily),
        body: getComputedStyle(document.body).fontFamily,
      }));
      // The login page has an h1 and an h2: every level gets the same stack.
      expect(headings.length, `${id}: headings on /login`).toBeGreaterThanOrEqual(2);
      expect(new Set(headings).size, `${id}: one stack for every heading`).toBe(1);
      const [heading] = headings;
      if (preset.headingFont) {
        const family = await familyOf(page, preset.headingFont);
        expect(family, `--font-${preset.headingFont} on <html>`).not.toBe("");
        expect(firstFamily(heading), `${id}: headings`).toBe(family);
        expect(heading.split(",").at(-1)?.trim(), `${id}: headings fall back to a serif`).toBe("serif");
      } else {
        expect(heading, `${id}: headings keep the body's font`).toBe(body);
      }
    }
    expect(problems()).toEqual([]);
  });
});

test.describe("movimiento y transparencia reducidos (D18, D40)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

  test("con prefers-reduced-motion y prefers-reduced-transparency, ningún preset anima ni deja una superficie translúcida", async ({ page }) => {
    const problems = watchPage(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    // Playwright 1.66 has no option for prefers-reduced-transparency, so the
    // page's media features go through CDP, all four in each call (a later
    // emulateMedia would replace them).
    const cdp = await page.context().newCDPSession(page);
    const emulate = (motion: "reduce" | "no-preference", transparency: "reduce" | "no-preference" = "reduce") =>
      cdp.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-reduced-motion", value: motion },
          { name: "prefers-reduced-transparency", value: transparency },
          { name: "prefers-color-scheme", value: "light" },
          { name: "prefers-contrast", value: "no-preference" },
        ],
      });
    // Every element's transitions, the animations under way, and the backgrounds.
    const probe = () =>
      page.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        // The alpha of a computed color, any syntax; NaN for one it cannot read.
        const alpha = (color: string) => {
          if (color === "transparent") return 0;
          const m = color.match(/^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\((.*)\)$/);
          if (!m) return Number.NaN;
          const slash = m[1].split("/");
          const commas = m[1].split(",");
          const a = slash.length === 2 ? slash[1].trim() : commas.length === 4 ? commas[3].trim() : "1";
          return a.endsWith("%") ? Number(a.slice(0, -1)) / 100 : Number(a);
        };
        const moving: string[] = [];
        const translucent: string[] = [];
        const unread: string[] = [];
        const filtered: string[] = [];
        for (const el of [document.documentElement, ...document.body.querySelectorAll("*")]) {
          const s = getComputedStyle(el);
          const name = el.tagName.toLowerCase();
          if (s.transitionDuration.split(",").some((d) => Number.parseFloat(d) !== 0)) moving.push(`${name} ${s.transitionDuration}`);
          const a = alpha(s.backgroundColor);
          if (Number.isNaN(a)) unread.push(`${name} ${s.backgroundColor}`);
          else if (a > 0 && a < 1) translucent.push(`${name} ${s.backgroundColor}`);
          if (s.backdropFilter !== "none" && s.backdropFilter !== "") filtered.push(`${name} backdrop-filter`);
          // PR 7f-1: Glass's blur is a filter on a copy of its background, so a filter counts too.
          if (s.filter !== "none" && s.filter !== "") filtered.push(`${name} filter`);
        }
        return {
          motion: ["--motion-fast", "--motion-base", "--motion-slow"].map((v) => Number.parseFloat(root.getPropertyValue(v))),
          moving: [...new Set(moving)],
          running: document
            .getAnimations()
            .filter((a) => a.playState === "running" && Number(a.effect?.getComputedTiming().duration) > 1)
            .map((a) => (a instanceof CSSTransition ? a.transitionProperty : a instanceof CSSAnimation ? a.animationName : "script")),
          canvas: alpha(root.backgroundColor),
          translucent: [...new Set(translucent)],
          unread: [...new Set(unread)],
          filtered: [...new Set(filtered)],
        };
      });
    const media = () =>
      page.evaluate(() =>
        ["(prefers-reduced-motion: reduce)", "(prefers-reduced-transparency: reduce)", "(prefers-color-scheme: light)", "(prefers-contrast: no-preference)"].map(
          (q) => matchMedia(q).matches,
        ),
      );
    // Leaves the pointer and the focus elsewhere, then hovers and focuses the
    // first navigation link, so each preset gets a state change to animate.
    const link = page.getByRole("navigation").first().getByRole("link").first();
    const touchLink = async () => {
      await page.mouse.move(0, 0);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await settle(page);
      await link.hover();
      await link.focus();
    };

    // Control, motion not reduced: the page does have transitions to remove.
    await emulate("no-preference");
    await openProtected(page, "/dashboard");
    expect(await media(), "the emulated media features apply").toEqual([false, true, true, true]);
    await touchLink();
    const control = await probe();
    expect(control.motion.every((ms) => ms > 0), "motion tokens without the preference").toBe(true);
    expect(control.moving.length, "elements with a transition without the preference").toBeGreaterThan(0);

    // Control, transparency not reduced (PR 7f-1): Glass does have translucent surfaces and a blur to remove.
    await emulate("reduce", "no-preference");
    expect(await media(), "the emulated media features apply").toEqual([true, false, true, true]);
    await applyPreset(page, PRESETS.glass);
    const glass = await probe();
    expect(glass.translucent.length, "Glass's translucent backgrounds without the preference").toBeGreaterThan(0);
    // PR 7f-2: the blur is on two copies of the background (under the content's pane and under the navigation's); both are a div's filter.
    expect(glass.filtered, "Glass's blur without the preference: a filter on a div, and nothing else").toEqual(["div filter"]);
    await applyPreset(page, PRESETS.clean);

    await emulate("reduce");
    expect(await media(), "the emulated media features apply").toEqual([true, true, true, true]);
    for (const id of PRESET_IDS) {
      await applyPreset(page, PRESETS[id]);
      await touchLink();
      const state = await probe();
      expect(state.motion, `${id}: motion tokens`).toEqual([0, 0, 0]);
      expect(state.moving, `${id}: elements whose transitions last`).toEqual([]);
      expect(state.running, `${id}: animations under way`).toEqual([]);
      // Glass included: its layer (PR 7f-1) is not drawn with the preference, so every surface is solid and text
      // always has a solid background, as decision 1 of PR 7b left it.
      expect(state.unread, `${id}: background colors the check cannot read`).toEqual([]);
      expect(state.canvas, `${id}: the page's own background is solid`).toBe(1);
      expect(state.translucent, `${id}: translucent backgrounds`).toEqual([]);
      expect(state.filtered, `${id}: filters and backdrop filters`).toEqual([]);
    }
    await cdp.detach();
    expect(problems()).toEqual([]);
  });
});
