// D18, D40 (Phase 11, PR 7g-3): the assistant of «Tema», end to end, on a company that has published nothing. The suite
// signs in with its own administrator (E2E_SUITE_ADMINS: Nicolás Bravo, adminAsistente), whose only key is
// admin.manage_theme. It takes every version of the demo tenant away (as postgres), the draft with four files that the
// setup leaves for admin-theme.spec.ts included: that suite runs before this one, in the files' order. The file's name
// puts it in the e2e shard that takes the least, the fourth (D72: Playwright splits the files in that order).
//
// Whoever only reads the theme gets the very page of any address without permission. The timed run (the user's
// answers of 2026-12-26) goes from «Tema» to the notice that the theme is published: a logo with its crop, a style and
// the publication. It fails over 60 s of real time, or over 5 minutes estimated for a person: the words on screen at
// 130 a minute and 5 s for each action. Then the whole course at 360, 768 and 1280 px, in light and dark, with axe and
// no side scroll at each step, the last one with the keyboard alone and heard by the virtual reader; a draft taken up
// again and «Empezar de nuevo»; nothing to publish; a background taken away, which the confirmation names; and another
// person's change. What each action refuses is in integration/theme-assistant.test.ts, against the database.
//
// PR 7g-4: the palettes of the logo in step 1, in the timed run too, with the logo whose step says the most: the colors
// saved, «Dejar los colores como están», «Los colores que elegiste» after another logo, and what each logo says of them,
// with real files read by Chromium's canvas; the full names of the controls whose words on screen are short; and
// «Subiendo la imagen…», heard as soon as the crop closes.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";
import { messages } from "../../src/lib/i18n/es-MX";
import type { ThemeImageSpace } from "../../src/lib/theme/image-spaces";
import { PRESETS } from "../../src/lib/theme/presets";
import { PRESET_IDS, type PresetId } from "../../src/lib/theme/tokens";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { expectNoSideScroll } from "./support/glass";
import { glassPhoto } from "./support/glass-photo";
import { withDb } from "./support/local-stack";
import { HEIGHTS, THEMES, WIDTHS, openProtected, setTheme, watchPage } from "./support/pages";
import { DEMO_TENANT, untilBothShow } from "./support/tenant-zone";
import { VirtualReader, installVirtualReader } from "./support/virtual-reader";
import { logoFile, LOGOS, shapes, withLetters } from "../theme/logos";

const ADMIN = "adminAsistente";
const TEMA = "/admin-center/theme";
const ASSISTANT = "/admin-center/theme/assistant";
/** A page this administrator has no key for. */
const FORBIDDEN = "/admin-center/arco";
const COMPANY = "Acme Corp";
/** Both processes serve what is published within 60 s (get-tenant-theme.ts); 15 s of margin. */
const BOTH_PROCESSES_MS = 75_000;

const t = messages.themeManager;
const a = t.assistant;
const step = (n: 1 | 2 | 3) => messages.personalInfoForm.stepTitle(n, 3, a.steps[(["logo", "style", "review"] as const)[n - 1]!]);

const main = (page: Page) => page.getByRole("main");
const title = (page: Page, n: 1 | 2 | 3) => main(page).getByRole("heading", { level: 2, name: step(n), exact: true });
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });
const style = (page: Page, id: PresetId) => main(page).getByRole("radio", { name: PRESETS[id].label, exact: true });
const card = (page: Page, id: PresetId) => main(page).locator("label").filter({ has: page.getByRole("radio", { name: PRESETS[id].label, exact: true }) });
const palette = (page: Page, id: keyof typeof a.colors.names) => main(page).getByRole("radio", { name: a.colors.names[id], exact: true });
/** The names of the options of color. */
const offered = (page: Page) => main(page).locator('label:has(input[name="assistant-colors"])').allInnerTexts();
/** What the logo says of the colors. */
const notes = (page: Page) => main(page).getByRole("group", { name: a.colors.heading, exact: true }).locator('[aria-live="polite"]');
const slot = (page: Page, space: ThemeImageSpace) => main(page).locator(`[data-theme-image="${space}"]`);
const dialog = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });
const toast = (page: Page, text: string | RegExp) => page.locator("[data-toast]").filter({ hasText: text });
const publishedNotice = /^Publicamos la versión \d+/;

