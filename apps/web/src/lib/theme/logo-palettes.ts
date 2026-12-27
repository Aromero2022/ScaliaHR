// D18, D40 (Phase 11, PR 7g-4; the user's answers of 2026-12-25 to 2026-12-27, ROADMAP): the palettes of the
// assistant's first step, made of the company's logo. Only arithmetic: the pixels come from logo-pixels.ts, in the
// browser, and nothing here is applied on its own.
//
// Two rules hold every palette. The primary color passes in the six styles, moved when the logo's own does not (the
// screen says so); with «Intenso» it passes as it is or after «Aplicar sugerencia». And no palette offers a bar where
// the logo's main color falls under 3:1, measured in light mode with the logo that bar would show (bar-logo.ts).
// The presets come as an argument (D40: no client module reaches them, theme-style.test.ts).
import { barLogoVariant } from "./bar-logo";
import { PRIMARY_MIN, restingLight } from "./brand";
import { contrastRatio, ensureContrast, luminance, mix } from "./contrast";
import type { ThemePreset } from "./tokens";

const WHITE = "#ffffff";
/** The neutral bars: charcoal, and a light gray where the logo is too dark for it. */
const CHARCOAL = "#1f2937";
const LIGHT_GRAY = "#e2e8f0";

/** The palettes for a logo that gives no colors: white, unreadable or none. */
const FIXED = [
  { id: "blue", primary: "#1d4ed8", bar: "#1f2a44" },
  { id: "teal", primary: "#0f766e", bar: "#0f3d3e" },
  { id: "wine", primary: "#b91c1c", bar: "#5b1a2b" },
] as const;

export type LogoPaletteId = "logo" | "bar" | "two" | "neutral" | (typeof FIXED)[number]["id"];

export interface LogoPalette {
  id: LogoPaletteId;
  primary: string;
  /** The bar's color; null keeps the style's own, which is light. */
  secondary: string | null;
  /** The logo's color that `primary` comes from, the same one or the one it was moved from; null in a fixed palette. */
  from: string | null;
}

/** What the pixels of a logo say of it. */
export interface LogoColors {
  /** What most of it is drawn with, black, gray and white too; null when nothing could be read. */
  main: string | null;
  /** Every color with a part of it to lose sight of, the main one included. */
  parts: readonly string[];
  /** White, or so light that it is nearly white, and touching no other color: the letters that a light bar hides. Null: there is none. */
  pale: string | null;
  /** What palettes are made of, at most two, the most used first: black and gray only when it has no other. */
  colors: readonly string[];
  /** Its colors are only black and gray. */
  gray: boolean;
  /** It lies on a white ground of its own, which shows as a box on a bar that is not white. */
  whiteGround: boolean;
}

/** A logo that is there and could not be read: it gives no colors, and nothing can be measured of it. */
export const UNREAD: LogoColors = { main: null, parts: [], pale: null, colors: [], gray: false, whiteGround: false };

