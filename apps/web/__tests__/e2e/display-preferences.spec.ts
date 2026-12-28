// D18, D40 (PR 7h-1): «Apariencia», what each person chooses for themselves,
// on the production image with the account of this suite (preferencias).
// 1. The choice wins over the operating system: light and dark, and more
//    contrast, in the 6 presets at 360, 768 and 1280 px, with axe, each time
//    with the system asking for the opposite. The presets are swapped in place
//    (support/theme.ts); the choice is the server's, on <html>.
// 2. «Reducir movimiento» stops every transition and animation, and «Reducir
//    transparencia» leaves Glass solid in its three variants, with a system
//    that asks for neither. What the system asks is never turned off.
// 3. The first paint already has the choice: nothing on <html> changes after
//    it, and the page has it with scripts off.
// 4. The form: it saves, says so, survives a load, «Restablecer» changes the
//    row and keeps it, and two people in the same browser never see each
//    other's choice. Without an answer from the server nothing is lost, and
//    signing out still ends the session of this browser.
// PR 7h-2: the font size and the density go through 3 and 4 with the rest;
// what they do to each page is font-size-density.spec.ts's.
import { expect, test, type Page } from "@playwright/test";
import { messages } from "../../src/lib/i18n/es-MX";
import { DEFAULT_DISPLAY_PREFERENCES } from "../../src/lib/preferences/display";
import { GLASS_VARIANTS } from "../../src/lib/theme/glass-variant";
import { PRESETS } from "../../src/lib/theme/presets";
import { PRESET_IDS } from "../../src/lib/theme/tokens";
import { expectNoWcagViolations } from "./support/axe";
import { setStoredPreferences, storedPreferences } from "./support/display-preferences";
import { e2eAccounts, signIn, storageStatePath } from "./support/env";
import { SOLID, VARIANT_NAME, expectLayer, layer } from "./support/glass";
import { HEIGHTS, WIDTHS, layoutProblems, openProtected, watchPage } from "./support/pages";
import { MODES, applyPreset, expectPainted, setMode, settle } from "./support/theme";

const t = messages.appearance;
const SCREEN = "/profile/appearance";
const [LIGHT, DARK, LIGHT_MORE, DARK_MORE] = MODES;
const person = () => e2eAccounts().accounts.preferencias.userId;

/** The six choices as the server writes them on <html>; null for an attribute that is not there. */
const onHtml = (page: Page) =>
  page.evaluate(() => {
    const { theme, contrast, motion, transparency, fontSize, density } = document.documentElement.dataset;
    return {
      theme: theme ?? null,
      contrast: contrast ?? null,
      motion: motion ?? null,
      transparency: transparency ?? null,
      fontSize: fontSize ?? null,
      density: density ?? null,
    };
  });
const NOTHING_CHOSEN = { theme: "system", contrast: "auto", motion: null, transparency: null, fontSize: null, density: null };
/** The root's size and the room of a card, as the browser computes them: 16 and 24 px with the defaults. */
const sizes = (page: Page) =>
  page.evaluate(() => {
    const card = document.querySelector("main .p-card, main .sm\\:p-card");
    return [getComputedStyle(document.documentElement).fontSize, card ? getComputedStyle(card).paddingLeft : null];
  });

/** Durations that are not zero, the animations under way, and the motion tokens. */
const moving = (page: Page) =>
  page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const lasting = new Set<string>();
    for (const el of document.querySelectorAll("*")) {
      const s = getComputedStyle(el);
      if (s.transitionDuration.split(",").some((d) => Number.parseFloat(d) !== 0)) lasting.add(`${el.tagName.toLowerCase()} transition ${s.transitionDuration}`);
      if (s.animationName !== "none") lasting.add(`${el.tagName.toLowerCase()} animation ${s.animationName}`);
    }
    return {
      tokens: ["--motion-fast", "--motion-base", "--motion-slow"].map((v) => Number.parseFloat(root.getPropertyValue(v))),
      lasting: [...lasting],
      running: document.getAnimations().filter((a) => a.playState === "running" && Number(a.effect?.getComputedTiming().duration) > 1).length,
    };
  });
const STILL = { tokens: [0, 0, 0], lasting: [], running: 0 };

