import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { barLogoVariant } from "@/lib/theme/bar-logo";
import { brandProblems, brandedPreset, suggestPrimary } from "@/lib/theme/brand";
import { contrastPairs, contrastRatio, mix } from "@/lib/theme/contrast";
import { paintedColors, paneEnds, withGlassVariant } from "@/lib/theme/glass-variant";
import { type LogoColors, logoLoss, type LogoPalette, logoPalettes, readLogo, UNREAD } from "@/lib/theme/logo-palettes";
import { PRESETS } from "@/lib/theme/presets";
import { PRESET_IDS } from "@/lib/theme/tokens";
import { logoFile, LOGOS, type LogoName, shapes, withLetters } from "./logos";

/**
 * D18, D40 (Phase 11, PR 7g-4; the user's answers of 2026-12-25 to 2026-12-27, ROADMAP): what is read of a logo, the
 * palettes made of it and when it is not seen whole on a bar. The logos are read here as the browser reads them, at up
 * to 512 px and without smoothing (logo-pixels.ts); in Chromium itself, in theme-wizard.spec.ts. That a palette's
 * colors are saved, by the server and by the database, in integration/theme-assistant.test.ts.
 */
const STYLES = PRESET_IDS.map((id) => PRESETS[id]);
const STYLE_BARS = STYLES.map((preset) => preset.light.colors.header);
const CHARCOAL = "#1f2937";
const LIGHT_GRAY = "#e2e8f0";

async function read(file: Buffer): Promise<LogoColors> {
  const { width: w, height: h } = await sharp(file).metadata();
  const scale = Math.min(1, 512 / Math.max(w!, h!));
  const [width, height] = [Math.max(1, Math.round(w! * scale)), Math.max(1, Math.round(h! * scale))];
  const data = await sharp(file).ensureAlpha().resize(width, height, { fit: "fill", kernel: "nearest" }).raw().toBuffer();
  return readLogo({ data: new Uint8ClampedArray(data), width, height });
}
const rgba = (hex: string, alpha = 255) => [...[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)), alpha];
/** A logo of one color, as readLogo() gives it. */
const plain = (color: string, gray = false): LogoColors => ({ main: color, parts: [color], pale: null, colors: [color], gray, whiteGround: false });
/** And a white one. */
const WHITE_LOGO: LogoColors = { ...UNREAD, main: "#ffffff", parts: ["#ffffff"], pale: "#ffffff" };
const offered = (light: LogoColors | null, dark: LogoColors | null = null) => logoPalettes(STYLES, light, dark);
const brief = (palettes: readonly LogoPalette[]) => palettes.map(({ id, primary, secondary }) => [id, primary, secondary]);
/** The bars a palette may put on the screen in light mode: its own, or the six styles'. */
const barsOf = ({ secondary }: LogoPalette) => (secondary === null ? STYLE_BARS : [secondary]);

