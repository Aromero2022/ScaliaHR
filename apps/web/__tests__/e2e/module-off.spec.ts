// D64 (Phase 11, PR 3d): what the employee sees with a module off, and that it is all back when it is on again. The
// six pages of the modules go to the Inicio, /lms/launch answers 404, and the Inicio and the profile leave out the
// goals, scores and feedback of Desempeño: nothing is deleted. The switches are written in the database, as the
// platform's: the screen that turns a module off is admin-modules.spec.ts's, «Aprendizaje» has no license in the demo
// and EC can never be off (decision 2), so its flag is forced past the guard to prove its three pages too. axe runs on
// what is left; the screenshots go to captures/modulo-apagado at 360 and 1280 px. The tests are serial;
// scripts/e2e-accounts.mjs puts all of it back before and after the run.
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { withDb } from "./support/local-stack";
import { HEIGHTS, captureFullPage, layoutProblems, openProtected, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";

const NO_PROBLEMS = { horizontalScroll: 0, clipped: [], spilled: [], overlaps: [], offscreen: [], unreachable: [] };

const setEnabled = (module: "pmgm" | "tih", on: boolean) =>
  withDb(async (db) => {
    const { rowCount } = await db.query("UPDATE public.tenant_modules SET enabled = $3 WHERE tenant_id = $1 AND module = $2::public.tenant_module AND licensed", [DEMO_TENANT, module, on]);
    if (rowCount !== 1) throw new Error(`${module} is not licensed in the demo tenant`);
  });

/** «Aprendizaje»'s license, which the demo does not have: without it the row stays, as the platform leaves one. */
const licenseLms = (on: boolean) =>
  withDb((db) =>
    on
      ? db.query(
          `INSERT INTO public.tenant_modules (tenant_id, module) VALUES ($1, 'lms')
           ON CONFLICT (tenant_id, module) DO UPDATE SET licensed = true, enabled = true`,
          [DEMO_TENANT],
        )
      : db.query("UPDATE public.tenant_modules SET licensed = false WHERE tenant_id = $1 AND module = 'lms' AND licensed", [DEMO_TENANT]),
  );

/** Past D64's guard, for this one UPDATE and this session only (as forceEcFlag of the integration tests). */
const forceEc = (on: boolean) =>
  withDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SET LOCAL session_replication_role = replica");
    await db.query("UPDATE public.tenants SET is_ec_active = $2 WHERE id = $1", [DEMO_TENANT, on]);
    await db.query("COMMIT");
  });

async function employee(browser: Browser) {
  const context = await browser.newContext({ storageState: storageStatePath("empleada") });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

async function goesHome(page: Page, route: string) {
  await page.goto(route);
  await expect(page, `${route} with its module off`).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("heading", { level: 1, name: /^Te damos la bienvenida/ })).toBeVisible();
}

const launchStatus = async (page: Page) => (await page.request.get("/lms/launch", { maxRedirects: 0 })).status();

