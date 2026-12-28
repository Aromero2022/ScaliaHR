import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ThemeValueError, themeCss } from "@/lib/theme/css";
import { deriveHighContrast } from "@/lib/theme/high-contrast";
import { DEFAULT_THEME_ATTRIBUTES, DEFAULT_THEME_CSS } from "@/lib/theme";
import { PRESETS } from "@/lib/theme/presets";
import { clean } from "@/lib/theme/presets/clean";
import {
  COLOR_TOKENS,
  FONT_STACKS,
  type FontId,
  PRESET_IDS,
  RADIUS_TOKENS,
  SHADOW_TOKENS,
  type ThemePreset,
  TRANSLUCENT_TOKENS,
} from "@/lib/theme/tokens";

/** D40: how a preset becomes CSS, and the Tailwind contract. What the server puts on <html> is preferences/root-layout.test.ts's. */

const withColor = (token: string, value: string): ThemePreset => ({
  ...clean,
  light: { ...clean.light, colors: { ...clean.light.colors, [token]: value } },
});

describe("themeCss (D40)", () => {
  const css = themeCss(clean);

  it("renders every token for light, dark and both high-contrast variants", () => {
    // light; dark for data-theme=dark and for system on a dark OS; high contrast
    // light and dark for data-contrast=more (3 blocks) and for auto with prefers-contrast (3 more).
    for (const token of COLOR_TOKENS) {
      expect(css.match(new RegExp(`--theme-${token}:`, "g"))?.length).toBe(9);
    }
    for (const token of RADIUS_TOKENS) expect(css).toContain(`--theme-radius-${token}:`);
    for (const token of SHADOW_TOKENS) expect(css).toContain(`--theme-shadow-${token}:`);
    expect(css).toContain("--theme-font-sans:var(--font-inter)");
  });

  it("selects the mode with data-theme and the contrast with data-contrast, falling back to the OS", () => {
    expect(css).toContain(`:root[data-theme="dark"]{color-scheme:dark;`);
    expect(css).toContain(`@media (prefers-color-scheme:dark){:root[data-theme="system"]{color-scheme:dark;`);
    expect(css).toContain(`:root[data-contrast="more"]{`);
    expect(css).toContain(`@media (prefers-contrast:more){:root[data-contrast="auto"]{`);
    expect(css).toContain(`@media (prefers-contrast:more) and (prefers-color-scheme:dark){:root[data-contrast="auto"][data-theme="system"]{`);
    const darkFg = clean.dark.colors.fg;
    const moreDarkFg = deriveHighContrast(clean.dark.colors).fg;
    expect(css).toContain(`--theme-fg:${darkFg};`);
    expect(css).toContain(`--theme-fg:${moreDarkFg};`);
  });

  it("is what the app renders by default", () => {
    expect(DEFAULT_THEME_CSS).toBe(css);
    expect(DEFAULT_THEME_ATTRIBUTES).toEqual({ "data-preset": "clean", "data-theme": "system", "data-contrast": "auto" });
  });

  it("keeps Clean's CSS, the one every company gets until PR 7c, byte for byte", () => {
    // SHA-256 of the text: a change here changes every tenant's theme, so it
    // must be deliberate and update this digest. PR 7d added only the four
    // header variables (each mode's surface, fg, control and surface-hover):
    // without them the text is still the one before PR 7b.
    // PR 7e-2a added only the two bar-logo variables of each of the nine rules (bar-logo.ts): without them the
    // text is still PR 7d's, and without the header variables too, the one before PR 7b.
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(sha(DEFAULT_THEME_CSS)).toBe("03b045170249b157bec2c15d97dde8a341ea73dea33665fdf366b44925fe16f7");
    const bar = /--theme-bar-logo-(light|dark):(block|none);/g;
    // Clean's bar is light in the light rules and dark in the dark ones, in the order themeCss writes the nine rules.
    expect(DEFAULT_THEME_CSS.match(bar)?.join("")).toBe(
      [true, false, false, true, false, false, true, false, false]
        .map((light) => (light ? "--theme-bar-logo-light:block;--theme-bar-logo-dark:none;" : "--theme-bar-logo-light:none;--theme-bar-logo-dark:block;"))
        .join(""),
    );
    const withoutBar = DEFAULT_THEME_CSS.replace(bar, "");
    expect(sha(withoutBar)).toBe("ee7adbbd99a2d7a59b0c0960b1468f4b84b3be6098328f66f6876f43fa7c01f5");
    const header = /--theme-(header|on-header|header-control|header-hover):#[0-9a-f]{6};/g;
    // Nine rules carry colors: light once, dark twice, high-contrast light twice and dark four times.
    expect(withoutBar.match(header)).toHaveLength(4 * 9);
    expect(sha(withoutBar.replace(header, ""))).toBe("73c0fd409bf296691cd45fa89c7157d7f0eb7df3cdb423ad7b1841c39be4b87b");
  });

  it("refuses any value that is not a plain color, length or shadow (a theme is data, D18)", () => {
    for (const bad of ["red", "#fff", "#ffffff;}body{display:none", "url(https://x.test/a.png)", "#ffffff80", ""]) {
      expect(() => themeCss(withColor("fg", bad)), bad).toThrow(ThemeValueError);
    }
    expect(() => themeCss(withColor("overlay", "#00000099"))).not.toThrow();
    expect(() => themeCss({ ...clean, radius: { ...clean.radius, lg: "1rem;}html{color:red" } })).toThrow(ThemeValueError);
    expect(() =>
      themeCss({ ...clean, dark: { ...clean.dark, shadows: { ...clean.dark.shadows, sm: "0 1px 2px #000000; background:red" } } }),
    ).toThrow(ThemeValueError);
    expect(() => themeCss({ ...clean, font: "comic" as ThemePreset["font"] })).toThrow(ThemeValueError);
    // PR 7c: a shadow that is not text is a ThemeValueError too, not a TypeError from split().
    for (const bad of [null, 0, ["0 1px 2px #000000"]]) {
      const shadows = { ...clean.light.shadows, sm: bad } as unknown as ThemePreset["light"]["shadows"];
      expect(() => themeCss({ ...clean, light: { ...clean.light, shadows } }), String(bad)).toThrow(ThemeValueError);
    }
  });

  it("refuses a font outside the closed list, prototype names included (D18)", () => {
    for (const bad of ["comic", "toString", "constructor", "__proto__", "hasOwnProperty", ""]) {
      expect(() => themeCss({ ...clean, font: bad as FontId }), bad).toThrow(ThemeValueError);
      expect(() => themeCss({ ...clean, headingFont: bad as FontId }), bad).toThrow(ThemeValueError);
    }
  });

  it("sets a heading font only for a preset that has its own", () => {
    expect(css).not.toContain("--theme-font-heading");
    const serif = themeCss({ ...clean, headingFont: "source-serif-4" });
    expect(serif.match(/--theme-font-heading:/g)?.length).toBe(1);
    expect(serif).toContain(`:root{--theme-font-sans:${FONT_STACKS.inter};--theme-font-heading:${FONT_STACKS["source-serif-4"]};`);
  });
});

