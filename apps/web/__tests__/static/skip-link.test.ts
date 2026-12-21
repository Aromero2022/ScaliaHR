import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SRC, sourceFiles } from "./source-exports";

/**
 * PR 7d-2: «Saltar al contenido» shows under the header bar, so its ring (the
 * preset's focus token, 2 px wide and 2 px out, globals.css) rests on the
 * page's surfaces and not on a dark brand header, where it fell under 3:1
 * (a11y-focus-presets.spec.ts measures the ring). Under the bar it shares the
 * notices' top (toast.tsx), so while it has the focus it sits above them. The
 * values are Tailwind's spacing units, 0.25rem each, the ring one unit.
 *
 * PR 7e-2a (the focus sweep, the user's answer 8 of PR 7e-2): the bar's
 * height and the three layers are named once in globals.css
 * (--app-header-height 3.5rem; --z-app-header 30, --z-toast 70,
 * --z-skip-link 80), and every bar, the skip links, the notices and the
 * navigation read them; their values are fixed here, and no h-14, top-14 or
 * top-16 is left for the bar's height.
 */

const SHELLS = ["components/navigation/protected-shell.tsx", "app/password-change/page.tsx"];
/** Every header bar: the two shells and the protected layout's «no disponible». */
const BARS = [...SHELLS, "app/(protected)/layout.tsx"];
/** The ring: 2 px wide and 2 px out (globals.css), in rem. */
const RING_REM = 0.25;
const HEADER = "h-(--app-header-height)";
const UNDER_BAR = "top-[calc(var(--app-header-height)+0.5rem)]";

function source(rel: string): string {
  const file = sourceFiles().find((f) => f.rel === rel);
  if (!file) throw new Error(`${rel} not found under src`);
  return file.source;
}

/** The className of the one element whose opening tag holds `marker`. */
function classNameOf(src: string, marker: string): string {
  const at = src.indexOf(marker);
  if (at < 0) throw new Error(`no element with ${marker}`);
  if (src.indexOf(marker, at + 1) >= 0) throw new Error(`${marker} appears more than once`);
  const tagStart = src.lastIndexOf("<", at);
  const tagEnd = src.indexOf(">", at);
  const m = /className="([^"]*)"/.exec(src.slice(tagStart, tagEnd));
  if (!m) throw new Error(`the element with ${marker} has no literal className`);
  return m[1];
}

function utility(classes: string, pattern: RegExp, what: string): number {
  const values = classes.split(/\s+/).flatMap((c) => {
    const m = pattern.exec(c);
    return m ? [Number(m[1])] : [];
  });
  expect(values, what).toHaveLength(1);
  return values[0];
}

describe("the skip link shows under the header bar, above the notices (PR 7d-2, tokens since PR 7e-2a)", () => {
  const css = readFileSync(path.join(SRC, "app/globals.css"), "utf-8");
  const root = /@layer base \{\s*:root \{([^}]*)\}/.exec(css)?.[1] ?? "";
  const token = (name: string) => new RegExp(`--${name}:\\s*([^;]+);`).exec(root)?.[1]?.trim();

  it("names the bar's height and the three layers once, with these values", () => {
    expect(token("app-header-height")).toBe("3.5rem");
    expect([token("z-app-header"), token("z-toast"), token("z-skip-link")]).toEqual(["30", "70", "80"]);
    // The skip link above the notices, both above the bar.
    expect(Number(token("z-skip-link"))).toBeGreaterThan(Number(token("z-toast")));
    expect(Number(token("z-toast"))).toBeGreaterThan(Number(token("z-app-header")));
    expect(css).toContain("scroll-padding-top: calc(var(--app-header-height) + 1rem);");
    // The ring under the bar: the link and the notices start 0.5rem under it, at least the ring's 0.25rem.
    expect(Number(/\+(\d+(?:\.\d+)?)rem\)\]$/.exec(UNDER_BAR)?.[1])).toBeGreaterThanOrEqual(RING_REM);
  });

  it("puts the notices under the bar, on their own layer", () => {
    const toast = classNameOf(source("components/ui/toast.tsx"), "pointer-events-none fixed").split(/\s+/);
    expect(toast.filter((c) => /(^|:)(top-|z-)/.test(c))).toEqual([UNDER_BAR, "z-(--z-toast)"]);
  });

  for (const rel of BARS) {
    it(`${rel}: the bar reads the tokens, with no other height or layer`, () => {
      const header = classNameOf(source(rel), "data-app-header").split(/\s+/);
      expect(header.filter((c) => /(^|:)((min-|max-)?h-|z-)/.test(c))).toEqual(["z-(--z-app-header)", HEADER]);
    });
  }

  for (const rel of SHELLS) {
    it(`${rel}: the skip link shows under the bar, above the notices, fixed on its surface box while it has the focus`, () => {
      const src = source(rel);
      // PR 7e-2a: the link is the box's only child, so the box is fixed exactly while the link has the focus.
      expect(src).toMatch(/<div\s+data-skip-link\s+className="[^"]*"\s*>\s*<a href="#contenido"[^>]*>\s*Saltar al contenido\s*<\/a>\s*<\/div>/);
      const box = classNameOf(src, "data-skip-link").split(/\s+/);
      expect(box.filter((c) => /(^|:)(top-|z-)/.test(c))).toEqual([`focus-within:${UNDER_BAR}`, "focus-within:z-(--z-skip-link)"]);
      expect(box).toEqual(expect.arrayContaining(["focus-within:fixed", "focus-within:bg-surface"]));
      // The ring (2 px out, 2 px wide) lies wholly on the box: its padding is wider than the ring's reach.
      expect(utility(box.join(" "), /^focus-within:p-(\d+(?:\.\d+)?)$/, "the box's padding") * 0.25).toBeGreaterThan(RING_REM);
      expect(box.filter((c) => /(^|:)(p[xytrbl]?-)/.test(c)), "no other padding").toEqual(["focus-within:p-1.5"]);
      // The link itself is neither fixed nor placed, and paints no background of its own over the box.
      const link = classNameOf(src, 'href="#contenido"').split(/\s+/);
      expect(link.filter((c) => /(^|:)(top-|z-|fixed|absolute|bg-)/.test(c))).toEqual([]);
      expect(link).toEqual(expect.arrayContaining(["sr-only", "focus:not-sr-only"]));
    });
  }

  it("leaves no literal bar height or under-bar top in the app's code", () => {
    const literal = /(^|[\s"':])(md:)?(h-14|top-14|top-16)(?=[\s"'])|100dvh-3\.5rem|z-\[(70|80)\]|\bz-30\b/;
    const left = sourceFiles()
      .filter((f) => !f.rel.startsWith("lib/i18n/"))
      // The employee's avatar is 56 px square, not the bar.
      .filter((f) => literal.test(f.source.replace(/h-14 w-14/g, "")))
      .map((f) => f.rel);
    expect(left).toEqual([]);
    expect(literal.test(css), "globals.css").toBe(false);
  });

  it("starts the navigation under the bar, as tall as what is left of the screen", () => {
    const nav = source("components/navigation/app-navigation.tsx");
    expect(nav).toContain("md:top-(--app-header-height)");
    expect(nav).toContain("md:h-[calc(100dvh-var(--app-header-height))]");
  });
});
