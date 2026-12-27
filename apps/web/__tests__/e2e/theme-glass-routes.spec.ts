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
import { expect, test, type Page } from "@playwright/test";
import { messages } from "../../src/lib/i18n/es-MX";
import { GLASS_VARIANTS, withGlassVariant, type GlassVariant } from "../../src/lib/theme/glass-variant";
import { PRESETS } from "../../src/lib/theme/presets";
import { e2eAccounts, storageStatePath } from "./support/env";
import { LIGHT_AND_DARK, VARIANT_NAME, WORST_IMAGE, measured, setBackdrop, walkGlass } from "./support/glass";
import { withDb } from "./support/local-stack";
import { HEIGHTS, openProtected, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";
import { textContrast } from "./support/text-contrast";
import { applyPreset, setMode, type Mode } from "./support/theme";

interface Route {
  /** The page's folder under app/(protected). */
  route: string;
  /** Its name in the tests' titles and records. */
  name: string;
  /** The address opened, for a page with an id or a code; the route itself without it. */
  path?: () => string | Promise<string>;
  /** PR 7g-3: what the page shows only after a control is used: measured too, from where the walk before it left the page. */
  then?: readonly { name: string; reach: (page: Page) => Promise<void>; /** The sample of Glass the page draws there. */ sample?: "panel" }[];
}

const VALUES = "/admin-center/manage-data/event_reason";

/** The assistant's steps 2 and 3, saving nothing: Glass is chosen, with its variants on the page, and put back before «Siguiente». */
const assistant = messages.themeManager.assistant;
const ASSISTANT_STEPS: Route["then"] = [
  {
    name: "tema-asistente-paso-2",
    sample: "panel",
    reach: async (page) => {
      await page.getByRole("button", { name: assistant.next, exact: true }).click();
      await page.getByRole("radio", { name: PRESETS.glass.label, exact: true }).check();
      await expect(page.locator('input[name="theme-glass-variant"]')).toHaveCount(GLASS_VARIANTS.length);
    },
  },
  {
    name: "tema-asistente-paso-3",
    reach: async (page) => {
      await page.getByRole("radio", { name: PRESETS.clean.label, exact: true }).check();
      await page.getByRole("button", { name: assistant.next, exact: true }).click();
      await expect(page.locator('input[name="assistant-mode"]')).toHaveCount(2);
    },
  },
];

/** PR 7g-3: «Tema» with its invitation, whatever a suite before this one published and retired. As postgres. */
async function neverPublished(): Promise<string> {
  await withDb((db) => db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1 AND status = 'retired'", [DEMO_TENANT]));
  return "/admin-center/theme";
}

/**
 * PR 7g-3: «Tema» once the company has published, without the invitation and with its history: the way to the assistant
 * then lies on the page, outside a card. Published and retired in one transaction, so no process ever serves it.
 */
const PUBLISHED_ONCE: Route["then"] = [
  {
    name: "tema-ya-publicado",
    reach: async (page) => {
      // The walk before this one measured the invitation.
      await expect(page.getByRole("heading", { name: assistant.invite.heading, exact: true })).toBeVisible();
      await withDb(async (db) => {
        await db.query("BEGIN");
        await db.query("INSERT INTO public.theme_versions (tenant_id, preset_id, login_brand, status) VALUES ($1, 'clean', false, 'published')", [DEMO_TENANT]);
        await db.query("UPDATE public.theme_versions SET status = 'retired' WHERE tenant_id = $1 AND status = 'published'", [DEMO_TENANT]);
        await db.query("COMMIT");
      });
      await openProtected(page, "/admin-center/theme");
      await expect(page.getByRole("heading", { name: assistant.invite.heading, exact: true })).toHaveCount(0);
      await expect(page.getByRole("link", { name: assistant.open, exact: true })).toBeVisible();
    },
  },
];

/** The record of «Motivo del evento» the setup creates for the run (E2E_DEMO, scripts/e2e-accounts.mjs). */
async function reasonRecord(): Promise<string> {
  const { rows } = await withDb((db) =>
    db.query<{ id: string }>("SELECT id FROM public.event_reasons WHERE tenant_id = $1 AND code = $2", [DEMO_TENANT, e2eAccounts().demo.reasonCode]),
  );
  if (rows.length !== 1) throw new Error("the setup's event reason is missing");
  return `${VALUES}/${rows[0].id}`;
}

const ROUTES: readonly Route[] = [
  { route: "/dashboard", name: "inicio" },
  { route: "/inbox", name: "mis-pendientes" },
  { route: "/inbox/[requestId]", name: "solicitud", path: () => `/inbox/${e2eAccounts().vidrio.requestId}` },
  { route: "/employees", name: "empleados" },
  { route: "/employees/[id]", name: "empleado-detalle", path: () => `/employees/${e2eAccounts().accounts.empleada.userId}` },
  { route: "/profile", name: "mi-perfil" },
  { route: "/profile/appearance", name: "apariencia" },
  { route: "/profile/notifications", name: "avisos" },
  { route: "/profile/password", name: "cambiar-contrasena" },
  { route: "/org-chart", name: "organigrama" },
  { route: "/performance", name: "desempeno" },
  { route: "/skills-hub", name: "habilidades" },
  { route: "/lms", name: "aprendizaje" },
  { route: "/admin-center", name: "administracion" },
  { route: "/admin-center/arco", name: "arco" },
  { route: "/admin-center/audit-log", name: "auditoria" },
  { route: "/admin-center/company-settings", name: "configuracion-empresa" },
  { route: "/admin-center/configure-objects", name: "configurar-objetos" },
  { route: "/admin-center/configure-objects/[object]", name: "configurar-objeto", path: () => "/admin-center/configure-objects/location" },
  { route: "/admin-center/login-policy", name: "contrasena-e-inicio" },
  { route: "/admin-center/manage-data", name: "gestionar-datos" },
  { route: "/admin-center/manage-data/[object]", name: "gestionar-datos-objeto", path: () => VALUES },
  { route: "/admin-center/manage-data/[object]/[id]", name: "gestionar-datos-registro", path: reasonRecord },
  { route: "/admin-center/manage-groups", name: "grupos" },
  { route: "/admin-center/manage-roles", name: "roles" },
  { route: "/admin-center/modules", name: "modulos" },
  { route: "/admin-center/notifications", name: "avisos-empresa" },
  { route: "/admin-center/notifications/[event]/[locale]", name: "avisos-empresa-texto", path: () => "/admin-center/notifications/workflow.assigned/es-MX" },
  { route: "/admin-center/picklists", name: "listas" },
  { route: "/admin-center/picklists/[code]", name: "listas-valores", path: () => "/admin-center/picklists/test_state" },
  { route: "/admin-center/rate-limits", name: "limites" },
  { route: "/admin-center/theme", name: "tema", path: neverPublished, then: PUBLISHED_ONCE },
  { route: "/admin-center/theme/assistant", name: "tema-asistente", then: ASSISTANT_STEPS },
  { route: "/admin-center/user-accounts", name: "cuentas" },
  { route: "/admin-center/user-permissions", name: "permisos-usuario" },
  { route: "/admin-center/workflows", name: "workflows" },
  { route: "/admin-center/workflows/[definitionId]", name: "workflow-borrador", path: () => `/admin-center/workflows/${e2eAccounts().vidrio.definitionId}` },
  { route: "/admin-center/workflows/stalled", name: "solicitudes-detenidas" },
];

/** «Aprendizaje» has no license in the demo tenant (seed.sql) and its page sends anyone home: licensed while it is measured. */
const licenseLms = (licensed: boolean) =>
  withDb(async (db) => {
    // Licensed the first time it has no row yet; without the license the row stays, as the platform leaves one (D64).
    await db.query(
      `INSERT INTO public.tenant_modules (tenant_id, module) SELECT $1, 'lms' WHERE $2
       ON CONFLICT (tenant_id, module) DO UPDATE SET licensed = true, enabled = true`,
      [DEMO_TENANT, licensed],
    );
    if (!licensed) await db.query("UPDATE public.tenant_modules SET licensed = false WHERE tenant_id = $1 AND module = 'lms'", [DEMO_TENANT]);
  });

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
