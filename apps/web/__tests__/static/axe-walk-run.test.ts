import { beforeEach, describe, expect, it, vi } from "vitest";
import { WALK, describeAxeWalk } from "../e2e/support/axe-walk";
import { EXPECTED } from "./axe-walk-decided";

/**
 * D40, D44 (PR 7i-2): what the walk with axe does, not what it plans. axe-walk-coverage.test.ts compares the walk's
 * plan (WALK) with the decisions; here every file of the walk is run against a stand-in for the browser, and at each
 * scan the page's own state is read: its address, its width, the preset and the mode it wears and the preference
 * stored for the person. The scans rebuilt from that state are compared with the decisions' list, so a walk that
 * names a scan and does not put the page in it, leaves a page, a width or a mode out, or stops early, fails here.
 */
interface Seen {
  name?: string;
  path?: string;
  width?: number;
  preset?: string;
  mode?: string;
  modeOf?: string;
}
interface Group {
  tests: { title: string; run: (fixtures: { page: unknown }) => Promise<void> }[];
  beforeAll: (() => Promise<void>)[];
  afterAll: (() => Promise<void>)[];
  afterEach: (() => Promise<void>)[];
}

const world = vi.hoisted(() => ({
  groups: [] as Group[],
  scans: [] as { scan: string; seen: Seen; stored: Record<string, string> | null }[],
  stored: null as Record<string, string> | null,
  storedFor: [] as string[],
  licences: [] as boolean[],
  names: {} as Record<string, string>,
  alerts: [] as string[],
  violations: (scan: string): string[] => (scan ? [] : []),
}));

vi.mock("@playwright/test", async () => {
  const { expect: real } = await import("vitest");
  // What a page or a locator is asked for passes: the stand-in has no document. Every other value is really compared.
  const passes: unknown = new Proxy({}, { get: (_target, key) => (key === "not" ? passes : key === "then" ? undefined : async () => undefined) });
  const isStandIn = (value: unknown) => typeof value === "object" && value !== null && "standIn" in value;
  const group = () => world.groups[world.groups.length - 1];
  const test = Object.assign((title: string, run: Group["tests"][number]["run"]) => void group().tests.push({ title, run }), {
    describe: (_title: string, body: () => void) => {
      world.groups.push({ tests: [], beforeAll: [], afterAll: [], afterEach: [] });
      body();
    },
    beforeAll: (hook: () => Promise<void>) => void group().beforeAll.push(hook),
    afterAll: (hook: () => Promise<void>) => void group().afterAll.push(hook),
    afterEach: (hook: () => Promise<void>) => void group().afterEach.push(hook),
    setTimeout: () => undefined,
  });
  return { test, expect: (value: unknown, message?: string) => (isStandIn(value) ? passes : real(value, message)) };
});
vi.mock("../e2e/support/axe", () => ({
  wcagViolations: async (page: { seen: Seen }, scan: string) => {
    world.scans.push({ scan, seen: { ...page.seen }, stored: world.stored });
    return world.violations(scan);
  },
}));
vi.mock("../e2e/support/theme", async (original) => ({
  ...(await original<typeof import("../e2e/support/theme")>()),
  applyPreset: async (page: { seen: Seen }, preset: { id: string }) => void (page.seen.preset = preset.id),
  setMode: async (page: { seen: Seen }, preset: { id: string }, mode: { name: string }) => void Object.assign(page.seen, { mode: mode.name, modeOf: preset.id }),
}));
vi.mock("../e2e/support/pages", async (original) => ({
  ...(await original<typeof import("../e2e/support/pages")>()),
  openProtected: async (page: { seen: Seen }, path: string) => void Object.assign(page.seen, { path, name: world.names[path] }),
}));
vi.mock("../e2e/support/display-preferences", () => ({
  setStoredPreferences: async (person: string, stored: Record<string, string> | null) => {
    world.storedFor.push(person);
    world.stored = stored;
  },
}));
vi.mock("../e2e/support/protected-routes", async (original) => {
  const actual = await original<typeof import("../e2e/support/protected-routes")>();
  // The pages and their names are the real ones; what reaches a record or presses a control is stood in for.
  const ROUTES = actual.ROUTES.map((route) => {
    const path = route.path ? `${route.route}/one-record` : route.route;
    world.names[path] = route.name;
    return {
      ...route,
      ...(route.path ? { path: async () => path } : {}),
      ...(route.then ? { then: route.then.map((step) => ({ ...step, reach: async (page: { seen: Seen }) => void (page.seen.name = step.name), shows: () => ({ standIn: true }) })) } : {}),
    };
  });
  return { ...actual, ROUTES, licenseLms: async (licensed: boolean) => void world.licences.push(licensed) };
});

const PREFERENCE_NAMES: Record<string, string> = {
  '{"fontSize":"extra_large"}': "letra muy grande",
  '{"density":"compact"}': "densidad compacta",
  '{"transparency":"reduce"}': "transparencia reducida",
};

function standInPage() {
  const seen: Seen = {};
  const locator = { standIn: true, getByRole: () => locator, allInnerTexts: async () => world.alerts };
  return {
    standIn: true,
    seen,
    url: () => `http://localhost:3000${seen.path}`,
    setViewportSize: async ({ width }: { width: number }) => void (seen.width = width),
    getByRole: () => locator,
    locator: () => locator,
  };
}

