// D40, D44 (PR 7i-2, the user's decisions 2, 3 and 4 of 2026-12-28): axe on every protected page of the app
// (support/protected-routes.ts), at the 3 widths, in the 6 presets × 4 modes; in Clean, light, with the letter «Muy
// grande» and with the density «Compacta»; and in Glass with «Reducir transparencia», in the 4 modes. A page is loaded
// once and scanned as it stands; the preset is swapped in the browser (support/theme.ts), as theme-presets.spec.ts
// does. Before every scan the page is proved to be the one named: its address, its <title>, its h1 and, for what a
// control shows, that piece itself, with no loading skeleton, no alert in it and no stored preference but the one the
// scan names. A denied page or one still loading has another h1 or none, and a page one of whose reads failed keeps
// its h1 but says so in an alert (LoadError), so none of them can pass as a clean scan.
//
// The walk is cut into files (WALK) because a file runs whole in one CI shard: scripts/e2e-shard-plan.mjs spreads
// them by their seconds. This module names no account: each spec signs in with the walk's administrator (D66) and
// says whose stored preferences the walk may write.
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { DisplayPreferences } from "../../../src/lib/preferences/display";
import { PRESETS } from "../../../src/lib/theme/presets";
import { PRESET_IDS, type PresetId } from "../../../src/lib/theme/tokens";
import { wcagViolations } from "./axe";
import { setStoredPreferences } from "./display-preferences";
import { HEIGHTS, WIDTHS, openProtected } from "./pages";
import { ROUTES, licenseLms, type Route } from "./protected-routes";
import { MODES, applyPreset, setMode, type Mode } from "./theme";

/** A choice of «Apariencia» the walk stores for the person before it opens a page, and what it leaves on <html>. */
export interface Preference {
  name: string;
  stored: Partial<DisplayPreferences>;
  attribute: readonly [name: string, value: string];
}

/** The user's decision 4: the largest letter and the tightest density, each on its own. */
export const FONT_AND_DENSITY: readonly Preference[] = [
  { name: "letra muy grande", stored: { fontSize: "extra_large" }, attribute: ["data-font-size", "extra_large"] },
  { name: "densidad compacta", stored: { density: "compact" }, attribute: ["data-density", "compact"] },
];
/** «Reducir transparencia», which only Glass shows a difference with. */
export const REDUCED_TRANSPARENCY: Preference = { name: "transparencia reducida", stored: { transparency: "reduce" }, attribute: ["data-transparency", "reduce"] };

/** How a page is scanned: the preset, the mode and, for some, a stored preference. */
export interface Look {
  preset: PresetId;
  mode: Mode;
  wears?: Preference;
}

/** The 6 presets × the 4 modes, with nothing stored. */
export const PRESET_LOOKS: readonly Look[] = PRESET_IDS.flatMap((preset) => MODES.map((mode) => ({ preset, mode })));
const preferenceLooks = (wears: Preference): readonly Look[] => [{ preset: "clean", mode: MODES[0], wears }];
const REDUCED_LOOKS: readonly Look[] = MODES.map((mode) => ({ preset: "glass", mode, wears: REDUCED_TRANSPARENCY }));

/** A part of the walk: pages and how each is scanned. Every look of a part wears the same preference, or none. */
export interface WalkPart {
  title: string;
  routes: readonly Route[];
  looks: readonly Look[];
}

/** The files the 6 presets × 4 modes are cut into: a page is always whole in one of them. */
export const PRESET_FILES = 6;

/** Every file of the walk and its parts. __tests__/static/axe-walk-coverage.test.ts fails when a combination is in none. */
export const WALK: Readonly<Record<string, readonly WalkPart[]>> = {
  ...Object.fromEntries(
    Array.from({ length: PRESET_FILES }, (_, file) => [
      `axe-walk-${file + 1}.spec.ts`,
      [{ title: `los 6 presets × 4 modos (${file + 1} de ${PRESET_FILES})`, routes: ROUTES.filter((_, i) => i % PRESET_FILES === file), looks: PRESET_LOOKS }],
    ]),
  ),
  "axe-walk-preferences.spec.ts": FONT_AND_DENSITY.map((wears) => ({ title: `Clean claro con ${wears.name}`, routes: ROUTES, looks: preferenceLooks(wears) })),
  "axe-walk-reduced-transparency.spec.ts": [{ title: "Glass con transparencia reducida × 4 modos", routes: ROUTES, looks: REDUCED_LOOKS }],
};

/** The pages a route is scanned as: itself and what it shows after each of its controls. */
export const statesOf = (route: Route): readonly string[] => [route.name, ...(route.then ?? []).map((step) => step.name)];

/** A scan's name in the report: the page, the width and the look. Each is one scan of the walk and no other. */
export const scanName = (state: string, width: number, look: Look): string =>
  `recorrido ${state} ${width}px: preset ${look.preset} (${look.mode.name})${look.wears ? `, ${look.wears.name}` : ""}`;

/** Every scan some parts run, by its name: each page of each part, at every width, in each of the part's looks. */
export const scansOfParts = (parts: readonly WalkPart[], widths: readonly number[] = WIDTHS): string[] =>
  parts.flatMap((part) => part.routes.flatMap((route) => statesOf(route).flatMap((state) => widths.flatMap((width) => part.looks.map((look) => scanName(state, width, look))))));