test.describe("apariencia de cada persona (D18, D40, PR 7h-1)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("preferencias")) });
  test.beforeEach(() => setStoredPreferences(person(), null));
  test.afterAll(() => setStoredPreferences(person(), null));

  for (const width of WIDTHS) {
    test(`claro y oscuro a ${width} px: lo elegido manda sobre el sistema, con axe en los 6 estilos`, async ({ page }) => {
      test.setTimeout(120_000);
      const problems = watchPage(page);
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      for (const { theme, painted, system } of [
        { theme: "dark", painted: DARK, system: "light" },
        { theme: "light", painted: LIGHT, system: "dark" },
      ] as const) {
        await setStoredPreferences(person(), { theme });
        await page.emulateMedia({ colorScheme: system, contrast: "no-preference" });
        await openProtected(page, SCREEN);
        expect(await onHtml(page)).toEqual({ ...NOTHING_CHOSEN, theme });
        expect(await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches), "the system asks for the opposite").toBe(system === "dark");
        for (const id of PRESET_IDS) {
          await applyPreset(page, PRESETS[id]);
          await expectPainted(page, PRESETS[id], painted);
          expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), `${id}: the browser's own controls`).toBe(theme);
          await expectNoWcagViolations(page, `apariencia ${id} ${width}px (${painted.name} elegido, sistema ${system === "dark" ? "oscuro" : "claro"})`);
        }
        const layout = await layoutProblems(page);
        expect(layout.horizontalScroll, `horizontal scroll at ${width} px`).toBe(0);
      }
      expect(problems()).toEqual([]);
    });

    test(`más contraste a ${width} px: el alto contraste de cada estilo sin que el sistema lo pida, con axe`, async ({ page }) => {
      test.setTimeout(120_000);
      const problems = watchPage(page);
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await setStoredPreferences(person(), { contrast: "more" });
      await page.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
      await openProtected(page, SCREEN);
      expect(await onHtml(page)).toEqual({ ...NOTHING_CHOSEN, contrast: "more" });
      for (const id of PRESET_IDS) {
        await applyPreset(page, PRESETS[id]);
        for (const mode of [LIGHT_MORE, DARK_MORE]) {
          await page.emulateMedia({ colorScheme: mode.colorScheme, contrast: "no-preference" });
          await settle(page);
          expect(await page.evaluate(() => matchMedia("(prefers-contrast: more)").matches), "the system does not ask for it").toBe(false);
          await expectPainted(page, PRESETS[id], mode);
          // High contrast also takes Glass's layer away, as when the system asks for it.
          expect(await layer(page), `${id} ${mode.name}: solid`).toEqual(SOLID);
          await expectNoWcagViolations(page, `apariencia ${id} ${width}px (${mode.name} elegido)`);
        }
      }
      expect((await layoutProblems(page)).horizontalScroll, `horizontal scroll at ${width} px`).toBe(0);
      expect(problems()).toEqual([]);
    });

    test(`reducir transparencia a ${width} px: Glass sólido en sus tres variantes, con axe`, async ({ page }) => {
      test.setTimeout(120_000);
      const problems = watchPage(page);
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await page.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
      // Control: without the choice, Glass does have a layer to take away.
      await openProtected(page, "/dashboard");
      for (const variant of GLASS_VARIANTS) {
        await applyPreset(page, PRESETS.glass, variant);
        await expectLayer(page, `inicio ${width}px ${VARIANT_NAME[variant]}, sin elegir`, width, variant);
      }

      await setStoredPreferences(person(), { transparency: "reduce" });
      await openProtected(page, "/dashboard");
      expect(await onHtml(page)).toEqual({ ...NOTHING_CHOSEN, transparency: "reduce" });
      expect(await page.evaluate(() => matchMedia("(prefers-reduced-transparency: reduce)").matches), "the system does not ask for it").toBe(false);
      for (const variant of GLASS_VARIANTS) {
        await applyPreset(page, PRESETS.glass, variant);
        for (const mode of [LIGHT, DARK]) {
          await setMode(page, PRESETS.glass, mode);
          const at = `inicio ${width}px ${VARIANT_NAME[variant]} ${mode.name}`;
          expect(await layer(page), `${at}: solid`).toEqual(SOLID);
          await expectNoWcagViolations(page, `apariencia glass ${at} (transparencia reducida)`);
        }
      }
      expect(problems()).toEqual([]);
    });

    test(`reducir movimiento a ${width} px: nada se mueve en los 6 estilos, con axe`, async ({ page }) => {
      test.setTimeout(90_000);
      const problems = watchPage(page);
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await page.emulateMedia({ colorScheme: "light", contrast: "no-preference", reducedMotion: "no-preference" });
      // Control: without the choice, the page does have transitions.
      await openProtected(page, SCREEN);
      const control = await moving(page);
      expect(control.tokens.every((ms) => ms > 0), "motion tokens without the choice").toBe(true);
      expect(control.lasting.length, "elements that move without the choice").toBeGreaterThan(0);

      await setStoredPreferences(person(), { motion: "reduce" });
      await openProtected(page, SCREEN);
      expect(await onHtml(page)).toEqual({ ...NOTHING_CHOSEN, motion: "reduce" });
      expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches), "the system does not ask for it").toBe(false);
      for (const id of PRESET_IDS) {
        await applyPreset(page, PRESETS[id]);
        // A state change to animate, if anything could.
        await page.getByRole("button", { name: t.save }).hover();
        expect(await moving(page), id).toEqual(STILL);
        await page.mouse.move(0, 0);
      }
      await applyPreset(page, PRESETS.clean);
      for (const mode of [LIGHT, DARK]) {
        await setMode(page, PRESETS.clean, mode);
        await expectNoWcagViolations(page, `apariencia clean ${width}px (${mode.name}, movimiento reducido)`);
      }
      expect(problems()).toEqual([]);
    });
  }

  test("lo que pide el sistema se respeta aunque la persona no lo haya elegido", async ({ page }) => {
    const problems = watchPage(page);
    await page.emulateMedia({ colorScheme: "dark", contrast: "more", reducedMotion: "reduce" });
    await openProtected(page, SCREEN);
    expect(await onHtml(page)).toEqual(NOTHING_CHOSEN);
    await expectPainted(page, PRESETS.clean, DARK_MORE);
    expect(await moving(page)).toEqual(STILL);
    // «Claro» changes the light or dark, and nothing else of what the system asks.
    await setStoredPreferences(person(), { theme: "light" });
    await openProtected(page, SCREEN);
    await expectPainted(page, PRESETS.clean, LIGHT_MORE);
    expect(await moving(page)).toEqual(STILL);
    expect(problems()).toEqual([]);
  });

  test("el primer pintado ya trae lo elegido: nada de <html> cambia después, y la página lo tiene sin scripts", async ({ page, browser }) => {
    const chosen = { theme: "dark", contrast: "more", motion: "reduce", transparency: "reduce", fontSize: "extra_large", density: "compact" } as const;
    await setStoredPreferences(person(), chosen);
    const problems = watchPage(page);
    await page.emulateMedia({ colorScheme: "light", contrast: "no-preference", reducedMotion: "no-preference" });
    // From before the document's first byte: every change of the attributes, and the background, the root's font size
    // and the density of each frame.
    await page.addInitScript(() => {
      const w = window as unknown as { __changes: string[]; __canvas: string[]; __sizes: string[] };
      w.__changes = [];
      w.__canvas = [];
      w.__sizes = [];
      new MutationObserver((records) => {
        for (const r of records) w.__changes.push(`${(r.target as Element).tagName} ${r.attributeName}`);
      }).observe(document, { attributes: true, subtree: true, attributeFilter: ["data-theme", "data-contrast", "data-motion", "data-transparency", "data-font-size", "data-density", "style"] });
      const frame = () => {
        if (document.body) {
          const root = getComputedStyle(document.documentElement);
          const color = root.backgroundColor;
          if (w.__canvas.at(-1) !== color) w.__canvas.push(color);
          const size = `${root.fontSize} ${root.getPropertyValue("--density-card")}`;
          if (w.__sizes.at(-1) !== size) w.__sizes.push(size);
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    for (const path of ["/dashboard", SCREEN]) {
      await openProtected(page, path);
      await expectPainted(page, PRESETS.clean, DARK_MORE);
      const seen = await page.evaluate(() => {
        const w = window as unknown as { __changes: string[]; __canvas: string[]; __sizes: string[] };
        return { changes: w.__changes, canvas: w.__canvas, sizes: w.__sizes, now: getComputedStyle(document.documentElement).backgroundColor };
      });
      expect(await onHtml(page)).toEqual(chosen);
      expect(seen.sizes, `${path}: one font size and one density, from the first frame`).toEqual(["20px 1rem"]);
      expect(seen.changes, `${path}: <html> after the server's HTML`).toEqual([]);
      expect(seen.canvas, `${path}: one background, from the first frame`).toEqual([seen.now]);
    }
    // Control: the observer and the frames do see a change made after the load.
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "light");
      document.documentElement.removeAttribute("data-font-size");
    });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const w = window as unknown as { __changes: string[]; __canvas: string[]; __sizes: string[] };
          return [w.__changes, w.__canvas.length, w.__sizes.length];
        }),
      )
      .toEqual([["HTML data-theme", "HTML data-font-size"], 2, 2]);
    expect(problems()).toEqual([]);

    const still = await browser.newContext({ storageState: storageStatePath("preferencias"), javaScriptEnabled: false, colorScheme: "light" });
    try {
      const bare = await still.newPage();
      await bare.goto(SCREEN);
      await expectPainted(bare, PRESETS.clean, DARK_MORE);
      expect(await onHtml(bare)).toEqual(chosen);
      // Without scripts the page's own content stays in the copy React streams; what the server put on <html> applies.
      expect(await bare.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--density-card"))).toBe("1rem");
      expect((await sizes(bare))[0]).toBe("20px");
    } finally {
      await still.close();
    }
  });

  test("la pantalla guarda, lo dice, dura al recargar, y «Restablecer» deja la fila con los valores de siempre", async ({ page }) => {
    const problems = watchPage(page);
    await page.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
    await openProtected(page, "/profile");
    await page.getByRole("link", { name: t.profileLink }).click();
    await expect(page.getByRole("heading", { level: 1, name: t.heading })).toBeVisible();
    const pick = (field: "theme" | "contrast" | "motion" | "fontSize" | "density", option: string) =>
      page.getByRole("group", { name: t.fields[field].legend }).getByRole("radio", { name: option, exact: true });
    // The demo company shows Clean: nothing transparent to reduce, so no such group.
    await expect(page.getByRole("group")).toHaveCount(5);
    await expect(pick("fontSize", t.fields.fontSize.options.normal)).toBeChecked();
    await expect(pick("density", t.fields.density.options.comfortable)).toBeChecked();
    for (const field of ["theme", "contrast", "motion"] as const) await expect(pick(field, "Según mi equipo")).toBeChecked();

    // With the keyboard: the arrows move inside a group.
    await pick("theme", t.fields.theme.options.system).focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(pick("theme", t.fields.theme.options.dark)).toBeChecked();
    await pick("contrast", t.fields.contrast.options.more).check();
    await pick("motion", t.fields.motion.options.reduce).check();
    await pick("fontSize", t.fields.fontSize.options.extra_large).check();
    await pick("density", t.fields.density.options.compact).check();
    // Nothing changes until it is saved.
    expect(await onHtml(page)).toEqual(NOTHING_CHOSEN);
    expect(await sizes(page)).toEqual(["16px", "24px"]);
    await page.getByRole("button", { name: t.save }).click();
    await expect(page.getByRole("status").filter({ hasText: t.saved })).toBeVisible();
    const chosen = { theme: "dark", contrast: "more", motion: "reduce", fontSize: "extra_large", density: "compact" };
    expect(await storedPreferences(person())).toEqual({ ...DEFAULT_DISPLAY_PREFERENCES, ...chosen });
    for (const path of [SCREEN, "/dashboard", SCREEN]) {
      await openProtected(page, path);
      expect(await onHtml(page), path).toEqual({ ...NOTHING_CHOSEN, ...chosen });
      expect(await sizes(page), path).toEqual(["20px", "20px"]);
    }
    await expect(pick("theme", t.fields.theme.options.dark)).toBeChecked();
    await expect(pick("contrast", t.fields.contrast.options.more)).toBeChecked();
    await expect(pick("motion", t.fields.motion.options.reduce)).toBeChecked();
    await expect(pick("fontSize", t.fields.fontSize.options.extra_large)).toBeChecked();
    await expect(pick("density", t.fields.density.options.compact)).toBeChecked();

    // A choice this company's style does not show is kept when the others are saved.
    await setStoredPreferences(person(), { transparency: "reduce", fontSize: "large", density: "compact" });
    await openProtected(page, SCREEN);
    await expect(page.getByRole("group")).toHaveCount(5);
    expect(await sizes(page)).toEqual(["18px", "18px"]);
    await pick("theme", t.fields.theme.options.light).check();
    await page.getByRole("button", { name: t.save }).click();
    await expect(page.getByRole("status").filter({ hasText: t.saved })).toBeVisible();
    expect(await storedPreferences(person())).toEqual({
      ...DEFAULT_DISPLAY_PREFERENCES,
      theme: "light",
      transparency: "reduce",
      fontSize: "large",
      density: "compact",
    });

    await page.getByRole("button", { name: t.reset }).click();
    await expect(page.getByRole("status").filter({ hasText: t.resetDone })).toBeVisible();
    expect(await onHtml(page)).toEqual(NOTHING_CHOSEN);
    await expect(pick("theme", t.fields.theme.options.system)).toBeChecked();
    // Back to 100 % and «Cómoda».
    await expect(pick("fontSize", t.fields.fontSize.options.normal)).toBeChecked();
    await expect(pick("density", t.fields.density.options.comfortable)).toBeChecked();
    expect(await sizes(page)).toEqual(["16px", "24px"]);
    // The row stays, with the defaults: nothing was deleted.
    expect(await storedPreferences(person())).toEqual(DEFAULT_DISPLAY_PREFERENCES);
    expect(problems()).toEqual([]);
  });

  test("sin respuesta del servidor: guardar lo dice en su lugar y no pierde nada, y salir cierra la sesión de este equipo", async ({ page }) => {
    const problems = watchPage(page);
    const besidesTheStopped = () => problems().filter((p) => !p.includes("net::ERR_FAILED"));
    await openProtected(page, SCREEN);
    await page.route(`**${SCREEN}`, (route) => (route.request().method() === "POST" ? route.abort() : route.fallback()));
    const dark = page.getByRole("radio", { name: t.fields.theme.options.dark, exact: true });
    await dark.check();
    await page.getByRole("button", { name: t.save }).click();
    await expect(page.getByRole("alert").filter({ hasText: t.saveError })).toBeVisible();
    // The button lost the focus while it was disabled, and has it again.
    await expect(page.getByRole("button", { name: t.save })).toBeFocused();
    await expect(dark).toBeChecked();
    expect(await storedPreferences(person())).toBeNull();

    await page.route("**/auth/v1/logout**", (route) => route.abort());
    await page.getByRole("button", { name: "Cerrar sesión" }).click();
    await page.waitForURL(/\/login$/);
    await page.goto("/dashboard");
    await expect(page, "no session is left in this browser").toHaveURL(/\/login/);
    expect(besidesTheStopped()).toEqual([]);
  });
});

