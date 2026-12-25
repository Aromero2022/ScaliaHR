import { describe, expect, it } from "vitest";
import { randomInt } from "node:crypto";
import { isWhole, moveArea, resizeArea, sliderOf, startArea, type CropArea, type ImageSize } from "@/lib/theme/image-crop";
import { PURPOSE_LIMITS } from "@/lib/storage/purposes";
import { SPACE_PURPOSE, SPACE_START_RATIO, THEME_IMAGE_SPACES } from "@/lib/theme/image-spaces";

/**
 * D18 (Phase 11, PR 7g-1, the user's answer 13 of 2026-12-25): the crop's
 * frame. Whatever is asked of it, it stays inside the image, in whole pixels;
 * the favicon's stays square and never under 32 px.
 */

const image = (): ImageSize => ({ width: randomInt(1, 6000), height: randomInt(1, 6000) });
const FREE = { square: false, least: 1 };
const SQUARE = { square: true, least: 32 };

function expectInside(area: CropArea, size: ImageSize) {
  for (const value of Object.values(area)) expect(Number.isInteger(value), JSON.stringify({ area, size })).toBe(true);
  expect(area.width, JSON.stringify({ area, size })).toBeGreaterThanOrEqual(1);
  expect(area.height, JSON.stringify({ area, size })).toBeGreaterThanOrEqual(1);
  expect(area.x, JSON.stringify({ area, size })).toBeGreaterThanOrEqual(0);
  expect(area.y, JSON.stringify({ area, size })).toBeGreaterThanOrEqual(0);
  expect(area.x + area.width, JSON.stringify({ area, size })).toBeLessThanOrEqual(size.width);
  expect(area.y + area.height, JSON.stringify({ area, size })).toBeLessThanOrEqual(size.height);
}

describe("the frame the crop opens with (PR 7g-1)", () => {
  it("is the whole image for a logo, 16:9 for a background and a square for the favicon", () => {
    const starts = Object.fromEntries(
      THEME_IMAGE_SPACES.map((space) => [space, startArea({ width: 2000, height: 1500 }, PURPOSE_LIMITS[SPACE_PURPOSE[space]].square ? 1 : (SPACE_START_RATIO[space] ?? null))]),
    );
    const whole = { x: 0, y: 0, width: 2000, height: 1500 };
    const screen = { x: 0, y: 188, width: 2000, height: 1125 };
    expect(starts).toEqual({ logo_light: whole, logo_dark: whole, favicon: { x: 250, y: 0, width: 1500, height: 1500 }, login_background: screen, glass_background: screen });
  });

  it("is the largest of its shape, in the middle, inside any image", () => {
    expect(startArea({ width: 900, height: 1600 }, 16 / 9)).toEqual({ x: 0, y: 547, width: 900, height: 506 });
    expect(startArea({ width: 3000, height: 900 }, 16 / 9)).toEqual({ x: 700, y: 0, width: 1600, height: 900 });
    for (let i = 0; i < 300; i++) {
      const size = image();
      for (const ratio of [null, 1, 16 / 9]) {
        const area = startArea(size, ratio);
        expectInside(area, size);
        if (ratio === 1) expect(area.width).toBe(area.height);
        if (ratio !== null) expect(area.width === size.width || area.height === size.height, JSON.stringify({ size, ratio, area })).toBe(true);
      }
    }
  });
});

describe("moving and resizing the frame (PR 7g-1)", () => {
  it("never leaves the image, and a square stays a square of at least 32 px", () => {
    for (let i = 0; i < 500; i++) {
      const size = { width: randomInt(32, 6000), height: randomInt(32, 6000) };
      let free = startArea(size, null);
      let square = startArea(size, 1);
      for (let step = 0; step < 6; step++) {
        const [x, y, width, height] = [0, 0, 0, 0].map(() => randomInt(-8000, 8000) + Math.random()) as [number, number, number, number];
        const from = step % 2 === 0 ? "corner" : "center";
        free = moveArea(resizeArea(free, size, { width, height }, FREE, from), size, x, y);
        square = resizeArea(moveArea(square, size, x, y), size, { width, height }, SQUARE, from);
        expectInside(free, size);
        expectInside(square, size);
        expect(square.width).toBe(square.height);
        // From its corner the frame grows only up to the edge, so a square near one may be under 32 px only if the room is.
        expect(square.width).toBeGreaterThanOrEqual(Math.min(32, size.width - square.x, size.height - square.y));
        if (from === "center") expect(square.width).toBeGreaterThanOrEqual(32);
      }
    }
  });

  it("from its corner keeps the top left where it is; from its center grows to every side and moves at an edge", () => {
    const size = { width: 1000, height: 800 };
    const area = { x: 200, y: 100, width: 400, height: 300 };
    expect(resizeArea(area, size, { width: 500, height: 200 }, FREE, "corner")).toEqual({ x: 200, y: 100, width: 500, height: 200 });
    expect(resizeArea(area, size, { width: 5000, height: 5000 }, FREE, "corner")).toEqual({ x: 200, y: 100, width: 800, height: 700 });
    expect(resizeArea(area, size, { width: 200, height: 300 }, FREE, "center")).toEqual({ x: 300, y: 100, width: 200, height: 300 });
    expect(resizeArea(area, size, { width: 1000, height: 300 }, FREE, "center")).toEqual({ x: 0, y: 100, width: 1000, height: 300 });
    expect(resizeArea({ ...area, height: 400 }, size, { width: 10, height: 10 }, SQUARE, "center")).toEqual({ x: 384, y: 284, width: 32, height: 32 });
  });

  it("says the whole image is whole, and nothing else is", () => {
    const size = { width: randomInt(2, 4000), height: randomInt(2, 4000) };
    expect(isWhole(startArea(size, null), size)).toBe(true);
    expect(isWhole({ x: 0, y: 0, width: size.width - 1, height: size.height }, size)).toBe(false);
    expect(isWhole({ x: 0, y: 1, width: size.width, height: size.height - 1 }, size)).toBe(false);
  });
});

describe("the sliders of the crop (PR 7g-1)", () => {
  it("reach both ends, and every step moves the frame, on an image of any size", () => {
    for (const room of [0, 1, 7, 199, 200, 599, 600, 995, 4000, 6000, ...Array.from({ length: 100 }, () => randomInt(1, 12_000))]) {
      const { max, pixelsAt } = sliderOf(room, 0);
      expect(pixelsAt(0)).toBe(0);
      expect(pixelsAt(max), String(room)).toBe(room);
      expect(max).toBeLessThanOrEqual(600);
      for (let step = 0; step <= max; step++) {
        const pixels = pixelsAt(step);
        // The value shown for those pixels is that same step: a press is never swallowed.
        expect(sliderOf(room, pixels).value, `room ${room}, step ${step}`).toBe(step);
      }
      // One pixel short of the end is not shown as the end: End still moves there.
      if (room > 0) expect(sliderOf(room, room - 1).value, `room ${room}`).toBeLessThan(max);
    }
  });
});
