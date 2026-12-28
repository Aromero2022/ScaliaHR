import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import tailwind from "@tailwindcss/postcss";
import postcss, { type Declaration, type Root, type Rule } from "postcss";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_DISPLAY_PREFERENCES, DENSITIES, FONT_SIZES } from "@/lib/preferences/display";

/**
 * D18, D40 (PR 7h-2): the person's font size and density, read from the
 * stylesheet the app ships (globals.css compiled with every class the source
 * uses). What a browser makes of it is e2e/font-size-density.spec.ts's.
 */
const WEB = path.resolve(__dirname, "../..");
const SRC = path.join(WEB, "src");

let css: Root;
beforeAll(async () => {
  const from = path.join(SRC, "app/globals.css");
  css = (await postcss([tailwind({ base: WEB })]).process(readFileSync(from, "utf-8"), { from })).root as Root;
}, 60_000);

const declarations = (rule: Rule) => Object.fromEntries(rule.nodes.filter((n): n is Declaration => n.type === "decl").map((d) => [d.prop, d.value]));

/** The selector of each value of the app's list but the default, which <html> does not name. */
const chosen = <T extends string>(attribute: string, values: readonly T[], byDefault: T) =>
  values.filter((v) => v !== byDefault).map((v) => `:root[${attribute}="${v}"]`);

/** Each rule whose selector has this text, with what it declares. */
function rules(text: string): Record<string, Record<string, string>> {
  const found: Record<string, Record<string, string>> = {};
  css.walkRules((rule) => {
    if (rule.selector.includes(text)) found[rule.selector] = { ...found[rule.selector], ...declarations(rule) };
  });
  return found;
}