const FIXED = [
  ["blue", "#1d4ed8", "#1f2a44"],
  ["teal", "#0f766e", "#0f3d3e"],
  ["wine", "#b91c1c", "#5b1a2b"],
];
const STEPS = [0, 32, 64, 96, 128, 160, 192, 224, 255];
const grid = (steps: readonly number[]) => steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`)));
/** The 729 colors of the prototype. */
const COLORS = grid(STEPS);

/** Each logo of the prototype: its main color, the ones for palettes, and what is offered with it. */
const EXPECTED: Readonly<Record<LogoName, { main: string | null; colors: string[]; palettes: (string | null)[][] }>> = {
  "an orange symbol with black letters": { main: "#f97316", colors: ["#f97316"], palettes: [["logo", "#db6513", CHARCOAL], ["bar", "#db6513", "#642e09"]] },
  "a small orange symbol with black letters": { main: "#111111", colors: ["#f97316"], palettes: [["logo", "#db6513", null], ["bar", "#db6513", "#fee3d0"], ["neutral", "#db6513", LIGHT_GRAY]] },
  "the same on a white ground": { main: "#111111", colors: ["#f97316"], palettes: [["logo", "#db6513", null], ["bar", "#db6513", "#fee3d0"], ["neutral", "#db6513", LIGHT_GRAY]] },
  "navy alone": { main: "#0b1f4b", colors: ["#0b1f4b"], palettes: [["logo", "#0b1f4b", null], ["bar", "#0b1f4b", "#ced2db"], ["neutral", "#0b1f4b", LIGHT_GRAY]] },
  "navy, thin letters only": { main: "#0b1f4b", colors: ["#0b1f4b"], palettes: [["logo", "#0b1f4b", null], ["bar", "#0b1f4b", "#ced2db"], ["neutral", "#0b1f4b", LIGHT_GRAY]] },
  "navy, thin letters on a white ground": { main: "#0b1f4b", colors: ["#0b1f4b"], palettes: [["logo", "#0b1f4b", null], ["bar", "#0b1f4b", "#ced2db"], ["neutral", "#0b1f4b", LIGHT_GRAY]] },
  "sky and blue": { main: "#38bdf8", colors: ["#38bdf8", "#1d4ed8"], palettes: [["logo", "#2b90bc", CHARCOAL], ["bar", "#2b90bc", "#164c63"], ["two", "#1d4ed8", "#164c63"]] },
  "yellow and red": { main: "#facc15", colors: ["#facc15", "#dc2626"], palettes: [["logo", "#a0830d", CHARCOAL], ["bar", "#a0830d", "#645208"], ["two", "#dc2626", "#645208"]] },
  "a fade from blue to purple": { main: "#6746ea", colors: ["#6746ea", "#385beb"], palettes: [["logo", "#6746ea", null], ["bar", "#6746ea", "#1a123b"], ["two", "#385beb", "#1a123b"]] },
  black: { main: "#111111", colors: ["#111111"], palettes: [["logo", "#111111", null], ["blue", "#1d4ed8", null], ["teal", "#0f766e", null]] },
  gray: { main: "#6b7280", colors: ["#6b7280"], palettes: [["logo", "#6b7280", null], ["blue", "#1d4ed8", null], ["teal", "#0f766e", null]] },
  "black on a white ground": { main: "#111111", colors: ["#111111"], palettes: [["logo", "#111111", null], ["blue", "#1d4ed8", null], ["teal", "#0f766e", null]] },
  white: { main: "#ffffff", colors: [], palettes: FIXED },
  "white on a full blue ground": { main: "#1d4ed8", colors: ["#1d4ed8"], palettes: [["logo", "#1d4ed8", null], ["bar", "#1d4ed8", "#d2dcf7"], ["neutral", "#1d4ed8", LIGHT_GRAY]] },
  "a blue of 16 × 4 px": { main: "#1d4ed8", colors: ["#1d4ed8"], palettes: [["logo", "#1d4ed8", null], ["bar", "#1d4ed8", "#d2dcf7"], ["neutral", "#1d4ed8", LIGHT_GRAY]] },
  "a blue that is nearly black": { main: "#0b1020", colors: ["#0b1020"], palettes: [["logo", "#0b1020", null], ["blue", "#1d4ed8", null], ["teal", "#0f766e", null]] },
  "green with gray letters": { main: "#15803d", colors: ["#15803d"], palettes: [["logo", "#15803d", null], ["bar", "#15803d", "#072d15"], ["neutral", "#15803d", LIGHT_GRAY]] },
};
const GROUNDS: readonly LogoName[] = ["the same on a white ground", "navy, thin letters on a white ground", "black on a white ground"];

describe("what is read of a logo", () => {
  it.each(Object.keys(LOGOS) as LogoName[])("%s: its colors and its palettes, and the same palettes as a JPEG", async (name) => {
    const { main, colors, palettes } = EXPECTED[name];
    const png = await read(await logoFile(LOGOS[name]));
    expect(png).toMatchObject({ main, colors, whiteGround: GROUNDS.includes(name) });
    expect(brief(offered(png))).toEqual(palettes);
    // A JPEG has no clear ground, so it lies on white, and its colors move a little.
    const jpeg = await read(await logoFile(LOGOS[name], "jpeg"));
    expect(brief(offered(jpeg)).map(([id]) => id)).toEqual(palettes.map(([id]) => id));
    // White over the whole edge, but for the one that is blue up to it; blank, it is nothing to read.
    if (name === "white") expect(jpeg).toEqual(UNREAD);
    else if (name !== "a blue of 16 × 4 px") expect(jpeg.whiteGround).toBe(name !== "white on a full blue ground");
  });

  /** An image of one row, of runs of a color. */
  const row = (...runs: [rgba: number[], n: number][]) => {
    const data = runs.flatMap(([rgba, n]) => Array.from({ length: n }, () => rgba).flat());
    return readLogo({ data: new Uint8ClampedArray(data), width: data.length / 4, height: 1 });
  };
  const CLEAR = [0, 0, 0, 0];

  it("counts no transparent pixel, whatever color it holds, and gives nothing for an empty image", () => {
    expect(row([[250, 0, 0, 100], 90], [[29, 78, 216, 255], 10])).toEqual({ main: "#1d4ed8", parts: ["#1d4ed8"], pale: null, colors: ["#1d4ed8"], gray: false, whiteGround: false });
    expect(row([[250, 0, 0, 127], 9])).toEqual(UNREAD);
    expect(row()).toEqual(UNREAD);
  });

  it("takes the shades toward white for their own color, and not for another", () => {
    const soft = [0.2, 0.4, 0.6, 0.8].map((amount): [number[], number] => [rgba(mix("#0b1f4b", "#ffffff", amount)), 15]);
    expect(row([rgba("#0b1f4b"), 40], ...soft, [CLEAR, 50])).toMatchObject({ main: "#0b1f4b", parts: ["#0b1f4b"], colors: ["#0b1f4b"] });
    // Sky is no tint of blue.
    expect(row([rgba("#1d4ed8"), 40], [rgba("#38bdf8"), 40], [CLEAR, 50]).colors).toHaveLength(2);
  });

  it("leaves black and gray letters out of the palettes and in what can be lost, down to a small part", async () => {
    const letters = await read(await logoFile(LOGOS["an orange symbol with black letters"]));
    expect(letters).toMatchObject({ colors: ["#f97316"], parts: ["#f97316", "#111111"], gray: false });
    expect(row([[29, 78, 216, 255], 95], [[17, 17, 17, 255], 5], [CLEAR, 10])).toMatchObject({ main: "#1d4ed8", parts: ["#1d4ed8", "#111111"] });
    expect(row([[29, 78, 216, 255], 98], [[17, 17, 17, 255], 2], [CLEAR, 10])).toMatchObject({ parts: ["#1d4ed8"] });
  });

  it("takes for white or nearly so what is 180 or more on the three channels, from 4 % of what is drawn, touching no other color", () => {
    const beside = (color: number[], n = 10) => row([rgba("#1d4ed8"), 100 - n], [CLEAR, 1], [[...color, 255], n]).pale;
    expect(beside([180, 180, 180])).toBe("#b4b4b4");
    for (const color of [[179, 255, 255], [255, 179, 255], [255, 255, 179]]) expect(beside(color), String(color)).toBeNull();
    expect([beside([255, 255, 255], 4), beside([255, 255, 255], 3)]).toEqual(["#ffffff", null]);
    expect(row([rgba("#1d4ed8"), 90], [rgba("#ffffff"), 10]).pale).toBeNull();
    // The color it touches may be above it; and the end of a row does not touch the start of the next one.
    const pixels = (width: number, ...colors: (readonly number[])[]) => readLogo({ data: new Uint8ClampedArray(colors.flat()), width, height: colors.length / width });
    const [blue, white] = [rgba("#1d4ed8"), rgba("#ffffff")];
    expect(pixels(1, ...Array.from({ length: 9 }, () => blue), white).pale).toBeNull();
    expect(pixels(3, blue, CLEAR, white, blue, CLEAR, white).pale).toBe("#ffffff");
    expect(pixels(3, white, CLEAR, blue, white, CLEAR, blue).pale).toBe("#ffffff");
  });

  it("takes a plain area for a color of its own when there is more of it than of the darker color it is a tint of", async () => {
    const most = async (light: string, dark: string) => read(await logoFile(shapes([...Array<string>(6).fill(light), dark])));
    const lightGray = await most("#d1d5db", "#000000");
    expect(lightGray).toMatchObject({ main: "#d1d5db", parts: ["#d1d5db", "#000000"], colors: ["#d1d5db"], gray: true });
    expect([logoLoss("#ffffff", lightGray, null), logoLoss(CHARCOAL, lightGray, null)]).toEqual(["main", "part"]);
    expect(offered(lightGray)[0]).toMatchObject({ id: "logo", secondary: CHARCOAL });
    expect((await most("#bfc8e0", "#1e3a8a")).main).toBe("#bfc8e0");
    // With less of it than of the darker one, it is that color's.
    expect(await read(await logoFile(shapes(["#bfc8e0", ...Array<string>(6).fill("#1e3a8a")])))).toMatchObject({ main: "#1e3a8a", parts: ["#1e3a8a"] });
  });

  it("and not the soft edge of strokes so thin that there is more edge than stroke", () => {
    const line = ["#ffffff", "#8ea7ec", "#1d4ed8", "#8ea7ec", "#ffffff"].flatMap((hex) => rgba(hex));
    const data = Array.from({ length: 12 * 40 }, () => line).flat();
    const strokes = readLogo({ data: new Uint8ClampedArray(data), width: 5 * 12, height: 40 });
    expect(strokes).toMatchObject({ main: "#1d4ed8", parts: ["#1d4ed8"], colors: ["#1d4ed8"] });
    expect(logoLoss("#ffffff", strokes, null)).toBeNull();
    // Nor a halo so pale that it is nearly the white beside it, as a JPEG leaves, or that fades into the clear.
    for (const [halo, beside] of [["#e6f4fe", rgba("#ffffff")], ["#8ea7ec", rgba("#8ea7ec", 0)]] as const) {
      const edge = [...rgba(halo), ...rgba(halo)];
      const across = Array.from({ length: 12 * 40 }, () => [...beside, ...edge, ...rgba("#1d4ed8"), ...edge, ...beside]).flat();
      const soft = readLogo({ data: new Uint8ClampedArray(across), width: 7 * 12, height: 40 });
      expect(soft, halo).toMatchObject({ main: "#1d4ed8", parts: ["#1d4ed8"] });
    }
  });

  it("with so many colors that none is a main one, measures the one there is most of, and the palettes are the fixed ones", () => {
    // The twelve of the wheel and three dark ones, the same amount of each and a little more of the yellow.
    const wheel = [...grid([0, 110, 220]).filter((hex) => /00/.test(hex) && /dc/.test(hex)), "#5a0000", "#005a00", "#00005a"];
    const confetti = row(...wheel.map((hex): [number[], number] => [[...[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)), 255], hex === "#dcdc00" ? 11 : 10]), [CLEAR, 20]);
    expect(confetti).toMatchObject({ main: "#dcdc00", colors: [], gray: false });
    expect(confetti.parts).toHaveLength(15);
    expect(logoLoss("#ffffff", confetti, null)).toBe("main");
    expect(brief(offered(confetti))).toEqual(FIXED);
  });

  it("white letters beside a color: the palettes are of the color, and what is measured is the white, which is most of the logo", async () => {
    const logo = await read(await logoFile(`${LOGOS.white.slice(0, LOGOS.white.indexOf("<circle"))}<circle cx="60" cy="100" r="40" fill="#2563eb"/>${LOGOS.white.slice(LOGOS.white.indexOf("<g "))}`));
    expect(logo).toMatchObject({ main: "#ffffff", parts: ["#ffffff", "#2563eb"], colors: ["#2563eb"], whiteGround: false });
    for (const bar of STYLE_BARS) expect(logoLoss(bar, logo, null), bar).toBe("main");
    for (const palettes of [offered(logo), offered(null, logo)]) {
      expect(palettes[0]).toMatchObject({ id: "logo", primary: "#2563eb", secondary: CHARCOAL });
      expect(palettes.flatMap(barsOf).filter((bar) => barLogoVariant(bar) === "light")).toEqual([]);
    }
    // White letters inside their color are that color's, however much white there is.
    const badge = shapes(["#2563eb"]).replace("</svg>", '<rect x="30" y="25" width="340" height="50" fill="#ffffff"/></svg>');
    expect(await read(await logoFile(badge))).toMatchObject({ main: "#2563eb", parts: ["#2563eb"] });
  });

  it("tells a white ground from a white logo and from white inside a color", async () => {
    // Letters so thin that they are under 2 % of the image are still what it draws.
    const thin = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="100%" height="100%" fill="#ffffff"/><path d="M40 50H140" stroke="#b91c1c" stroke-width="4"/></svg>`;
    expect(await read(await logoFile(thin))).toMatchObject({ main: "#b91c1c", colors: ["#b91c1c"], whiteGround: true });
    expect(await read(await logoFile(LOGOS.white))).toEqual(WHITE_LOGO);
    expect((await read(await logoFile(LOGOS["white on a full blue ground"]))).whiteGround).toBe(false);
    expect(await read(await logoFile(shapes([], "#ffffff"))), "a blank page").toEqual(UNREAD);
  });
});

