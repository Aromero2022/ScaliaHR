// D18 + D40, PR 7f-1: Glass's layer («Panel») on real pages of the production image.
// In light and dark the layer is there: the background with its veil, the pane under the page's content and,
// from 768 px, the navigation; nothing else on the page is translucent, and the blurs are the copies of the
// background under the pane and, since PR 7f-2, under the navigation (no backdrop-filter anywhere). Every text is measured on the pixels behind it, and
// every icon drawn in the text's color (support/text-contrast.ts), over the theme's own gradient and over three
// images at their worst: black, white, and a board of both with hard edges. No company can upload a background
// before PR 7f-2, so the test puts each image on the background itself. axe runs with the gradient and with the
// board. That is on /dashboard, /employees and /profile at 360, 768 and 1280 px; the other pages the suite lists
// (PROTECTED_PAGES, support/pages.ts: 17 of the 38 protected pages in all) are measured over the board at 360 and
// 1280 px, since the pane lies under all of a page's content. The pages outside that list are not measured here.
// In high contrast (the system's, or the app's own setting), with forced colors and with
// prefers-reduced-transparency there is no layer: no translucent color, no blur, no background; that is read on
// every element, drawn or not. The contrast measured goes to the artifacts as numbers (glass/contrast-theme-glass.jsonl),
// never with the page's text.
// PR 7f-2: the company's own image, served by the app, has its tests in «Tema»'s suite (admin-theme.spec.ts); this one keeps
// putting each image on the background itself, with nothing published. What both read of the layer is in
// support/glass.ts.
// PR 7f-3: the three pages are measured in the three variants, «Panel», «Tarjetas» and «Intenso», and over one more
// background, a generated photograph; every control's boundary is measured too. Over which image each mode is worst
// is proven here on every page, width, variant and mode (expectWorstImage); the 38 protected pages are measured over
// that one in theme-glass-routes.spec.ts (the two of MFA in mfa-enroll.spec.ts and mfa-step.spec.ts).
import path from "node:path";
import { expect, test } from "@playwright/test";
import { NO_BRAND } from "../../src/lib/theme/brand";
import { GLASS_VARIANTS, withGlassVariant } from "../../src/lib/theme/glass-variant";
import { PRESETS } from "../../src/lib/theme/presets";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { collectStops, sweep, type Variant } from "./support/focus-ring";
import {
  BOARD,
  GRADIENT,
  LIGHT_AND_DARK,
  PHOTO,
  SOLID,
  VARIANT_NAME,
  backdrops,
  black,
  board,
  expectLayer,
  expectNoSideScroll,
  expectWorstImage,
  layer,
  measure,
  measured,
  setBackdrop,
  setPanes,
  shape,
  shown,
} from "./support/glass";
import { HEIGHTS, PROTECTED_PAGES, WIDTHS, captureFullPage, openProtected, watchPage } from "./support/pages";
import { textContrast, type TextContrast } from "./support/text-contrast";
import { MODES, applyPreset, setMode, settle } from "./support/theme";

const glass = PRESETS.glass;
const PAGES = [
  { name: "inicio", path: "/dashboard" },
  { name: "empleados", path: "/employees" },
  { name: "mi-perfil", path: "/profile" },
] as const;
const LIGHT = MODES[0];

