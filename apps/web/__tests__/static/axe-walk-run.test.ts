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
  // What each page is, by its address: the title and the h1 the real page has.
  pages: {} as Record<string, { title: string; heading: string }>,
  // What is wrong with the pages of a test, when the test is of a page that must not be scanned.
  fault: {} as { address?: string; title?: string; headings?: readonly string[]; skeletons?: number; hidden?: boolean; noAttribute?: boolean; attributeValue?: string; leftOver?: Record<string, string> },
  violations: (scan: string): string[] => (scan ? [] : []),
}));

vi.mock("@playwright/test", async () => {
  const { expect: real } = await import("vitest");
  // What a page or a locator is asked for is answered by the stand-in's own document (`answers`), and a question it
  // has no answer for fails: an assertion of the walk cannot pass unread. Every other value is really compared.
  type StandIn = { answers: Record<string, (...args: unknown[]) => boolean> };
  const isStandIn = (value: unknown): value is StandIn => typeof value === "object" && value !== null && "answers" in value;
  const asked = (subject: StandIn, message: string | undefined, negated: boolean): unknown =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === "not") return asked(subject, message, !negated);
          if (key === "then") return undefined;
          return async (...args: unknown[]) => {
            const answer = subject.answers[String(key)];
            if (!answer) throw new Error(`${message}: the stand-in has no answer for ${String(key)}`);
            if (answer(...args) === negated) throw new Error(`${message}: ${negated ? "not." : ""}${String(key)}(${JSON.stringify(args)})`);
          };
        },
      },
    );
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
  return { test, expect: (value: unknown, message?: string) => (isStandIn(value) ? asked(value, message, false) : real(value, message)) };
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
    world.pages[path] = { title: route.title, heading: route.heading };
    return {
      ...route,
      ...(route.path ? { path: async () => path } : {}),
      ...(route.then ? { then: route.then.map((step) => ({ ...step, reach: async (page: { seen: Seen }) => void (page.seen.name = step.name), shows: (page: { shows: (name: string) => unknown }) => page.shows(step.name) })) } : {}),
    };
  });
  return { ...actual, ROUTES, licenseLms: async (licensed: boolean) => void world.licences.push(licensed) };
});

const PREFERENCE_NAMES: Record<string, string> = {
  '{"fontSize":"extra_large"}': "letra muy grande",
  '{"density":"compact"}': "densidad compacta",
  '{"transparency":"reduce"}': "transparencia reducida",
};

/** The attribute a stored preference leaves on <html> (lib/preferences/display.ts), written out. */
const ATTRIBUTE_OF: Record<string, [string, string]> = {
  '{"fontSize":"extra_large"}': ["data-font-size", "extra_large"],
  '{"density":"compact"}': ["data-density", "compact"],
  '{"transparency":"reduce"}': ["data-transparency", "reduce"],
};

/** A page with a document of its own: what its address names, with the stored preference on <html>, unless `world.fault` says otherwise. */
function standInPage() {
  const seen: Seen = {};
  const attributes = (): Record<string, string> => {
    const worn = world.stored && !world.fault.noAttribute ? ATTRIBUTE_OF[JSON.stringify(world.stored)] : undefined;
    return { ...(worn ? { [worn[0]]: world.fault.attributeValue ?? worn[1] } : {}), ...world.fault.leftOver };
  };
  const locators: Record<string, { answers: Record<string, (...args: unknown[]) => boolean> }> = {
    "main h1": { answers: { toHaveText: (texts) => JSON.stringify(texts) === JSON.stringify(world.fault.headings ?? [world.pages[seen.path!].heading]) } },
    ".skeleton-region": { answers: { toHaveCount: (count) => count === (world.fault.skeletons ?? 0) } },
    html: { answers: { toHaveAttribute: (name, value) => (name as string) in attributes() && (value === undefined || attributes()[name as string] === value) } },
  };
  const role = (name: string, inside: string[]) => {
    const path = [...inside, name];
    return {
      getByRole: (inner: string) => role(inner, path),
      allInnerTexts: async () => {
        if (path.join(" > ") !== "main > alert") throw new Error(`the stand-in has no ${path.join(" > ")}`);
        return world.alerts;
      },
    };
  };
  return {
    answers: { toHaveTitle: (title: unknown) => title === (world.fault.title ?? world.pages[seen.path!].title) },
    seen,
    url: () => `http://localhost:3000${world.fault.address ?? seen.path}`,
    setViewportSize: async ({ width }: { width: number }) => void (seen.width = width),
    getByRole: (name: string) => role(name, []),
    locator: (selector: string) => {
      if (!(selector in locators)) throw new Error(`the stand-in has no ${selector}`);
      return locators[selector];
    },
    // What a control of «Tema» shows is on the page once the control was pressed.
    shows: (name: string) => ({ answers: { toBeVisible: () => seen.name === name && !world.fault.hidden } }),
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
    Object.assign(world, { scans: [], stored: null, storedFor: [], licences: [], alerts: [], fault: {}, violations: () => [] });
  });

  it("scans the 3,690 scans the decisions ask for, each once, with the page really in it", async () => {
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
    // Only the walk's person is written to, and «Aprendizaje» is licensed for its page alone, in each of the 4 of the walk's 9 parts that list «Aprendizaje».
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

  // Each check of the page's identity, one at a time: with it wrong, no page of the file is scanned.
  it.each([
    ["another address (a redirect)", { address: "/login" }, "the address"],
    ["another title", { title: "Otra página · Scalia HR" }, "the page's title"],
    ["another h1 (access denied)", { headings: ["Acceso denegado"] }, "the page's h1"],
    ["no h1", { headings: [] }, "the page's h1"],
    ["two h1 (the page and an error)", { headings: ["Mi perfil", "No pudimos cargar la página"] }, "the page's h1"],
    ["a loading skeleton", { skeletons: 1 }, "nothing is loading"],
    ["the stored preference missing", { noAttribute: true }, "the stored preference"],
    ["the stored preference with another value", { attributeValue: "large" }, "the stored preference"],
    ["reduced motion left stored", { leftOver: { "data-motion": "reduce" } }, "no other stored preference"],
    ["reduced transparency left stored", { leftOver: { "data-transparency": "reduce" } }, "no other stored preference"],
  ] as const)("does not scan a page with %s", async (_what, fault, check) => {
    world.fault = fault;
    const results = await runFile("axe-walk-preferences.spec.ts");
    expect(results).toHaveLength(76);
    for (const result of results) expect(String(result.error), result.title).toContain(`: ${check}`);
    expect(world.scans).toEqual([]);
  });

  it("does not scan a state of «Tema» whose control shows nothing, and scans the page before it", async () => {
    world.fault = { hidden: true };
    const results = await runFile("axe-walk-reduced-transparency.spec.ts");
    const failed = results.filter((result) => result.error !== undefined);
    expect(failed.map((result) => result.title.split(":")[0])).toEqual(["tema, tema-ya-publicado", "tema-asistente, tema-asistente-paso-2, tema-asistente-paso-3"]);
    for (const result of failed) expect(String(result.error)).toContain(": what the control shows");
    expect(world.scans.filter((scan) => scan.seen.name?.startsWith("tema")).map((scan) => scan.seen.name)).toEqual([...Array(12).fill("tema"), ...Array(12).fill("tema-asistente")]);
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