describe("the palettes (the user's rules)", () => {
  it.each([
    ["yellow", "#facc15", "#a0830d"],
    ["orange", "#f97316", "#db6513"],
    ["sky", "#38bdf8", "#2b90bc"],
  ])("«Color del logo» in %s has the charcoal bar, a color that passes, and the logo's own to show beside it", (_, color, moved) => {
    const palettes = offered(plain(color));
    expect(palettes[0]).toEqual({ id: "logo", primary: moved, secondary: CHARCOAL, from: color });
    // «Neutra» would be the same one, so it is shown once.
    expect(palettes.map(({ id }) => id)).toEqual(["logo", "bar"]);
  });

  it.each([
    ["navy", "#0b1f4b"],
    ["blue", "#1d4ed8"],
    ["wine", "#b91c1c"],
  ])("«Neutra» in %s has the light gray bar, and «Color del logo» the style's", (_, color) => {
    expect(brief(offered(plain(color))).filter(([id]) => id !== "bar")).toEqual([
      ["logo", color, null],
      ["neutral", color, LIGHT_GRAY],
    ]);
  });

  it("«Neutra» in a green or a mid red, which are seen on charcoal, has it", () => {
    for (const color of ["#16a34a", "#ef4444"]) expect(brief(offered(plain(color))).at(-1), color).toEqual(["neutral", expect.any(String), CHARCOAL]);
  });

  it("«Dos colores» is the second color with a bar in a tone of the first", async () => {
    const two = offered(await read(await logoFile(shapes(["#0f766e", "#0f766e", "#be185d"]))));
    expect(two.map(({ id }) => id)).toEqual(["logo", "bar", "two"]);
    expect(two[2]).toMatchObject({ primary: "#be185d", from: "#be185d", secondary: two[1]!.secondary });
    expect(two[1]!.primary).toBe("#0f766e");
  });

  it.each([
    ["none", null],
    ["one that cannot be read", UNREAD],
    ["a white one", WHITE_LOGO],
  ])("the three fixed ones, and only them, with %s", (_, logo) => {
    expect(brief(offered(logo))).toEqual(FIXED);
    expect(offered(logo).every(({ from }) => from === null)).toBe(true);
  });

  it("the fixed ones keep the style's bar where the logo is not seen on their dark one", () => {
    expect(brief(offered(plain("#111111", true)))).toEqual([["logo", "#111111", null], ["blue", "#1d4ed8", null], ["teal", "#0f766e", null]]);
    const lightGray = brief(offered(plain("#d1d5db", true)));
    expect(lightGray.slice(1)).toEqual(FIXED.slice(0, 2));
    expect(lightGray[0]![2]).toBe(CHARCOAL);
  });

  it("come from the logo for light backgrounds, or from the dark one's when it is the only one; with both, a dark bar shows the other", () => {
    expect(brief(offered(null, plain("#facc15")))).toEqual(brief(offered(plain("#facc15"))));
    // Navy is not seen on a dark bar; its white version is.
    const white = WHITE_LOGO;
    expect(brief(offered(plain("#0b1f4b"), white))).toEqual([["logo", "#0b1f4b", null], ["bar", "#0b1f4b", "#040c1e"], ["neutral", "#0b1f4b", CHARCOAL]]);
  });

  it("a logo that could not be read counts as none: the bars are measured with the other one", () => {
    for (const color of ["#0b1f4b", "#facc15"]) {
      expect(offered(plain(color), UNREAD)).toEqual(offered(plain(color)));
      expect(offered(UNREAD, plain(color))).toEqual(offered(null, plain(color)));
    }
    expect(brief(offered(UNREAD, UNREAD))).toEqual(FIXED);
  });

  it("none with the logos in each other's place, where no bar shows them (the user's answer 3 of 2026-12-27)", () => {
    const white = WHITE_LOGO;
    expect(offered(white, plain("#0b1f4b"))).toEqual([]);
    expect(offered(plain("#facc15"), plain("#0b1f4b"))).toEqual([]);
  });

  it("no palette has a bar where the logo's main color is under 3:1, for every color alone and in pairs; and with none left, the logos are swapped", () => {
    const seen = (palette: LogoPalette, light: LogoColors | null, dark: LogoColors | null) =>
      barsOf(palette).every((bar) => {
        const shown = barLogoVariant(bar) === "dark" ? (dark ?? light)! : (light ?? dark)!;
        return contrastRatio(shown.main!, bar) >= 3;
      });
    for (const color of COLORS) {
      const palettes = offered(plain(color));
      expect(palettes.length, color).toBeGreaterThan(0);
      expect(palettes.filter((palette) => !seen(palette, plain(color), null)), color).toEqual([]);
      expect(new Set(brief(palettes).map(([, primary, bar]) => `${primary} ${bar}`)).size, color).toBe(palettes.length);
    }
    let none = 0;
    const few = grid([0, 85, 170, 255]);
    for (const a of few)
      for (const b of few) {
        const palettes = offered(plain(a), plain(b));
        expect(palettes.filter((palette) => !seen(palette, plain(a), plain(b))), `${a} ${b}`).toEqual([]);
        if (palettes.length > 0) continue;
        none++;
        expect(offered(plain(b), plain(a)).length, `${a} ${b}, swapped`).toBeGreaterThan(0);
      }
    expect(none).toBeGreaterThan(0);
  });

  describe("option A, with the palettes of the 729 colors and the fixed ones", () => {
    const palettes = [...COLORS.flatMap((color) => offered(plain(color))), ...offered(null)];
    // Each primary and each bar once: no pair of colors that is measured has one of each, which the first test checks.
    const [primaries, bars] = [[...new Set(palettes.map(({ primary }) => primary))], [...new Set(palettes.map(({ secondary }) => secondary))]];
    const brands = Array.from({ length: Math.max(primaries.length, bars.length) }, (_, i) => ({
      primary: primaries[i % primaries.length]!,
      secondary: bars[i % bars.length]!,
      font: null,
    }));

    it("covers them all: more than 700 primary colors and as many bars, which no measure mixes, and «Panel» and «Tarjetas», painted with Glass's colors", () => {
      expect(Math.min(primaries.length, bars.length)).toBeGreaterThan(700);
      const bar = (token: string) => /header/.test(token);
      const main = (token: string) => /accent/.test(token);
      expect(contrastPairs().filter(({ fg, bg }) => (bar(fg) && main(bg)) || (main(fg) && bar(bg)))).toEqual([]);
      for (const variant of ["panel", "cards"] as const) expect(withGlassVariant(PRESETS.glass, variant)).toEqual(PRESETS.glass);
    });

    it.each(PRESET_IDS)("they all pass in %s, in light, dark and high contrast", (id) => {
      expect(brands.filter((brand) => brandProblems(PRESETS[id], brand).length > 0)).toEqual([]);
    }, 60_000);

    it("in «Intenso» they pass as they are or after «Aplicar sugerencia», with no text under 4.5:1 in light mode", () => {
      const intense = withGlassVariant(PRESETS.glass, "intense");
      let suggested = 0;
      for (const brand of brands) {
        const passes = brandProblems(intense, brand).length === 0;
        if (!passes) suggested++;
        const used = passes ? brand : { ...brand, primary: suggestPrimary(intense, brand.primary)! };
        if (!passes) expect(brandProblems(intense, used), JSON.stringify(brand)).toEqual([]);
        // Said again without brandProblems(): the worst text of a light pane, over black and over white.
        const themed = brandedPreset(intense, used);
        const colors = paintedColors(themed, "light");
        for (const surface of [colors.surface, ...paneEnds(themed.light.colors, "intense")]) {
          const set = { ...colors, surface };
          const worst = Math.min(...contrastPairs().filter(({ kind }) => kind === "text").map(({ fg, bg }) => contrastRatio(set[fg], set[bg])));
          expect(worst, `${JSON.stringify(used)} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(suggested).toBeGreaterThan(0);
    }, 60_000);
  });
});

describe("why a logo is not seen whole on a bar (the user's answer 2 of 2026-12-27)", () => {
  it("its main color falls under 3:1, on a light bar or a dark one", () => {
    expect(logoLoss("#ffffff", plain("#facc15"), null)).toBe("main");
    expect(logoLoss(CHARCOAL, plain("#0b1f4b"), null)).toBe("main");
    expect(logoLoss("#ffffff", plain("#0b1f4b"), null)).toBeNull();
  });

  it("another part of it falls under 3:1 on a dark bar, black or not; not on a light one", async () => {
    const letters = await read(await logoFile(LOGOS["an orange symbol with black letters"]));
    expect(logoLoss(CHARCOAL, letters, null)).toBe("part");
    const blue = await read(await logoFile(LOGOS["sky and blue"]));
    expect(logoLoss(CHARCOAL, blue, null)).toBe("part");
    expect(logoLoss("#ffffff", await read(await logoFile(LOGOS["a small orange symbol with black letters"])), null)).toBeNull();
  });

  describe("white letters, or nearly white, beside a larger symbol, on a light bar (the user's answer of 2026-12-27)", () => {
    const LIGHT_BARS = [...STYLE_BARS, LIGHT_GRAY, "#d2dcf7"];
    const lost = async (source: string, bars: readonly string[] = LIGHT_BARS) => {
      const logo = await read(await logoFile(source));
      return bars.map((bar) => logoLoss(bar, logo, null));
    };

    it.each(["#ffffff", "#f8fafc", "#e5e7eb", "#d1d5db", "#fef3c7", "#dbeafe"])("a part of it, with letters of %s, and a dark bar shows it whole", async (letters) => {
      expect(await lost(withLetters("#15803d", letters))).toEqual(LIGHT_BARS.map(() => "part"));
      expect(await lost(withLetters("#15803d", letters), ["#072d15"])).toEqual([null]);
    });

    it("and the palettes are the symbol's, as with letters that are seen", async () => {
      const logo = await read(await logoFile(withLetters("#15803d")));
      expect(logo).toEqual({ main: "#15803d", parts: ["#15803d"], pale: "#ffffff", colors: ["#15803d"], gray: false, whiteGround: false });
      expect(brief(offered(logo))).toEqual(EXPECTED["green with gray letters"].palettes);
    });

    it("also with the edges of the image right at the letters, and with letters two pixels wide", async () => {
      const letters = (weight: number) =>
        `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="60"><rect width="60" height="60" fill="#15803d"/>${[100, 170, 240, 310].map((x) => `<rect x="${x}" width="${weight}" height="60" fill="#ffffff"/>`).join("")}<rect x="396" width="4" height="60" fill="#ffffff"/></svg>`;
      expect(await lost(letters(12), ["#ffffff"])).toEqual(["part"]);
      expect(await lost(letters(2), ["#ffffff"])).toEqual(["part"]);
    });

    it("in the logo that the bar shows: the one for light backgrounds, whatever the other one is, or the dark one's when it is the only one", async () => {
      const [letters, navy] = [await read(await logoFile(withLetters("#15803d"))), await read(await logoFile(LOGOS["navy alone"]))];
      expect(logoLoss("#ffffff", letters, letters)).toBe("part");
      expect(logoLoss("#ffffff", null, letters)).toBe("part");
      expect(logoLoss("#ffffff", navy, letters)).toBeNull();
    });

    it("not when it is seen by a color it touches: white inside it, a halo, a card or a pale ground under it, or a shape at its side", async () => {
      const inside = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100">${body}</svg>`;
      const halo = [20, 120, 220].map((x) => `<rect x="${x}" y="20" width="60" height="60" fill="#ffffff"/><rect x="${x + 8}" y="28" width="44" height="44" fill="#15803d"/>`).join("");
      const card = '<rect x="10" y="10" width="180" height="80" rx="20" fill="#ffffff"/><rect x="25" y="18" width="150" height="64" fill="#15803d"/>';
      const ground = '<rect width="400" height="100" fill="#fef3c7"/><rect x="50" y="12" width="300" height="76" fill="#0b1f4b"/>';
      for (const source of [LOGOS["white on a full blue ground"], inside(halo), inside(card), inside(ground), shapes(["#ffffff", "#15803d", "#ffffff"]), inside('<circle cx="50" cy="50" r="45" fill="#15803d"/><circle cx="50" cy="50" r="25" fill="#ffffff"/>')])
        expect(await lost(source, STYLE_BARS), source).toEqual(STYLE_BARS.map(() => null));
    });

    it("nor on a bar that is light and dark enough for it, nor another light color, nor in the logos of the prototype", async () => {
      expect(barLogoVariant("#888888")).toBe("light");
      expect(await lost(withLetters("#0b1f4b"), ["#888888"])).toEqual([null]);
      // As before: on a light bar, vivid letters are not said to be lost.
      for (const letters of ["#facc15", "#38bdf8", "#9ca3af"]) expect(await lost(withLetters("#0b1f4b", letters), ["#ffffff"]), letters).toEqual([null]);
      for (const name of Object.keys(LOGOS) as LogoName[]) expect(await lost(LOGOS[name], STYLE_BARS), name).not.toContain("part");
    });

    it("says first, as before, that its main color is not seen: white letters that are most of it, or a pale symbol", async () => {
      expect(await lost(withLetters("#facc15"), ["#ffffff"])).toEqual(["main"]);
      expect(await lost(LOGOS.white, ["#ffffff"])).toEqual(["main"]);
    });
  });

  it("its white ground is a box on any bar that is not white, and nothing on the styles' own", async () => {
    const boxed = await read(await logoFile(LOGOS["the same on a white ground"]));
    for (const bar of [CHARCOAL, LIGHT_GRAY, "#fee3d0"]) expect(logoLoss(bar, boxed, null), bar).toBe("box");
    for (const bar of STYLE_BARS) expect(logoLoss(bar, boxed, null), bar).toBeNull();
  });

  it("looks at the logo that bar shows, and says nothing without one or of one it could not read", () => {
    const [navy, sky] = [plain("#0b1f4b"), plain("#38bdf8")];
    expect(logoLoss(CHARCOAL, navy, sky)).toBeNull();
    expect(logoLoss("#ffffff", navy, sky)).toBeNull();
    expect(logoLoss("#ffffff", sky, navy)).toBe("main");
    expect(logoLoss(CHARCOAL, null, null)).toBeNull();
    expect(logoLoss(CHARCOAL, UNREAD, null)).toBeNull();
  });
});