describe("the font size", () => {
  it("is the root's, in %, and nothing else changes with it: 112.5 and 125 %, with 100 % when nothing is named", () => {
    expect(Object.keys(rules("data-font-size"))).toEqual(chosen("data-font-size", FONT_SIZES, DEFAULT_DISPLAY_PREFERENCES.fontSize));
    expect(rules("data-font-size")).toEqual({
      ':root[data-font-size="large"]': { "font-size": "112.5%" },
      ':root[data-font-size="extra_large"]': { "font-size": "125%" },
    });
    const root: string[] = [];
    css.walkDecls("font-size", (d) => {
      const { selector } = d.parent as Rule;
      if (/(^|,\s*)(html|:root)\b/.test(selector) && !selector.includes("data-font-size")) root.push(selector);
    });
    expect(root).toEqual([]);
  });

  it("reaches every text: no text size or line height in px", () => {
    const fixed: string[] = [];
    const forms = [
      /\b(?:text|leading)-\[(?:length:)?[\d.]+px\]/, // text-[10px], leading-[18px]
      /\btext-[\w-]+\/\[[\d.]+px\]/, // text-sm/[18px]
      /fontSize[:=]\s*\{?\s*["']?\d/, // a style or an SVG attribute
      /(?:font-size|line-height|--text-[\w-]+|\bfont):[^;{}\n]*\d+px/, // CSS
    ];
    for (const [file, source] of sources()) {
      for (const form of forms) for (const m of source.matchAll(new RegExp(form, "g"))) fixed.push(`${file}: ${m[0]}`);
    }
    expect(fixed).toEqual([]);
  });
});

describe("the density", () => {
  const COMFORTABLE = { "--density-card": "1.5rem", "--density-row": "1rem", "--density-section": "1.5rem" };
  const COMPACT = { "--density-card": "1rem", "--density-row": "0.5rem", "--density-section": "1rem" };

  it("«Compacta» takes the rows from 16 to 8 px and the cards and sections from 24 to 16, and sets nothing else", () => {
    expect(Object.keys(rules("data-density"))).toEqual(chosen("data-density", DENSITIES, DEFAULT_DISPLAY_PREFERENCES.density));
    expect(rules("data-density")).toEqual({ ':root[data-density="compact"]': COMPACT });
    const set: Record<string, string>[] = [];
    css.walkRules((rule) => {
      const own = Object.fromEntries(Object.entries(declarations(rule)).filter(([prop]) => prop.startsWith("--density-")));
      if (Object.keys(own).length > 0) set.push({ selector: rule.selector, ...own });
    });
    // No preset, mode or width has a density of its own (D41).
    expect(set).toEqual([
      { selector: ":root", ...COMFORTABLE },
      { selector: ':root[data-density="compact"]', ...COMPACT },
    ]);
  });

  it("changes paddings and gaps alone: no color, size, border or text reads it", () => {
    const used = new Map<string, Set<string>>();
    css.walkDecls((d) => {
      if (!d.value.includes("--density-")) return;
      used.set(d.prop, (used.get(d.prop) ?? new Set()).add(d.value));
    });
    expect([...used.keys()].sort()).toEqual(["gap", "margin-block-end", "margin-block-start", "padding", "padding-block", "padding-inline"]);
    // A card with less than 24 px and the table's head are never looser than the cards and the rows.
    expect([...used.get("padding")!].sort()).toEqual(["min(1.25rem, var(--density-card))", "var(--density-card)"]);
    expect([...used.get("padding-block")!].sort()).toEqual([
      "min(0.75rem, var(--density-row))",
      "min(1.25rem, var(--density-card))",
      "var(--density-card)",
      "var(--density-row)",
    ]);
  });

  it("a control's 44 px (min-h-11) follow the letter and never the density", () => {
    const spacing: string[] = [];
    css.walkDecls("--spacing", (d) => void spacing.push(d.value));
    expect(spacing).toEqual(["0.25rem"]);
    const minimum = rules(".min-h-11")[".min-h-11"]["min-height"];
    expect(minimum).toBe("calc(var(--spacing) * 11)");
    for (const percent of [100, ...Object.values(rules("data-font-size")).map((r) => parseFloat(r["font-size"]))]) {
      expect(0.25 * 11 * 16 * (percent / 100)).toBeGreaterThanOrEqual(44);
    }
    // A control whose own padding follows the density (the row of a role or a group, which opens it) keeps the minimum.
    const dense: string[] = [];
    for (const [file, source] of sources()) {
      for (const m of source.matchAll(/<(?:button|a|input|select|textarea|summary|label|Link|Button)\b[^<]*?className=\{?["`]([^"`]*\b(?:p|px|py)-(?:card|row)\b[^"`]*)/g)) dense.push(`${file}: ${/(?:^|\s)min-h-11(?:\s|$)/.test(m[1])}`);
    }
    expect(dense.sort()).toEqual(["components/group-manager.tsx: true", "components/role-manager.tsx: true"]);
  });

  // What keeps 24 px whatever the person chose, by file: a card, a table's cell or a section added with a fixed
  // padding or gap fails here, and takes p-card, px-card, py-row or *-section instead.
  const FIXED: Record<string, [number, string]> = {
    "app/(protected)/admin-center/arco/arco-panel.tsx": [2, "dialogs"],
    "app/(protected)/layout.tsx": [1, "the bar"],
    "app/(protected)/mfa/enroll/page.tsx": [1, "the QR code's margin"],
    "app/password-change/page.tsx": [1, "the bar"],
    "components/employee-history.tsx": [1, "columns of a list of dates"],
    "components/group-editor.tsx": [1, "options side by side"],
    "components/group-manager.tsx": [1, "an empty list's message"],
    "components/navigation/protected-shell.tsx": [2, "the bar and the page's margins"],
    "components/org-tree.tsx": [1, "the chart's lines"],
    "components/performance-dashboard.tsx": [1, "an empty list's message"],
    "components/role-manager.tsx": [2, "an empty list's message"],
    "components/theme-samples.tsx": [1, "a scaled picture"],
    "components/ui/dialog.tsx": [2, "dialogs"],
    "components/ui/table.tsx": [1, "an empty table's message"],
  };

  it("reaches the cards, tables and sections of 24 px: the fixed ones left are those of the list", () => {
    const left: Record<string, number> = {};
    for (const [file, source] of sources()) {
      if (!/^(components|app\/\(protected\)|app\/password-change)\//.test(file)) continue;
      const count = [...source.matchAll(/(?<![\w-])(?:p|px|py|gap|gap-x|gap-y|space-x|space-y)-6(?![\w.-])/g)].length;
      if (count > 0) left[file] = count;
    }
    expect(left).toEqual(Object.fromEntries(Object.entries(FIXED).map(([file, [count]]) => [file, count])));
  });

  it("leaves the phone's tables as they are: every class of the table that reads it is for 768 px and up", () => {
    const table = readFileSync(path.join(SRC, "components/ui/table.tsx"), "utf-8");
    const dense = [...table.matchAll(/[\w:-]*\b(?:p|px|py)-(?:card|row)[\w-]*/g)].map((m) => m[0]);
    // The cell's own padding is reset under 768 px (max-md:p-0, on the same element).
    expect(dense).toEqual(["md:px-card", "md:py-row-head", "px-card", "py-row"]);
    expect(table).toMatch(/\$\{c\.className \?\? "px-card py-row text-fg-muted"\} [^`]*max-md:p-0/);
    expect(table).toContain('role="row" className="relative space-y-3 px-4 py-4 md:table-row md:p-0');
  });
});

/** Every source file of the app that can hold a class or a style. */
function sources(): [string, string][] {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf-8" }).filter((f) => /\.(tsx?|css)$/.test(f));
  expect(files.length).toBeGreaterThan(200);
  return files.map((f) => [f, readFileSync(path.join(SRC, f), "utf-8")]);
}
