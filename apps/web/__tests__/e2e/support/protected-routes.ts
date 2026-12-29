// D18, D40, D44: the app's (protected) pages as an administrator of the demo tenant opens them, for the suites that walk
// all of them: Glass in its three variants (theme-glass-routes.spec.ts, PR 7f-3) and axe in the six presets
// (axe-walk-*.spec.ts, PR 7i-2). ROUTES and the two pages of MFA, which only a session without its second factor shows
// (mfa-enroll.spec.ts, mfa-step.spec.ts), are the app's whole (protected) tree:
// __tests__/static/glass-route-coverage.test.ts fails when a page is in neither.
import { expect, type Locator, type Page } from "@playwright/test";
import { messages } from "../../../src/lib/i18n/es-MX";
import { GLASS_VARIANTS } from "../../../src/lib/theme/glass-variant";
import { PRESETS } from "../../../src/lib/theme/presets";
import { e2eAccounts } from "./env";
import { withDb } from "./local-stack";
import { openProtected } from "./pages";
import { DEMO_TENANT } from "./tenant-zone";

export interface Route {
  /** The page's folder under app/(protected). */
  route: string;
  /** Its name in the tests' titles and records. */
  name: string;
  /** PR 7i-2: what says the page is this one and not an error, a denial or a skeleton: its <title> and its h1, whole. */
  title: string;
  heading: string;
  /** The address opened, for a page with an id or a code; the route itself without it. */
  path?: () => string | Promise<string>;
  /** PR 7g-3: what the page shows only after a control is used: measured too, from where the walk before it left the page. */
  then?: readonly {
    name: string;
    reach: (page: Page) => Promise<void>;
    /** PR 7i-2: the piece the control leaves on the page, which says the page is still in this state. */
    shows: (page: Page) => Locator;
    /** The sample of Glass the page draws there. */
    sample?: "panel";
  }[];
}

const VALUES = "/admin-center/manage-data/event_reason";

