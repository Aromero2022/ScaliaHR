// /skills-hub and its team. The page asked can(…, "check-any") whether to show
// «Mi Equipo», and can() took "check-any" as the id of a person: for a manager
// whose permission reaches their direct reports, the database answered 22P02
// and the page failed. It now asks canAny(). The manager (Pedro Sánchez) sees
// his direct reports and opens one with the keyboard; the employee, whose
// permission only reaches herself, gets no team. axe on both.
import { expect, test, type Browser } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { storageStatePath } from "./support/env";
import { openProtected, watchPage } from "./support/pages";

/**
 * Pedro Sánchez's direct reports in the seed, as «Mi Equipo» lists them (by name), except Patricia Castro: she is
 * the harness's job-change employee (E2E_DEMO.jobChangeEmployeeId), and «Cambio de puesto» saves her new record
 * without the manager the dialog does not prefill, so she leaves the team until the e2e cleanup restores her
 * record. Whether she is listed depends on which specs ran before this one; the other three are always listed.
 */
const REPORTS = ["Fernando Ruiz", "Gabriela Morales", "Roberto García"];

async function signedIn(browser: Browser, person: "empleada" | "jefe") {
  const context = await browser.newContext({ storageState: storageStatePath(person) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

test.describe("Talent Intelligence Hub", () => {
  test("el jefe ve «Mi Equipo» con sus reportes directos y abre uno con el teclado; axe", async ({ browser }) => {
    const { page, problems, done } = await signedIn(browser, "jefe");
    try {
      await openProtected(page, "/skills-hub");
      await expect(page.getByRole("heading", { level: 1, name: "Talent Intelligence Hub" })).toBeVisible();
      await expect(page.getByText("Reportes Directos")).toBeVisible();

      const team = page.getByRole("button", { name: "Mi Equipo" });
      await team.focus();
      await page.keyboard.press("Enter");
      const members = page.getByRole("button", { name: new RegExp(`(${REPORTS.join("|")})`) });
      await expect(members).toHaveCount(REPORTS.length);
      for (const name of REPORTS) await expect(page.getByText(name, { exact: true })).toBeVisible();
      await expect(page.getByText("No tienes reportes directos registrados.")).toHaveCount(0);

      const first = members.first();
      await first.focus();
      await page.keyboard.press("Enter");
      // The member's skills (or the note that there are none) open below the button.
      await expect(first.locator("xpath=following-sibling::div")).toBeVisible();

      await expectNoWcagViolations(page, "skills-hub, jefe, Mi Equipo");
      expect(problems()).toEqual([]);
    } finally {
      await done();
    }
  });

  test("la empleada, cuyo permiso solo la alcanza a ella, no ve «Mi Equipo»; axe", async ({ browser }) => {
    const { page, problems, done } = await signedIn(browser, "empleada");
    try {
      await openProtected(page, "/skills-hub");
      await expect(page.getByRole("button", { name: "Radar de Competencias" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Catálogo de Habilidades" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Mi Equipo" })).toHaveCount(0);
      await expect(page.getByText("Reportes Directos")).toHaveCount(0);
      await expectNoWcagViolations(page, "skills-hub, empleada");
      expect(problems()).toEqual([]);
    } finally {
      await done();
    }
  });
});
