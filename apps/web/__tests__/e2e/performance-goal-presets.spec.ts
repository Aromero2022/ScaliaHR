// D18, PR 7d-2 (the user's answer 11 of 2026-12-19, and the one of the same
// day on «enviado vacío»): «Nuevo Objetivo» in the 6 presets × 4 modes at 360
// and 1280 px, the presets swapped in place (support/theme.ts), in three
// states of the one dialog:
// 1. open;
// 2. sent empty: the three required fields stop it in the browser (native
//    validation), so no Server Action leaves the page, the focus goes to
//    «Título», and the browser's bubble is not part of the page;
// 3. sent with a title of only spaces and both dates: the browser lets it
//    through, zod refuses it, and «El título es obligatorio» is on the page
//    (role="alert"). That costs one write token per width; nothing is saved.
// dialogs.spec.ts keeps the keyboard and the focus trap of this dialog.
import { expect, test } from "@playwright/test";
import { messages } from "../../src/lib/i18n/es-MX";
import { CreateGoalSchema } from "../../src/lib/validations/performance";
import { storageStatePath } from "./support/env";
import { withDb } from "./support/local-stack";
import { HEIGHTS, openProtected, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";
import { axeEveryPreset } from "./support/theme";

const d = messages.performance.goalDialog;
const START = "2026-01-01";
const END = "2026-12-31";
/** zod's own message for a title of only spaces (validations/performance.ts), the one the dialog must show. */
const titleRequired = CreateGoalSchema.safeParse({ title: "   ", period_start: START, period_end: END }).error?.issues.find((i) => i.path[0] === "title")?.message;
if (!titleRequired) throw new Error("CreateGoalSchema accepts a title of only spaces");
const TITLE_REQUIRED: string = titleRequired;

/** Every goal of the demo company: a run that sent the form must leave as many as it found. */
async function goalCount(): Promise<number> {
  const { rows } = await withDb((db) => db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.performance_goals WHERE tenant_id = $1", [DEMO_TENANT]));
  return rows[0]!.n;
}

test.describe("«Nuevo Objetivo» en cada preset: abierto, enviado vacío y con un error de la app (D18, PR 7d-2)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

  for (const width of [360, 1280] as const) {
    test(`a ${width} px: axe en los 6 presets y los 4 modos`, async ({ page }) => {
      // 3 states × 24 scans.
      test.setTimeout(300_000);
      const problems = watchPage(page);
      const sent: string[] = [];
      page.on("request", (request) => {
        if (request.headers()["next-action"]) sent.push(request.url());
      });
      const before = await goalCount();
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await openProtected(page, "/performance");

      const opener = page.getByRole("button", { name: messages.performance.newGoal, exact: true });
      await opener.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: d.title });
      await expect(dialog).toBeVisible();
      await axeEveryPreset(page, `«Nuevo Objetivo» abierto ${width} px`, () => expect(dialog).toBeVisible());

      // Sent empty: the browser stops it before the form's submit event.
      const title = dialog.getByRole("textbox", { name: d.fields.title, exact: true });
      const submit = dialog.getByRole("button", { name: d.submit, exact: true });
      await submit.focus();
      await page.keyboard.press("Enter");
      await expect(title).toBeFocused();
      // The fields the browser holds back, in the form's order (the <form> itself matches :invalid too, and has no name).
      const invalid = await dialog.evaluate((el) => [...el.querySelectorAll(":invalid")].map((f) => f.getAttribute("name")).filter(Boolean));
      expect(invalid, "the fields the browser holds back").toEqual(["title", "period_start", "period_end"]);
      expect(sent, "no Server Action for an empty form").toEqual([]);
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      await axeEveryPreset(page, `«Nuevo Objetivo» enviado vacío ${width} px`, async () => {
        await expect(dialog).toBeVisible();
        await expect(title).toBeFocused();
      });

      // Only spaces in the title, both dates filled: zod answers, and its message is on the page.
      await title.fill("   ");
      // By role and accessible name, like «Título»: the visible label also carries the required "*".
      await dialog.getByRole("textbox", { name: d.fields.start, exact: true }).fill(START);
      await dialog.getByRole("textbox", { name: d.fields.end, exact: true }).fill(END);
      await submit.focus();
      await page.keyboard.press("Enter");
      const alert = dialog.getByRole("alert");
      await expect(alert).toHaveText(TITLE_REQUIRED);
      expect(sent, "one Server Action, refused").toHaveLength(1);
      await axeEveryPreset(page, `«Nuevo Objetivo» con el error de la app ${width} px`, () => expect(alert).toHaveText(TITLE_REQUIRED));

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      expect(await goalCount(), "no goal was saved").toBe(before);
      expect(problems()).toEqual([]);
    });
  }
});