type Rgb = readonly [number, number, number];
const rgbOf = (hex: string): Rgb => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
const hexOf = (rgb: Rgb) => `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
const isGray = (hex: string) => Math.max(...rgbOf(hex)) - Math.min(...rgbOf(hex)) < 32;

/** Whether `color` is `base` toward white, as the soft edge of a shape over a light ground is. */
function isTint(color: Rgb, base: Rgb): boolean {
  const from = color.map((c) => 255 - c);
  const to = base.map((c) => 255 - c);
  const along = to.reduce((sum, c, i) => sum + c * from[i]!, 0) / to.reduce((sum, c) => sum + c * c, 0);
  return along <= 1.05 && Math.hypot(...from.map((c, i) => c - to[i]! * along)) < 20;
}

/** Shares of what is drawn: noise is under the first, a part one sees from the second on, a main color from the third. */
const SHARE = { least: 0.02, part: 0.04, main: 0.08 } as const;

/** How far apart two colors may be, over the three channels, and still be seen as one. */
const NEAR = 48;
/** From this part of its pixels lying inside a plain area, a shade is what something is drawn with, not the soft edge of it. */
const PLAIN = 0.25;

/** From here up on every channel, a color is nearly white; a vivid yellow is not. */
const PALE = 180;

interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * The color of what is white or nearly so and touches no other color, or null when it is under a part of the `total`
 * that is drawn. It is taken by pieces, each one whole: white inside a color, around it or at its side, and a pale ground
 * with the logo on it, are seen by that color.
 */
function paleAlone({ data, width, height }: Pixels, total: number): string | null {
  const kindOf = (pixel: number) => {
    const at = 4 * pixel;
    return data[at + 3]! < 128 ? "clear" : data[at]! >= PALE && data[at + 1]! >= PALE && data[at + 2]! >= PALE ? "pale" : "color";
  };
  const taken = new Uint8Array(width * height);
  const sum: [number, number, number] = [0, 0, 0];
  let n = 0;
  for (let first = 0; first < taken.length; first++) {
    if (taken[first] || kindOf(first) !== "pale") continue;
    taken[first] = 1;
    // It grows while it is walked, by the four sides of each pixel.
    const piece = [first];
    let alone = true;
    for (const pixel of piece) {
      const x = pixel % width;
      for (const side of [x > 0 ? pixel - 1 : -1, x < width - 1 ? pixel + 1 : -1, pixel - width, pixel + width]) {
        if (side < 0 || side >= taken.length || taken[side]) continue;
        const kind = kindOf(side);
        if (kind === "color") alone = false;
        if (kind !== "pale") continue;
        taken[side] = 1;
        piece.push(side);
      }
    }
    if (!alone) continue;
    n += piece.length;
    for (const pixel of piece) sum.forEach((_, channel) => (sum[channel]! += data[4 * pixel + channel]!));
  }
  return n > 0 && n >= SHARE.part * total ? hexOf([Math.round(sum[0] / n), Math.round(sum[1] / n), Math.round(sum[2] / n)]) : null;
}

/** The logo's colors, from its pixels as a canvas gives them. */
export function readLogo({ data, width, height }: Pixels): LogoColors {
  const buckets = new Map<number, { n: number; plain: number; sum: [number, number, number] }>();
  const kindOf = (i: number) => (data[i + 3]! < 128 ? "clear" : data[i]! > 235 && data[i + 1]! > 235 && data[i + 2]! > 235 ? "white" : "drawn");
  const like = (i: number, other: number) =>
    kindOf(other) === "drawn" && Math.abs(data[i]! - data[other]!) + Math.abs(data[i + 1]! - data[other + 1]!) + Math.abs(data[i + 2]! - data[other + 2]!) < NEAR;
  let drawn = 0;
  let white = 0;
  let whiteEdge = 0;
  // Along each row: how many times white meets nothing, less how many times it meets a color. White letters on their own
  // are over 0; the white inside a shape of another color is not.
  let bare = 0;
  let before: ReturnType<typeof kindOf> = "clear";
  for (let i = 0, pixel = 0; i + 3 < data.length; i += 4, pixel++) {
    const [x, y] = [pixel % width, Math.floor(pixel / width)];
    if (x === 0) before = "clear";
    const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!];
    // Transparency is no color.
    const kind = kindOf(i);
    if (kind !== before && (kind === "white" || before === "white")) bare += kind === "drawn" || before === "drawn" ? -1 : 1;
    before = kind;
    if (kind === "clear") continue;
    if (kind === "white") {
      white++;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) whiteEdge++;
      continue;
    }
    drawn++;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bucket = buckets.get(key) ?? { n: 0, plain: 0, sum: [0, 0, 0] };
    bucket.n++;
    // The same color on its four sides.
    const inside = x > 0 && y > 0 && x < width - 1 && y < height - 1;
    if (inside && like(i, i - 4) && like(i, i + 4) && like(i, i - 4 * width) && like(i, i + 4 * width)) bucket.plain++;
    [r, g, b].forEach((c, channel) => (bucket.sum[channel]! += c));
    buckets.set(key, bucket);
  }
  const edge = width < 2 || height < 2 ? width * height : 2 * (width + height) - 4;
  const whiteGround = whiteEdge >= edge / 2;
  // White on a clear ground is a white logo; on a white ground of its own, the ground is not the logo.
  if (!whiteGround && white > 0 && drawn < SHARE.least * (drawn + white)) return { ...UNREAD, main: WHITE, parts: [WHITE], pale: WHITE };
  if (drawn === 0) return UNREAD;

  // Shades that a person sees as one: first the near ones, then the ones that are another toward white.
  const shades: { rgb: Rgb; n: number; plain: number }[] = [];
  for (const { n, plain, sum } of [...buckets.values()].sort((a, b) => b.n - a.n)) {
    const rgb: Rgb = [Math.round(sum[0] / n), Math.round(sum[1] / n), Math.round(sum[2] / n)];
    const same = shades.find((shade) => shade.rgb.reduce((far, c, i) => far + Math.abs(c - rgb[i]!), 0) < NEAR);
    if (same) {
      same.n += n;
      same.plain += plain;
    } else shades.push({ rgb, n, plain });
  }
  const found: { hex: string; rgb: Rgb; share: number }[] = [];
  const all = shades.map(({ rgb, n, plain }) => ({ hex: hexOf(rgb), rgb, share: n / drawn, plain: plain / n })).filter(({ share }) => share >= SHARE.least);
  for (const shade of all.sort((a, b) => luminance(a.hex) - luminance(b.hex))) {
    // But not a plain area there is more of: light gray beside a little black is a color of its own.
    const base = found.find((other) => (shade.share <= other.share || shade.plain < PLAIN) && isTint(shade.rgb, other.rgb));
    if (base) base.share += shade.share;
    else found.push(shade);
  }
  found.sort((a, b) => b.share - a.share);
  const seen = (least: number) => found.filter(({ share }) => share >= least).map(({ hex }) => hex);
  const main = seen(SHARE.main);
  const bright = main.filter((hex) => !isGray(hex));
  // Like black, white makes no palette beside a color, and counts to know whether the logo is seen.
  const mostlyWhite = !whiteGround && white > drawn && bare > 0;
  return {
    // With so many colors that none is a main one, the one there is most of.
    main: mostlyWhite ? WHITE : (found[0]?.hex ?? null),
    parts: [...(mostlyWhite ? [WHITE] : []), ...seen(SHARE.part)],
    pale: paleAlone({ data, width, height }, drawn + white),
    colors: (bright.length > 0 ? bright : main).slice(0, bright.length > 0 ? 2 : 1),
    gray: main.length > 0 && bright.length === 0,
    whiteGround,
  };
}

/** The logo a bar of this color shows: the one for its ground, or the other one when it is missing. */
const shownOn = (bar: string, light: LogoColors | null, dark: LogoColors | null) => (barLogoVariant(bar) === "dark" ? (dark ?? light) : (light ?? dark));

/** Whether the main color of the logo shown on `bar` reaches 3:1; with no logo, or one that was not read, there is nothing to measure. */
function clearOn(bar: string, light: LogoColors | null, dark: LogoColors | null): boolean {
  const main = shownOn(bar, light, dark)?.main ?? null;
  return main === null || contrastRatio(main, bar) >= PRIMARY_MIN;
}

/**
 * The palettes for these logos (null: there is none), the ones of the logo first. A logo that could not be read counts
 * as none: a bar is measured with the other one. Empty when no bar lets the logos be seen, which is what happens when
 * each one is in the other's place.
 */
export function logoPalettes(presets: readonly ThemePreset[], lightLogo: LogoColors | null, darkLogo: LogoColors | null): LogoPalette[] {
  const known = (logo: LogoColors | null) => (logo?.main ? logo : null);
  const [light, dark] = [known(lightLogo), known(darkLogo)];
  const surfaces = [...new Set(presets.flatMap(restingLight))];
  const styleBars = [...new Set(presets.map((preset) => preset.light.colors.header))];
  const clear = (bar: string | null) => (bar === null ? styleBars : [bar]).every((color) => clearOn(color, light, dark));
  const palettes: LogoPalette[] = [];
  /** With the first of these bars where the logo is seen; with none of them, or equal to one already there, nothing. */
  const add = (id: LogoPaletteId, color: string, bars: readonly (string | null)[], from: string | null = color) => {
    const secondary = bars.find(clear);
    const primary = ensureContrast(color, surfaces, PRIMARY_MIN);
    if (secondary === undefined || palettes.some((other) => other.primary === primary && other.secondary === secondary)) return;
    palettes.push({ id, primary, secondary, from });
  };
  /** A dark tone of `color`, or a light one where the logo is not seen on the dark ones. */
  const tones = (color: string) => [
    ...[0.6, 0.65, 0.7, 0.75, 0.8, 0.85].map((amount) => mix(color, "#000000", amount)).filter((tone) => barLogoVariant(tone) === "dark"),
    ...[0.8, 0.85, 0.9, 0.95].map((amount) => mix(color, WHITE, amount)).filter((tone) => barLogoVariant(tone) === "light"),
  ];

  const { colors, gray } = light ?? dark ?? UNREAD;
  const [first, second] = colors;
  if (first !== undefined) {
    add("logo", first, [null, CHARCOAL]);
    if (!gray) {
      add("bar", first, tones(first));
      if (second !== undefined) add("two", second, tones(first));
      else add("neutral", first, [CHARCOAL, LIGHT_GRAY]);
    }
  }
  const fixed = first === undefined ? FIXED.length : gray ? 2 : 0;
  for (const { id, primary, bar } of FIXED.slice(0, fixed)) add(id, primary, [bar, null], null);
  return palettes;
}

/**
 * Why the logo is not seen whole on `bar`, whatever chose the bar: its white ground shows as a box around it; its main
 * color falls under 3:1; or another part of it does, on a light bar only what is white or nearly so (the user's answer of
 * 2026-12-27). Null: it is seen, or there is none.
 */
export function logoLoss(bar: string, light: LogoColors | null, dark: LogoColors | null): "box" | "main" | "part" | null {
  const logo = shownOn(bar, light, dark);
  if (!logo) return null;
  if (logo.whiteGround && contrastRatio(bar, WHITE) >= 1.1) return "box";
  if (!clearOn(bar, light, dark)) return "main";
  const parts = barLogoVariant(bar) === "dark" ? logo.parts : logo.pale !== null ? [logo.pale] : [];
  return parts.some((part) => contrastRatio(part, bar) < PRIMARY_MIN) ? "part" : null;
}
