// D60 (#107, option a): what a page renders reaches it once. What a server
// component renders travels in the HTML and again in the inline RSC payload
// (self.__next_f.push); the navigation (D41) and the rows of /employees (D43)
// are client components, so their markup is in the HTML only and the payload
// carries their props. D18 (PR 7c): the theme's <style> (D40) is now a server
// component, so its CSS, the tenant's preset, travels twice (D60's note of PR
// 7c: about 250 B more with gzip) and the client bundle keeps Clean's only. On
// the production image, counted in the raw response of each page:
// - the theme's variables (`--theme-`) exactly twice as many times as the
//   page's <style> elements hold them: the HTML and the payload, no third copy;
// - one "Principal" navigation, not one per width;
// - the markup of the employee cell once per row shown, not again in the payload.
import { expect, test } from "@playwright/test";
import { storageStatePath } from "./support/env";
import { openProtected } from "./support/pages";

const count = (text: string, part: string) => text.split(part).length - 1;
/** The class of the email line in the employee cell (employees-table.tsx); no other element has it. */
const EMAIL_CELL = "text-xs text-fg-subtle wrap-anywhere";

test.describe("cada página lleva su marcado una vez (D60, opción a)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });

  for (const path of ["/dashboard", "/employees"]) {
    test(`tema y navegación una sola vez en ${path}`, async ({ page }) => {
      await openProtected(page, path);
      const response = await page.request.get(path, { maxRedirects: 0 });
      expect(response.status()).toBe(200);
      const body = await response.text();
      const inStyles = await page.evaluate(() => [...document.querySelectorAll("style")].map((s) => s.textContent ?? "").join("").split("--theme-").length - 1);
      expect(inStyles, "the theme's variables in the page's <style>").toBeGreaterThan(100);
      expect(count(body, "--theme-"), "the theme's variables in the response: the HTML and the RSC payload").toBe(2 * inStyles);
      expect(count(body, 'aria-label="Principal"'), "navigations in the response").toBe(1);
    });
  }

  test("las filas de /employees: su marcado solo en el HTML", async ({ page }) => {
    await openProtected(page, "/employees");
    const shown = await page.locator(`[class="${EMAIL_CELL}"]`).count();
    expect(shown, "rows on the page").toBeGreaterThan(0);
    const response = await page.request.get("/employees", { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    expect(count(await response.text(), EMAIL_CELL), "the cell's markup in the response").toBe(shown);
  });
});