test.describe.serial("Un módulo apagado (D64, PR 3d)", () => {
  test.beforeAll(async () => {
    const { accounts, moduleOff } = e2eAccounts();
    const { userId } = accounts.empleada;
    await withDb(async (db) => {
      await db.query(
        `INSERT INTO public.performance_goals (tenant_id, user_id, title, period_start, period_end)
         VALUES ($1, $2, $3, '2026-10-01', '2027-12-31')`,
        [DEMO_TENANT, userId, moduleOff.goal],
      );
      await db.query("INSERT INTO public.continuous_feedbacks (tenant_id, author_id, subject_id, content) VALUES ($1, $2, $3, $4)", [
        DEMO_TENANT,
        accounts.jefe.userId,
        userId,
        moduleOff.feedback,
      ]);
      await db.query("UPDATE public.users SET performance_score = $3, potential_score = $4 WHERE tenant_id = $1 AND id = $2", [
        DEMO_TENANT,
        userId,
        moduleOff.performance,
        moduleOff.potential,
      ]);
    });
  });

  test.afterAll(async () => {
    const { accounts, moduleOff } = e2eAccounts();
    await setEnabled("pmgm", true);
    await setEnabled("tih", true);
    await forceEc(true);
    await licenseLms(false);
    await withDb(async (db) => {
      await db.query("DELETE FROM public.performance_goals WHERE tenant_id = $1 AND title = $2", [DEMO_TENANT, moduleOff.goal]);
      await db.query("DELETE FROM public.continuous_feedbacks WHERE tenant_id = $1 AND content = $2", [DEMO_TENANT, moduleOff.feedback]);
      await db.query("UPDATE public.users SET performance_score = NULL, potential_score = NULL WHERE tenant_id = $1 AND id = $2", [DEMO_TENANT, accounts.empleada.userId]);
    });
  });

  test("las 6 páginas llevan al Inicio, /lms/launch responde 404, y todo vuelve al encender", async ({ browser }) => {
    test.setTimeout(180_000);
    const { page, problems, done } = await employee(browser);
    const modules = [
      { off: () => setEnabled("pmgm", false), on: () => setEnabled("pmgm", true), routes: { "/performance": "Desempeño y Objetivos" } },
      { off: () => setEnabled("tih", false), on: () => setEnabled("tih", true), routes: { "/skills-hub": "Talent Intelligence Hub" } },
      { off: () => licenseLms(false), on: () => licenseLms(true), routes: { "/lms": "Formación (LMS)" } },
      {
        off: () => forceEc(false),
        on: () => forceEc(true),
        routes: {
          "/employees": "Empleados",
          [`/employees/${e2eAccounts().accounts.empleada.userId}`]: "Gabriela Morales",
          "/org-chart": "Organigrama — Gestión de posiciones",
        },
      },
    ];
    try {
      expect(modules.flatMap((m) => Object.keys(m.routes))).toHaveLength(6);
      for (const { off, on, routes } of modules) {
        await off();
        for (const route of Object.keys(routes)) await goesHome(page, route);
        if ("/lms" in routes) expect(await launchStatus(page)).toBe(404);
        await on();
        for (const [route, heading] of Object.entries(routes)) {
          await openProtected(page, route);
          await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
        }
      }
      expect(problems()).toEqual([]);
    } finally {
      await done();
    }
  });

  test("Inicio y Perfil sin los datos de Desempeño, con axe y capturas, y de vuelta al encenderlo", async ({ browser }) => {
    test.setTimeout(180_000);
    const { moduleOff } = e2eAccounts();
    const { page, problems, done } = await employee(browser);
    const screens = [
      {
        route: "/dashboard",
        name: "inicio",
        kept: "Mi Información",
        texts: ["Mis Objetivos (PMGM)", moduleOff.goal, "Calificación de desempeño", "Calificación de potencial"],
      },
      { route: "/profile", name: "perfil", kept: "Datos Personales", texts: ["Revisión de talento (9-Box)", "Feedback Recibido", moduleOff.feedback] },
    ];
    try {
      for (const state of ["encendido", "apagado", "de-vuelta"] as const) {
        const on = state !== "apagado";
        await setEnabled("pmgm", on);
        for (const { route, name, kept, texts } of screens) {
          for (const width of [360, 1280] as const) {
            await page.setViewportSize({ width, height: HEIGHTS[width] });
            await openProtected(page, route);
            const main = page.getByRole("main");
            await expect(main.getByText(kept).first()).toBeVisible();
            for (const text of texts) {
              if (on) await expect(main.getByText(text).first(), `${text} in ${route}, ${state}`).toBeVisible();
              else await expect(main.getByText(text), `${text} in ${route}, ${state}`).toHaveCount(0);
            }
            if (state === "de-vuelta") continue;
            expect(await layoutProblems(page), `${route} at ${width} px, ${state}`).toEqual(NO_PROBLEMS);
            await expectNoWcagViolations(page, `módulo ${state}: ${name} a ${width} px`);
            await captureFullPage(page, path.join(artifactsDir(), "captures", "modulo-apagado", `${name}-${state}-${width}.png`));
          }
        }
      }
      expect(problems()).toEqual([]);
    } finally {
      await done();
    }
  });
});
