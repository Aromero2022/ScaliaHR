import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GlassPreviewBackdrop } from "@/components/glass-preview-backdrop";
import { contrastPairs, contrastRatio, luminance } from "@/lib/theme/contrast";
import { themeCss } from "@/lib/theme/css";
import { GLASS_LAYER, GLASS_VARIANTS, type GlassVariant, paintedColors, paneEnds, withGlassVariant } from "@/lib/theme/glass-variant";
import { glass } from "@/lib/theme/presets/glass";
import { type ColorSet, SURFACE_TOKENS } from "@/lib/theme/tokens";

/**
 * D18 + D40 (PR 7f-1): Glass's layer, the one translucency outside the tokens. Its values live in globals.css
 * (the «Panel» variant: a veil of the canvas color over the background, and panes of the surface color over the
 * veil). The proof does not look at the background: whatever it is, an image included, each of its pixels lies
 * between pure black and pure white, so a pane's color lies between the pane over the veil over black and the
 * same over white. Both must stay inside the range of the mode's resting surfaces, where D40's pairs, a
 * company's brand colors (brand.ts) and the database's check of the primary color already hold.
 *
 * PR 7f-2: the company's image lies over the gradient with a fixed framing, and the editor's preview draws the
 * same layer on boxes of its own, with the same values and the same ways to turn it off (five since PR 7h-1).
 *
 * PR 7f-3: the variants «Tarjetas» and «Intenso» (the last block). The values of the three are glass-variant.ts's,
 * and «Intenso»'s corrected colors are held in glass-variant.test.ts.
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
    expect(ON["--glass-strip"]).toBe("transparent");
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

  it("turns everything opaque with prefers-reduced-transparency, with prefers-contrast, with forced colors, with the app's own high contrast and with the person's «Reducir transparencia»", () => {
    const off = { "--glass-display": "none", "--glass-canvas": "var(--theme-canvas)", "--glass-surface": "var(--theme-surface)", "--glass-strip": "transparent", "--glass-filter": "none" };
    // Every other preset has the same five values (PR 7f-3: the strips are not drawn either), so the layer's boxes never show in them.
    expect(rule(":root")).toEqual(off);
    expect(rule(':root[data-preset="glass"]', "(prefers-reduced-transparency: reduce)")).toEqual(off);
    expect(rule(':root[data-preset="glass"][data-contrast="auto"]', "(prefers-contrast: more)")).toEqual(off);
    expect(rule(':root[data-preset="glass"][data-contrast="more"]')).toEqual(off);
    // PR 7h-1: the same values as the high contrast, one by one.
    expect(rule(':root[data-preset="glass"][data-transparency="reduce"]')).toEqual(rule(':root[data-preset="glass"][data-contrast="more"]'));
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
    // PR 7f-2: both take the same image, and the image's box carries it in --glass-photo, or no style at all.
    expect(shell).toMatch(/<div className="min-h-dvh bg-canvas">\s*(\{\/\*[\s\S]*?\*\/\}\s*)?<GlassBackdrop image=\{glassImage\} \/>/);
    expect(shell).toMatch(
      />\s*(\{\/\*[\s\S]*?\*\/\}\s*)?<div data-glass-frost aria-hidden="true">\s*<GlassBackdrop image=\{glassImage\} \/>\s*<div data-glass-pane \/>\s*<\/div>\s*<div className="relative">\s*<PageSlot>\{children\}<\/PageSlot>\s*<\/div>\s*<\/main>/,
    );
    // PR 7f-2: and a third copy under the navigation, in a frost of its own that the shell hands to it: the copy,
    // then the navigation's pane.
    expect(shell).toMatch(
      /frost=\{\s*<div data-glass-nav-frost aria-hidden="true">\s*<GlassBackdrop image=\{glassImage\} \/>\s*<div data-glass-nav-pane \/>\s*<\/div>\s*\}/,
    );
    expect(shell.match(/<GlassBackdrop /g)).toHaveLength(3);
    expect(shell).toMatch(
      /function GlassBackdrop\(\{ image \}: \{ image: string \| null \}\) \{\s*return \(\s*<div data-glass-backdrop aria-hidden="true">\s*<div data-glass-image style=\{image === null \? undefined : \(\{ "--glass-photo": cssUrl\(image\) \} as CSSProperties\)\} \/>\s*<div data-glass-veil \/>\s*<\/div>\s*\);/,
    );
    const layer = globals.slice(globals.indexOf(":root[data-preset=\"glass\"]"));
    // contain, transform, perspective, will-change and the like on the frost would also make it the containing
    // block of the copy, which would then scroll with the page and be blurred at the page's whole height.
    expect(layer).not.toMatch(/z-index|isolation|opacity|transform|perspective|will-change|content-visibility|(?<![\w-])(contain|translate|scale|rotate)\s*:/);
    // The frost alone is cut (which makes it a stacking context of its own); it holds only the copy and the pane.
    // PR 7f-2: the two frosts are cut, and nothing else: the one under the page's content and the navigation's.
    expect(layer.match(/clip-path/g)).toHaveLength(2);
    expect(rule("[data-glass-frost]")).toMatchObject({ position: "absolute", "clip-path": "inset(0 round var(--theme-radius-2xl))" });
    expect(rule("[data-glass-nav-frost]", "(min-width: 48rem)")).toEqual({ display: "var(--glass-display)", position: "absolute", inset: "0", "clip-path": "inset(0)" });
    expect(rule("[data-glass-backdrop]").position).toBe("fixed");
  });

  it("blurs with a filter on a copy of the background that is fixed to the window, and has no backdrop-filter", () => {
    const layer = globals.slice(globals.indexOf(":root[data-preset=\"glass\"]"));
    // A backdrop-filter on a pane that scrolls over a fixed background blurs the pane again on every frame.
    expect(globals).not.toMatch(/backdrop-filter/);
    // PR 7f-2: three, and no other: the copy under the page's pane, the copy under the navigation's pane, and the
    // copy under the pane of the editor's preview.
    // PR 7f-3: and the background itself in «Tarjetas» and «Intenso», on the page and in the preview.
    expect(layer.match(/(?<![\w-])filter:/g)).toHaveLength(5);
    expect(rule("[data-glass-nav-frost] [data-glass-image]")).toEqual(rule("[data-glass-frost] [data-glass-image]"));
    // The copy's image: blurred, and past the window by twice the blur, so no transparent edge is blurred in.
    expect(rule("[data-glass-frost] [data-glass-image]")).toEqual({ inset: "calc(var(--glass-blur) * -2)", filter: "var(--glass-filter)" });
    expect(rule("[data-glass-preview-frost] [data-glass-preview-image]")).toEqual({ inset: "-0.5rem", filter: "var(--glass-filter)" });
    // The page's background and its copy share the image's rule and the veil's, under the pane's color.
    // PR 7f-2: the rule also frames the company's image (the next block of tests).
    expect(Object.keys(rule("[data-glass-image]"))).toEqual(["position", "inset", "background-image", "background-position", "background-size", "background-repeat"]);
    expect(rule("[data-glass-veil]")["background-color"]).toBe("var(--glass-canvas)");
    expect(rule("[data-glass-pane]")).toMatchObject({ position: "absolute", inset: "0", "background-color": "var(--glass-surface)" });
  });

  it("stays out of the theme's CSS (D40)", () => {
    expect(themeCss(glass)).not.toMatch(/glass|color-mix|backdrop-filter/);
  });

  it("PR 7f-2: the navigation has a frost of its own from 768 px, drawn first, with a pane of the layer's color and no color of the navigation's own", () => {
    // The navigation's code, without its comments (one of them names the frost's box).
    const nav = readFileSync(path.resolve(__dirname, "../../src/components/navigation/app-navigation.tsx"), "utf-8")
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, "{}")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    // Under 768 px the dock is solid: its frost is not drawn, whatever the layer says.
    expect(rule("[data-glass-nav-frost]")).toEqual({ display: "none" });
    // The pane: the layer's surface color over the copy, with no border of its own (the navigation has its own).
    expect(rule("[data-glass-nav-pane]")).toEqual({ position: "absolute", inset: "0", "background-color": "var(--glass-surface)" });
    // The navigation itself keeps its solid color: no rule of the layer names it, and only the two panes take the pane's color.
    expect(globals).not.toMatch(/\[data-glass-nav\]/);
    expect(nav).not.toMatch(/data-glass/);
    // PR 7f-3: and the cards of «Tarjetas» and «Intenso», on the page and in the preview.
    expect(globals.match(/background-color: var\(--glass-surface\)/g)).toHaveLength(5);
    expect(rule("[data-glass-preview-pane]")["background-color"]).toBe("var(--glass-surface)");
    // The frost is the navigation's first box; each box after it is positioned, so it paints over the frost with no z-index.
    const body = /<nav\b[^>]*>([\s\S]*?)<\/nav>/.exec(nav)?.[1] ?? "";
    expect(body).toMatch(/^\s*(\{\}\s*)?\{frost\}/);
    const boxes = [...body.matchAll(/\n {6}<(div|ul)\b[^>]*?className=(?:\{clsx\()?"([^"]*)"/g)].map((m) => m[2].split(/\s+/)[0]);
    expect(boxes).toEqual(["relative", "relative", "relative"]);
    expect(nav).not.toMatch(/z-\[|isolate/);
  });
});

describe("Glass's image (D18, D40, PR 7f-2)", () => {
  const GRADIENTS = (first: string, second: string) =>
    `radial-gradient(${first} at 85% 0%, var(--theme-accent), transparent 60%), radial-gradient(${second} at 0% 100%, var(--theme-category-2-fg), transparent 60%)`;
  const FRAMING = { "background-position": "center", "background-size": "cover, auto, auto", "background-repeat": "no-repeat" };

  it("lies over the gradient, which stays under it: it covers the box, centered, never repeated, and nothing scrolls it", () => {
    expect(rule("[data-glass-image]")).toEqual({
      position: "absolute",
      inset: "0",
      "background-image": `var(--glass-photo, none), ${GRADIENTS("56rem 32rem", "44rem 32rem")}`,
      ...FRAMING,
    });
    // Its box is fixed to the window (the test above), so nothing asks the background to stay put by itself.
    expect(globals).not.toMatch(/background-attachment/);
  });

  it("comes only from the shell: no rule gives --glass-photo a value, so without a published image there is none", () => {
    expect(globals).not.toMatch(/--glass-photo\s*:/);
    expect(globals.match(/var\(--glass-photo, none\)/g)).toHaveLength(2);
    // Not in the theme's CSS either, which is shared by every tenant with the same preset and brand (D40).
    expect(themeCss(glass)).not.toMatch(/url\(|glass-photo/);
  });

  it("writes an address as a quoted CSS url() that a quote, a backslash or a line end cannot close", async () => {
    const { cssUrl } = await import("@/lib/theme/css-url");
    expect(cssUrl("/api/brand/0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/" + "a".repeat(64))).toBe(`url("/api/brand/0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/${"a".repeat(64)}")`);
    expect(cssUrl("/api/files/x?e=1&s=abc")).toBe('url("/api/files/x?e=1&s=abc")');
    expect(cssUrl("blob:http://localhost:3000/0f6c3a52")).toBe('url("blob:http://localhost:3000/0f6c3a52")');
    expect(cssUrl('a");color:red;--x:url("b')).toBe('url("a\\22 );color:red;--x:url(\\22 b")');
    expect(cssUrl("a\\b\nc\rd\fe")).toBe('url("a\\5c b\\a c\\d d\\c e")');
    for (const hostile of ['"', "\\", "\n", '")', '\\"']) expect(cssUrl(hostile).slice(5, -2)).not.toMatch(/"|\\(?![0-9a-f]+ )|\n/);
  });
});

describe("Glass in the editor's preview (D18, D40, PR 7f-2)", () => {
  const off = { "--glass-display": "none", "--glass-canvas": "var(--theme-canvas)", "--glass-surface": "var(--theme-surface)", "--glass-strip": "transparent", "--glass-filter": "none" };

  it("declares the layer's values again on the preview's box, the same closed list as the page's", () => {
    expect(rule("[data-glass-preview]")).toEqual(ON);
    expect(Object.keys(ON)).toHaveLength(8);
  });

  it("turns off as the page's layer does, for the person who looks at the editor, whatever preset the page has", () => {
    expect(rule(':root[data-contrast="more"] [data-glass-preview]')).toEqual(off);
    expect(rule(':root[data-transparency="reduce"] [data-glass-preview]')).toEqual(off);
    expect(rule(':root[data-contrast="auto"] [data-glass-preview]', "(prefers-contrast: more)")).toEqual(off);
    expect(rule("[data-glass-preview]", "(prefers-reduced-transparency: reduce)")).toEqual(off);
    expect(rule("[data-glass-preview]", "(forced-colors: active)")).toEqual(off);
    // The two with the specificity of the rule that turns it on come after it.
    const on = globals.indexOf("\n[data-glass-preview] {");
    expect(on).toBeGreaterThan(-1);
    for (const media of ["(prefers-reduced-transparency: reduce)", "(forced-colors: active)"]) expect(globals.indexOf(`@media ${media} {`), media).toBeGreaterThan(on);
    // Each @media block is written once, with the page's rule and the preview's in it.
    for (const media of ["(prefers-contrast: more)", "(prefers-reduced-transparency: reduce)", "(forced-colors: active)"]) {
      expect(globals.split(`@media ${media} {`), media).toHaveLength(2);
    }
  });

  it("draws the background, its veil, a blurred copy and the pane on boxes of its own, inside the sample and not fixed to the window", () => {
    expect(rule("[data-glass-preview-backdrop]")).toEqual({ display: "var(--glass-display)", position: "absolute", inset: "0", "background-color": "var(--theme-canvas)" });
    // The same framing of the company's image as the page's, over a gradient sized by the box (the page's is sized in rem, for a window).
    expect(rule("[data-glass-preview-image]")).toEqual({
      position: "absolute",
      inset: "0",
      "background-image":
        "var(--glass-photo, none), radial-gradient(70% 64% at 85% 0%, var(--theme-accent), transparent 60%), radial-gradient(55% 64% at 0% 100%, var(--theme-category-2-fg), transparent 60%)",
      "background-position": "center",
      "background-size": "cover, auto, auto",
      "background-repeat": "no-repeat",
    });
    expect(rule("[data-glass-preview-veil]")).toEqual({ position: "absolute", inset: "0", "background-color": "var(--glass-canvas)" });
    // The frost is cut by its overflow (its copy is positioned inside it); the copy lies exactly over the background's image.
    expect(rule("[data-glass-preview-frost]")).toEqual({ position: "absolute", inset: "0.5rem", overflow: "hidden", "border-radius": "var(--theme-radius-lg)" });
    expect(rule("[data-glass-preview-pane]")).toEqual({
      position: "absolute",
      inset: "0",
      border: "1px solid var(--theme-line)",
      "border-radius": "inherit",
      "background-color": "var(--glass-surface)",
    });
    // No box of the page's layer is used by the preview, and none of the preview's is fixed.
    const preview = globals.slice(globals.indexOf("\n[data-glass-preview] {"), globals.indexOf(':root[data-preset="glass"][data-contrast="more"]'));
    expect(preview).not.toMatch(/fixed|clip-path|z-index|data-glass-(backdrop|image|veil|frost|pane|nav)\b/);
  });

  it("is drawn by the sample only with Glass chosen, in light and dark, and never in the two high-contrast samples", () => {
    const editor = readFileSync(path.resolve(__dirname, "../../src/components/theme-manager.tsx"), "utf-8");
    expect(editor).toMatch(/const glass = preset\.id === "glass";/);
    expect(editor).toMatch(/key: "light",[^}]*scheme: "light" as const, glass \}/);
    expect(editor).toMatch(/key: "dark",[^}]*scheme: "dark" as const, glass \}/);
    expect(editor).toMatch(/key: "more-light",[^}]*glass: false,\s*\}/);
    expect(editor).toMatch(/key: "more-dark",[^}]*glass: false,\s*\}/);
    expect(editor).toMatch(/<PreviewSample style=\{mode\.style\} glass=\{mode\.glass \? \{ photo: glassPhoto, variant: form\.glassVariant \} : null\} \/>/);
    expect(editor).toMatch(/data-glass-preview=\{glass === null \? undefined : ""\}/);
    expect(editor).toMatch(/\{glass !== null && <GlassPreviewBackdrop \{\.\.\.glass\} \/>\}/);
    // The sample is inert and its figure is hidden from assistive technology: the layer adds nothing to read.
    expect(editor).toMatch(/<figure key=\{mode\.key\} aria-hidden="true"/);
  });

  it("is written in one place, which the editor and the assistant's pictures draw only with Glass (PR 7g-4)", () => {
    const components = path.resolve(__dirname, "../../src/components");
    const files = readdirSync(components, { recursive: true, encoding: "utf-8" }).filter((file) => file.endsWith(".tsx"));
    const having = (text: string) => files.filter((file) => readFileSync(path.join(components, file), "utf-8").includes(text)).sort();
    for (const box of ["backdrop", "image", "veil", "frost", "pane"]) expect(having(`<div data-glass-preview-${box}`), box).toEqual(["glass-preview-backdrop.tsx"]);
    expect(having("<GlassPreviewBackdrop")).toEqual(["theme-manager.tsx", "theme-samples.tsx"]);
    expect(readFileSync(path.join(components, "theme-samples.tsx"), "utf-8")).toMatch(/\{glass && <GlassPreviewBackdrop \{\.\.\.glass\} \/>\}/);

    const drawn = (photo: string | null, variant: GlassVariant) => renderToStaticMarkup(createElement(GlassPreviewBackdrop, { photo, variant }));
    const image = (style = "") => `<div data-glass-preview-image="true"${style}></div>`;
    const veil = '<div data-glass-preview-veil="true"></div>';
    const photo = ' style="--glass-photo:url(&quot;blob:imagen&quot;)"';
    const frost = (style = "") => `<div data-glass-preview-frost="true">${image(style)}${veil}<div data-glass-preview-pane="true"></div></div>`;
    const box = (inside: string) => `<div data-glass-preview-backdrop="true">${inside}</div>`;
    expect(drawn(null, "panel")).toBe(box(image() + veil + frost()));
    expect(drawn("blob:imagen", "panel"), "the image lies behind the pane too, blurred").toBe(box(image(photo) + veil + frost(photo)));
    for (const variant of ["cards", "intense"] as const) expect(drawn("blob:imagen", variant), variant).toBe(box(image(photo) + veil));
  });
});

describe("Glass's variants «Tarjetas» and «Intenso» (D18, D40, PR 7f-3)", () => {
  const BOTH = ':root[data-preset="glass"]:where([data-glass-variant="cards"], [data-glass-variant="intense"])';
  const PREVIEW = '[data-glass-preview]:where([data-glass-preview-variant="cards"], [data-glass-preview-variant="intense"])';
  const INTENSE = rule(':root[data-preset="glass"]:where([data-glass-variant="intense"])');

  it("have the values of glass-variant.ts, a closed list with «Panel»'s: only «Intenso» lets more through, and none has a blur of its own", () => {
    expect(GLASS_VARIANTS).toEqual(["panel", "cards", "intense"]);
    expect(GLASS_LAYER).toEqual({ panel: { veil: 0.72, pane: 0.8 }, cards: { veil: 0.72, pane: 0.8 }, intense: { veil: 0.45, pane: 0.6 } });
    const css = { panel: ON, cards: { ...ON, ...rule(BOTH) }, intense: { ...ON, ...rule(BOTH), ...INTENSE } };
    for (const variant of GLASS_VARIANTS) {
      expect({ veil: percent(css[variant]["--glass-veil"]), pane: percent(css[variant]["--glass-pane"]) }, variant).toEqual(GLASS_LAYER[variant]);
      expect(css[variant]["--glass-blur"], variant).toBe("12px");
    }
    expect(rule(BOTH)).toEqual({ "--glass-strip": "var(--glass-surface)" });
    expect(INTENSE).toEqual({ "--glass-veil": "45%", "--glass-pane": "60%" });
    // The preview declares the same.
    expect(rule(PREVIEW)).toEqual(rule(BOTH));
    expect(rule('[data-glass-preview]:where([data-glass-preview-variant="intense"])')).toEqual(INTENSE);
  });

  it("lose to the five conditions that turn the layer off: the same specificity as the rule that turns it on, and before them", () => {
    const off = Math.min(...[':root[data-preset="glass"][data-contrast="more"] {', ':root[data-preset="glass"][data-transparency="reduce"] {', "@media (prefers-contrast: more) {", "@media (prefers-reduced-transparency: reduce) {", "@media (forced-colors: active) {"].map((r) => globals.indexOf(r)));
    expect(off).toBeGreaterThan(-1);
    // Every mention of a variant is inside :where(), which adds no specificity.
    const named = globals.match(/\[data-glass-(preview-)?variant="[a-z]+"\]/g)!.length;
    const inWhere = [...globals.matchAll(/:where\(([^)]*)\)/g)].reduce((n, m) => n + (m[1].match(/data-glass-(preview-)?variant=/g)?.length ?? 0), 0);
    expect(inWhere).toBe(named);
    for (const m of globals.matchAll(/\[data-glass-(preview-)?variant=/g)) expect(m.index).toBeLessThan(off);
    // What those conditions reset is what the variants' rules paint with.
    expect(globals.slice(globals.indexOf(`${BOTH} {`), off)).not.toMatch(/#[0-9a-f]{3,8}\b|\b(rgb|hsl)a?\(/);
  });

  it("have no pane under the content: the page's background itself is blurred, and only marked cards and strips take the pane's color", () => {
    expect(rule(`${BOTH} [data-glass-frost]`)).toEqual({ display: "none" });
    expect(rule(`${BOTH} [data-glass-image]`)).toEqual(rule("[data-glass-frost] [data-glass-image]"));
    expect(rule(`${BOTH} [data-glass-card]`)).toEqual({ "background-color": "var(--glass-surface)" });
    // Nothing that would move the page (D41): a color and a border image in the ring outside the box.
    expect(rule(`${BOTH} [data-glass-strip]`)).toEqual({ "background-color": "var(--glass-strip)", "border-image": "radial-gradient(farthest-side, var(--glass-strip) 90%, transparent) 49% / 0.5rem / 0.5rem" });
    expect(rule(`${BOTH} [data-glass-card]:is(:focus-visible, :has(> :focus-visible, > ul > li > :focus-visible))`)).toEqual({ "box-shadow": "0 0 0 0.375rem var(--glass-strip)" });
    // The dock's ring rests on the dock's own color, with any preset.
    expect(globals).toMatch(/@media \(width < 48rem\) \{\s*nav\[data-collapsed\]:has\(:focus-visible\) \{\s*box-shadow: 0 0 0 0\.375rem var\(--theme-surface\);\s*\}\s*\}/);
    // «Intenso» alone draws a line around the browser's own checkboxes and radio buttons.
    const intense = ':root[data-preset="glass"]:where([data-glass-variant="intense"])';
    expect(rule(`${intense} :is(input[type="checkbox"], input[type="radio"])`)).toEqual({ "box-shadow": "0 0 0 2px var(--theme-control)" });
    expect(rule(`${intense} input[type="radio"]`)).toEqual({ "border-radius": "9999px" });
    // No rule paints a card or a strip in «Panel» or in another preset.
    for (const m of globals.matchAll(/[^{}]*\[data-glass-(card|strip)\][^{}]*\{/g)) expect(m[0].trim().startsWith(BOTH), m[0]).toBe(true);
  });

  it("are drawn in the preview as on the page: the background blurred and cut by its own box, a strip and a card", () => {
    expect(rule(`${PREVIEW} [data-glass-preview-backdrop]`)).toEqual({ overflow: "hidden" });
    expect(rule(`${PREVIEW} [data-glass-preview-image]`)).toEqual(rule("[data-glass-preview-frost] [data-glass-preview-image]"));
    expect(rule("[data-glass-preview-card]")).toEqual(rule(`${BOTH} [data-glass-card]`));
    expect(rule("[data-glass-preview-strip]")).toEqual(rule(`${BOTH} [data-glass-strip]`));
  });

  for (const variant of GLASS_VARIANTS) {
    for (const mode of ["light", "dark"] as const) {
      it(`${variant}, ${mode}: the border of a control reaches 3.2:1 on a pane over any background (the user's answer 13)`, () => {
        const { control } = paintedColors(withGlassVariant(glass, variant), mode);
        for (const end of paneEnds(glass[mode].colors, variant)) expect(contrastRatio(control, end), end).toBeGreaterThanOrEqual(3.2);
      });
    }
  }

  it("the pane's two ends in glass-variant.ts are the ones this file works out on its own", () => {
    for (const variant of GLASS_VARIANTS) {
      for (const mode of ["light", "dark"] as const) {
        const { veil, pane } = GLASS_LAYER[variant];
        const mine = paneExtremes(glass[mode].colors, veil, pane);
        paneEnds(glass[mode].colors, variant).forEach((end, i) => channels(end).forEach((c, j) => expect(Math.abs(c - channels(mine[i])[j]), `${variant} ${mode} ${end}`).toBeLessThanOrEqual(1)));
      }
    }
  });
});
