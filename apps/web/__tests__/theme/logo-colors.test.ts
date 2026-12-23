import { describe, expect, it } from "vitest";
import { randomInt } from "node:crypto";
import { brandProblems } from "@/lib/theme/brand";
import { logoSuggestions, paletteOf } from "@/lib/theme/logo-colors";
import { PRESETS } from "@/lib/theme/presets";
import { PRESET_IDS } from "@/lib/theme/tokens";

/**
 * D18 (Phase 11, PR 7e-1, the user's answer 8): the logo's colors. Transparent
 * and near-white pixels are the logo's ground, not its color; the most used
 * colors come first, one per hue; every primary color offered passes 3:1 on
 * the preset (moved until it does), at most 3 and 3.
 */

function pixels(colors: { rgba: [number, number, number, number]; n: number }[]): Uint8ClampedArray {
  const out: number[] = [];
  for (const { rgba, n } of colors) for (let i = 0; i < n; i++) out.push(...rgba);
  return new Uint8ClampedArray(out);
}

const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;

describe("paletteOf (PR 7e-1)", () => {
  it("leaves out transparent and near-white pixels and puts the most used color first", () => {
    const main: [number, number, number] = [randomInt(20, 120), randomInt(0, 60), randomInt(120, 200)];
    const second: [number, number, number] = [randomInt(200, 230), randomInt(100, 140), randomInt(0, 40)];
    const data = pixels([
      { rgba: [255, 255, 255, 255], n: 500 },
      { rgba: [10, 200, 10, 20], n: 400 },
      { rgba: [...second, 255], n: 30 },
      { rgba: [...main, 255], n: 90 },
    ]);
    expect(paletteOf(data)).toEqual([hex(...main), hex(...second)]);
  });

  it("gives one choice for two shades of the same color, and none for an empty logo", () => {
    expect(paletteOf(pixels([{ rgba: [40, 80, 160, 255], n: 10 }, { rgba: [42, 82, 162, 255], n: 5 }]))).toHaveLength(1);
    expect(paletteOf(pixels([{ rgba: [0, 0, 0, 0], n: 10 }]))).toEqual([]);
  });
});

describe("logoSuggestions (PR 7e-1)", () => {
  it("offers at most 3 + 3, and every primary passes on each of the six presets", () => {
    const palette = Array.from({ length: 6 }, () => hex(randomInt(0, 256), randomInt(0, 256), randomInt(0, 256)));
    palette.push("#ffff00", "#f0f0f0");
    for (const id of PRESET_IDS) {
      const preset = PRESETS[id];
      const { primary, secondary } = logoSuggestions(preset, palette);
      expect(primary.length, id).toBeLessThanOrEqual(3);
      expect(secondary, id).toEqual(palette.slice(0, 3));
      for (const color of primary) expect(brandProblems(preset, { primary: color, secondary: null, font: null }), `${id} ${color}`).toEqual([]);
      expect(new Set(primary).size, id).toBe(primary.length);
    }
  });
});
