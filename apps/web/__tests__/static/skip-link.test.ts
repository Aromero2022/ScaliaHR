import { describe, expect, it } from "vitest";
import { sourceFiles } from "./source-exports";

/**
 * PR 7d-2: «Saltar al contenido» shows under the header bar, so its ring (the
 * preset's focus token, 2 px wide and 2 px out, globals.css) rests on the
 * page's surfaces and not on a dark brand header, where it fell under 3:1
 * (a11y-focus-presets.spec.ts measures the ring). Under the bar it shares the
 * notices' top (toast.tsx), so while it has the focus it sits above them. The
 * values are Tailwind's spacing units, 0.25rem each, the ring one unit.
 */

const SHELLS = ["components/navigation/protected-shell.tsx", "app/password-change/page.tsx"];
const RING_UNITS = 1;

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

describe("the skip link shows under the header bar, above the notices (PR 7d-2)", () => {
  const toastZ = utility(classNameOf(source("components/ui/toast.tsx"), "pointer-events-none fixed"), /^z-\[(\d+)\]$/, "the notices' z-index");

  for (const rel of SHELLS) {
    it(rel, () => {
      const src = source(rel);
      const link = classNameOf(src, 'href="#contenido"');
      const header = classNameOf(src, "data-app-header");
      const bar = utility(header, /^h-(\d+)$/, "the header bar's height");
      const top = utility(link, /^focus:top-(\d+)$/, "the skip link's top");
      // A height or a top for some widths or states only would escape the comparison.
      expect(header.split(/\s+/).filter((c) => /:(min-|max-)?h-/.test(c)), "the bar's other heights").toEqual([]);
      expect(link.split(/\s+/).filter((c) => /(^|:)top-/.test(c)), "the skip link's tops").toEqual([`focus:top-${top}`]);
      expect(top - RING_UNITS, "the ring starts at or under the bar's bottom edge").toBeGreaterThanOrEqual(bar);
      expect(utility(link, /^focus:z-\[(\d+)\]$/, "the skip link's z-index"), "above the notices").toBeGreaterThan(toastZ);
      expect(link.split(/\s+/), "fixed while it has the focus").toContain("focus:fixed");
    });
  }
});
