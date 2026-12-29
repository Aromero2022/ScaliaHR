// Phase 10's closing check (the user's decision of 2026-12-04): the screens of
// the 9c's manual screen reader pass, walked with a virtual screen reader in
// the app's real DOM (support/virtual-reader.ts), as a reader's user would:
// next item, next heading, next landmark, Tab. Each walk saves what was
// announced to the artifacts and, once it passed, compares it with
// scripts/a11y/transcripts/<name>.txt, and asserts what matters: every button
// and link has a name (in what was said and in the page's accessibility
// tree), nothing empty and nothing said twice by one step, the single
// navigation (landmark «Principal», «Saltar al contenido», short labels under
// 768 px and full ones from there, the «Más» menu), the group's count on the Home's «Tomar acción», and the toast of an
// approval or rejection said once, after the list changed and the focus
// moved. The setup (scripts/e2e-accounts.mjs, E2E_LECTOR) starts four
// requests for Sofía Méndez; the walks use three of them. The full pass with
// NVDA, VoiceOver and TalkBack waits for Phase 23.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { join } from "node:path";
import { artifactsDir, storageStatePath } from "./support/env";
import { openProtected, watchPage } from "./support/pages";
import { installVirtualReader, VirtualReader, watchOrder } from "./support/virtual-reader";

// D66 (PR 5c): this walk's own administrator (E2E_SUITE_ADMINS in scripts/e2e-accounts.mjs), so its reads of
// «Gestionar datos» and the Picklist Center never spend another suite's «api» bucket.
const SUITE_ADMIN = "adminLector";
const APPROVED = "Aprobaste la solicitud.";
const REJECTED = "Rechazaste la solicitud.";
/** A capture of what the walk reached, for the pull request's before and after (Phase 11, PR 0). */
const shot = (page: Page, name: string) => page.screenshot({ path: join(artifactsDir(), "captures", "lector", `${name}.png`) });
/** The buttons and links among some phrases, in order. */
const controls = (phrases: string[]) => phrases.filter((p) => /^(link|button), /.test(p));

