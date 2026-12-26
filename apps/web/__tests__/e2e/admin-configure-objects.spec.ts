// D66 (Phase 11, PR 5e): «Configurar objetos», end to end, with the keyboard.
// The administrator finds the tool in ⌘K, opens Ubicación, creates a draft
// that relabels «Ciudad» as «Municipio» and makes it required, saves and
// publishes it (Publish is off while the draft has unsaved changes); in
// «Gestionar datos» the new location's form says «Municipio», marks it
// required and the server refuses it empty, under that field. A second
// version puts the platform's rules back (the first is retired), and a third
// draft is discarded. A virtual screen reader walks the editor (create and
// discard a draft), axe runs on every state, the screenshots go to
// captures/configurar-objetos at 360, 768 and 1280 px, light and dark, and the
// employee does not reach the pages. The configured object is Ubicación,
// which no other e2e writes, and it ends as the platform has it.
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { expectAccessibleLoading, expectLinksArrive } from "./support/nested-links";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";
import { installVirtualReader, VirtualReader } from "./support/virtual-reader";

const LIST = "/admin-center/configure-objects";
const EDITOR = "/admin-center/configure-objects/location";
const LOCATIONS = "/admin-center/manage-data/location";
const RUN = Date.now().toString(36).toUpperCase();