/** Runs the tests a file of the walk declares, with their hooks, as Playwright would. Returns each test's error, if any. */
async function runFile(file: string): Promise<{ title: string; error: unknown }[]> {
  world.groups = [];
  describeAxeWalk(file, () => "the-walk-administrator");
  const results: { title: string; error: unknown }[] = [];
  for (const group of world.groups) {
    for (const hook of group.beforeAll) await hook();
    for (const test of group.tests) {
      let error: unknown;
      try {
        await test.run({ page: standInPage() });
      } catch (thrown) {
        error = thrown;
      }
      for (const hook of group.afterEach) await hook();
      results.push({ title: test.title, error });
    }
    for (const hook of group.afterAll) await hook();
  }
  return results;
}

/** The scan a page is really in: its name rebuilt from the page's state and the stored preference. */
const scanOf = ({ seen, stored }: (typeof world.scans)[number]) =>
  `recorrido ${seen.name} ${seen.width}px: preset ${seen.preset} (${seen.mode})${stored ? `, ${PREFERENCE_NAMES[JSON.stringify(stored)]}` : ""}`;

describe("the walk with axe puts every page in each scan it names (D40, D44, PR 7i-2)", () => {
  beforeEach(() => {
    Object.assign(world, { scans: [], stored: null, storedFor: [], licences: [], alerts: [], violations: () => [] });
  });

  it("scans the 3,690 states the decisions ask for, each once, with the page really in it", async () => {
    for (const file of Object.keys(WALK)) {
      const results = await runFile(file);
      expect(results.filter((result) => result.error !== undefined), file).toEqual([]);
      expect(world.stored, `${file}: no preference stays stored`).toBeNull();
    }
    expect(world.scans).toHaveLength(3690);
    // The name the walk gives a scan is the state the page is in, and the mode was set for the preset the page wears.
    for (const scan of world.scans) {
      expect(scanOf(scan)).toBe(scan.scan);
      expect(scan.seen.modeOf, scan.scan).toBe(scan.seen.preset);
    }
    expect(world.scans.map(scanOf).sort()).toEqual([...EXPECTED].sort());
    // Only the walk's person is written to, and «Aprendizaje» is licensed for its page alone, in each of the 4 parts of the walk.
    expect(new Set(world.storedFor)).toEqual(new Set(["the-walk-administrator"]));
    expect(world.licences).toEqual([true, false, true, false, true, false, true, false]);
  });

  it("fails the page's test with every violation axe returns, and still scans the page whole", async () => {
    const failing = ["recorrido inicio 360px: preset glass (oscuro)", "recorrido inicio 1280px: preset bento (alto contraste claro)"];
    world.violations = (scan) => (failing.includes(scan) ? ["color-contrast (serious): .card p"] : []);
    const file = Object.keys(WALK).find((name) => WALK[name].some((part) => part.routes.some((route) => route.name === "inicio") && part.looks.length === 24));
    const results = await runFile(file!);
    const failed = results.filter((result) => result.error !== undefined);
    expect(failed).toHaveLength(1);
    expect(failed[0].title).toContain("inicio");
    expect((failed[0].error as { actual?: unknown }).actual).toEqual(failing.map((scan) => `${scan}: color-contrast (serious): .card p`));
    expect(world.scans.filter((scan) => scan.seen.name === "inicio")).toHaveLength(72);
  });

  it("does not scan a page that shows an alert: one of its reads failed", async () => {
    world.alerts = ["No pudimos cargar esta sección."];
    const results = await runFile("axe-walk-preferences.spec.ts");
    expect(results.length).toBeGreaterThan(0);
    expect(results.filter((result) => result.error === undefined)).toEqual([]);
    expect(String(results[0].error)).toContain("alerts on a page just opened");
    expect(world.scans).toEqual([]);
    expect(world.stored).toBeNull();
  });

  it("names what axe had found when a later check stops the walk", async () => {
    // The first scan of the page finds a violation, and from then on the page shows an alert.
    world.violations = (scan) => {
      if (scan !== "recorrido inicio 360px: preset clean (claro), letra muy grande") return [];
      world.alerts = ["No pudimos cargar esta sección."];
      return ["target-size (serious): a.link"];
    };
    const results = await runFile("axe-walk-preferences.spec.ts");
    const inicio = results.find((result) => result.title.startsWith("inicio"));
    expect(String(inicio?.error)).toContain("alerts on a page just opened");
    expect(String(inicio?.error)).toContain("axe WCAG violations before it:\nrecorrido inicio 360px: preset clean (claro), letra muy grande: target-size (serious): a.link");
  });

  it("gives the licence of «Aprendizaje» back when its page's test fails", async () => {
    world.alerts = ["No pudimos cargar esta sección."];
    await runFile("axe-walk-reduced-transparency.spec.ts");
    expect(world.licences).toEqual([true, false]);
  });

  it("refuses a file that is not the walk's", () => {
    expect(() => describeAxeWalk("another.spec.ts", () => "the-walk-administrator")).toThrow("another.spec.ts is no file of the walk");
  });
});
