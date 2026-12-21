// D18 (Phase 11, PR 7e-1): colors taken from the draft's logo, offered and
// never applied on their own (the user's answer 8): up to 3 for «Color
// principal», each one that does not reach 3:1 moved until it does
// (suggestPrimary, the same rule as the editor's), and up to 3 for the header,
// whose text adjusts itself. Computed in the browser from the logo's pixels
// once the logo is shown. No zod and no preset module (D40).
import { brandProblems, isBrandHex, suggestPrimary } from "./brand";
import type { ThemePreset } from "./tokens";

const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;

/** The logo's main colors, most used first: transparent and near-white pixels (the logo's background) are left out. */
export function paletteOf(rgba: Uint8ClampedArray, count = 6): string[] {
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    if (rgba[i + 3]! < 128 || (r > 235 && g > 235 && b > 235)) continue;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bucket = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    bucket.n += 1;
    bucket.r += r;
    bucket.g += g;
    bucket.b += b;
    buckets.set(key, bucket);
  }
  const colors: { r: number; g: number; b: number }[] = [];
  for (const bucket of [...buckets.values()].sort((a, b) => b.n - a.n)) {
    const color = { r: Math.round(bucket.r / bucket.n), g: Math.round(bucket.g / bucket.n), b: Math.round(bucket.b / bucket.n) };
    // Two shades of the same color are one choice.
    if (colors.some((c) => Math.abs(c.r - color.r) + Math.abs(c.g - color.g) + Math.abs(c.b - color.b) < 48)) continue;
    colors.push(color);
    if (colors.length === count) break;
  }
  return colors.map((c) => hex(c.r, c.g, c.b));
}

/** Up to 3 primary colors that pass for the preset (adjusted when needed) and up to 3 header colors, without repeats. */
export function logoSuggestions(preset: ThemePreset, palette: readonly string[]): { primary: string[]; secondary: string[] } {
  const primary: string[] = [];
  for (const color of palette) {
    if (!isBrandHex(color)) continue;
    const passes = !brandProblems(preset, { primary: color, secondary: null, font: null }).includes("primary");
    const usable = passes ? color : suggestPrimary(preset, color);
    if (usable !== null && !primary.includes(usable)) primary.push(usable);
    if (primary.length === 3) break;
  }
  const secondary = palette.filter(isBrandHex).slice(0, 3);
  return { primary, secondary };
}
