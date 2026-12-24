import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { contrastPairs, contrastRatio, luminance } from "@/lib/theme/contrast";
import { themeCss } from "@/lib/theme/css";
import { glass } from "@/lib/theme/presets/glass";
import { type ColorSet, SURFACE_TOKENS } from "@/lib/theme/tokens";

/**
 * D18 + D40 (PR 7f-1): Glass's layer, the one translucency outside the tokens. Its values live in globals.css
 * (the «Panel» variant: a veil of the canvas color over the background, and panes of the surface color over the
 * veil). The proof does not look at the background: whatever it is, an image included, each of its pixels lies
 * between pure black and pure white, so a pane's color lies between the pane over the veil over black and the
 * same over white. Both must stay inside the range of the mode's resting surfaces, where D40's pairs, a
 * company's brand colors (brand.ts) and the database's check of the primary color already hold.
 */
const globals = readFileSync(path.resolve(__dirname, "../../src/app/globals.css"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the rule with exactly this selector (and, with `media`, inside that @media block). */
function rule(selector: string, media?: string): Record<string, string> {
  let css = globals;
  if (media !== undefined) {
    const start = css.indexOf(`@media ${media} {`);
    if (start === -1) return {};
    let depth = 0;
    let end = start;
    for (let i = css.indexOf("{", start); i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}" && --depth === 0) {
        end = i;
        break;
      }
    }
    css = css.slice(css.indexOf("{", start) + 1, end);
  } else {
    // Outside any @media: drop every @media block first.
    css = css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
  }
  const m = new RegExp(`(?:^|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css);
  if (!m) return {};
  return Object.fromEntries(
    m[1]
      .split(";")
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim().replace(/\s+/g, " ")]),
  );
}

const ON = rule(':root[data-preset="glass"]');
const percent = (value: string | undefined) => (value !== undefined && /^\d{1,3}%$/.test(value) ? Number(value.slice(0, -1)) / 100 : Number.NaN);

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
/** `top` at `alpha` over `under`, each channel rounded toward the extreme the background stands for (the worse way). */
function over(top: string, alpha: number, under: string, toward: "black" | "white"): string {
  const round = toward === "black" ? Math.floor : Math.ceil;
  const t = channels(top);
  const u = channels(under);
  return `#${t.map((c, i) => round(c * alpha + u[i] * (1 - alpha)).toString(16).padStart(2, "0")).join("")}`;
}
/** A pane over the veil over a black background and over a white one: the two ends of what it can show. */
function paneExtremes(colors: ColorSet, veil: number, pane: number): [string, string] {
  const end = (image: string, toward: "black" | "white") => over(colors.surface, pane, over(colors.canvas, veil, image, toward), toward);
  return [end("#000000", "black"), end("#ffffff", "white")];
}

/** What fails for a pane with these values: D40's pairs on `surface`, and the range of the resting surfaces. */
function failures(colors: ColorSet, veil: number, pane: number): string[] {
  const out: string[] = [];
  const ends = paneExtremes(colors, veil, pane);
  const resting = SURFACE_TOKENS.filter((t) => t !== "surface-hover").map((t) => luminance(colors[t]));
  const [low, high] = [Math.min(...resting), Math.max(...resting)];
  for (const end of ends) {
    const l = luminance(end);
    if (l < low || l > high) out.push(`${end} leaves the resting surfaces' luminance (${low.toFixed(4)}–${high.toFixed(4)}): ${l.toFixed(4)}`);
    for (const pair of contrastPairs().filter((p) => p.bg === "surface")) {
      const ratio = contrastRatio(colors[pair.fg], end);
      if (ratio < pair.min) out.push(`${pair.fg} on ${end}: ${ratio.toFixed(2)}:1, under ${pair.min}:1`);
    }
  }
  // A color between the two ends could pass against both and still meet its own luminance in between.
  for (const pair of contrastPairs().filter((p) => p.bg === "surface")) {
    const l = luminance(colors[pair.fg]);
    if ((l - luminance(ends[0])) * (l - luminance(ends[1])) <= 0) out.push(`${pair.fg} lies between the pane's two ends`);
  }
  return out;
}

describe("Glass's layer, «Panel» (D18, D40, PR 7f-1)", () => {
  const veil = percent(ON["--glass-veil"]);
  const pane = percent(ON["--glass-pane"]);

  it("has the fixed values of the variant: a 72 % veil, 80 % panes and a 12 px blur", () => {
    expect(ON["--glass-veil"]).toBe("72%");
    expect(ON["--glass-pane"]).toBe("80%");
    expect(ON["--glass-blur"]).toBe("12px");
    expect(ON["--glass-display"]).toBe("block");
    expect(ON["--glass-canvas"]).toBe("color-mix(in srgb, var(--theme-canvas) var(--glass-veil), transparent)");
    expect(ON["--glass-surface"]).toBe("color-mix(in srgb, var(--theme-surface) var(--glass-pane), transparent)");
    expect(ON["--glass-filter"]).toBe("blur(var(--glass-blur))");
  });

  for (const mode of ["light", "dark"] as const) {
    it(`${mode}: over any background, a pane keeps D40's pairs (4.5:1 text, 3:1 boundaries) and the resting surfaces' range`, () => {
      expect(failures(glass[mode].colors, veil, pane)).toEqual([]);
    });

    it(`${mode}: the check does fail for a pane twice as clear (45 % veil, 60 % panes)`, () => {
      const found = failures(glass[mode].colors, 0.45, 0.6);
      expect(found.some((f) => f.startsWith("fg-subtle on "))).toBe(true);
      expect(found.some((f) => f.startsWith("control on "))).toBe(true);
    });
  }

  it("turns everything opaque with prefers-reduced-transparency, with prefers-contrast, with forced colors and with the app's own high contrast", () => {
    const off = { "--glass-display": "none", "--glass-canvas": "var(--theme-canvas)", "--glass-surface": "var(--theme-surface)", "--glass-filter": "none" };
    // Every other preset has the same four values, so the layer's boxes never show in them.
    expect(rule(":root")).toEqual(off);
    expect(rule(':root[data-preset="glass"]', "(prefers-reduced-transparency: reduce)")).toEqual(off);
    expect(rule(':root[data-preset="glass"][data-contrast="auto"]', "(prefers-contrast: more)")).toEqual(off);
    expect(rule(':root[data-preset="glass"][data-contrast="more"]')).toEqual(off);
    expect(rule(':root[data-preset="glass"]', "(forced-colors: active)")).toEqual(off);
    // The two with the specificity of the rule that turns the layer on come after it.
    const on = globals.indexOf(':root[data-preset="glass"] {');
    for (const media of ["(prefers-reduced-transparency: reduce)", "(forced-colors: active)"]) expect(globals.indexOf(`@media ${media} {`), media).toBeGreaterThan(on);
  });

  it("gives the shell's root and <main> no class, and the layer no property, that makes a stacking context of them, so the skip link stays above the notices (static/skip-link.test.ts)", () => {
    const shell = readFileSync(path.resolve(__dirname, "../../src/components/navigation/protected-shell.tsx"), "utf-8");
    // The notices are drawn outside the shell (ToastProvider). A stacking context on the shell or on <main> would
    // keep the skip link's layer inside it, under the notices; so the layer orders itself by position alone.
    const layering =
      /(^|:)(isolate|-?z-|fixed|sticky|opacity-|backdrop-|filter|blur|transform|-?scale-|-?rotate-|-?translate-|perspective-|mix-blend-|will-change|contain-|\[(isolation|z-index|opacity|filter|backdrop-filter|transform|scale|rotate|translate|perspective|mix-blend-mode|will-change|contain|clip-path|mask):)/;
    const root = /return \(\s*<div className="([^"]*)">/.exec(shell)?.[1].split(/\s+/);
    expect(root).toEqual(["min-h-dvh", "bg-canvas"]);
    const main = /<main\s[^>]*?className="([^"]*)"/.exec(shell)?.[1].split(/\s+/) ?? [];
    expect(main).toContain("relative");
    // <main>, and the pane with it, reaches the window's end on a page shorter than the window.
    expect(main).toContain("min-h-[calc(100dvh-var(--app-header-height))]");
    expect(main.filter((c) => layering.test(c))).toEqual([]);
    // The background is the shell's first box; the frost is <main>'s first box, and the page comes after it, positioned.
    expect(shell).toMatch(/<div className="min-h-dvh bg-canvas">\s*(\{\/\*[\s\S]*?\*\/\}\s*)?<GlassBackdrop \/>/);
    expect(shell).toMatch(
      />\s*(\{\/\*[\s\S]*?\*\/\}\s*)?<div data-glass-frost aria-hidden="true">\s*<GlassBackdrop \/>\s*<div data-glass-pane \/>\s*<\/div>\s*<div className="relative">\s*<PageSlot>\{children\}<\/PageSlot>\s*<\/div>\s*<\/main>/,
    );
    expect(shell).toMatch(/function GlassBackdrop\(\) \{\s*return \(\s*<div data-glass-backdrop aria-hidden="true">\s*<div data-glass-image \/>\s*<div data-glass-veil \/>\s*<\/div>\s*\);/);
    const layer = globals.slice(globals.indexOf(":root[data-preset=\"glass\"]"));
    // contain, transform, perspective, will-change and the like on the frost would also make it the containing
    // block of the copy, which would then scroll with the page and be blurred at the page's whole height.
    expect(layer).not.toMatch(/z-index|isolation|opacity|transform|perspective|will-change|content-visibility|(?<![\w-])(contain|translate|scale|rotate)\s*:/);
    // The frost alone is cut (which makes it a stacking context of its own); it holds only the copy and the pane.
    expect(layer.match(/clip-path/g)).toHaveLength(1);
    expect(rule("[data-glass-frost]")).toMatchObject({ position: "absolute", "clip-path": "inset(0 round var(--theme-radius-2xl))" });
    expect(rule("[data-glass-backdrop]").position).toBe("fixed");
  });

  it("blurs with a filter on a copy of the background that is fixed to the window, and has no backdrop-filter", () => {
    const layer = globals.slice(globals.indexOf(":root[data-preset=\"glass\"]"));
    // A backdrop-filter on a pane that scrolls over a fixed background blurs the pane again on every frame.
    expect(globals).not.toMatch(/backdrop-filter/);
    expect(layer.match(/(?<![\w-])filter:/g)).toHaveLength(1);
    // The copy's image: blurred, and past the window by twice the blur, so no transparent edge is blurred in.
    expect(rule("[data-glass-frost] [data-glass-image]")).toEqual({ inset: "calc(var(--glass-blur) * -2)", filter: "var(--glass-filter)" });
    // The page's background and its copy share the image's rule and the veil's, under the pane's color.
    expect(Object.keys(rule("[data-glass-image]"))).toEqual(["position", "inset", "background-image"]);
    expect(rule("[data-glass-veil]")["background-color"]).toBe("var(--glass-canvas)");
    expect(rule("[data-glass-pane]")).toMatchObject({ position: "absolute", inset: "0", "background-color": "var(--glass-surface)" });
  });

  it("stays out of the theme's CSS (D40)", () => {
    expect(themeCss(glass)).not.toMatch(/glass|color-mix|backdrop-filter/);
  });
});
