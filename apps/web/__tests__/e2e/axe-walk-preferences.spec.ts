// D40, D44 (PR 7i-2): axe on every protected page at the 3 widths, in Clean, light, with the letter «Muy grande» and with the density «Compacta» (the user's decision 4).
// The pages, the looks and the proof that each scan is of the page it names are support/axe-walk.ts's. With the walk's
// administrator (D66): Irene Valdés (e38), as theme-glass-routes.spec.ts; the files of the walk never run at once.
import { test } from "@playwright/test";
import { describeAxeWalk } from "./support/axe-walk";
import { e2eAccounts, storageStatePath } from "./support/env";

test.use({ storageState: async ({}, provide) => provide(storageStatePath("adminVidrio")) });

describeAxeWalk("axe-walk-preferences.spec.ts", () => e2eAccounts().accounts.adminVidrio.userId);