/** A string as a literal piece of a RegExp. */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every visible button and link of the page has a name: read from the
 * accessibility tree (Playwright's ARIA snapshot), so it covers what the walk
 * did not reach too.
 */
async function expectNamedControls(page: Page) {
  const tree = await page.locator("body").ariaSnapshot();
  expect(tree.split("\n").filter((line) => /^\s*- (button|link)\b(?!\s+")/.test(line)), "buttons and links without a name").toEqual([]);
}

/**
 * Opens a page with the reader installed and walks it. The transcript always
 * goes to the artifacts and, when the walk passed, must be the repository's (support/transcript-check.ts).
 */
async function walk(page: Page, name: string, path: string, width: number, steps: (reader: VirtualReader) => Promise<void>) {
  const problems = watchPage(page);
  await installVirtualReader(page);
  await page.setViewportSize({ width, height: 900 });
  await openProtected(page, path);
  const reader = new VirtualReader(page, name);
  let passed = false;
  try {
    await reader.start(path);
    await steps(reader);
    reader.expectClean();
    // Phase 11, PR 0, on every walk: no space before a colon («Aprobar : …», finding 9), no soft
    // hyphen in what is said (finding 6), and no toast said with its close button (finding 8).
    const said = reader.phrases();
    expect(said.filter((p) => p.includes(" :")), "a space before a colon").toEqual([]);
    expect(said.filter((p) => p.includes("\u00AD")), "a soft hyphen in what is said").toEqual([]);
    expect(said.filter((p) => /^(polite|assertive):.*Cerrar mensaje/.test(p)), "a toast said with its close button").toEqual([]);
    await expectNamedControls(page);
    expect(problems()).toEqual([]);
    passed = true;
  } finally {
    try {
      reader.save(passed);
    } catch (error) {
      // A walk that failed keeps its own error; the report says the transcript is missing.
      if (passed) throw error;
      test.info().annotations.push({ type: "transcripción sin guardar", description: String(error) });
    }
  }
}

/** Next landmark until it comes back to one already heard: every landmark of the page, once each. */
async function landmarks(reader: VirtualReader): Promise<string[]> {
  const heard: string[] = [];
  for (let i = 0; i < 12; i++) {
    const [landmark] = await reader.perform("moveToNextLandmark", "siguiente región");
    if (landmark === undefined) throw new Error(`the reader said no landmark after: ${heard.join(" | ")}`);
    if (heard.includes(landmark)) return heard;
    heard.push(landmark);
  }
  throw new Error(`more than 12 landmarks: ${heard.join(" | ")}`);
}

/**
 * Confirms the open dialog with its button and checks what follows, in the
 * page (`order`, from watchOrder() before the dialog opened) and in what the
 * reader said: the element that had to leave left before the toast arrived,
 * the focus moved (`focused`, whose phrase is the first thing said) and only
 * then the toast, said once.
 */
async function confirm(reader: VirtualReader, page: Page, button: string, toast: string, order: () => Promise<string[]>, focused: { phrase: string; element: Locator }) {
  await reader.nextUntil(new RegExp(`^button, ${literal(button)}$`));
  const mark = reader.mark();
  await reader.act();
  // Both in the page first (the toast and the focus), then what the reader said about them.
  await expect(page.locator("[data-toast]").filter({ hasText: toast })).toBeVisible();
  await expect(focused.element).toBeFocused();
  await reader.take("el aviso ya se ve");
  expect(await order(), "the list or the request changed before the toast").toEqual(["cambió", "aviso"]);
  const said = reader.saidSince(mark);
  expect(said, "the focus, then the toast, and nothing else").toHaveLength(2);
  expect(said[0]).toBe(focused.phrase);
  // Phase 11, PR 0: the toast's text alone; its close button is not said with it («…solicitud.Cerrar mensaje»).
  expect(said[1]).toBe(`polite: ${toast}`);
}

/** The toast was said once in the whole walk. */
function saidOnce(reader: VirtualReader, toast: string) {
  expect(reader.phrases().filter((p) => p.includes(toast)), `«${toast}» said once`).toHaveLength(1);
}

test.describe("lector virtual: navegación única", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

  const FULL = ["link, Inicio, current page", "link, Mis pendientes", "link, Empleados", "link, Mi perfil", "link, Organigrama", "link, Desempeño", "link, Habilidades", "button, Cerrar sesión"];
  const SHORT = ["link, Inicio, current page", "link, Pendientes", "link, Empleados", "link, Perfil"];
  const MORE = "button, Más, not expanded, has popup dialog";

  for (const width of [360, 768, 1280]) {
    test(`navegación a ${width} px: «Saltar al contenido», landmark «Principal» y etiquetas`, async ({ page }) => {
      await walk(page, `navegacion-${width}`, "/dashboard", width, async (reader) => {
        if (width === 360) await shot(page, "navegacion-360-dock");
        expect(await reader.press("Tab")).toEqual(["link, Saltar al contenido"]);
        await expect(page.getByRole("link", { name: "Saltar al contenido" })).toBeFocused();
        expect(await reader.press("Enter")).toEqual(["main"]);
        await expect(page.locator("main#contenido")).toBeFocused();
        // The next Tab goes on from the content: into it when it has a control (the employee's Home has none, so it
        // leaves the page), never back to the header or the navigation.
        await reader.press("Tab");
        const next = await page.evaluate(() => {
          const active = document.activeElement;
          if (!active || active === document.body) return "fin de la página";
          return active.closest("main") ? "contenido" : `fuera del contenido: ${active.tagName}`;
        });
        expect(["contenido", "fin de la página"], "the next Tab goes on from the content").toContain(next);

        const heard = await landmarks(reader);
        expect(heard.filter((l) => l.startsWith("navigation")), "one navigation, «Principal»").toEqual(["navigation, Principal"]);
        expect(heard.filter((l) => l === "main"), "one main").toHaveLength(1);
        // landmarks() stops at the first phrase it heard twice, so the page itself is counted too.
        await expect(page.getByRole("navigation"), "one navigation in the page").toHaveCount(1);
        await expect(page.getByRole("main"), "one main in the page").toHaveCount(1);

        expect(await reader.perform("moveToNextNavigation", "siguiente región: navegación")).toEqual(["navigation, Principal"]);
        const mark = reader.mark();
        if (width === 360) {
          // Under 768 px: the dock's short labels, and «Más» with the rest in a modal dialog; Esc goes back to «Más».
          await reader.nextUntil(/^button, Más/);
          // Phase 11, PR 0 (WCAG 2.5.3): the soft hyphens (U+00AD) that break «Pendientes» and «Empleados» in the dock
          // are only seen; no phrase carries them.
          expect(reader.saidSince(mark).filter((p) => p.includes("\u00AD")), "no soft hyphen in a name").toEqual([]);
          expect(controls(reader.saidSince(mark))).toEqual([...SHORT, MORE]);
          const opened = reader.mark();
          expect(await reader.act()).toEqual(["dialog, Más secciones, modal", "button, Cerrar"]);
          await reader.nextUntil(/^end of dialog/);
          expect(controls(reader.saidSince(opened))).toEqual(["button, Cerrar", "link, Organigrama", "link, Desempeño", "link, Habilidades"]);
          expect(await reader.press("Escape")).toEqual([MORE]);
          await expect(page.getByRole("dialog", { name: "Más secciones" })).toBeHidden();
          await expect(page.getByRole("button", { name: "Más" })).toBeFocused();
          await reader.nextUntil(/^end of navigation/);
        } else {
          // From 768 px the full labels: as visually hidden text on the rail, as text on the sidebar.
          await reader.nextUntil(/^end of navigation/);
          expect(controls(reader.saidSince(mark))).toEqual(width === 1280 ? ["button, Contraer menú, 1 control, expanded", ...FULL] : FULL);
        }
      });
    });
  }
});

test.describe("lector virtual: empleados", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath(SUITE_ADMIN)) });

  test("/employees: tabla, paginación y búsqueda", async ({ page }) => {
    await walk(page, "empleados", "/employees", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Empleados, level 1"]);
      let mark = reader.mark();
      await reader.nextUntil(/^link, Siguiente$/, 1500);
      let said = reader.saidSince(mark);
      expect(said).toContain("table, Empleados");
      for (const header of ["Empleado", "Puesto", "Departamento", "Número de empleado", "Estado", "Acciones"]) expect(said).toContain(`columnheader, ${header}`);
      expect(said.filter((p) => /^link, Ver perfil de \S/.test(p)), "one named profile link per row").toHaveLength(20);
      expect(said.some((p) => /^Mostrando 1–20 de \d+$/.test(p))).toBe(true);

      await reader.follow(async () => {
        await expect(page).toHaveURL(/[?&]page=2/);
        await expect(page.locator("main h1")).toBeVisible();
      });
      await reader.start("/employees?page=2");
      await reader.perform("moveToNextMain", "siguiente región: principal");
      mark = reader.mark();
      await reader.nextUntil(/^link, Anterior$/, 1500);
      expect(reader.saidSince(mark).some((p) => /^Mostrando 21–\d+ de \d+$/.test(p))).toBe(true);

      expect(await reader.perform("moveToPreviousHeading", "título anterior")).toEqual(["heading, Empleados, level 1"]);
      // Phase 11, PR 0: the search box's name is its own visible label, not its placeholder (finding 1).
      expect(await reader.nextUntil(/^searchbox/)).toMatch(/^searchbox, Buscar empleados(,|$)/);
      await reader.focusMode(page.getByRole("main").getByRole("searchbox", { name: "Buscar empleados" }));
      const typed = await reader.type("Torres", async () => {
        await expect(page).toHaveURL(/[?&]q=Torres/);
        await expect(page.getByRole("table", { name: "Empleados" }).getByRole("rowgroup").nth(1).getByRole("row")).toHaveCount(2);
        await expect(page.getByRole("main").getByRole("status")).toHaveText('2 resultados para "Torres".');
      });
      // The number of results, said once, by a status message (finding 2), and what was typed stays (finding 3).
      expect(typed.filter((p) => /^(polite|assertive):/.test(p))).toEqual(['polite: 2 resultados para "Torres".']);
      await expect(page.getByRole("main").getByRole("searchbox")).toHaveValue("Torres");
      await shot(page, "empleados-busqueda");
      // The reader lost its place when the field's value changed; it starts over from the main landmark.
      await reader.perform("moveToNextMain", "siguiente región: principal");
      mark = reader.mark();
      await reader.nextUntil(/^Mostrando/);
      said = reader.saidSince(mark);
      expect(controls(said).filter((p) => p.startsWith("link, Ver perfil"))).toEqual(["link, Ver perfil de Ana Torres", "link, Ver perfil de Isabel Torres"]);
      expect(said.at(-1)).toBe("Mostrando 1–2 de 2");
    });
  });
});