// This suite's own administrator (E2E_SUITE_ADMINS in scripts/e2e-accounts.mjs), so its reads of «Configurar objetos»
// and «Gestionar datos» never spend another suite's «api» bucket.
async function signedIn(browser: Browser, account: "adminConfigurar" | "empleada" = "adminConfigurar") {
  const context = await browser.newContext({ storageState: storageStatePath(account) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** Presses a key on a control reached by the keyboard's focus. */
async function press(scope: Page | ReturnType<Page["getByRole"]>, role: "button" | "checkbox", name: string, key = "Enter") {
  const control = scope.getByRole(role, { name, exact: true });
  await control.focus();
  await control.press(key);
}

const main = (page: Page) => page.getByRole("main");
/** An object's link in the list, named by its content: the object, then its published version and its draft (WCAG 2.5.3). */
const objectLink = (page: Page, name: string) => main(page).getByRole("link", { name: new RegExp(`^${name}\\s*Versión publicada: `) });
/** The editor's status: what a write says, announced by its live region. */
const status = (page: Page) => main(page).getByRole("status");
const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "configurar-objetos", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

/** Opens the editor; a draft a failed run left behind is discarded first, so each test starts from the published version. */
async function openEditor(page: Page) {
  await openProtected(page, EDITOR);
  await expect(page.getByRole("heading", { level: 1, name: "Configurar Ubicación" })).toBeVisible();
  if (await main(page).getByRole("button", { name: "Descartar borrador", exact: true }).isVisible()) {
    await discard(page);
  }
}

async function createDraft(page: Page) {
  await press(main(page), "button", "Crear borrador");
  await expect(status(page)).toHaveText(/^Creamos el borrador \d+\.$/, { timeout: 15_000 });
  await expect(main(page).getByRole("table", { name: "Campos de Ubicación" })).toBeVisible();
}

async function save(page: Page) {
  await press(main(page), "button", "Guardar borrador");
  await expect(status(page)).toHaveText("Guardamos el borrador.", { timeout: 15_000 });
}

async function publish(page: Page) {
  await press(main(page), "button", "Publicar");
  const dialog = page.getByRole("dialog", { name: "Publicar la configuración de Ubicación" });
  await expect(dialog).toBeVisible();
  await press(dialog, "button", "Publicar versión");
  await expect(status(page)).toHaveText(/^Publicamos la versión \d+\. Ya aplica\.$/, { timeout: 15_000 });
  await expect(dialog).toBeHidden();
  await expect(main(page)).toContainText("No hay borrador. Crea uno para cambiar la configuración.");
}

async function discard(page: Page) {
  await press(main(page), "button", "Descartar borrador");
  const dialog = page.getByRole("dialog", { name: "Descartar el borrador de Ubicación" });
  await expect(dialog).toBeVisible();
  await press(dialog, "button", "Descartar borrador");
  await expect(status(page)).toHaveText("Descartamos el borrador.", { timeout: 15_000 });
  await expect(dialog).toBeHidden();
}

test.describe.serial("Configurar objetos (D66, PR 5e)", () => {
  test("el admin la abre desde ⌘K, publica «Municipio» requerido en Ubicación, Gestionar datos lo exige y vuelve a la base, con el teclado", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });

      // ⌘K finds the tool by a synonym.
      await openProtected(page, "/dashboard");
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", { name: "Buscar secciones, herramientas, pendientes y personas" });
      await expect(palette).toBeVisible();
      await page.keyboard.type("campos requeridos");
      await expect(palette.getByRole("group", { name: "Herramientas de Administración" }).getByRole("option", { name: /Configurar objetos/ })).toBeVisible();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === LIST, { timeout: 15_000 });

      // The foundation objects and the three Employee Central elements, each with its published version and its draft.
      await expect(page.getByRole("heading", { level: 1, name: "Configurar objetos" })).toBeVisible();
      await expect(main(page).getByRole("list", { name: "Objetos de fundación" }).getByRole("link")).toHaveCount(8);
      const ec = main(page).getByRole("list", { name: "Configurar Employee Central" }).getByRole("link");
      await expect(ec).toHaveCount(3);
      for (const name of ["Información del puesto", "Compensación", "Información personal"]) {
        await expect(ec.filter({ hasText: name })).toContainText("Versión publicada");
      }
      await expectNoWcagViolations(page, "configurar objetos: lista");
      await objectLink(page, "Ubicación").focus();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === EDITOR, { timeout: 15_000 });
      await openEditor(page);
      await expectNoWcagViolations(page, "configurar objetos: versión publicada");

      // A draft: «Ciudad» becomes «Municipio» and required, which makes it visible (its box is then off).
      await createDraft(page);
      await expect(page.locator("#config-status")).toBeFocused();
      await expectNoWcagViolations(page, "configurar objetos: borrador");
      const label = main(page).getByRole("textbox", { name: "Etiqueta en español de Ciudad" });
      await label.focus();
      await label.fill("Municipio");
      await press(main(page), "checkbox", "Ciudad es requerido", "Space");
      await expect(main(page).getByRole("checkbox", { name: "Ciudad es requerido" })).toBeChecked();
      await expect(main(page).getByRole("checkbox", { name: "Ciudad es visible" })).toBeChecked();
      await expect(main(page).getByRole("checkbox", { name: "Ciudad es visible" })).toBeDisabled();
      // A field the platform requires stays required: its box is off.
      await expect(main(page).getByRole("checkbox", { name: "País es requerido" })).toBeDisabled();
      // Publishing waits for the save, and says why: the button is still reached, and pressing it opens nothing.
      const publishButton = main(page).getByRole("button", { name: "Publicar", exact: true });
      await expect(publishButton).toHaveAttribute("aria-disabled", "true");
      await expect(publishButton).toHaveAccessibleDescription("Guarda el borrador antes de publicarlo.");
      await publishButton.focus();
      await expect(publishButton).toBeFocused();
      await publishButton.press("Enter");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expectNoWcagViolations(page, "configurar objetos: borrador con cambios");

      // A refused value: the alert names the control, which takes the focus and is described by it; editing it clears the refusal.
      const order = main(page).getByRole("spinbutton", { name: "Orden de Ciudad", exact: true });
      const cityOrder = await order.inputValue();
      await order.fill("0");
      await press(main(page), "button", "Guardar borrador");
      const refusal = "Orden de Ciudad: El orden es un número entero de 1 a 10000.";
      await expect(main(page).getByRole("alert")).toHaveText(refusal, { timeout: 15_000 });
      await expect(order).toBeFocused();
      await expect(order).toHaveAttribute("aria-invalid", "true");
      await expect(order).toHaveAccessibleDescription(refusal);
      await order.fill(cityOrder);
      await expect(order).not.toHaveAttribute("aria-invalid");
      await expect(main(page).getByRole("alert")).toHaveText("");

      // A save keeps the focus on «Guardar borrador».
      await save(page);
      await expect(main(page).getByRole("button", { name: "Guardar borrador", exact: true })).toBeFocused();
      await expect(publishButton).not.toHaveAttribute("aria-disabled");

      await press(main(page), "button", "Publicar");
      const publishDialog = page.getByRole("dialog", { name: "Publicar la configuración de Ubicación" });
      await expect(publishDialog).toBeVisible();
      await expectNoWcagViolations(page, "configurar objetos: publicar");
      // Esc closes it and nothing is published.
      await page.keyboard.press("Escape");
      await expect(publishDialog).toBeHidden();
      await expect(main(page)).toContainText(/Borrador \d+: aún no aplica\./);
      await publish(page);
      await expect(main(page)).toContainText(/Aplica la versión \d+\./);
      // The published version, read-only: Ciudad says «Municipio» and «Sí» (each card's labels are hidden from 768 px).
      const city = main(page).getByRole("row").filter({ hasText: "Ciudad" });
      await expect(city.getByRole("cell").nth(1)).toHaveText("Municipio", { useInnerText: true });
      await expect(city.getByRole("cell").nth(3)).toHaveText("Sí", { useInnerText: true });

      // «Gestionar datos»: the new location's form says «Municipio», required, and the server refuses it empty.
      await openProtected(page, LOCATIONS);
      await expect(page.getByRole("heading", { level: 1, name: "Ubicaciones" })).toBeVisible();
      await press(main(page), "button", "Crear ubicación");
      const form = page.getByRole("dialog", { name: "Nuevo registro: Ubicación" });
      await expect(form).toBeVisible();
      // By accessible name: the required mark beside a label is hidden from assistive technology.
      const municipio = form.getByRole("textbox", { name: "Municipio", exact: true });
      await expect(municipio).toBeVisible();
      await expect(municipio).toHaveAttribute("required", "");
      await expect(form.getByRole("textbox", { name: "Ciudad", exact: true })).toHaveCount(0);
      await form.getByRole("textbox", { name: "Código", exact: true }).fill(`E2E-L-${RUN}`);
      await form.getByRole("textbox", { name: "Nombre en español (México)", exact: true }).fill(`Ubicación e2e ${RUN}`);
      await form.getByRole("combobox", { name: "País", exact: true }).selectOption({ label: "México" });
      await form.getByRole("textbox", { name: "Zona horaria", exact: true }).fill("America/Mexico_City");
      await press(form, "button", "Crear registro");
      await expect(municipio).toHaveAttribute("aria-invalid", "true", { timeout: 15_000 });
      // The server's refusal, on its field, with the request id safeError() gives it.
      await expect(municipio).toHaveAccessibleDescription(/^Municipio: este campo es obligatorio\. Código: [0-9a-f-]{36}$/);
      await expectNoWcagViolations(page, "configurar objetos: Gestionar datos lo exige");
      await press(form, "button", "Cancelar");
      await expect(form).toBeHidden();
      await expect(main(page).getByRole("link", { name: `Abrir Ubicación e2e ${RUN}` })).toHaveCount(0);

      // A second version puts the platform's rules back; the first is retired.
      await openEditor(page);
      await createDraft(page);
      const relabel = main(page).getByRole("textbox", { name: "Etiqueta en español de Ciudad" });
      await expect(relabel).toHaveValue("Municipio");
      await relabel.focus();
      await relabel.fill("");
      await press(main(page), "checkbox", "Ciudad es requerido", "Space");
      await expect(main(page).getByRole("checkbox", { name: "Ciudad es requerido" })).not.toBeChecked();
      await expect(main(page).getByRole("checkbox", { name: "Ciudad es visible" })).toBeEnabled();
      await save(page);
      await publish(page);
      await expect(city.getByRole("cell").nth(1)).toHaveText("—", { useInnerText: true });
      await expect(city.getByRole("cell").nth(3)).toHaveText("No", { useInnerText: true });

      // A draft discarded: the published version still applies.
      await createDraft(page);
      await press(main(page), "button", "Descartar borrador");
      const discardDialog = page.getByRole("dialog", { name: "Descartar el borrador de Ubicación" });
      await expect(discardDialog).toBeVisible();
      await expectNoWcagViolations(page, "configurar objetos: descartar");
      await press(discardDialog, "button", "Descartar borrador");
      await expect(status(page)).toHaveText("Descartamos el borrador.", { timeout: 15_000 });
      await expect(main(page)).toContainText("No hay borrador. Crea uno para cambiar la configuración.");
      await expect(main(page).getByRole("button", { name: "Crear borrador" })).toBeVisible();
      await expectNoWcagViolations(page, "configurar objetos: borrador descartado");

      // The list says so too: a published version, no draft.
      await openProtected(page, LIST);
      await expect(objectLink(page, "Ubicación")).toContainText(/Versión \d+/);
      await expect(objectLink(page, "Ubicación")).toContainText("Sin borrador");
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("lector virtual: el editor de Ubicación, crear y descartar un borrador", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    await installVirtualReader(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await openEditor(page);
    const reader = new VirtualReader(page, "configurar-objetos");
    let passed = false;
    try {
      await reader.start(EDITOR);
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Configurar Ubicación, level 1"]);
      expect(await reader.nextUntil(/^Aplica la versión/)).toMatch(/^Aplica la versión \d+\.$/);
      expect(await reader.nextUntil(/^No hay borrador/)).toBe("No hay borrador. Crea uno para cambiar la configuración.");
      expect(await reader.nextUntil(/^table, Campos de Ubicación/)).toMatch(/^table, Campos de Ubicación/);
      const fields = reader.mark();
      expect(await reader.nextUntil(/^button, Crear borrador$/)).toBe("button, Crear borrador");
      // The read-only table: every field by its platform label, and the one the platform requires says so.
      expect(reader.saidSince(fields).join(" | ")).toMatch(/Ciudad.*País.*La plataforma lo requiere\./);

      // Creating a draft: the status takes the focus and its live region says it once.
      await main(page).getByRole("button", { name: "Crear borrador" }).focus();
      await reader.take("foco en Crear borrador");
      const created = reader.mark();
      await reader.press("Enter");
      await expect(status(page)).toHaveText(/^Creamos el borrador \d+\.$/, { timeout: 15_000 });
      await expect(page.locator("#config-status")).toBeFocused();
      await reader.take("el borrador ya se ve");
      expect(reader.saidSince(created).filter((p) => /^(polite|assertive):/.test(p))).toEqual([expect.stringMatching(/^polite: Creamos el borrador \d+\.$/)]);

      // The draft's controls, each named by its field.
      expect(await reader.nextUntil(/^textbox, Etiqueta en español de Ciudad/)).toMatch(/^textbox, Etiqueta en español de Ciudad/);
      expect(await reader.nextUntil(/^checkbox, Ciudad es requerido/)).toBe("checkbox, Ciudad es requerido, not checked");
      expect(await reader.nextUntil(/^checkbox, Ciudad es visible/)).toMatch(/^checkbox, Ciudad es visible, checked/);
      expect(await reader.nextUntil(/^spinbutton, Orden de Ciudad/)).toMatch(/^spinbutton, Orden de Ciudad/);
      expect(await reader.nextUntil(/^button, Guardar borrador$/)).toBe("button, Guardar borrador");
      expect(await reader.nextUntil(/^button, Publicar$/)).toBe("button, Publicar");
      expect(await reader.nextUntil(/^button, Descartar borrador$/)).toBe("button, Descartar borrador");

      // Discarding it: the Dialog says its title, the danger button is reached inside it, then the status says it once.
      const discardButton = main(page).getByRole("button", { name: "Descartar borrador", exact: true });
      await discardButton.focus();
      const opened = await reader.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Descartar el borrador de Ubicación" });
      await expect(dialog).toBeVisible();
      expect([...opened, ...(await reader.take("diálogo"))].join(" | ")).toMatch(/dialog, Descartar el borrador de Ubicación/);
      expect(await reader.nextUntil(/^El borrador deja de existir/)).toBe(
        "El borrador deja de existir y sus cambios se pierden. La versión publicada sigue aplicando.",
      );
      expect(await reader.nextUntil(/^button, Descartar borrador$/)).toBe("button, Descartar borrador");
      await dialog.getByRole("button", { name: "Descartar borrador", exact: true }).focus();
      await reader.take("foco en Descartar borrador del diálogo");
      const discarded = reader.mark();
      await reader.press("Enter");
      await expect(status(page)).toHaveText("Descartamos el borrador.", { timeout: 15_000 });
      await expect(page.locator("#config-status")).toBeFocused();
      await reader.take("el borrador ya no está");
      expect(reader.saidSince(discarded).filter((p) => /^(polite|assertive):/.test(p))).toEqual(["polite: Descartamos el borrador."]);

      reader.expectClean();
      const said = reader.phrases();
      expect(said.filter((p) => p.includes(" :")), "a space before a colon").toEqual([]);
      expect(said.filter((p) => p.includes("­")), "a soft hyphen in what is said").toEqual([]);
      expect(admin.problems()).toEqual([]);
      passed = true;
    } finally {
      try {
        reader.save(passed);
      } finally {
        await admin.done();
      }
    }
  });

  test("las pantallas a 360, 768 y 1280 px, claro y oscuro: axe, sin scroll horizontal y capturas", async ({ browser }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await setTheme(page, "light");
        await openProtected(page, LIST);
        await expect(objectLink(page, "Ubicación")).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `lista: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `configurar objetos lista ${width}px (${theme})`);
          await captureFullPage(page, capture("lista", width, theme));
        }

        await setTheme(page, "light");
        await openEditor(page);
        await createDraft(page);
        expect((await layoutProblems(page)).horizontalScroll, `borrador: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `configurar objetos borrador ${width}px (${theme})`);
          await captureFullPage(page, capture("borrador", width, theme));
        }
        await setTheme(page, "light");
        await discard(page);
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la empleada no llega a las pantallas", async ({ browser }) => {
    const employee = await signedIn(browser, "empleada");
    try {
      // The Admin Center's layout stops her first (D63 PR 2c), before each page's own guard (admin.manage_object_config).
      for (const url of [LIST, EDITOR]) {
        await employee.page.goto(url);
        await expect(employee.page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
        // Exact names: the AAL2 step she is sent to is «Configurar autenticación de dos factores».
        await expect(employee.page.getByRole("heading", { level: 1, name: /^Configurar (objetos|Ubicación)$/ })).toHaveCount(0);
        await expect(employee.page.getByRole("table")).toHaveCount(0);
      }
    } finally {
      await employee.done();
    }
  });
});

// D62, D18 (Phase 11): support/nested-links.ts says why.
test.describe("Configurar objetos: de la lista a un objeto y de vuelta", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("adminConfigurar")), viewport: { width: 1280, height: 800 } });

  test("lista y objeto: los enlaces llegan siempre, ida y vuelta, en una computadora lenta", async ({ browser, storageState }) => {
    await expectLinksArrive(browser, storageState, { list: LIST, detail: EDITOR });
  });

  test("lista y objeto: la pantalla de carga, con axe a 360 y 1280 px, en claro y oscuro", async ({ page }) => {
    await expectAccessibleLoading(page, { list: LIST, detail: EDITOR }, "mdf_config_versions");
  });
});