/** The assistant's steps 2 and 3, saving nothing: Glass is chosen, with its variants on the page, and put back before «Siguiente». */
const assistant = messages.themeManager.assistant;
const ASSISTANT_STEPS: Route["then"] = [
  {
    name: "tema-asistente-paso-2",
    sample: "panel",
    shows: (page) => page.locator('input[name="theme-glass-variant"]').first(),
    reach: async (page) => {
      await page.getByRole("button", { name: assistant.next, exact: true }).click();
      await page.getByRole("radio", { name: PRESETS.glass.label, exact: true }).check();
      await expect(page.locator('input[name="theme-glass-variant"]')).toHaveCount(GLASS_VARIANTS.length);
    },
  },
  {
    name: "tema-asistente-paso-3",
    shows: (page) => page.locator('input[name="assistant-mode"]').first(),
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
    shows: (page) => page.getByRole("link", { name: assistant.open, exact: true }),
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

export const ROUTES: readonly Route[] = [
  { route: "/dashboard", name: "inicio", title: "Scalia HR", heading: "Te damos la bienvenida, Irene" },
  { route: "/inbox", name: "mis-pendientes", title: "Mis pendientes · Scalia HR", heading: "Mis pendientes" },
  { route: "/inbox/[requestId]", name: "solicitud", title: "Solicitud · Mis pendientes · Scalia HR", heading: "[e2e] Recorrido con Glass", path: () => `/inbox/${e2eAccounts().vidrio.requestId}` },
  { route: "/employees", name: "empleados", title: "Scalia HR", heading: "Empleados" },
  { route: "/employees/[id]", name: "empleado-detalle", title: "Scalia HR", heading: "Gabriela Morales", path: () => `/employees/${e2eAccounts().accounts.empleada.userId}` },
  { route: "/profile", name: "mi-perfil", title: "Scalia HR", heading: "Mi Perfil" },
  { route: "/profile/appearance", name: "apariencia", title: "Apariencia · Scalia HR", heading: "Apariencia" },
  { route: "/profile/notifications", name: "avisos", title: "Avisos · Scalia HR", heading: "Avisos" },
  { route: "/profile/password", name: "cambiar-contrasena", title: "Cambiar contraseña · Scalia HR", heading: "Cambiar contraseña" },
  { route: "/org-chart", name: "organigrama", title: "Scalia HR", heading: "Organigrama — Gestión de posiciones" },
  { route: "/performance", name: "desempeno", title: "Scalia HR", heading: "Desempeño y Objetivos" },
  { route: "/skills-hub", name: "habilidades", title: "Scalia HR", heading: "Talent Intelligence Hub" },
  { route: "/lms", name: "aprendizaje", title: "Scalia HR", heading: "Formación (LMS)" },
  { route: "/admin-center", name: "administracion", title: "Administración · Scalia HR", heading: "Administración" },
  { route: "/admin-center/arco", name: "arco", title: "Derechos ARCO · Scalia HR", heading: "Derechos ARCO" },
  { route: "/admin-center/audit-log", name: "auditoria", title: "Registro de auditoría · Scalia HR", heading: "Registro de auditoría" },
  { route: "/admin-center/company-settings", name: "configuracion-empresa", title: "Configuración de la empresa · Scalia HR", heading: "Configuración de la empresa" },
  { route: "/admin-center/configure-objects", name: "configurar-objetos", title: "Configurar objetos · Scalia HR", heading: "Configurar objetos" },
  { route: "/admin-center/configure-objects/[object]", name: "configurar-objeto", title: "Configurar objetos · Scalia HR", heading: "Configurar Ubicación", path: () => "/admin-center/configure-objects/location" },
  { route: "/admin-center/login-policy", name: "contrasena-e-inicio", title: "Contraseña e inicio de sesión · Scalia HR", heading: "Contraseña e inicio de sesión" },
  { route: "/admin-center/manage-data", name: "gestionar-datos", title: "Gestionar datos · Scalia HR", heading: "Gestionar datos" },
  { route: "/admin-center/manage-data/[object]", name: "gestionar-datos-objeto", title: "Gestionar datos · Scalia HR", heading: "Motivos del evento", path: () => VALUES },
  { route: "/admin-center/manage-data/[object]/[id]", name: "gestionar-datos-registro", title: "Gestionar datos · Scalia HR", heading: "[e2e] Prueba de guardado con datos demo", path: reasonRecord },
  { route: "/admin-center/manage-groups", name: "grupos", title: "Scalia HR", heading: "Grupos de permiso" },
  { route: "/admin-center/manage-roles", name: "roles", title: "Scalia HR", heading: "Permisos por rol" },
  { route: "/admin-center/modules", name: "modulos", title: "Módulos activos · Scalia HR", heading: "Módulos activos" },
  { route: "/admin-center/notifications", name: "avisos-empresa", title: "Avisos de la empresa · Scalia HR", heading: "Avisos de la empresa" },
  { route: "/admin-center/notifications/[event]/[locale]", name: "avisos-empresa-texto", title: "Avisos de la empresa · Scalia HR", heading: "Texto de «Solicitudes por aprobar» en español (México)", path: () => "/admin-center/notifications/workflow.assigned/es-MX" },
  { route: "/admin-center/picklists", name: "listas", title: "Picklist Center · Scalia HR", heading: "Picklist Center" },
  { route: "/admin-center/picklists/[code]", name: "listas-valores", title: "Picklist Center · Scalia HR", heading: "Estado de prueba", path: () => "/admin-center/picklists/test_state" },
  { route: "/admin-center/rate-limits", name: "limites", title: "Límites de solicitudes · Scalia HR", heading: "Límites de solicitudes" },
  { route: "/admin-center/theme", name: "tema", title: "Tema · Scalia HR", heading: "Tema", path: neverPublished, then: PUBLISHED_ONCE },
  { route: "/admin-center/theme/assistant", name: "tema-asistente", title: "Asistente de Tema · Scalia HR", heading: "Asistente de Tema", then: ASSISTANT_STEPS },
  { route: "/admin-center/user-accounts", name: "cuentas", title: "Cuentas de usuario · Scalia HR", heading: "Cuentas de usuario" },
  { route: "/admin-center/user-permissions", name: "permisos-usuario", title: "Scalia HR", heading: "Permisos de usuario" },
  { route: "/admin-center/workflows", name: "workflows", title: "Workflows · Scalia HR", heading: "Workflows" },
  { route: "/admin-center/workflows/[definitionId]", name: "workflow-borrador", title: "Workflows · Scalia HR", heading: "[e2e] Recorrido con Glass", path: () => `/admin-center/workflows/${e2eAccounts().vidrio.definitionId}` },
  { route: "/admin-center/workflows/stalled", name: "solicitudes-detenidas", title: "Solicitudes detenidas · Scalia HR", heading: "Solicitudes detenidas" },
];

/** «Aprendizaje» has no license in the demo tenant (seed.sql) and its page sends anyone home: licensed while it is measured. */
export const licenseLms = (licensed: boolean) =>
  withDb(async (db) => {
    // Licensed the first time it has no row yet; without the license the row stays, as the platform leaves one (D64).
    await db.query(
      `INSERT INTO public.tenant_modules (tenant_id, module) SELECT $1, 'lms' WHERE $2
       ON CONFLICT (tenant_id, module) DO UPDATE SET licensed = true, enabled = true`,
      [DEMO_TENANT, licensed],
    );
    if (!licensed) await db.query("UPDATE public.tenant_modules SET licensed = false WHERE tenant_id = $1 AND module = 'lms'", [DEMO_TENANT]);
  });
