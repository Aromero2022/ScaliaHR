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
    pending.push(
      response.body().then((body) => {
        served.push({ origin: new URL(response.url()).origin, font: fontOf(createHash("sha256").update(body).digest("hex")) });
      }),
    );
  });
  return async () => {
    await Promise.all(pending);
    return [...served];
  };
}

/** The first family of a --font-<id> variable: the name next/font gave the font. */
const familyOf = (page: Page, id: FontId) =>
  page.evaluate((v) => getComputedStyle(document.documentElement).getPropertyValue(v).split(",")[0].trim(), `--font-${id}`);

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
      const body = await page.evaluate(() => getComputedStyle(document.body).fontFamily.split(",")[0].trim());
      expect(body, `${use.preset.id}: body font`).toBe(await familyOf(page, use.preset.font));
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
      const [heading, body] = await page.evaluate(() => [
        getComputedStyle(document.querySelector("h1")!).fontFamily,
        getComputedStyle(document.body).fontFamily,
      ]);
      if (preset.headingFont) {
        expect(heading.split(",")[0].trim(), `${id}: h1`).toBe(await familyOf(page, preset.headingFont));
        expect(heading, `${id}: h1 falls back to a serif`).toContain("serif");
      } else {
        expect(heading, `${id}: h1 keeps the body's font`).toBe(body);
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
    // page's media features go through CDP, all four in one call (a later
    // emulateMedia would replace them).
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-reduced-motion", value: "reduce" },
        { name: "prefers-reduced-transparency", value: "reduce" },
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-contrast", value: "no-preference" },
      ],
    });
    await openProtected(page, "/dashboard");
    const media = await page.evaluate(() =>
      ["(prefers-reduced-motion: reduce)", "(prefers-reduced-transparency: reduce)", "(prefers-color-scheme: light)", "(prefers-contrast: no-preference)"].map(
        (q) => matchMedia(q).matches,
      ),
    );
    expect(media, "the emulated media features apply").toEqual([true, true, true, true]);

    for (const id of PRESET_IDS) {
      await applyPreset(page, PRESETS[id]);
      // Hover and focus a navigation link: with motion reduced its color changes at once.
      const link = page.getByRole("navigation").first().getByRole("link").first();
      await link.hover();
      await link.focus();
      const state = await page.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        const alpha = (color: string) => {
          const m = color.match(/rgba?\(([^)]+)\)/);
          if (!m) return color === "transparent" ? 0 : 1;
          const parts = m[1].split(/[ ,/]+/).filter(Boolean);
          return parts.length === 4 ? Number(parts[3]) : 1;
        };
        const translucent: string[] = [];
        const filtered: string[] = [];
        for (const el of [document.documentElement, ...document.body.querySelectorAll("*")]) {
          const s = getComputedStyle(el);
          const a = alpha(s.backgroundColor);
          if (a > 0 && a < 1) translucent.push(`${el.tagName.toLowerCase()} ${s.backgroundColor}`);
          if (s.backdropFilter !== "none" && s.backdropFilter !== "") filtered.push(el.tagName.toLowerCase());
        }
        return {
          motion: ["--motion-fast", "--motion-base", "--motion-slow"].map((v) => root.getPropertyValue(v).trim()),
          transitions: document.getAnimations().filter((a) => a instanceof CSSTransition).length,
          canvas: alpha(getComputedStyle(document.documentElement).backgroundColor),
          translucent: [...new Set(translucent)],
          filtered: [...new Set(filtered)],
        };
      });
      expect(state.motion, `${id}: motion tokens`).toEqual(["0ms", "0ms", "0ms"]);
      expect(state.transitions, `${id}: running transitions`).toBe(0);
      // Glass included (decision 1 of PR 7b): every surface is solid, so text always has a solid background.
      expect(state.canvas, `${id}: the page's own background is solid`).toBe(1);
      expect(state.translucent, `${id}: translucent backgrounds`).toEqual([]);
      expect(state.filtered, `${id}: backdrop filters`).toEqual([]);
    }
    await cdp.detach();
    expect(problems()).toEqual([]);
  });
});