for (const variant of GLASS_VARIANTS) test.describe(`la capa de vidrio de Glass, «${VARIANT_NAME[variant]}» (D18, D40, ${variant === "panel" ? "PR 7f-1" : "PR 7f-3"})`, () => {
  const themed = withGlassVariant(glass, variant);
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

  for (const target of PAGES) {
    for (const width of WIDTHS) {
      test(`${target.name} a ${width} px: translúcido en claro y oscuro con el contraste medido sobre el degradado y sobre imágenes adversas; sólido en alto contraste y con transparencia reducida`, async ({ page }) => {
        // 2 modes × 5 backgrounds measured, 6 axe scans and 4 captures on one load.
        test.setTimeout(180_000);
        const problems = watchPage(page);
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await openProtected(page, target.path);
        await applyPreset(page, glass, variant);
        const images = await backdrops();
        const misses: string[] = [];
        // «Panel» keeps the names it had; the other two add theirs.
        const named = variant === "panel" ? target.name : `${target.name}-${VARIANT_NAME[variant].toLowerCase()}`;

        for (const mode of MODES) {
          await setMode(page, themed, mode);
          const where = `${named} ${width}px ${mode.name}`;
          if (mode.contrast === "more") {
            await expectLayer(page, where, width, null);
            await expectNoWcagViolations(page, `glass/${named} ${width}px (${mode.name})`);
            await expectNoSideScroll(page, where);
            continue;
          }
          // These three pages have both a card and a strip.
          expect(await expectLayer(page, where, width, variant), `${where}: cards and strips on the page`).toEqual({ card: true, strip: true });
          // The theme's gradient on the background and on its two copies; the pane 8 px inside <main> on its four sides («Panel» alone has it).
          const { inset, ...rest } = await shape(page);
          expect(rest, `${where}: the gradient, and <main> to the window's end`).toEqual({ gradients: [2, 2, 2], mainFillsWindow: true });
          if (variant === "panel") expect(inset, `${where}: the pane's place`).toEqual([8, 8, 8, 8]);
          const reports = new Map<string, TextContrast>();
          for (const image of images) {
            await setBackdrop(page, image.background);
            const at = `${where}, ${image.name}`;
            const report = await measured(page, at, width, variant, { page: target.name, width, mode: mode.name, background: image.name }, true);
            misses.push(...report.misses);
            reports.set(image.name, report);
            if (image.axe) await expectNoWcagViolations(page, `glass/${named} ${width}px (${mode.name}, ${image.name})`);
            // «Panel» keeps the pictures it had; the other two are photographed over the gradient and the photograph.
            if (variant === "panel" ? image.axe : image.name === GRADIENT || image.name === PHOTO) {
              await captureFullPage(page, path.join(artifactsDir(), "captures", "glass", `${named}-${width}-${mode.name}-${image.name.replaceAll(" ", "-")}.png`));
            }
          }
          expectWorstImage(reports, mode, where);
          await setBackdrop(page, null);
          await expectNoSideScroll(page, where);
        }

        // prefers-reduced-transparency goes through CDP (Playwright has no option for it), all the features in
        // each call; after this the page's media are the CDP's, so it comes last.
        const cdp = await page.context().newCDPSession(page);
        for (const scheme of ["light", "dark"] as const) {
          await cdp.send("Emulation.setEmulatedMedia", {
            features: [
              { name: "prefers-reduced-transparency", value: "reduce" },
              { name: "prefers-color-scheme", value: scheme },
              { name: "prefers-contrast", value: "no-preference" },
              { name: "prefers-reduced-motion", value: "reduce" },
            ],
          });
          await settle(page);
          const media = await page.evaluate(() =>
            ["(prefers-reduced-transparency: reduce)", "(prefers-color-scheme: dark)", "(prefers-contrast: more)"].map((q) => matchMedia(q).matches),
          );
          expect(media, "the emulated media features apply").toEqual([true, scheme === "dark", false]);
          await expectLayer(page, `${named} ${width}px ${scheme}, reduced transparency`, width, null);
          await expectNoSideScroll(page, `${named} ${width}px ${scheme}, reduced transparency`);
        }
        await cdp.detach();

        expect([...new Set(misses)]).toEqual([]);
        expect(problems()).toEqual([]);
      });
    }
  }

  test("la medida sí falla con un panel más claro: 30 % de velo y de panel sobre una imagen negra", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openProtected(page, "/dashboard");
    await applyPreset(page, glass, variant);
    await setMode(page, themed, LIGHT);
    await setPanes(page, 30);
    await setBackdrop(page, await black());
    const report = await textContrast(page, "control");
    for (const under of variant === "panel" ? (["pane", "nav"] as const) : (["card", "strip", "nav"] as const)) {
      expect(report.worst[under], `the worst text on the ${under}`).toBeLessThan(4.5);
      expect(report.misses.some((m) => m.includes(`(${under})`)), `misses on the ${under}`).toBe(true);
    }
  });

  test("la medida del borde de los controles sí falla con un borde más claro", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openProtected(page, "/employees");
    await applyPreset(page, glass, variant);
    await setMode(page, themed, LIGHT);
    await setBackdrop(page, await black());
    const shipped = await textContrast(page, "control");
    // The search field and the table's «Siguiente →», at least.
    expect(shipped.borders, "boundaries measured").toBeGreaterThanOrEqual(2);
    expect(shipped.misses).toEqual([]);
    await page.evaluate(() => document.documentElement.style.setProperty("--theme-control", "#a9b8ca"));
    await settle(page);
    const lighter = await textContrast(page, "control");
    expect(lighter.borders).toBe(shipped.borders);
    expect(lighter.worstBorder, "the worst boundary").toBeLessThan(3);
    expect(lighter.misses.filter((m) => m.includes("its boundary")).length, "misses of the boundary").toBeGreaterThan(0);
  });

  // The three variants pass here as shipped; only «Intenso» needs the line, and without it the measure fails.
  test("la medida de las casillas que dibuja el navegador se hace contra lo que las rodea: sin su línea, «Intenso» falla", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openProtected(page, "/profile/notifications");
    await applyPreset(page, glass, variant);
    await setMode(page, themed, LIGHT);
    await setBackdrop(page, await black());
    const shipped = await textContrast(page, "control");
    expect(shipped.native, "checkboxes measured").toBeGreaterThan(0);
    expect(shipped.misses).toEqual([]);
    await page.addStyleTag({ content: "input[type='checkbox'], input[type='radio'] { box-shadow: none !important; }" });
    await settle(page);
    const bare = await textContrast(page, "control");
    expect(bare.native).toBe(shipped.native);
    if (variant === "intense") {
      expect(bare.worstNative, "the worst checkbox without its line").toBeLessThan(3);
      expect(bare.misses.filter((m) => m.includes("the edge the browser draws")).length, "misses of a checkbox").toBeGreaterThan(0);
    } else expect(bare.misses).toEqual([]);
  });

  test("el barrido del foco lee la imagen bajo la capa: pasa con los valores de la variante y falla sin velo ni panel", async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openProtected(page, "/dashboard");
    const stops = await collectStops(page, "page", false);
    expect(stops.closed, "the page's focus order closes").toBe(true);
    // The navigation's links are among them: their rings lie over the translucent navigation.
    expect(stops.names.filter((name) => name.startsWith("link ")).length, "links in the focus order").toBeGreaterThan(3);
    const own: Variant = { id: "glass", brand: NO_BRAND, label: "glass", modes: [LIGHT], glass: variant };
    expect(await sweep(page, "control", [own], "page"), "the rings over the layer as shipped").toEqual([]);
    // With nothing over the image its two ends are black and white: every ring lies between them. Glass's ring
    // reaches 3:1 on both, so only the check of the interval can fail it.
    await setPanes(page, 0);
    const misses = await sweep(page, "control", [own], "page");
    expect(misses.filter((m) => m.includes("an image behind the ring can show the ring's own color")).length, "rings between the image's two ends").toBeGreaterThan(0);
    expect(misses.filter((m) => m.includes("cannot read")), "rings the sweep could not read").toEqual([]);
  });

  test("en una página más corta que la ventana, el panel llega al final de la ventana", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 6000 });
    await openProtected(page, "/profile");
    await applyPreset(page, glass, variant);
    await setMode(page, themed, LIGHT);
    expect(await page.evaluate(() => document.documentElement.scrollHeight === window.innerHeight), "the page is shorter than the window").toBe(true);
    const { inset, ...rest } = await shape(page);
    expect(rest).toEqual({ gradients: [2, 2, 2], mainFillsWindow: true });
    if (variant === "panel") expect(inset).toEqual([8, 8, 8, 8]);
  });

  test("sin capa también con el ajuste de alto contraste de la app (data-contrast=more), con colores forzados y en otro preset", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await openProtected(page, "/dashboard");
    await applyPreset(page, glass, variant);
    await setMode(page, themed, LIGHT);
    await expectLayer(page, "the layer shows before", 1280, variant);

    await page.evaluate(() => document.documentElement.setAttribute("data-contrast", "more"));
    await settle(page);
    await expectLayer(page, "the app's own high contrast", 1280, null);
    await page.evaluate(() => document.documentElement.setAttribute("data-contrast", "auto"));
    await settle(page);
    await expectLayer(page, "the layer is back after the app's own high contrast", 1280, variant);

    await page.emulateMedia({ forcedColors: "active" });
    await settle(page);
    expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches), "forced colors apply").toBe(true);
    expect(await layer(page), "forced colors").toEqual(SOLID);
    await page.emulateMedia({ forcedColors: "none" });
    await settle(page);
    await expectLayer(page, "the layer is back after forced colors", 1280, variant);

    await applyPreset(page, PRESETS.clean);
    expect(await page.evaluate(() => document.documentElement.hasAttribute("data-glass-variant")), "another preset names no variant").toBe(false);
    await expectLayer(page, "another preset", 1280, null);
    // The variant alone, on a preset that is not Glass, brings no layer.
    await page.evaluate((name) => document.documentElement.setAttribute("data-glass-variant", name), variant);
    await settle(page);
    await expectLayer(page, "another preset with the variant's name", 1280, null);
  });
});

