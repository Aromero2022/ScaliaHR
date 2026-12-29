import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { WCAG_TAGS } from "../e2e/support/axe";
import { FONT_AND_DENSITY, PRESET_LOOKS, REDUCED_TRANSPARENCY, WALK, scansOfParts, statesOf, type WalkPart } from "../e2e/support/axe-walk";
import { WIDTHS } from "../e2e/support/pages";
import { ROUTES } from "../e2e/support/protected-routes";
import { MODES } from "../e2e/support/theme";
import { PRESET_IDS } from "../../src/lib/theme/tokens";

/**
 * D40, D44 (PR 7i-2, the user's decisions 2, 3 and 4 of 2026-12-28): the walk with axe scans every protected page at
 * the 3 widths in the 6 presets × 4 modes, in Clean light with the letter «Muy grande» and with the density
 * «Compacta», and in Glass with «Reducir transparencia» in the 4 modes. The scans every file of the walk runs
 * (support/axe-walk.ts) are compared, one by one, with the list written here from the decisions: this fails when a
 * page, a preset, a mode, a width or a combination of a preference is lost, when a file of the walk is gone or leaves
 * a test out, and when axe's policy is narrowed. That every protected page is in ROUTES is glass-route-coverage.test.ts's.
 */
const E2E = path.resolve(__dirname, "../e2e");

// The decisions, written out: nothing here is read from the walk.
const WIDTHS_DECIDED = [360, 768, 1280];
const PRESETS_DECIDED = ["clean", "glass", "soft", "midnight", "editorial", "bento"];
const MODES_DECIDED = ["claro", "oscuro", "alto contraste claro", "alto contraste oscuro"];
const PREFERENCES_DECIDED = ["letra muy grande", "densidad compacta"];
const STATES = ROUTES.flatMap((route) => [route.name, ...(route.then ?? []).map((step) => step.name)]);

const each = <A, B>(as: readonly A[], bs: readonly B[]): [A, B][] => as.flatMap((a) => bs.map((b): [A, B] => [a, b]));
const EXPECTED = each(STATES, WIDTHS_DECIDED).flatMap(([state, width]) => [
  ...each(PRESETS_DECIDED, MODES_DECIDED).map(([preset, mode]) => `recorrido ${state} ${width}px: preset ${preset} (${mode})`),
  ...PREFERENCES_DECIDED.map((preference) => `recorrido ${state} ${width}px: preset clean (claro), ${preference}`),
  ...MODES_DECIDED.map((mode) => `recorrido ${state} ${width}px: preset glass (${mode}), transparencia reducida`),
]);

const ALL_PARTS = Object.values(WALK).flat();
/** What the walk misses of the expected scans, what it runs beyond them, and what it runs twice. */
function compare(parts: readonly WalkPart[], widths?: readonly number[]) {
  const scans = scansOfParts(parts, widths);
  return {
    lost: EXPECTED.filter((scan) => !scans.includes(scan)).length,
    extra: scans.filter((scan) => !EXPECTED.includes(scan)).length,
    twice: scans.length - new Set(scans).size,
  };
}

