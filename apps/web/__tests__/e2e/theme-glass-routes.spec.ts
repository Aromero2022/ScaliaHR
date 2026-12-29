// D18 + D40, PR 7f-3 (the loop's points 11 to 13 and the user's answers of 2026-12-25): Glass on every protected page
// of the app, in its three variants («Panel», «Tarjetas», «Intenso»), in light and dark, at 360, 768 and 1280 px, over
// the image that is worst in each mode (WORST_IMAGE, support/glass.ts; theme-glass.spec.ts proves it on its three
// pages). On each: the layer is the variant's and nothing else is translucent; every text, icon and boundary of a
// control is measured on the pixels behind it; none sits straight on the background; the focus ring of every control
// shows over any image; and the variant moves nothing. A page that opens denied, missing or with a failed read fails.
// A page is loaded once and measured 18 times (walkGlass). ROUTES and the two pages of MFA, which only a session
// without its second factor shows (mfa-enroll.spec.ts, mfa-step.spec.ts), are the app's whole (protected) tree:
// __tests__/static/glass-route-coverage.test.ts fails when a page is in neither.
// The suite signs in with its own administrator (D66): many of these pages spend the reader's «api» bucket.
import { expect, test } from "@playwright/test";
import { GLASS_VARIANTS, withGlassVariant, type GlassVariant } from "../../src/lib/theme/glass-variant";
import { PRESETS } from "../../src/lib/theme/presets";
import { storageStatePath } from "./support/env";
import { LIGHT_AND_DARK, VARIANT_NAME, WORST_IMAGE, measured, setBackdrop, walkGlass } from "./support/glass";
import { HEIGHTS, openProtected, watchPage } from "./support/pages";
import { ROUTES, licenseLms } from "./support/protected-routes";
import { textContrast } from "./support/text-contrast";
import { applyPreset, setMode, type Mode } from "./support/theme";

/** The image that is worst in this mode. */
function worstImage(mode: Mode) {
  const worst = WORST_IMAGE[mode.name as keyof typeof WORST_IMAGE];
  if (!worst) throw new Error(`no worst image for ${mode.name}`);
  return worst;
}

test.describe("Glass en las páginas protegidas, en sus tres variantes (D18, D40, PR 7f-3)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("adminVidrio")) });

  for (const target of ROUTES) {
    test(`${target.name}: «Panel», «Tarjetas» e «Intenso» en claro y oscuro a 360, 768 y 1280 px, sobre la imagen peor de cada modo`, async ({ page }) => {
      // One load, 18 measures and 18 sweeps of the focus; as many for each step a control opens.
      test.setTimeout(240_000 * (1 + (target.then?.length ?? 0)));
      const lms = target.route === "/lms";
      if (lms) await licenseLms(true);
      try {
        const problems = watchPage(page);
        await openProtected(page, target.path ? await target.path() : target.route);
        expect(await walkGlass(page, target.route, target.name)).toEqual([]);
        for (const { name, reach, sample } of target.then ?? []) {
          await reach(page);
          expect(await walkGlass(page, target.route, name, sample)).toEqual([]);
        }
        expect(problems()).toEqual([]);
      } finally {
        if (lms) await licenseLms(false);
      }
    });
  }

  // The three variants pass here as shipped; only «Intenso» needs the line, and without it the measure fails.
  test("la medida de las casillas que dibuja el navegador se hace contra lo que las rodea: sin su línea, «Intenso» falla", async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openProtected(page, "/admin-center/login-policy");
    // For every variant and mode: how many native controls and how many of their edges fall short.
    const native = async () => {
      const found: { variant: GlassVariant; at: string; native: number; misses: number }[] = [];
      for (const variant of GLASS_VARIANTS) {
        await applyPreset(page, PRESETS.glass, variant);
        for (const mode of LIGHT_AND_DARK) {
          await setBackdrop(page, await worstImage(mode).background());
          await setMode(page, withGlassVariant(PRESETS.glass, variant), mode);
          const at = `${VARIANT_NAME[variant]} ${mode.name}`;
          const report = await textContrast(page, at);
          found.push({ variant, at, native: report.native, misses: report.misses.filter((miss) => miss.includes("the edge the browser draws")).length });
        }
      }
      return found;
    };
    const shipped = await native();
    expect(shipped.filter((m) => m.native === 0 || m.misses > 0), "with the line: none measured, or one that falls short").toEqual([]);
    await page.addStyleTag({ content: "input[type='checkbox'], input[type='radio'] { box-shadow: none !important; }" });
    const bare = await native();
    expect(bare.map((m) => m.native), "the same controls").toEqual(shipped.map((m) => m.native));
    expect(bare.filter((m) => (m.misses > 0) !== (m.variant === "intense")), "without the line: only «Intenso» falls short").toEqual([]);
  });

  test("el aviso de que no se pudo guardar, que ninguna página muestra al abrirse, se lee sobre su franja: «Contraseña e inicio de sesión»", async ({ page }) => {
    test.setTimeout(90_000);
    const route = "/admin-center/login-policy";
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openProtected(page, route);
    // The save never reaches the server: the page shows its own error, and nothing is written.
    await page.route(`**${route}`, (request) => (request.request().method() === "POST" ? request.abort() : request.continue()));
    await page.getByRole("main").getByRole("button", { name: "Guardar cambios" }).click();
    await expect(page.getByRole("main").getByRole("alert")).toHaveText("No se pudo guardar la política de contraseña e inicio de sesión.");
    const misses: string[] = [];
    for (const variant of ["cards", "intense"] as const) {
      await applyPreset(page, PRESETS.glass, variant);
      for (const mode of LIGHT_AND_DARK) {
        const worst = worstImage(mode);
        await setBackdrop(page, await worst.background());
        await setMode(page, withGlassVariant(PRESETS.glass, variant), mode);
        const at = `contrasena-e-inicio con error, ${VARIANT_NAME[variant]} ${mode.name}`;
        misses.push(...(await measured(page, at, 1280, variant, { suite: "error", route, width: 1280, mode: mode.name, background: worst.name }, false)).misses);
      }
    }
    expect(misses).toEqual([]);
  });
});