test.describe("la capa de vidrio bajo el contenido de las demás páginas que lista la suite (D18, D40, PR 7f-1)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });

  // The administrator opens every page of PROTECTED_PAGES; the three of the suite above are measured there.
  for (const target of PROTECTED_PAGES.filter((p) => !PAGES.some((own) => own.path === p.path))) {
    for (const width of [360, 1280] as const) {
      test(`${target.name} a ${width} px: sobre la imagen de tablero, en claro y oscuro, todo texto queda sobre el panel, la navegación o una superficie sólida, con su contraste`, async ({ page }) => {
        test.setTimeout(90_000);
        const problems = watchPage(page);
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await openProtected(page, target.path);
        await applyPreset(page, glass);
        await setBackdrop(page, await board());
        const misses: string[] = [];
        for (const mode of LIGHT_AND_DARK) {
          await setMode(page, glass, mode);
          const at = `${target.name} ${width}px ${mode.name}, ${BOARD}`;
          expect(await layer(page), `${at}: the layer`).toEqual(shown(width));
          misses.push(...(await measure(page, at, width, { page: target.name, width, mode: mode.name, background: BOARD }, false)));
          await expectNoSideScroll(page, at);
        }
        expect([...new Set(misses)]).toEqual([]);
        expect(problems()).toEqual([]);
      });
    }
  }
});
