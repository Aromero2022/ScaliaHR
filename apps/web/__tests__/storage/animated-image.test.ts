import { describe, expect, it } from "vitest";
import { isAnimatedPng, isAnimatedSvg } from "@/lib/storage/animated-image";
import { ANIMATED_SVGS, EMPTY_SVGS, STILL_SVGS, acTL, animatedPng, pngText, pngWith } from "./image-fixtures";

/**
 * D75 (Phase 11, PR 7g-2): the rule the server and the browser share, on its
 * own. What each of them answers with it is in image.test.ts and
 * image-prepare.test.ts.
 */

/** The answer for a file, and each part of it that was read. */
async function scan(file: Buffer): Promise<{ animated: boolean; reads: [number, number][] }> {
  const reads: [number, number][] = [];
  const animated = await isAnimatedPng(file.length, async (from, to) => {
    reads.push([from, to]);
    return file.subarray(from, to);
  });
  return { animated, reads };
}

describe("isAnimatedPng (PR 7g-2)", () => {
  it("is true only with an animation chunk before the pixels", async () => {
    expect((await scan(animatedPng())).animated).toBe(true);
    expect((await scan(pngWith([]))).animated).toBe(false);
    expect((await scan(pngWith([pngText("acTL")]))).animated).toBe(false);
    expect((await scan(pngWith([], [acTL()]))).animated).toBe(false);
  });

  it("reads the file by parts of 64 KB, and none of what a long chunk holds", async () => {
    const long = animatedPng([64, 64], [pngText("a".repeat(5_000_000))]);
    const { animated, reads } = await scan(long);
    expect(animated).toBe(true);
    expect(reads.length, "the start, and what follows the long chunk").toBe(2);
    expect(reads[1]![0]).toBeGreaterThan(5_000_000);
    // Two million bytes in small chunks: as many reads as parts of 64 KB, not one for each chunk.
    const small = pngWith([Buffer.concat(Array.from({ length: 100_000 }, () => pngText("a")))]);
    const many = await scan(small);
    expect(many.animated).toBe(false);
    expect(many.reads.length).toBeLessThanOrEqual(Math.ceil(small.length / (64 * 1024 - 32)) + 1);
    for (const [from, to] of [...reads, ...many.reads]) expect(to - from).toBeLessThanOrEqual(64 * 1024);
  });

  it("ends with a file that breaks off, wherever it does", async () => {
    const file = pngWith([pngText("nota")]);
    const pixels = file.indexOf("IDAT");
    for (let length = 0; length < pixels; length += 1) expect((await scan(file.subarray(0, length))).animated, `${length} bytes`).toBe(false);
  });
});

describe("isAnimatedSvg (PR 7g-2)", () => {
  it.each(Object.entries(ANIMATED_SVGS))("finds %s", (_name, file) => {
    expect(isAnimatedSvg(file.toString())).toBe(true);
  });

  it.each([...Object.entries(STILL_SVGS), ...Object.entries(EMPTY_SVGS)])("finds nothing in %s", (_name, file) => {
    expect(isAnimatedSvg(file.toString())).toBe(false);
  });
});