interface State {
  name: string;
  path: string;
  title: string;
  heading: string;
  shows?: (page: Page) => Locator;
}

/** The attribute each stored preference shows on <html> (lib/preferences/display.ts): the walk's own and reduced motion, which it never stores. */
const PREFERENCE_ATTRIBUTES = [...[...FONT_AND_DENSITY, REDUCED_TRANSPARENCY].map((preference) => preference.attribute[0]), "data-motion"];

/** The page is the one the scan names, whole: its address, title and h1, its own piece, the preference and no other, nothing loading and no read of it failed. */
async function expectRightPage(page: Page, state: State, look: Look, scan: string): Promise<void> {
  expect(new URL(page.url()).pathname, `${scan}: the address`).toBe(state.path);
  await expect(page, `${scan}: the page's title`).toHaveTitle(state.title);
  await expect(page.locator("main h1"), `${scan}: the page's h1`).toHaveText([state.heading]);
  await expect(page.locator(".skeleton-region"), `${scan}: nothing is loading`).toHaveCount(0);
  if (state.shows) await expect(state.shows(page), `${scan}: what the control shows`).toBeVisible();
  const alerts = await page.getByRole("main").getByRole("alert").allInnerTexts();
  expect(alerts.filter((text) => text.trim() !== ""), `${scan}: alerts on a page just opened`).toEqual([]);
  for (const attribute of PREFERENCE_ATTRIBUTES) {
    if (attribute === look.wears?.attribute[0]) await expect(page.locator("html"), `${scan}: the stored preference`).toHaveAttribute(attribute, look.wears.attribute[1]);
    else await expect(page.locator("html"), `${scan}: no other stored preference`).not.toHaveAttribute(attribute);
  }
}

/** Scans the page as it stands at every width and look. Returns how many scans ran; the failing ones go to `problems`. */
async function scanState(page: Page, state: State, looks: readonly Look[], problems: string[]): Promise<number> {
  let scans = 0;
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: HEIGHTS[width] });
    let wearing: PresetId | undefined;
    for (const look of looks) {
      const preset = PRESETS[look.preset];
      if (wearing !== look.preset) await applyPreset(page, preset);
      wearing = look.preset;
      await setMode(page, preset, look.mode);
      const scan = scanName(state.name, width, look);
      await expectRightPage(page, state, look, scan);
      problems.push(...(await wcagViolations(page, scan)).map((violation) => `${scan}: ${violation}`));
      scans++;
    }
  }
  // As the server sent it, for the control the next state is reached with.
  await applyPreset(page, PRESETS.clean);
  await setMode(page, PRESETS.clean, MODES[0]);
  return scans;
}

/**
 * The tests of one file of the walk: one for each of its pages, in each of its parts.
 * @param file the spec's own name, a key of WALK
 * @param person the id of the account the spec signs in with, whose stored preferences a part may write and then clears
 */
export function describeAxeWalk(file: string, person: () => string): void {
  const parts = WALK[file];
  if (!parts) throw new Error(`${file} is no file of the walk`);
  for (const part of parts) {
    test.describe(`Recorrido con axe: ${part.title} (D40, D44, PR 7i-2)`, () => {
      const wears = part.looks[0]?.wears;
      if (part.looks.some((look) => look.wears !== wears)) throw new Error(`${file}: the looks of «${part.title}» do not wear the same preference`);
      if (wears) {
        test.beforeAll(() => setStoredPreferences(person(), wears.stored));
        test.afterAll(() => setStoredPreferences(person(), null));
      }
      // After the test and not inside it: a test that ran out of time still gives the licence back.
      let licensed = false;
      test.afterEach(async () => {
        if (!licensed) return;
        licensed = false;
        await licenseLms(false);
      });
      for (const target of part.routes) {
        const states = statesOf(target);
        test(`${states.join(", ")}: axe en ${WIDTHS.length} anchos × ${part.looks.length}`, async ({ page }) => {
          test.setTimeout(60_000 + states.length * WIDTHS.length * part.looks.length * 4_000);
          const problems: string[] = [];
          let scans = 0;
          if (target.route === "/lms") {
            licensed = true;
            await licenseLms(true);
          }
          try {
            const path = target.path ? await target.path() : target.route;
            await openProtected(page, path);
            scans += await scanState(page, { name: target.name, path, title: target.title, heading: target.heading }, part.looks, problems);
            for (const step of target.then ?? []) {
              await step.reach(page);
              scans += await scanState(page, { name: step.name, path, title: target.title, heading: target.heading, shows: step.shows }, part.looks, problems);
            }
          } catch (error) {
            // What axe had already found is not lost behind the check that stopped the walk.
            if (problems.length === 0) throw error;
            throw new Error(`${error instanceof Error ? error.message : String(error)}\naxe WCAG violations before it:\n${problems.join("\n")}`, { cause: error });
          }
          expect(problems, "axe WCAG violations").toEqual([]);
          expect(scans, "scans of this page").toBe(states.length * WIDTHS.length * part.looks.length);
        });
      }
    });
  }
}
