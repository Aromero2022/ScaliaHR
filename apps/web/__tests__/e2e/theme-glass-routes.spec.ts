// D18 + D40, PR 7f-3 (the loop's points 11 to 13 and the user's answers of 2026-12-25): Glass on every protected page
// of the app, in its three variants («Panel», «Tarjetas», «Intenso»), in light and dark, at 360, 768 and 1280 px, over
// the image that is worst in each mode (WORST_IMAGE, support/glass.ts; theme-glass.spec.ts proves it on its three
// pages). On each: the layer is the variant's and nothing else is translucent; every text, icon and boundary of a
// control is measured on the pixels behind it; none sits straight on the background; and the variant moves nothing.
// A page is loaded once and measured 18 times (walkGlass). ROUTES and the two pages of MFA, which only a session
// without its second factor shows (mfa-enroll.spec.ts, mfa-step.spec.ts), are the app's whole (protected) tree:
// __tests__/static/glass-route-coverage.test.ts fails when a page is in neither.
// The suite signs in with its own administrator (D66): many of these pages spend the reader's «api» bucket.
import { expect, test } from "@playwright/test";
import { e2eAccounts, storageStatePath } from "./support/env";
import { walkGlass } from "./support/glass";
import { withDb } from "./support/local-stack";
import { openProtected, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";

interface Route {
  /** The page's folder under app/(protected). */
  route: string;
  /** Its name in the tests' titles and records. */
  name: string;
  /** The address opened, for a page with an id or a code; the route itself without it. */
  path?: () => string | Promise<string>;
}

const VALUES = "/admin-center/manage-data/event_reason";

/** The record of «Motivo del evento» the setup creates for the run (E2E_DEMO, scripts/e2e-accounts.mjs). */
async function reasonRecord(): Promise<string> {
  const { rows } = await withDb((db) =>
    db.query<{ id: string }>("SELECT id FROM public.event_reasons WHERE tenant_id = $1 AND code = $2 AND deleted_at IS NULL", [DEMO_TENANT, e2eAccounts().demo.reasonCode]),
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
  { route: "/admin-center/theme", name: "tema" },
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

test.describe("Glass en las páginas protegidas, en sus tres variantes (D18, D40, PR 7f-3)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("adminVidrio")) });

  for (const target of ROUTES) {
    test(`${target.name}: «Panel», «Tarjetas» e «Intenso» en claro y oscuro a 360, 768 y 1280 px, sobre la imagen peor de cada modo`, async ({ page }) => {
      // One load and 18 measures.
      test.setTimeout(240_000);
      const lms = target.route === "/lms";
      if (lms) await licenseLms(true);
      try {
        const problems = watchPage(page);
        await openProtected(page, target.path ? await target.path() : target.route);
        expect(await walkGlass(page, target.route, target.name)).toEqual([]);
        expect(problems()).toEqual([]);
      } finally {
        if (lms) await licenseLms(false);
      }
    });
  }
});