describe("the six presets (D18)", () => {
  it("are registered under their ids, in order, with Clean as the default", () => {
    expect(Object.keys(PRESETS)).toEqual([...PRESET_IDS]);
    expect(PRESET_IDS[0]).toBe("clean");
    expect(DEFAULT_THEME_ATTRIBUTES["data-preset"]).toBe("clean");
    expect(new Set(PRESET_IDS.map((id) => PRESETS[id].label)).size).toBe(PRESET_IDS.length);
  });

  it("use the approved fonts: Soft in Source Sans 3, Editorial with Source Serif 4 headings, the rest Inter", () => {
    const fonts = Object.fromEntries(PRESET_IDS.map((id) => [id, [PRESETS[id].font, PRESETS[id].headingFont ?? null]]));
    expect(fonts).toEqual({
      clean: ["inter", null],
      glass: ["inter", null],
      soft: ["source-sans-3", null],
      midnight: ["inter", null],
      editorial: ["source-sans-3", "source-serif-4"],
      bento: ["inter", null],
    });
  });

  // Only the skin: a preset is values for the tokens, so it cannot reach the
  // layout or the navigation. Its CSS sets the color scheme and --theme-* only.
  const SKIN_KEYS = ["id", "label", "font", "headingFont", "radius", "light", "dark", "contrastOverrides"];
  const declarations = (text: string) => text.replace(/@media[^{]*{/g, "").match(/[{;][^{};]+(?=[;}])/g)?.map((d) => d.slice(1)) ?? [];

  for (const id of PRESET_IDS) {
    const preset = PRESETS[id];
    const out = themeCss(preset);

    it(`${id}: renders every token in the 9 blocks and nothing but the skin`, () => {
      for (const key of Object.keys(preset)) expect(SKIN_KEYS, key).toContain(key);
      for (const token of COLOR_TOKENS) expect(out.match(new RegExp(`--theme-${token}:`, "g"))?.length, token).toBe(9);
      expect(out).toContain(`--theme-font-sans:${FONT_STACKS[preset.font]};`);
      const props = declarations(out).map((d) => d.slice(0, d.indexOf(":")));
      expect(props.length).toBeGreaterThan(COLOR_TOKENS.length * 9);
      for (const prop of props) expect(prop, prop).toMatch(/^(color-scheme|--theme-[a-z0-9-]+)$/);
    });

    // D40: every token of every preset is a solid color; only the modal
    // backdrop (overlay) may be translucent. Since PR 7f-1 Glass's translucency
    // is a layer outside themeCss (globals.css), which
    // prefers-reduced-transparency, prefers-contrast, forced colors and the
    // app's own high contrast turn off; its proof is glass-layer.test.ts.
    it(`${id}: every color but the overlay is opaque, in light, dark and both high-contrast variants`, () => {
      const colors = [...out.matchAll(/--theme-([a-z0-9-]+):(#[0-9a-f]+);/g)].filter(([, token]) => (COLOR_TOKENS as readonly string[]).includes(token));
      expect(colors.length).toBe(COLOR_TOKENS.length * 9);
      for (const [, token, value] of colors) {
        if (TRANSLUCENT_TOKENS.includes(token as (typeof COLOR_TOKENS)[number])) continue;
        expect(value, token).toMatch(/^#[0-9a-f]{6}$/);
      }
      expect(out).not.toMatch(/backdrop-filter|rgba|hsla|transparent|opacity/);
    });
  }
});

describe("Tailwind contract in globals.css (D40)", () => {
  const globals = readFileSync(path.resolve(__dirname, "../../src/app/globals.css"), "utf-8");

  it("drops the default palette", () => {
    expect(globals).toMatch(/--color-\*:\s*initial;/);
  });

  it("maps exactly the theme tokens, each to its --theme-* variable", () => {
    const mapped = [...globals.matchAll(/--color-([a-z0-9-]+):\s*var\(--theme-([a-z0-9-]+)\);/g)];
    expect(mapped.map((m) => m[1]).sort()).toEqual([...COLOR_TOKENS].sort());
    for (const m of mapped) expect(m[2]).toBe(m[1]);
    for (const t of RADIUS_TOKENS) expect(globals).toContain(`--radius-${t}: var(--theme-radius-${t});`);
    for (const t of SHADOW_TOKENS) expect(globals).toContain(`--shadow-${t}: var(--theme-shadow-${t});`);
    expect(globals).toContain("--font-sans: var(--theme-font-sans);");
  });

  it("gives headings the preset's heading font, or the body's when it has none (D18)", () => {
    expect(globals).toMatch(/h1,\s*h2,\s*h3,\s*h4,\s*h5,\s*h6\s*{\s*font-family: var\(--theme-font-heading, var\(--theme-font-sans\)\);\s*}/);
  });

  it("drops motion to zero for prefers-reduced-motion and keeps a visible focus", () => {
    expect(globals).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*{\s*:root\s*{[^}]*--motion-base: 0ms;/);
    expect(globals).toMatch(/:focus-visible\s*{\s*outline: 2px solid var\(--theme-focus\);/);
  });

  it("drops motion to zero for the person's «Reducir siempre» too, with the values of the media query and no way back (PR 7h-1)", () => {
    const css = globals.replace(/\/\*[\s\S]*?\*\//g, "");
    const zero = "--motion-fast: 0ms; --motion-base: 0ms; --motion-slow: 0ms;";
    const bodies = (selector: string) =>
      [...css.matchAll(new RegExp(`(?:^|[{};])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^{}]*)\\}`, "g"))].map((m) => m[1].trim().replace(/\s+/g, " "));
    expect(bodies(':root[data-motion="reduce"]')).toEqual([zero]);
    expect(css.match(/@media \(prefers-reduced-motion: reduce\) \{\s*:root \{([^}]*)\}/)![1].trim().replace(/\s+/g, " ")).toBe(zero);
    expect(bodies(':root[data-motion="reduce"] .skeleton-block')).toEqual(["background-image: none; animation: none;"]);
    // Tailwind's own variant keeps asking the device, and also looks at the preference.
    expect(css).toMatch(
      /@custom-variant motion-safe \{\s*@media \(prefers-reduced-motion: no-preference\) \{\s*&:where\(:root:not\(\[data-motion="reduce"\]\) \*\) \{\s*@slot;\s*\}\s*\}\s*\}/,
    );
    // The attribute has one value; nothing turns motion on for whoever asked the device to reduce it.
    expect(new Set([...css.matchAll(/\[data-motion[^\]]*\]/g)].map((m) => m[0]))).toEqual(new Set(['[data-motion="reduce"]']));
    expect(new Set([...css.matchAll(/\[data-transparency[^\]]*\]/g)].map((m) => m[0]))).toEqual(new Set(['[data-transparency="reduce"]']));
  });

  it("no rule of a person's preference defines a color: they come from the theme's tokens alone (D41, PR 7h-1, 7h-2)", () => {
    const css = globals.replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...css.matchAll(/([^{};]*\[data-(?:motion|transparency|font-size|density)[^\]]*\][^{};]*)\{([^{}]*)\}/g)].filter((m) => !m[1].includes(":where("));
    expect(rules.map((m) => m[1].trim())).toEqual([
      ':root[data-font-size="large"]',
      ':root[data-font-size="extra_large"]',
      ':root[data-density="compact"]',
      ':root[data-motion="reduce"]',
      ':root[data-motion="reduce"] .skeleton-block',
      ':root[data-preset="glass"][data-transparency="reduce"]',
      ':root[data-transparency="reduce"] [data-glass-preview]',
    ]);
    for (const [, selector, body] of rules) {
      expect(body, selector).not.toMatch(/#[0-9a-f]{3,8}\b|\b(?:rgb|hsl|oklch|oklab|color-mix)a?\(|--theme-[a-z0-9-]+\s*:|--color-/i);
      for (const property of body.split(";").map((d) => d.slice(0, d.indexOf(":")).trim()).filter(Boolean)) {
        expect(property, selector).toMatch(/^(--motion-(fast|base|slow)|background-image|animation|--glass-(display|canvas|surface|strip|filter)|font-size|--density-(card|row|section))$/);
      }
    }
  });

  it("rings focus on the header bar in the bar's text color, but not inside the ⌘K dialog (PR 7d)", () => {
    expect(globals).toMatch(/\[data-app-header\] :focus-visible:not\(dialog \*\)\s*{\s*outline-color: var\(--theme-on-header\);\s*}/);
    // Every app header is the bar the rule reaches: it carries the attribute and the header color.
    const files = readdirSync(path.resolve(__dirname, "../../src"), { recursive: true, encoding: "utf-8" }).filter((f) => f.endsWith(".tsx"));
    const headers = files.flatMap((f) =>
      [...readFileSync(path.resolve(__dirname, "../../src", f), "utf-8").matchAll(/<header\b[^>]*>/g)].map((m) => [f, m[0]] as const),
    );
    expect(headers.length).toBeGreaterThanOrEqual(3);
    for (const [file, tag] of headers) {
      expect(tag, file).toContain("data-app-header");
      expect(tag, file).toMatch(/\bbg-header\b/);
    }
  });
});