// Phase 11, PR 1 (D62): the Admin Center's hub and its «Buscar herramientas», an ARIA 1.2 combobox.
test.describe("lector virtual: administración", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath(SUITE_ADMIN)) });

  test("/admin-center: el hub, su buscador y sus botones de favorito", async ({ page }) => {
    const search = page.getByRole("main").getByRole("combobox", { name: "Buscar herramientas" });
    const status = page.getByRole("main").getByRole("status");
    await walk(page, "administracion", "/admin-center", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Administración, level 1"]);

      // The combobox, by its visible label, collapsed.
      const combobox = await reader.nextUntil(/^combobox/);
      expect(combobox).toMatch(/^combobox, Buscar herramientas(,|$)/);
      expect(combobox).toContain("not expanded");
      await reader.focusMode(search);
      const typed = await reader.type("bitacora", async () => {
        await expect(status).toHaveText("1 herramienta encontrada.");
      });
      // The number of results, said once by the status message.
      expect(typed.filter((p) => /^(polite|assertive):/.test(p))).toEqual(["polite: 1 herramienta encontrada."]);
      await reader.press("ArrowDown");
      await expect(search).toHaveAttribute("aria-expanded", "true");
      // The virtual reader follows the focus, not aria-activedescendant (NVDA, VoiceOver and TalkBack do; their
      // pass is Phase 23's): the active option is checked in the page, then the reader reads the list itself.
      const active = page.locator(`[id="${await search.getAttribute("aria-activedescendant")}"]`);
      await expect(active).toHaveAttribute("role", "option");
      await expect(active).toHaveAttribute("aria-selected", "true");
      await expect(active).toHaveAccessibleName(/^Registro de auditoría/);
      // The reader lost its place when the field's value changed (as on /employees); it starts over from the main landmark.
      await reader.perform("moveToNextMain", "siguiente región: principal");
      expect(await reader.nextUntil(/^listbox/, 40)).toMatch(/^listbox, Buscar herramientas(,|$)/);
      const option = await reader.nextUntil(/^option/, 5);
      // Named by its content, the tool and then its section, as ⌘K's options (D49).
      expect(option).toMatch(/^option, Registro de auditoría Seguridad, /);
      expect(option).toContain("selected");
      await shot(page, "administracion-busqueda");
      await reader.focusMode(search);
      await reader.press("Escape");
      await expect(search).toHaveAttribute("aria-expanded", "false");
      await reader.press("Escape");
      await expect(search).toHaveValue("");
      // With the field empty, the status says nothing: no count that no longer applies.
      await expect(status).toHaveText("");

      // The tools by section, one heading each, and every star says its tool and its state.
      await reader.perform("moveToNextMain", "siguiente región: principal");
      const mark = reader.mark();
      await reader.nextUntil(/^heading, Notificaciones, level 3$/);
      const said = reader.saidSince(mark);
      for (const section of ["Plataforma", "Seguridad", "Protección de datos", "Workflows", "Notificaciones"]) {
        expect(said).toContain(`heading, ${section}, level 3`);
      }
      const stars = said.filter((p) => p.startsWith("button, Favorito: "));
      expect(stars.length).toBeGreaterThan(0);
      for (const star of stars) expect(star).toMatch(/^button, Favorito: [^,]+, (not )?pressed$/);
      saidOnce(reader, "1 herramienta encontrada.");
    });
  });

  test("/admin-center/manage-roles: la lista, un rol abierto y el editor con su aviso (D63, PR 2a)", async ({ page }) => {
    const main = page.getByRole("main");
    const warning = "«Todos los empleados» no puede recibir «Ver la compensación» con «Todos».";
    await walk(page, "gestionar-roles", "/admin-center/manage-roles", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Permisos por rol, level 1"]);
      expect(await reader.nextUntil(/^heading, Roles de Permiso/)).toMatch(/^heading, Roles de Permiso \(\d+\), level 2$/);
      expect(await reader.nextUntil(/^button, Nuevo Rol/)).toBe("button, Nuevo Rol");

      // Each role is a disclosure named by its content: name, badge, description and counts, collapsed.
      const owner = await reader.nextUntil(/^button, Owner /);
      expect(owner).toMatch(/^button, Owner Administrador .+ \d+ permisos 1 asignación, not expanded/);
      await reader.act();
      await expect(main.getByRole("button", { name: /^Owner / })).toHaveAttribute("aria-expanded", "true");
      // The reader says the new state when it reads the button again.
      await reader.previous();
      expect((await reader.next()).join(" ")).toMatch(/^button, Owner .*, expanded/);
      const mark = reader.mark();
      await reader.nextUntil(/^button, Desactivar: Owner$/);
      const opened = reader.saidSince(mark);
      expect(opened).toContain("heading, Permisos, level 3");
      expect(opened).toContain("heading, Asignaciones, level 3");
      expect(opened.filter((p) => /^group, Acciones del rol Owner/.test(p))).toHaveLength(1);
      // Each action names its role (WCAG 2.5.3: the name starts with the visible word).
      expect(controls(opened).filter((p) => /^button, (Editar|Copiar|Desactivar): Owner$/.test(p))).toHaveLength(3);

      // The editor: its heading takes the focus; the warning of a change a safeguard would refuse is said once.
      await main.getByRole("button", { name: "Nuevo Rol", exact: true }).focus();
      expect(await reader.press("Enter")).toContain("heading, Nuevo rol, level 2");
      const compensation = main.getByRole("checkbox", { name: /^Ver la compensación/ });
      // The checkbox, by its label with «sensible», unchecked; Space checks it.
      expect((await reader.focusMode(compensation)).join(" ")).toMatch(/checkbox, Ver la compensación \(sensible\), not checked/);
      await reader.press("Space");
      await expect(compensation).toBeChecked();
      await main.getByLabel("Grupo", { exact: true }).selectOption({ label: "All Employees (todos los empleados)" });
      await main.getByLabel("Población objetivo", { exact: true }).selectOption({ label: "Todos" });
      await main.getByRole("button", { name: "Agregar asignación" }).focus();
      const added = await reader.press("Enter");
      await expect(main).toContainText(warning);
      const live = [...added, ...(await reader.take("aviso del editor"))].filter((p) => /^(polite|assertive):/.test(p));
      expect(live.filter((p) => p.includes(warning)), "the warning, said once").toHaveLength(1);
      await shot(page, "gestionar-roles-aviso");

      // Cancel: back to the list, on «Nuevo Rol».
      await main.getByRole("button", { name: "Cancelar" }).focus();
      expect(await reader.press("Enter")).toContain("button, Nuevo Rol");
      saidOnce(reader, warning);
    });
  });

  test("/admin-center/manage-groups: la lista, «Todos los empleados» y el editor dinámico con su vista previa (D63, PR 2b)", async ({ page }) => {
    const main = page.getByRole("main");
    await walk(page, "gestionar-grupos", "/admin-center/manage-groups", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Grupos de permiso, level 1"]);
      expect(await reader.nextUntil(/^heading, Grupos de permiso \(/)).toMatch(/^heading, Grupos de permiso \(\d+\), level 2$/);
      expect(await reader.nextUntil(/^button, Nuevo grupo/)).toBe("button, Nuevo grupo");

      // Each group is a disclosure named by its content: name, kind, badge, description and members, collapsed.
      const all = await reader.nextUntil(/^button, All Employees /);
      expect(all).toMatch(/^button, All Employees Dinámico Del sistema .* \d+ miembros, not expanded/);
      await reader.act();
      await expect(main.getByRole("button", { name: /^All Employees / })).toHaveAttribute("aria-expanded", "true");
      // «Todos los empleados» says why it has no actions.
      const mark = reader.mark();
      await reader.nextUntil(/lo mantiene el sistema/);
      expect(controls(reader.saidSince(mark)).filter((p) => /^button, (Editar|Copiar|Desactivar): All Employees$/.test(p))).toHaveLength(0);

      // The editor: its heading takes the focus; the kind is a radio group; the preview's count is said once.
      await main.getByRole("button", { name: "Nuevo grupo", exact: true }).focus();
      expect(await reader.press("Enter")).toContain("heading, Nuevo grupo, level 2");
      const dynamic = main.getByRole("radio", { name: /^Dinámico/ });
      expect((await reader.focusMode(main.getByRole("radio", { name: /^Estático/ }))).join(" ")).toMatch(
        /radio, Estático · Eliges a las personas una por una\., checked, position 1, set size 2/,
      );
      const moved = await reader.press("ArrowRight");
      await expect(dynamic).toBeChecked();
      // The reader says the radio as the focus reaches it, a moment before the browser checks it: its state is the DOM's.
      expect(moved.join(" ")).toMatch(/radio, Dinámico · Las personas entran y salen solas según sus criterios\., (not )?checked, position 2, set size 2/);
      const sales = main.getByRole("checkbox", { name: "Sales", exact: true });
      expect((await reader.focusMode(sales)).join(" ")).toMatch(/checkbox, Sales, not checked/);
      await reader.press("Space");
      await expect(sales).toBeChecked();
      await main.getByRole("button", { name: "Calcular miembros" }).focus();
      const pressed = await reader.press("Enter");
      await expect(main).toContainText("5 personas cumplen los criterios.");
      const counted = [...pressed, ...(await reader.take("vista previa"))];
      expect(counted.filter((p) => p === "polite: 5 personas cumplen los criterios."), "the count, said once").toHaveLength(1);
      await shot(page, "gestionar-grupos-vista-previa");

      // Cancel: back to the list, on «Nuevo grupo».
      await main.getByRole("button", { name: "Cancelar" }).focus();
      expect(await reader.press("Enter")).toContain("button, Nuevo grupo");
    });
  });

  test("/admin-center/modules: los estados de cada módulo y la confirmación de apagar uno (D64, PR 3b)", async ({ page }) => {
    const main = page.getByRole("main");
    await walk(page, "modulos-activos", "/admin-center/modules", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Módulos activos, level 1"]);
      expect(await reader.nextUntil(/^list, Módulos/)).toBe("list, Módulos");

      // Each module: its name as a heading, then its state in words; EC says it is the base, and has no switch.
      expect(await reader.nextUntil(/^heading, Employee Central/)).toBe("heading, Employee Central, level 2");
      const ec = reader.mark();
      await reader.nextUntil(/Módulo base: siempre activo\./);
      expect(reader.saidSince(ec).join(" | ")).toMatch(/Activo/);
      expect(controls(reader.saidSince(ec))).toEqual([]);

      // A licensed module: its state, then its switch, named with the module.
      expect(await reader.nextUntil(/^heading, Desempeño y metas/)).toBe("heading, Desempeño y metas, level 2");
      expect(await reader.nextUntil(/^button, Desactivar Desempeño y metas/)).toBe("button, Desactivar Desempeño y metas");

      // A module without license: said so, with whom to contact, and no switch before the next module.
      expect(await reader.nextUntil(/^heading, Aprendizaje/)).toBe("heading, Aprendizaje, level 2");
      const lms = reader.mark();
      await reader.nextUntil(/Contacta a tu proveedor/);
      expect(reader.saidSince(lms).join(" | ")).toMatch(/Sin licencia/);
      expect(controls(reader.saidSince(lms))).toEqual([]);

      // Turning one off asks first: the dialog is said with its title and what it hides and keeps; Esc goes back to the switch.
      const off = main.getByRole("button", { name: "Desactivar Desempeño y metas" });
      await off.focus();
      const opened = await reader.press("Enter");
      await expect(page.getByRole("dialog", { name: "Desactivar Desempeño y metas" })).toBeVisible();
      expect([...opened, ...(await reader.take("confirmación"))].join(" | ")).toMatch(/dialog, Desactivar Desempeño y metas/);
      await shot(page, "modulos-activos-confirmacion");
      expect(await reader.press("Escape")).toContain("button, Desactivar Desempeño y metas");
      await expect(off).toBeFocused();
    });
  });

  test("/admin-center/picklists: la lista, los valores de una picklist con cascada y desactivar uno (D65, PR 4a)", async ({ page }) => {
    const main = page.getByRole("main");
    await walk(page, "picklists", "/admin-center/picklists", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Picklist Center, level 1"]);
      // The filter, named by its label, then the table named «Picklists», each picklist's link named with its name.
      expect(await reader.nextUntil(/^combobox, Estado/)).toMatch(/^combobox, Estado/);
      expect(await reader.nextUntil(/^table, Picklists/)).toMatch(/^table, Picklists/);
      expect(await reader.nextUntil(/^link, Abrir País de prueba/)).toBe("link, Abrir País de prueba");
      const row = reader.mark();
      await reader.nextUntil(/^link, Abrir Estado de prueba/);
      // A customer picklist's row says so in words.
      expect(reader.saidSince(row).join(" | ")).toMatch(/Del cliente/);

      // The child picklist, followed from its link: each value with its label, its code, its state in words and its
      // parent's label (the cascade); the actions named with the value.
      await reader.follow(async () => {
        await expect(page).toHaveURL(/\/admin-center\/picklists\/test_state$/);
        await expect(page.locator("main h1")).toHaveText("Estado de prueba");
      });
      await reader.start("/admin-center/picklists/test_state");
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Estado de prueba, level 1"]);
      expect(await reader.nextUntil(/^heading, Valores/)).toBe("heading, Valores, level 2");
      expect(await reader.nextUntil(/^table, Valores de Estado de prueba/)).toMatch(/^table, Valores de Estado de prueba/);
      const norte = reader.mark();
      expect(await reader.nextUntil(/^button, Editar Norte de A/)).toBe("button, Editar Norte de A");
      expect(reader.saidSince(norte).join(" | ")).toMatch(/PA-NORTE.*Activo.*País A/);
      expect(await reader.nextUntil(/^button, Desactivar Norte de A/)).toBe("button, Desactivar Norte de A");

      // Deactivating one asks first: the dialog is said with its title; Esc goes back to the button.
      const off = main.getByRole("button", { name: "Desactivar Norte de A" });
      await off.focus();
      const opened = await reader.press("Enter");
      await expect(page.getByRole("dialog", { name: "Desactivar Norte de A" })).toBeVisible();
      expect([...opened, ...(await reader.take("confirmación"))].join(" | ")).toMatch(/dialog, Desactivar Norte de A/);
      await shot(page, "picklists-confirmacion");
      expect(await reader.press("Escape")).toContain("button, Desactivar Norte de A");
      await expect(off).toBeFocused();
    });
  });

  test("/admin-center/picklists: importar y exportar en CSV, y un archivo con errores (D65, PR 4c)", async ({ page }) => {
    const main = page.getByRole("main");
    await walk(page, "picklists-csv", "/admin-center/picklists", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Picklist Center, level 1"]);
      // The block's own heading, after the table: the export link, the file field named by its label with the hint, the button.
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Importar y exportar en CSV, level 2"]);
      expect(await reader.nextUntil(/^link, Exportar todas a CSV/)).toBe("link, Exportar todas a CSV");
      const field = reader.mark();
      expect(await reader.nextUntil(/^button, Importar CSV/)).toBe("button, Importar CSV");
      expect(reader.saidSince(field).join(" | ")).toMatch(/Archivo CSV.*5,000 filas/);

      // A refused file: the summary is said at once (an alert that takes the focus), then each row with its line and column.
      await main.getByLabel("Archivo CSV").setInputFiles({
        name: "errores.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(
          [
            "picklist_code,external_code,label_es-MX,label_en-US,sort_order,status,effective_start,effective_end,parent_external_code",
            "nope,X,Equis,,10,active,2020-01-01,,",
            "test_state,NUEVO,Nuevo,,10,active,2020-01-01,,",
            "",
          ].join("\r\n"),
        ),
      });
      await main.getByRole("button", { name: "Importar CSV" }).focus();
      await reader.take("foco en Importar CSV");
      await reader.press("Enter");
      await expect(main.getByRole("alert")).toBeFocused({ timeout: 15_000 });
      const refused = await reader.take("el archivo vuelve con errores");
      expect(refused.join(" | ")).toMatch(/No se importó nada: el archivo tiene 2 errores\./);
      await shot(page, "picklists-csv-errores");
      expect(await reader.nextUntil(/^list, Errores del archivo/)).toMatch(/^list, Errores del archivo/);
      const rows = reader.mark();
      expect(await reader.nextUntil(/^button, Descargar el reporte de errores \(CSV\)/)).toBe("button, Descargar el reporte de errores (CSV)");
      expect(reader.saidSince(rows).join(" | ")).toMatch(/Línea 2, columna picklist_code: No hay una picklist con el código nope.*Línea 3, columna parent_external_code/);
    });
  });

  test("/admin-center/manage-data: los objetos, los departamentos, uno en uso y su diálogo (D66, PR 5b)", async ({ page }) => {
    const main = page.getByRole("main");
    await walk(page, "gestionar-datos", "/admin-center/manage-data", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Gestionar datos, level 1"]);
      // The objects, a list named «Objetos»: each link says the object and how many records it has.
      expect(await reader.nextUntil(/^list, Objetos/)).toMatch(/^list, Objetos/);
      const objects = reader.mark();
      expect(await reader.nextUntil(/^link, Departamentos/)).toMatch(/^link, Departamentos \d+ registros?/);
      expect(reader.saidSince(objects).join(" | ")).toMatch(/link, Entidades legales \d+ registros?/);

      // The departments, followed from the link: the search and the filter named by their labels, then the table.
      await reader.follow(async () => {
        await expect(page).toHaveURL(/\/admin-center\/manage-data\/department$/);
        await expect(page.locator("main h1")).toHaveText("Departamentos");
      });
      await reader.start("/admin-center/manage-data/department");
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Departamentos, level 1"]);
      expect(await reader.nextUntil(/^searchbox, Buscar por código o nombre/)).toMatch(/^searchbox, Buscar por código o nombre/);
      expect(await reader.nextUntil(/^combobox, Estado/)).toMatch(/^combobox, Estado/);
      expect(await reader.nextUntil(/^button, Crear departamento/)).toBe("button, Crear departamento");
      expect(await reader.nextUntil(/^table, Departamentos/)).toMatch(/^table, Departamentos/);
      // A record in use says so in words, after its code and its state.
      expect(await reader.nextUntil(/^link, Abrir Engineering/)).toBe("link, Abrir Engineering");
      const engineering = reader.mark();
      await reader.nextUntil(/^link, Abrir Executive/);
      expect(reader.saidSince(engineering).join(" | ")).toMatch(/ENG.*Activo.*En uso/);

      // The record, then its deactivation: the dialog is said with its title and why it cannot be done; Esc goes back.
      await reader.start("/admin-center/manage-data/department");
      await main.getByRole("link", { name: "Abrir Engineering" }).focus();
      await reader.take("foco en Abrir Engineering");
      await reader.follow(async () => {
        await expect(page.locator("main h1")).toHaveText("Engineering");
      });
      await reader.start(new URL(page.url()).pathname);
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Engineering, level 1"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Datos del registro, level 2"]);
      const data = reader.mark();
      expect(await reader.nextUntil(/^button, Editar/)).toBe("button, Editar");
      expect(reader.saidSince(data).join(" | ")).toMatch(/Código.*ENG.*Estado.*Activo.*En uso.*Departamento superior.*Executive \(EXEC\)/);
      expect(await reader.nextUntil(/^button, Terminar vigencia/)).toBe("button, Terminar vigencia");
      expect(await reader.nextUntil(/^button, Desactivar/)).toBe("button, Desactivar");
      const off = main.getByRole("button", { name: "Desactivar", exact: true });
      await off.focus();
      const opened = await reader.press("Enter");
      await expect(page.getByRole("dialog", { name: "Desactivar Engineering" })).toBeVisible();
      expect([...opened, ...(await reader.take("diálogo"))].join(" | ")).toMatch(/dialog, Desactivar Engineering/);
      expect(await reader.nextUntil(/no se puede desactivar/)).toMatch(/así que no se puede desactivar/);
      await shot(page, "gestionar-datos-en-uso");
      expect(await reader.press("Escape")).toContain("button, Desactivar");
      await expect(off).toBeFocused();
    });
  });

  test("/admin-center/manage-data/event_reason: los motivos, uno de legado inactivo y uno del sistema con su evento (D66, PR 5c)", async ({ page }) => {
    const main = page.getByRole("main");
    await walk(page, "motivos-del-evento", "/admin-center/manage-data/event_reason", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Motivos del evento, level 1"]);
      expect(await reader.nextUntil(/^searchbox, Buscar por código o nombre/)).toMatch(/^searchbox, Buscar por código o nombre/);
      expect(await reader.nextUntil(/^combobox, Estado/)).toMatch(/^combobox, Estado/);
      expect(await reader.nextUntil(/^button, Crear motivo del evento/)).toBe("button, Crear motivo del evento");
      expect(await reader.nextUntil(/^table, Motivos del evento/)).toMatch(/^table, Motivos del evento/);
      // A legacy text came over inactive (decision 9): its code and its state, in words.
      expect(await reader.nextUntil(/^link, Abrir Hire$/)).toBe("link, Abrir Hire");
      const legacy = reader.mark();
      await reader.nextUntil(/^link, Abrir /);
      expect(reader.saidSince(legacy).join(" | ")).toMatch(/Hire.*Inactivo/);

      // A system reason: its record says its code, its state and its event (decision 8: ANNUAL_REVIEW → «Cambio de sueldo»).
      await reader.start("/admin-center/manage-data/event_reason");
      await main.getByRole("link", { name: "Abrir Revisión anual" }).focus();
      await reader.take("foco en Abrir Revisión anual");
      await reader.follow(async () => {
        await expect(page.locator("main h1")).toHaveText("Revisión anual");
      });
      // The reason's id comes from the migration, so it changes with every reset: the transcript names the record by its code.
      expect(new URL(page.url()).pathname).toMatch(/^\/admin-center\/manage-data\/event_reason\/[0-9a-f-]{36}$/);
      await reader.start("/admin-center/manage-data/event_reason/<id de ANNUAL_REVIEW>");
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Revisión anual, level 1"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Datos del registro, level 2"]);
      const data = reader.mark();
      expect(await reader.nextUntil(/^button, Editar/)).toBe("button, Editar");
      expect(reader.saidSince(data).join(" | ")).toMatch(/Código.*ANNUAL_REVIEW.*Estado.*Activo.*Evento.*Cambio de sueldo/);
      expect(await reader.nextUntil(/^button, Terminar vigencia/)).toBe("button, Terminar vigencia");
      expect(await reader.nextUntil(/^button, Desactivar/)).toBe("button, Desactivar");
      await shot(page, "motivos-del-evento-registro");
    });
  });

  test("/admin-center/manage-data/job_classification: las clasificaciones, una en uso con su rol y su grado, y su diálogo (D66, PR 5d)", async ({ page }) => {
    const main = page.getByRole("main");
    await walk(page, "clasificaciones-de-puesto", "/admin-center/manage-data/job_classification", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Clasificaciones de puesto, level 1"]);
      expect(await reader.nextUntil(/^searchbox, Buscar por código o nombre/)).toMatch(/^searchbox, Buscar por código o nombre/);
      expect(await reader.nextUntil(/^combobox, Estado/)).toMatch(/^combobox, Estado/);
      expect(await reader.nextUntil(/^button, Crear clasificación de puesto/)).toBe("button, Crear clasificación de puesto");
      expect(await reader.nextUntil(/^table, Clasificaciones de puesto/)).toMatch(/^table, Clasificaciones de puesto/);
      // A classification active employees hold says so in words, after its code and its state.
      expect(await reader.nextUntil(/^link, Abrir Software Engineer$/)).toBe("link, Abrir Software Engineer");
      const swe = reader.mark();
      await reader.nextUntil(/^(link, Abrir |end of table)/);
      expect(reader.saidSince(swe).join(" | ")).toMatch(/SWE-L1.*Activo.*En uso/);

      // Its record: the code, the state, its role by name and code, and its pay grade; then the deactivation's dialog.
      await reader.start("/admin-center/manage-data/job_classification");
      await main.getByRole("link", { name: "Abrir Software Engineer" }).focus();
      await reader.take("foco en Abrir Software Engineer");
      await reader.follow(async () => {
        await expect(page.locator("main h1")).toHaveText("Software Engineer");
      });
      // The seed's ids are fixed, but the transcript names the record by its code, as the reasons' walk does.
      expect(new URL(page.url()).pathname).toMatch(/^\/admin-center\/manage-data\/job_classification\/[0-9a-f-]{36}$/);
      await reader.start("/admin-center/manage-data/job_classification/<id de SWE-L1>");
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Software Engineer, level 1"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Datos del registro, level 2"]);
      const data = reader.mark();
      expect(await reader.nextUntil(/^button, Editar/)).toBe("button, Editar");
      expect(reader.saidSince(data).join(" | ")).toMatch(/Código.*SWE-L1.*Estado.*Activo.*En uso.*Rol de puesto.*Software Engineer \(SWE\).*Grado salarial.*IC-3/);
      expect(await reader.nextUntil(/^button, Terminar vigencia/)).toBe("button, Terminar vigencia");
      expect(await reader.nextUntil(/^button, Desactivar/)).toBe("button, Desactivar");
      const off = main.getByRole("button", { name: "Desactivar", exact: true });
      await off.focus();
      const opened = await reader.press("Enter");
      await expect(page.getByRole("dialog", { name: "Desactivar Software Engineer" })).toBeVisible();
      expect([...opened, ...(await reader.take("diálogo"))].join(" | ")).toMatch(/dialog, Desactivar Software Engineer/);
      expect(await reader.nextUntil(/no se puede desactivar/)).toMatch(/así que no se puede desactivar/);
      await shot(page, "clasificaciones-de-puesto-en-uso");
      expect(await reader.press("Escape")).toContain("button, Desactivar");
      await expect(off).toBeFocused();
    });
  });

  test("/admin-center/user-permissions: elegir a una persona y oír sus permisos (D63, PR 2b)", async ({ page }) => {
    const main = page.getByRole("main");
    await walk(page, "ver-permisos-usuario", "/admin-center/user-permissions", 1280, async (reader) => {
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Permisos de usuario, level 1"]);
      const search = main.getByRole("combobox", { name: "Persona" });
      expect((await reader.focusMode(search)).join(" ")).toMatch(/combobox, Persona/);
      await page.keyboard.type("Gabriela");
      await expect(main.getByRole("option", { name: /^Gabriela Morales/ })).toBeVisible({ timeout: 10_000 });
      await reader.take("resultados de la búsqueda");
      await reader.press("ArrowDown");
      await reader.press("Enter");
      await main.getByRole("button", { name: "Ver permisos" }).focus();
      // The results' heading takes the focus once the answer arrives, and is said with the person's name.
      const pressed = await reader.press("Enter");
      await expect(main.getByRole("heading", { level: 2, name: /^Permisos de Gabriela Morales/ })).toBeFocused({ timeout: 15_000 });
      const shown = [...pressed, ...(await reader.take("resultados"))];
      expect(shown.join(" | ")).toMatch(/heading, Permisos de Gabriela Morales, level 2/);
      // The table: its name, then the column headers, then each permission with role, group, population and module.
      expect(await reader.nextUntil(/^table, Permisos de Gabriela Morales/)).toMatch(/^table, Permisos de Gabriela Morales/);
      const mark = reader.mark();
      await reader.nextUntil(/^cell, Ver el perfil propio/);
      const said = reader.saidSince(mark);
      for (const header of ["Permiso", "Rol", "Grupo", "Sobre quién", "Módulo"]) expect(said).toContain(`columnheader, ${header}`);
      await shot(page, "ver-permisos-usuario");
    });
  });
});