describe("the walk with axe covers every page, preset, mode, width and preference (D40, D44, PR 7i-2)", () => {
  it("walks the 38 routes and their 3 further states, with the values the decisions name", () => {
    expect(ROUTES).toHaveLength(38);
    expect(STATES).toHaveLength(41);
    expect(new Set(STATES).size).toBe(41);
    expect(ROUTES.flatMap(statesOf)).toEqual(STATES);
    expect([...WIDTHS]).toEqual(WIDTHS_DECIDED);
    expect([...PRESET_IDS].sort()).toEqual([...PRESETS_DECIDED].sort());
    expect(MODES.map((mode) => mode.name)).toEqual(MODES_DECIDED);
    expect(MODES.map((mode) => `${mode.colorScheme} ${mode.contrast}`)).toEqual(["light no-preference", "dark no-preference", "light more", "dark more"]);
    expect(PRESET_LOOKS).toHaveLength(24);
    expect(FONT_AND_DENSITY.map((p) => [p.name, p.stored, p.attribute])).toEqual([
      ["letra muy grande", { fontSize: "extra_large" }, ["data-font-size", "extra_large"]],
      ["densidad compacta", { density: "compact" }, ["data-density", "compact"]],
    ]);
    expect([REDUCED_TRANSPARENCY.name, REDUCED_TRANSPARENCY.stored, REDUCED_TRANSPARENCY.attribute]).toEqual(["transparencia reducida", { transparency: "reduce" }, ["data-transparency", "reduce"]]);
  });

  it("runs each of the 3,690 scans once: 2,952 of the presets, 246 of the letter and the density, 492 of the reduced transparency", () => {
    expect(EXPECTED).toHaveLength(3690);
    expect(EXPECTED.filter((scan) => !scan.includes(", "))).toHaveLength(41 * 3 * 6 * 4);
    expect(EXPECTED.filter((scan) => /, (letra|densidad) /.test(scan))).toHaveLength(41 * 3 * 2);
    expect(EXPECTED.filter((scan) => scan.endsWith(", transparencia reducida"))).toHaveLength(41 * 3 * 4);
    expect(compare(ALL_PARTS)).toEqual({ lost: 0, extra: 0, twice: 0 });
    expect(scansOfParts(ALL_PARTS).sort()).toEqual([...EXPECTED].sort());
  });

  it("gives every page whole to one file of the presets, and all of them to the two files of the preferences", () => {
    const presetFiles = Object.keys(WALK).filter((file) => /^axe-walk-\d\.spec\.ts$/.test(file));
    expect(presetFiles).toHaveLength(6);
    const routes = presetFiles.flatMap((file) => WALK[file].flatMap((part) => part.routes.map((route) => route.name)));
    expect([...routes].sort()).toEqual(ROUTES.map((route) => route.name).sort());
    for (const file of presetFiles) expect(WALK[file].map((part) => part.looks)).toEqual([PRESET_LOOKS]);
    for (const file of ["axe-walk-preferences.spec.ts", "axe-walk-reduced-transparency.spec.ts"]) {
      for (const part of WALK[file]) expect(part.routes, file).toBe(ROUTES);
    }
  });

  describe("fails on what it guards against", () => {
    const without = (change: (part: WalkPart) => WalkPart) => compare(ALL_PARTS.map(change));
    it.each<[string, (part: WalkPart) => WalkPart, number]>([
      ["a route", (part) => ({ ...part, routes: part.routes.filter((route) => route.name !== "arco") }), 3 * (24 + 2 + 4)],
      ["a state a control shows", (part) => ({ ...part, routes: part.routes.map((route) => ({ ...route, then: undefined })) }), 3 * 3 * (24 + 2 + 4)],
      ["a preset", (part) => ({ ...part, looks: part.looks.filter((look) => look.wears || look.preset !== "bento") }), 41 * 3 * 4],
      ["a mode", (part) => ({ ...part, looks: part.looks.filter((look) => look.wears || look.mode.name !== "alto contraste oscuro") }), 41 * 3 * 6],
      ["«Muy grande»", (part) => ({ ...part, looks: part.looks.filter((look) => look.wears?.name !== "letra muy grande") }), 41 * 3],
      ["«Compacta»", (part) => ({ ...part, looks: part.looks.filter((look) => look.wears?.name !== "densidad compacta") }), 41 * 3],
      ["a mode of «Reducir transparencia»", (part) => ({ ...part, looks: part.looks.filter((look) => look.wears?.name !== "transparencia reducida" || look.mode.name !== "oscuro") }), 41 * 3],
      ["«Reducir transparencia»", (part) => ({ ...part, looks: part.looks.filter((look) => look.wears?.name !== "transparencia reducida") }), 41 * 3 * 4],
    ])("%s", (_case, change, lost) => {
      expect(without(change)).toEqual({ lost, extra: 0, twice: 0 });
    });

    it("a width, a scan of something else and a scan run twice", () => {
      expect(compare(ALL_PARTS, [360, 1280])).toEqual({ lost: 41 * 30, extra: 0, twice: 0 });
      expect(compare(ALL_PARTS, [360, 768, 1280, 1920])).toEqual({ lost: 0, extra: 41 * 30, twice: 0 });
      expect(compare([...ALL_PARTS, ALL_PARTS[0]])).toEqual({ lost: 0, extra: 0, twice: scansOfParts([ALL_PARTS[0]]).length });
    });
  });

  describe("the files of the walk", () => {
    const onDisk = readdirSync(E2E).filter((name) => name.startsWith("axe-walk-"));
    const source = (file: string) => readFileSync(path.join(E2E, file), "utf-8");
    const LEFT_OUT = /\b(test|describe|it)(\.describe)?(\.(serial|parallel))?\.(skip|fixme|only|fail)\b|\btest\.slow\b/;

    it("are the ones the walk names, each on disk", () => {
      expect(onDisk.sort()).toEqual(Object.keys(WALK).sort());
      expect(Object.keys(WALK)).toHaveLength(8);
    });

    it.each(Object.keys(WALK))("%s runs its own part of the walk as the walk's administrator, and nothing else", (file) => {
      const lines = source(file)
        .split("\n")
        .filter((line) => line.trim() !== "" && !line.startsWith("//"));
      expect(lines).toEqual([
        'import { test } from "@playwright/test";',
        'import { describeAxeWalk } from "./support/axe-walk";',
        'import { e2eAccounts, storageStatePath } from "./support/env";',
        'test.use({ storageState: async ({}, provide) => provide(storageStatePath("adminVidrio")) });',
        `describeAxeWalk("${file}", () => e2eAccounts().accounts.adminVidrio.userId);`,
      ]);
    });

    it("leave no test out: no skip, fixme, only, fail or slow in the walk or in its routes", () => {
      for (const file of ["support/axe-walk.ts", "support/protected-routes.ts", ...onDisk]) expect(source(file), file).not.toMatch(LEFT_OUT);
      expect("test.describe.serial.only(").toMatch(LEFT_OUT);
      expect("test.fixme(").toMatch(LEFT_OUT);
      expect("test.skip(true)").toMatch(LEFT_OUT);
    });

    it("prove the page before every scan and count the scans of each test", () => {
      const walk = source("support/axe-walk.ts");
      // The page's identity is checked right before the scan, inside the same loop.
      expect(walk).toMatch(/await expectRightPage\(page, state, look, scan\);\n\s+problems\.push\(\.\.\.\(await wcagViolations\(page, scan\)\)/);
      for (const check of ["the address", "the page's title", "the page's h1", "nothing is loading", "what the control shows", "the stored preference"]) expect(walk).toContain(`\${scan}: ${check}`);
      expect(walk).toContain('expect(problems, "axe WCAG violations").toEqual([]);');
      expect(walk).toContain('expect(scans, "scans of this page").toBe(states.length * WIDTHS.length * part.looks.length);');
      // Every route says what its page is, and every further state what its control shows.
      for (const route of ROUTES) {
        expect(route.title, route.name).toMatch(/\S/);
        expect(route.heading, route.name).toMatch(/\S/);
        for (const step of route.then ?? []) expect(step.shows, step.name).toBeTypeOf("function");
      }
    });
  });

  describe("axe's policy (D44)", () => {
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(path.join(dir, entry.name)) : entry.name.endsWith(".ts") ? [path.join(dir, entry.name)] : []));

    it("scans with the five WCAG tags, and best practices only listed", () => {
      expect([...WCAG_TAGS]).toEqual(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]);
      const axe = readFileSync(path.join(E2E, "support/axe.ts"), "utf-8");
      expect(axe).toContain('new AxeBuilder({ page }).withTags([...WCAG_TAGS, "best-practice"]).analyze()');
      expect(axe).toContain("const failing = results.violations.filter((v) => isWcag(v.tags));");
    });

    it("disables no rule and excludes no element, in any e2e file", () => {
      // Playwright's own test.describe.configure() is no setting of axe.
      const NARROWED = /\.(disableRules|exclude|include|withRules|options)\(|(?<!\bdescribe)\.configure\(|\bnew AxeBuilder\b/;
      const narrowing = sources(E2E)
        .filter((file) => NARROWED.test(readFileSync(file, "utf-8")))
        .map((file) => path.relative(E2E, file));
      // The one place axe is built.
      expect(narrowing).toEqual(["support/axe.ts"]);
      expect(readFileSync(path.join(E2E, "support/axe.ts"), "utf-8").match(new RegExp(NARROWED, "g"))).toEqual(["new AxeBuilder"]);
      expect("builder.disableRules(['color-contrast'])").toMatch(NARROWED);
      expect('builder.exclude("#x")').toMatch(NARROWED);
      expect("axe.configure({ rules: [] })").toMatch(NARROWED);
      expect('test.describe.configure({ mode: "serial" })').not.toMatch(NARROWED);
    });
  });
});