/** A logo of two colors over a clear canvas, made on this run. */
const logo = () =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="160"><circle cx="80" cy="80" r="64" fill="#0f766e"/><path d="M190 40h60v80h-60zM290 40h60v80h-60zM390 40h60v80h-60z" fill="#1f2a44"/></svg>`,
    ),
  )
    .png()
    .toBuffer();

/** The images of the versions deleted between tests: a web process may name them for up to 60 s more, and they are 404. */
const deletedImages = new Set<string>();
/** As postgres: the demo tenant without a theme, drafts and history included, as seed.sql leaves it and as the teardown does (cleanupTheme). */
const withoutTheme = () =>
  withDb(async (db) => {
    const { rows } = await db.query<{ version: Record<string, unknown> }>("DELETE FROM public.theme_versions v WHERE tenant_id = $1 RETURNING to_jsonb(v) AS version", [DEMO_TENANT]);
    for (const { version } of rows)
      for (const [column, value] of Object.entries(version)) if (column.endsWith("_file_id") && typeof value === "string") deletedImages.add(value);
    // The suite's own account opens these pages many times a minute: each test starts with its uploads and its reads.
    await db.query("DELETE FROM public.rate_limits WHERE action IN ('theme_upload', 'api')");
  });
const versions = () =>
  withDb(async (db) => (await db.query<{ status: string; preset_id: string }>("SELECT status, preset_id FROM public.theme_versions WHERE tenant_id = $1 ORDER BY version", [DEMO_TENANT])).rows);

/** The colors of the last version. */
const savedColors = () =>
  withDb(async (db) => {
    const { rows } = await db.query<{ primary_color: string | null; secondary_color: string | null }>(
      "SELECT primary_color, secondary_color FROM public.theme_versions WHERE tenant_id = $1 ORDER BY version DESC LIMIT 1",
      [DEMO_TENANT],
    );
    return rows[0] && [rows[0].primary_color, rows[0].secondary_color];
  });

/** Until neither process names a theme that is gone, on the pages the page's own session opens. */
const untilBothServeClean = (page: Pick<Page, "request">) =>
  untilBothShow(page.request, "/admin-center", /data-preset="clean"/, { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });

/** What went wrong on the page, without the images a former test's published version left named in a process. */
const own = (problems: readonly string[]) => problems.filter((line) => ![...deletedImages].some((id) => line.includes(`/api/brand/${id}/`)));

async function pickWhole(page: Page, space: ThemeImageSpace, buffer: Buffer) {
  await slot(page, space).locator('input[type="file"]').setInputFiles({ name: "imagen.png", mimeType: "image/png", buffer });
  const crop = dialog(page, `Recortar: ${t.images.spaces[space].label}`);
  await crop.getByRole("button", { name: t.images.crop.whole, exact: true }).press("Enter");
  await expect(crop).toHaveCount(0);
  await expect(slot(page, space).locator("[aria-live]")).toHaveText(/^Guardamos /, { timeout: 30_000 });
}

/** The confirmation of «Publicar», accepted: «Tema» opens with the notice. */
async function publish(page: Page) {
  await button(page, t.publish).click();
  await dialog(page, t.publishDialog.title).getByRole("button", { name: t.publishDialog.submit, exact: true }).click();
  await expect(toast(page, publishedNotice)).toBeVisible({ timeout: 30_000 });
}

test.use({ storageState: async ({}, provide) => provide(storageStatePath(ADMIN)) });

test.describe("El asistente de «Tema» (D18, D40, PR 7g-3)", () => {
  test.beforeEach(withoutTheme);

  test.afterAll(async ({ browser }: { browser: Browser }) => {
    test.setTimeout(BOTH_PROCESSES_MS + 30_000);
    await withoutTheme();
    const context = await browser.newContext({ storageState: storageStatePath(ADMIN) });
    try {
      await untilBothServeClean(context);
    } finally {
      await context.close();
    }
  });

  test("quien solo puede consultar el tema no ve el botón, y la dirección le da la misma página que cualquiera sin permiso", async ({ page }) => {
    // The role is this run's own (E2E_TEMA, scripts/e2e-accounts.mjs): view for a moment, edit again at the end.
    const grant = (action: "view" | "edit") =>
      withDb((db) =>
        db.query(
          `UPDATE public.role_permissions rp SET action = $2::public.rbp_action FROM public.permission_roles r
            WHERE r.id = rp.role_id AND r.tenant_id = $1 AND r.name = '[e2e] Tema de la empresa' AND rp.permission_key = 'admin.manage_theme'`,
          [DEMO_TENANT, action],
        ),
      );
    const seenAt = async (address: string) => {
      const response = await page.goto(address);
      await expect(page.getByRole("heading", { level: 1, name: "404", exact: true })).toBeVisible();
      expect(await response?.text()).not.toContain(a.logo.intro);
      return { status: response?.status(), text: await page.locator("body").innerText() };
    };
    test.setTimeout(BOTH_PROCESSES_MS + 60_000);
    // Each process may serve for 60 s more what was published before, and two answers are compared.
    await untilBothServeClean(page);
    expect((await grant("view")).rowCount).toBe(1);
    try {
      await openProtected(page, TEMA);
      await expect(main(page)).toContainText(t.viewOnly);
      await expect(main(page).getByRole("link", { name: a.open })).toHaveCount(0);
      await expect(main(page)).not.toContainText(a.invite.heading);
      // The Admin Center streams its pages (loading.tsx): its 404 comes with the status its stream began with, and the
      // tab keeps the title of the address asked for, on every page of it.
      expect(await seenAt(ASSISTANT)).toEqual(await seenAt(FORBIDDEN));
    } finally {
      expect((await grant("edit")).rowCount).toBe(1);
    }
    await openProtected(page, ASSISTANT);
  });

  test("con una cuenta que solo administra el tema y una empresa sin tema: de abrir «Tema» al aviso de publicado, en menos de 60 s reales y de 5 minutos estimados", async ({ page }) => {
    const WINDOW = { width: 1280, height: 720 };
    await page.setViewportSize(WINDOW);
    await openProtected(page, "/admin-center");
    const words: Record<string, number> = {};
    const done: string[] = [];
    const seen = new Map<string, Map<string, number>>();
    /**
     * The words a person sees on this screen and had not counted on it: an open dialog's or the page's own, without the
     * app's bar and menu; the pictures' too. `inWindow`: only what shows without scrolling («Tema», whose editor the
     * assistant replaces).
     */
    const read = async (screen: string, root: Locator, inWindow = false) => {
      const texts = await root.evaluate((el, clip) => {
        const found: string[] = [];
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent?.trim() ?? "";
          const holder = node.parentElement;
          if (!text || !holder?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
          if (holder.closest("dialog") !== el.closest("dialog")) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const box = range.getBoundingClientRect();
          // The text only a screen reader gets is cut to one pixel.
          const own = holder.getBoundingClientRect();
          if (own.width <= 1 || own.height <= 1) continue;
          if (clip && (box.top >= innerHeight || box.bottom <= 0)) continue;
          found.push(text);
        }
        return found;
      }, inWindow);
      const counted = seen.get(screen) ?? new Map<string, number>();
      const now = new Map<string, number>();
      let fresh = 0;
      for (const text of texts) {
        now.set(text, (now.get(text) ?? 0) + 1);
        if (now.get(text)! > (counted.get(text) ?? 0)) fresh += text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
      }
      for (const [text, times] of now) counted.set(text, Math.max(times, counted.get(text) ?? 0));
      seen.set(screen, counted);
      words[screen] = (words[screen] ?? 0) + fresh;
    };
    const act = async (name: string, run: () => Promise<unknown>) => {
      done.push(name);
      await run();
    };
    // The logo step 1 says the most of: three palettes, two colors moved, and its white ground on the dark bar chosen.
    const picture = await logoFile(shapes(["#facc15", "#facc15", "#38bdf8"], "#ffffff"));

    const started = performance.now();
    await act("abrir «Tema»", () => page.goto(TEMA));
    await expect(main(page).getByRole("heading", { name: a.invite.heading })).toBeVisible();
    await read("«Tema», sin bajar", main(page), true);
    await act("«Usar el asistente»", () => main(page).getByRole("link", { name: a.open, exact: true }).click());
    await expect(title(page, 1)).toBeVisible();
    await read("Paso 1", main(page));
    const chooser = page.waitForEvent("filechooser");
    await act("«Subir»", () => slot(page, "logo_light").locator("label").filter({ hasText: "Subir" }).click());
    const crop = dialog(page, `Recortar: ${t.images.spaces.logo_light.label}`);
    await act("elegir el archivo", async () => (await chooser).setFiles({ name: "logo.png", mimeType: "image/png", buffer: picture }));
    await expect(crop).toBeVisible();
    await read("Recorte del logo", crop);
    await act("«Usar la imagen completa»", () => crop.getByRole("button", { name: t.images.crop.whole, exact: true }).click());
    await expect(slot(page, "logo_light").locator("[aria-live]")).toHaveText(/^Guardamos /, { timeout: 30_000 });
    await expect(palette(page, "logo")).toBeVisible();
    await read("Paso 1", main(page));
    await act("elegir «Color del logo»", () => palette(page, "logo").check());
    await expect(palette(page, "two")).toBeVisible();
    await expect(notes(page)).toContainText(a.colors.moved(2));
    await expect(notes(page)).toContainText(a.colors.loss.box("add"));
    await read("Paso 1", main(page));
    await act("«Siguiente»", () => button(page, a.next).click());
    await expect(title(page, 2)).toBeFocused();
    await read("Paso 2", main(page));
    await act("elegir el estilo", () => style(page, "soft").check());
    await read("Paso 2", main(page));
    await act("«Siguiente»", () => button(page, a.next).click());
    await expect(title(page, 3)).toBeFocused();
    await read("Paso 3", main(page));
    await act("«Publicar»", () => button(page, t.publish).click());
    const confirmation = dialog(page, t.publishDialog.title);
    await expect(confirmation).toBeVisible();
    await read("Confirmación", confirmation);
    await act("«Publicar versión»", () => confirmation.getByRole("button", { name: t.publishDialog.submit, exact: true }).click());
    const notice = toast(page, publishedNotice);
    await expect(notice).toBeVisible({ timeout: 30_000 });
    const realSeconds = Math.round((performance.now() - started) / 100) / 10;
    await read("Aviso de publicado", notice);

    expect(new URL(page.url()).pathname).toBe(TEMA);
    expect(await versions()).toEqual([{ status: "published", preset_id: "soft" }]);
    expect(await savedColors()).toEqual(["#a0830d", "#1f2937"]);
    const total = Object.values(words).reduce((sum, n) => sum + n, 0);
    const estimatedSeconds = Math.round((total / 130) * 60 + done.length * 5);
    const measured = { realSeconds, estimatedSeconds, words, totalWords: total, actions: done };
    mkdirSync(path.join(artifactsDir(), "theme-assistant"), { recursive: true });
    writeFileSync(path.join(artifactsDir(), "theme-assistant", "tiempos.json"), `${JSON.stringify(measured, null, 2)}\n`);
    test.info().annotations.push({ type: "tiempos", description: JSON.stringify(measured) });
    for (const [screen, n] of Object.entries(words)) expect(n, `${screen}: words counted`).toBeGreaterThan(3);
    expect(realSeconds, "real seconds").toBeLessThanOrEqual(60);
    expect(estimatedSeconds, `estimated seconds for a person: ${JSON.stringify(measured)}`).toBeLessThanOrEqual(300);
  });

  for (const width of WIDTHS)
    test(`el recorrido completo a ${width} px, en claro y oscuro${width === 1280 ? ", solo con el teclado" : ""}`, async ({ page }) => {
      test.setTimeout(180_000);
      const keyboard = width === 1280;
      const press = (control: Locator, key: "Enter" | "Space" = "Enter") => (keyboard ? control.press(key) : control.click());
      const problems = watchPage(page);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      const check = async (where: string) => {
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `asistente de «Tema», ${where} ${width} px`);
          await expectNoSideScroll(page, `${where} ${theme}`);
        }
      };

      await openProtected(page, TEMA);
      await check("la invitación en «Tema»");
      await press(main(page).getByRole("link", { name: a.open, exact: true }));
      await expect(title(page, 1)).toBeVisible();
      expect(new URL(page.url()).pathname).toBe(ASSISTANT);
      await check("paso 1");
      await pickWhole(page, "logo_light", await logo());
      await press(button(page, a.logo.addDark));
      await expect(slot(page, "logo_dark")).toBeFocused();
      await expect(palette(page, "keep")).toBeChecked();
      if (keyboard) {
        await palette(page, "keep").focus();
        for (const id of ["logo", "bar"] as const) {
          await page.keyboard.press("ArrowDown");
          await expect(palette(page, id)).toBeChecked();
        }
        // One stop for them all, and then the step's button.
        await page.keyboard.press("Tab");
        await expect(button(page, a.next)).toBeFocused();
      } else await palette(page, "bar").check();
      await check("paso 1 con el logo y una paleta");
      await press(button(page, a.next));
      await expect(title(page, 2)).toBeFocused();
      if (keyboard) {
        // The styles are one stop, on the one chosen; then the step's two buttons, and nothing in the pictures.
        for (const stop of [style(page, "clean"), button(page, a.previous), button(page, a.next)]) {
          await page.keyboard.press("Tab");
          await expect(stop).toBeFocused();
        }
        await style(page, "clean").focus();
        await page.keyboard.press("ArrowDown");
      } else await style(page, "glass").check();
      await expect(style(page, "glass")).toBeChecked();
      // Each card says the company's name and its own style; the figures are the same on all.
      await expect(main(page).locator("label [inert]").filter({ hasText: COMPANY })).toHaveCount(PRESET_IDS.length);
      const glassCard = card(page, "glass").locator("[data-glass-preview]");
      await expect(glassCard).toHaveAttribute("data-glass-preview-variant", "panel");
      const cards = main(page).getByRole("radio", { name: t.glassVariants.cards.name, exact: true });
      if (keyboard) await cards.press("Space");
      else await cards.check();
      await expect(glassCard).toHaveAttribute("data-glass-preview-variant", "cards");
      await check("paso 2 con Glass");
      await press(button(page, a.next));
      await expect(title(page, 3)).toBeFocused();
      expect(await versions()).toEqual([{ status: "draft", preset_id: "glass" }]);
      expect(await savedColors()).toEqual(["#1f2a44", "#d2d4da"]);
      await check("paso 3, computadora");
      const login = main(page).locator("figure").first();
      await expect(login).toContainText("Scalia HR");
      await press(main(page).getByRole("checkbox", { name: t.loginBrandLabel }), "Space");
      await expect(login).not.toContainText("Scalia HR");
      for (const name of [a.review.devices.phone, a.review.modes.dark]) {
        const option = main(page).getByRole("radio", { name, exact: true });
        await press(option, "Space");
        await expect(option).toBeChecked();
      }
      await check("paso 3, celular en oscuro");
      await press(button(page, a.previous));
      await expect(title(page, 2)).toBeFocused();
      await press(button(page, a.next));
      await press(button(page, t.publish));
      const confirmation = dialog(page, t.publishDialog.title);
      await expect(confirmation.getByText(t.publishDialog.firstBody, { exact: true })).toBeVisible();
      await check("la confirmación");
      await press(confirmation.getByRole("button", { name: t.publishDialog.submit, exact: true }));
      await expect(toast(page, publishedNotice)).toBeVisible({ timeout: 30_000 });
      expect(new URL(page.url()).pathname).toBe(TEMA);
      expect(await versions()).toEqual([{ status: "published", preset_id: "glass" }]);
      // Published: the invitation goes away and the way to the assistant stays.
      await expect(main(page).getByRole("link", { name: a.open, exact: true })).toBeVisible();
      await expect(main(page)).not.toContainText(a.invite.heading);
      expect(own(problems())).toEqual([]);
    });

  test("los colores del paso 1: «Dejar los colores como están» vuelve a los de antes, y con otro logo los elegidos se quedan", async ({ page }) => {
    const problems = watchPage(page);
    await openProtected(page, ASSISTANT);
    expect(await offered(page)).toEqual(["keep", "blue", "teal", "wine"].map((id) => a.colors.names[id as "keep"]));
    await expect(notes(page)).toHaveText(a.colors.notFromLogo);
    await pickWhole(page, "logo_light", await logoFile(LOGOS["navy alone"]));
    await expect(palette(page, "neutral")).toBeVisible();
    expect(await offered(page)).toEqual(["keep", "logo", "bar", "neutral"].map((id) => a.colors.names[id as "keep"]));
    await palette(page, "neutral").check();
    await button(page, a.next).click();
    await expect(title(page, 2)).toBeFocused();
    expect(await savedColors()).toEqual(["#0b1f4b", "#e2e8f0"]);
    await button(page, a.previous).click();
    await expect(palette(page, "neutral")).toBeChecked();
    await palette(page, "keep").check();
    await button(page, a.next).click();
    await expect(title(page, 2)).toBeFocused();
    expect(await savedColors()).toEqual([null, null]);

    await button(page, a.previous).click();
    await palette(page, "neutral").check();
    await pickWhole(page, "logo_light", await logoFile(LOGOS["green with gray letters"]));
    await expect(palette(page, "mine")).toBeChecked();
    expect(await offered(page)).toEqual(["keep", "logo", "bar", "neutral", "mine"].map((id) => a.colors.names[id as "keep"]));
    await button(page, a.next).click();
    await expect(title(page, 2)).toBeFocused();
    expect(await savedColors()).toEqual(["#0b1f4b", "#e2e8f0"]);
    expect(own(problems())).toEqual([]);
  });

  test("lo que el logo dice de los colores, con cada logo, en claro y oscuro, y no impide seguir", async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 360, height: HEIGHTS[360] });
    await openProtected(page, ASSISTANT);
    const { colors } = a;
    for (const { logo: file, pick, says } of [
      { logo: shapes(["#facc15"]), pick: "keep", says: [colors.moved(1), colors.loss.main("none")] },
      { logo: LOGOS["an orange symbol with black letters"], pick: "logo", says: [colors.moved(1), colors.loss.part("add")] },
      { logo: LOGOS["the same on a white ground"], pick: "neutral", says: [colors.moved(1), colors.loss.box("none")] },
      // White letters: on the light bar there was, on the light gray of a palette, and not on a dark one.
      { logo: withLetters("#15803d"), pick: "keep", says: [colors.loss.part("none")] },
      { logo: withLetters("#15803d"), pick: "neutral", says: [colors.loss.part("none")] },
      { logo: withLetters("#15803d"), pick: "bar", says: [] },
      { logo: LOGOS.black, pick: "logo", says: [] },
      { logo: LOGOS.white, pick: "keep", says: [colors.notFromLogo, colors.loss.main("none")] },
    ] as const) {
      await pickWhole(page, "logo_light", await logoFile(file));
      await palette(page, pick).check();
      // The rest is what only a screen reader hears.
      await expect.poll(async () => (await notes(page).locator("p:not(.sr-only)").allInnerTexts()).join("|")).toBe(says.join("|"));
      for (const theme of says.length > 0 ? THEMES : []) {
        await setTheme(page, theme);
        await expectNoWcagViolations(page, `asistente de «Tema», ${says.join(" ")}`);
        await expectNoSideScroll(page, `${says.join(" ")} ${theme}`);
      }
    }
    // The white logo where the light backgrounds' goes, and a dark one in the other: each in the other's place.
    await button(page, a.logo.addDark).click();
    await pickWhole(page, "logo_dark", await logoFile(LOGOS["navy alone"]));
    await expect(notes(page)).toHaveText(colors.swapped);
    expect(await offered(page)).toEqual([colors.names.keep]);
    await expectNoWcagViolations(page, "asistente de «Tema», los logos al revés");
    await button(page, a.next).click();
    await expect(title(page, 2)).toBeFocused();
  });

  test("los controles con palabras cortas conservan su nombre completo, y al cerrar el recorte se oye que la imagen se sube", async ({ page }) => {
    await installVirtualReader(page);
    await openProtected(page, ASSISTANT);
    const { label } = t.images.spaces.logo_light;
    const space = slot(page, "logo_light");
    const picker = space.getByRole("button", { name: `Subir: ${label}`, exact: true });
    await expect(space.locator("label")).toHaveText("Subir");
    const reader = new VirtualReader(page, "asistente-tema-logo");
    await reader.start("el asistente");
    // The upload waits, so what is said of it is not over at once.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/api\/theme\/images\//, async (route) => {
      if (route.request().method() === "PUT") await held;
      await route.continue();
    });
    await picker.setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: await logo() });
    const crop = dialog(page, `Recortar: ${label}`);
    for (const [name, shown, value] of [
      ["Ancho del recuadro", "Ancho", "640 px"],
      ["Alto del recuadro", "Alto", "160 px"],
      ["Posición de izquierda a derecha", "Posición de izquierda a derecha", "a 0 px del borde izquierdo"],
      ["Posición de arriba a abajo", "Posición de arriba a abajo", "a 0 px del borde de arriba"],
    ] as const) {
      const slider = crop.getByRole("slider", { name, exact: true });
      await expect(slider).toHaveAttribute("aria-valuetext", value);
      await expect(crop.locator(`label[for="${await slider.getAttribute("id")}"]`)).toHaveText(shown);
    }
    await expectNoWcagViolations(page, "asistente de «Tema», el recorte del logo");
    await reader.take("se abre el recorte");
    await crop.getByRole("button", { name: t.images.crop.whole, exact: true }).press("Enter");
    await expect(space.locator("[aria-live]")).toHaveText(t.images.uploading);
    // A page under a modal is inert, and what changes in it is not said.
    await expect(page.locator("dialog:modal")).toHaveCount(0);
    expect((await reader.take("se cierra el recorte")).join("\n")).toContain(`polite: ${t.images.uploading}`);
    release();
    await expect(space.locator("[aria-live]")).toHaveText(/^Guardamos /, { timeout: 30_000 });
    const remove = space.getByRole("button", { name: `Quitar: ${label}`, exact: true });
    await expect(remove).toHaveText("Quitar");
    await expectNoWcagViolations(page, "asistente de «Tema», el logo puesto");
  });

  // Before admin-center/theme/loading.tsx the page asked for sometimes never came, more on a slow processor: held in 5 of
  // 21 tries to the assistant and in 7 of 10 back. Four of each, from a page loaded in full: every one arrives.
  test("de «Tema» al asistente y de vuelta con sus enlaces, cada vez, en una computadora lenta", async ({ page }) => {
    test.setTimeout(90_000);
    const problems = watchPage(page);
    const cdp = await page.context().newCDPSession(page);
    for (let attempt = 1; attempt <= 4; attempt++)
      for (const [from, link, to, heading] of [
        [TEMA, a.open, ASSISTANT, title(page, 1)],
        [ASSISTANT, a.back, TEMA, main(page).getByRole("heading", { level: 1, name: "Tema", exact: true })],
      ] as const) {
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
        await openProtected(page, from);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        await main(page).getByRole("link", { name: link }).click();
        await page.waitForURL((u) => u.pathname === to, { timeout: 5_000 });
        await expect(heading, `${to}, vuelta ${attempt}`).toBeVisible();
      }
    expect(own(problems())).toEqual([]);
  });

  test("el lector de pantalla oye el paso al que se llega y la descripción de cada estilo, y nada de las muestras", async ({ page }) => {
    await installVirtualReader(page);
    await openProtected(page, ASSISTANT);
    const reader = new VirtualReader(page, "asistente-tema");
    await reader.start("el asistente");
    await button(page, a.next).press("Enter");
    await expect(title(page, 2)).toBeFocused();
    expect((await reader.take("«Siguiente»")).join("\n")).toContain(step(2));
    const heard: string[] = [];
    await page.keyboard.press("Tab");
    heard.push(...(await reader.take("Tab")));
    await page.keyboard.press("ArrowDown");
    heard.push(...(await reader.take("Flecha abajo")));
    const said = heard.join("\n");
    for (const id of ["clean", "glass"] as const) {
      expect(said).toContain(PRESETS[id].label);
      expect(said).toContain(a.style.looks[id]);
    }
    // The rest of the step, item by item: the pictures of the six styles are not there to be read.
    const from = reader.mark();
    await reader.nextUntil(new RegExp(a.next));
    const walked = [said, ...reader.saidSince(from)].join("\n");
    for (const words of [a.sample.people, a.sample.pending, COMPANY]) expect(walked).not.toContain(words);
    // And the last step says in words which style its own pictures show.
    await button(page, a.next).press("Enter");
    await expect(title(page, 3)).toBeFocused();
    const last = reader.mark();
    await reader.nextUntil(new RegExp(t.publish));
    const review = reader.saidSince(last).join("\n");
    expect(review).toContain(a.review.shown(PRESETS.glass.label + ", " + t.glassVariants.panel.name));
    for (const words of [a.sample.newRequest, a.sample.form, COMPANY]) expect(review).not.toContain(words);
  });

  test("un borrador a medias se retoma en el paso 1 con lo guardado, y «Empezar de nuevo» lo descarta con su confirmación", async ({ page }) => {
    await openProtected(page, ASSISTANT);
    await expect(button(page, a.startOver)).toHaveCount(0);
    await pickWhole(page, "logo_light", await logo());
    await button(page, a.next).click();
    await style(page, "editorial").check();
    await button(page, a.next).click();
    await expect(title(page, 3)).toBeFocused();

    await openProtected(page, ASSISTANT);
    await expect(title(page, 1)).toBeVisible();
    await expect(main(page)).toContainText(a.draftFound(1));
    await expect(slot(page, "logo_light").locator("img")).toBeVisible();
    // Nothing to save, so the next step is there at once: a double click neither goes past it nor chooses in it. Its
    // second press lands in the new step, so the focus leaves the title, as with any click.
    await button(page, a.next).dblclick();
    await expect(title(page, 2)).toBeVisible();
    await expect(style(page, "editorial")).toBeChecked();
    await button(page, a.previous).click();

    await button(page, a.startOver).click();
    const confirmation = dialog(page, t.discardDialog.title);
    await confirmation.getByRole("button", { name: t.cancel, exact: true }).click();
    await expect(button(page, a.startOver)).toBeFocused();
    expect((await versions()).map(({ status }) => status)).toEqual(["draft"]);
    await button(page, a.startOver).click();
    await confirmation.getByRole("button", { name: t.discardDialog.submit, exact: true }).click();
    await expect(toast(page, t.discarded(1))).toBeVisible({ timeout: 30_000 });
    expect(new URL(page.url()).pathname).toBe(ASSISTANT);
    await expect(button(page, a.startOver)).toHaveCount(0);
    await expect(slot(page, "logo_light").locator("img")).toHaveCount(0);
    expect((await versions()).map(({ status }) => status)).toEqual(["discarded"]);
  });

  test("el paso 3 sin nada que publicar no ofrece «Publicar»; y con un fondo quitado, la confirmación lo dice", async ({ page }) => {
    test.setTimeout(120_000);
    const problems = watchPage(page);
    // A theme with a background for Glass, uploaded in «Tema» and published here.
    await openProtected(page, TEMA);
    await pickWhole(page, "glass_background", await glassPhoto(1200, 800));
    await openProtected(page, ASSISTANT);
    await button(page, a.next).click();
    await style(page, "glass").check();
    // The company's image is behind the card of Glass.
    const behind = card(page, "glass").locator("[data-glass-preview-image]").first();
    await expect.poll(() => behind.evaluate((el) => getComputedStyle(el).backgroundImage)).toMatch(/^url\("blob:/);
    await button(page, a.next).click();
    await publish(page);

    await openProtected(page, ASSISTANT);
    await button(page, a.next).click();
    await button(page, a.next).click();
    await expect(title(page, 3)).toBeFocused();
    await expect(main(page)).toContainText(a.review.noChanges);
    await expect(button(page, t.publish)).toHaveCount(0);
    await main(page).getByRole("region", { name: step(3) }).getByRole("link", { name: a.back, exact: true }).click();
    await expect(main(page).getByRole("heading", { level: 1, name: "Tema" })).toBeVisible();
    expect(await versions()).toEqual([{ status: "published", preset_id: "glass" }]);

    await openProtected(page, TEMA);
    await slot(page, "glass_background").getByRole("button", { name: /^Quitar/ }).click();
    await expect(slot(page, "glass_background").locator("img")).toHaveCount(0, { timeout: 30_000 });
    await openProtected(page, ASSISTANT);
    await button(page, a.next).click();
    await button(page, a.next).click();
    await button(page, t.publish).click();
    const confirmation = dialog(page, t.publishDialog.title);
    await expect(confirmation).toContainText(t.publishDialog.body);
    await expect(confirmation).toContainText(a.review.alsoRemoved(a.review.items.glass_background));
    await confirmation.getByRole("button", { name: t.cancel, exact: true }).click();
    await expect(button(page, t.publish)).toBeFocused();
    expect(own(problems())).toEqual([]);
  });

  test("si otra persona cambia el borrador mientras tanto, se dice y se carga lo que hay ahora", async ({ page, browser }) => {
    await openProtected(page, ASSISTANT);
    await button(page, a.next).click();
    await style(page, "soft").check();
    await button(page, a.next).click();
    await expect(title(page, 3)).toBeFocused();
    await button(page, a.previous).click();
    await style(page, "bento").check();

    const other = await browser.newContext({ storageState: storageStatePath(ADMIN) });
    try {
      const theirs = await other.newPage();
      await openProtected(theirs, ASSISTANT);
      await button(theirs, a.next).click();
      await style(theirs, "editorial").check();
      await button(theirs, a.next).click();
      await expect(title(theirs, 3)).toBeFocused();
    } finally {
      await other.close();
    }

    await button(page, a.next).click();
    const alert = main(page).getByRole("alert");
    await expect(alert).toContainText("El borrador cambió desde que abriste la página.");
    const reload = alert.getByRole("button", { name: t.errors.reloadCurrent, exact: true });
    await expect(reload).toBeFocused();
    await expect(title(page, 2)).toBeVisible();
    await expect(button(page, a.next)).toBeDisabled();
    expect(await versions(), "theirs stays").toEqual([{ status: "draft", preset_id: "editorial" }]);
    await reload.click();
    await expect(title(page, 1)).toBeVisible();
    await button(page, a.next).click();
    await expect(style(page, "editorial")).toBeChecked();
  });
});