test.describe("lector virtual: aprobar como Sofía Méndez", () => {
  // The two walks share the setup's requests: the first approves Daniel Herrera's, the second approves Andrea Silva's and
  // rejects José Ramírez's. Their counts hold because this file runs before the e2e that delegate requests to her.
  test.describe.configure({ mode: "serial" });
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("delegada")) });

  test("«Tomar acción»: abrir un grupo, su conteo y aprobar desde ahí", async ({ page }) => {
    await walk(page, "tomar-accion", "/dashboard", 1280, async (reader) => {
      const card = page.getByRole("region", { name: "Tomar acción" });
      const item = (person: string) => card.locator("li li").filter({ hasText: `Sobre ${person}` });
      expect(await reader.perform("moveToNextRegion", "siguiente región")).toEqual(["region, Tomar acción"]);
      const mark = reader.mark();
      const group = await reader.nextUntil(/^button, \[e2e\] Revisión con lector/);
      expect(reader.saidSince(mark)).toContain("4 solicitudes por aprobar");
      expect(group, "the group's count").toBe("button, [e2e] Revisión con lector, 3 solicitudes, 1 control, not expanded");

      await reader.act();
      await expect(card.getByRole("button", { name: "[e2e] Revisión con lector, 3 solicitudes" })).toHaveAttribute("aria-expanded", "true");
      // Phase 11, PR 0 (finding 5): the group's three headings say whose request each is, so no two are the same.
      const headings = await card.getByRole("heading", { level: 4 }).allTextContents();
      expect(headings).toEqual(expect.arrayContaining(["[e2e] Revisión con lector, sobre Daniel Herrera", "[e2e] Revisión con lector, sobre Andrea Silva"]));
      expect(new Set(headings).size, "each heading once").toBe(headings.length);
      await shot(page, "tomar-accion-grupo");
      await reader.next();
      expect(await reader.previous()).toEqual(["button, [e2e] Revisión con lector, 3 solicitudes, 1 control, expanded"]);
      expect(await reader.nextUntil(/^button, Aprobar/)).toBe("button, Aprobar: [e2e] Revisión con lector, sobre Daniel Herrera");

      const order = await watchOrder(page, item("Daniel Herrera"), APPROVED);
      const opened = await reader.act();
      expect(opened[0]).toBe("dialog, Aprobar la solicitud");
      expect(opened.at(-1)).toBe("textbox, Comentario (opcional)");
      await confirm(reader, page, "Aprobar", APPROVED, order, {
        phrase: "heading, [e2e] Revisión con lector, sobre Andrea Silva, level 4",
        element: item("Andrea Silva").getByRole("heading"),
      });

      await shot(page, "tomar-accion-aviso");
      // The count went down: the group's heading, then the card's total.
      expect(await reader.perform("moveToPreviousHeading", "título anterior")).toEqual(["heading, [e2e] Revisión con lector, 2 solicitudes, level 3"]);
      expect(await reader.perform("moveToPreviousHeading", "título anterior")).toEqual(["heading, Tomar acción, level 2"]);
      await reader.nextUntil(/solicitudes por aprobar$/);
      expect(reader.phrases().at(-1)).toBe("3 solicitudes por aprobar");

      // The toast leaves after TOAST_MS (5 s, components/ui/toast.tsx; the timer waits while it has the pointer or the
      // focus, which it has not here) and nothing is said then.
      await expect(page.locator("[data-toast]")).toHaveCount(0, { timeout: 10_000 });
      expect(await reader.take("el aviso se va")).toEqual([]);
      saidOnce(reader, APPROVED);
    });
  });

  test("«Mis pendientes»: abrir una solicitud, aprobar y rechazar", async ({ page }) => {
    await walk(page, "mis-pendientes", "/inbox", 1280, async (reader) => {
      const main = page.getByRole("main");
      /** From the inbox's table to a request's actions: its link, its page, its heading and «Acciones». */
      async function open(person: string) {
        expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
        const mark = reader.mark();
        expect(await reader.nextUntil(new RegExp(`^link, Abrir.*sobre ${person}$`), 1500)).toBe(`link, Abrir: [e2e] Revisión con lector, sobre ${person}`);
        expect(reader.saidSince(mark)).toContain("table, Solicitudes pendientes");
        await reader.act();
        await expect(main.getByRole("heading", { level: 1 })).toHaveText("[e2e] Revisión con lector");
        await expect(main).toContainText(`Sobre ${person}`);
        await reader.take("abre la solicitud");
        expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, [e2e] Revisión con lector, Estado: Pendiente, level 1"]);
        expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Acciones, level 2"]);
      }
      /**
       * Phase 11, PR 0: approved or rejected, no action is left; the focus goes to the request's title, and the reader
       * says its new status there, as its description. The status stays on the page after the toast.
       */
      const title = (status: string) => ({
        phrase: `heading, [e2e] Revisión con lector, Estado: ${status}, level 1`,
        element: main.getByRole("heading", { level: 1 }),
      });

      await open("Andrea Silva");
      expect(await reader.nextUntil(/^button, Aprobar$/)).toBe("button, Aprobar");
      const approved = await watchOrder(page, main.getByRole("button", { name: "Aprobar", exact: true }), APPROVED);
      expect((await reader.act())[0]).toBe("dialog, Aprobar la solicitud");
      await confirm(reader, page, "Aprobar", APPROVED, approved, title("Aprobada"));
      await expect(main).toContainText("Aprobada");
      await shot(page, "mis-pendientes-aprobada");

      // Back to the inbox through the navigation, and the next request.
      await reader.perform("moveToNextNavigation", "siguiente región: navegación");
      await reader.nextUntil(/^link, Mis pendientes/);
      await reader.act();
      await expect(page).toHaveURL(/\/inbox$/);
      await expect(main.getByRole("heading", { level: 1 })).toHaveText("Mis pendientes");
      await reader.take("vuelve a Mis pendientes");

      await open("José Ramírez");
      expect(await reader.nextUntil(/^button, Rechazar$/)).toBe("button, Rechazar");
      const rejected = await watchOrder(page, main.getByRole("button", { name: "Rechazar", exact: true }), REJECTED);
      expect((await reader.act())[0]).toBe("dialog, Rechazar la solicitud");
      await reader.type("No procede.", async () => {
        await expect(page.getByRole("dialog").getByRole("textbox")).toHaveValue("No procede.");
      });
      await confirm(reader, page, "Rechazar", REJECTED, rejected, title("Rechazada"));
      await expect(main).toContainText("Rechazada");
      await expect(main, "the rejection's comment is in the request's log").toContainText("No procede.");
      saidOnce(reader, APPROVED);
      saidOnce(reader, REJECTED);
    });
  });
});