test("dos personas en el mismo navegador: cada quien entra con lo suyo, y nada queda al salir", async ({ page }) => {
  const problems = watchPage(page);
  const { preferencias, empleada } = e2eAccounts().accounts;
  await setStoredPreferences(preferencias.userId, { theme: "dark", motion: "reduce", fontSize: "extra_large", density: "compact" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
  try {
    await page.goto("/login");
    expect(await onHtml(page)).toEqual(NOTHING_CHOSEN);
    await signIn(page, preferencias.email, /\/dashboard$/);
    await expect(page.locator("main h1")).toBeVisible();
    expect(await onHtml(page), "the first page after signing in").toEqual({
      ...NOTHING_CHOSEN,
      theme: "dark",
      motion: "reduce",
      fontSize: "extra_large",
      density: "compact",
    });

    await page.getByRole("button", { name: "Cerrar sesión" }).click();
    await page.waitForURL(/\/login$/);
    await expect(page.getByRole("heading", { name: "Inicia sesión en tu cuenta" })).toBeVisible();
    await expect.poll(() => onHtml(page), { message: "the login follows the system again" }).toEqual(NOTHING_CHOSEN);
    await expectPainted(page, PRESETS.clean, LIGHT);

    await signIn(page, empleada.email, /\/dashboard$/);
    await expect(page.locator("main h1")).toBeVisible();
    expect(await onHtml(page), "the second person, who never chose").toEqual(NOTHING_CHOSEN);
    await expectPainted(page, PRESETS.clean, LIGHT);
    expect(problems()).toEqual([]);
  } finally {
    await setStoredPreferences(preferencias.userId, null);
  }
});
