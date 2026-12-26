import { afterEach, describe, expect, it, vi } from "vitest";
import { randomInt } from "node:crypto";
import sharp from "sharp";
import { MAX_PICKED_BYTES, PURPOSE_LIMITS } from "@/lib/storage/purposes";
import { ANIMATED_SVGS, STILL_SVGS, acTL, animatedPng, pngText, pngWith, svgFile } from "../storage/image-fixtures";
import { isAnimatedWebp } from "@/lib/storage/animated-image";
import { fitInside, inspectImage, outputType, prepareImage, sniffKind } from "@/lib/theme/image-prepare";

/**
 * D18 (Phase 11, PR 7e-1, the user's answer 7): the browser's checks before an
 * upload. The type comes from the bytes, never the name; the size fits inside
 * the purpose's box without ever growing; a JPEG goes as WebP, or as PNG when
 * the browser cannot write WebP, and a PNG stays PNG. The canvas part runs in
 * the e2e (admin-theme-images.spec.ts).
 *
 * PR 7e-2a (the user's answer 4): a favicon always goes as PNG, from a JPEG or
 * a WebP too.
 *
 * PR 7g-1: an animated WebP is refused and never drawn as a still picture, and
 * the part kept in the crop is cut and encoded once.
 *
 * PR 7g-2: so is an animated PNG, wherever it says so before its pixels, and an
 * animated SVG.
 */

const color = () => ({ r: randomInt(0, 256), g: randomInt(0, 256), b: randomInt(0, 256) });
const make = (format: "png" | "webp" | "jpeg") =>
  sharp({ create: { width: randomInt(2, 50), height: randomInt(2, 50), channels: 3, background: color() } })[format]().toBuffer();

describe("sniffKind (PR 7e-1)", () => {
  it("names PNG, WebP, JPEG and SVG by their bytes", async () => {
    expect(sniffKind(new Uint8Array(await make("png")))).toBe("png");
    expect(sniffKind(new Uint8Array(await make("webp")))).toBe("webp");
    expect(sniffKind(new Uint8Array(await make("jpeg")))).toBe("jpeg");
    const svg = `\uFEFF  <?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${randomInt(1, 99)}"/>`;
    expect(sniffKind(new TextEncoder().encode(svg))).toBe("svg");
  });

  it("names nothing else: a GIF, text, an HTML page", () => {
    expect(sniffKind(new TextEncoder().encode("GIF89a"))).toBeNull();
    expect(sniffKind(new TextEncoder().encode(`plain ${randomInt(1, 1e6)}`))).toBeNull();
    expect(sniffKind(new TextEncoder().encode("<html><body>svg</body></html>"))).toBeNull();
    expect(sniffKind(new Uint8Array())).toBeNull();
  });
});

describe("fitInside and outputType (PR 7e-1)", () => {
  it("fits inside the box keeping the proportion, and never makes an image larger", () => {
    expect(fitInside(4000, 2000, 2000, 2000)).toEqual({ width: 2000, height: 1000 });
    expect(fitInside(3000, 6000, 3840, 2160)).toEqual({ width: 1080, height: 2160 });
    const w = randomInt(1, 2000);
    const h = randomInt(1, 2000);
    expect(fitInside(w, h, 2000, 2000)).toEqual({ width: w, height: h });
    expect(fitInside(100_000, 1, 2000, 2000)).toEqual({ width: 2000, height: 1 });
  });

  it("sends a JPEG as WebP, or PNG without WebP, and keeps a PNG", () => {
    expect(outputType("jpeg", true)).toBe("image/webp");
    expect(outputType("jpeg", false)).toBe("image/png");
    expect(outputType("webp", true)).toBe("image/webp");
    expect(outputType("webp", false)).toBe("image/png");
    expect(outputType("png", true)).toBe("image/png");
  });

  it("sends a favicon as PNG whatever it was, with WebP or without", () => {
    for (const kind of ["jpeg", "webp", "png"] as const) {
      expect(outputType(kind, true, true), kind).toBe("image/png");
      expect(outputType(kind, false, true), kind).toBe("image/png");
    }
  });
});

/** The browser's decoder and canvas, stood in for: they answer the size sharp reads, and what is drawn is one still picture, as in a browser. */
async function withCanvas(bytes: Buffer) {
  const { width = 0, height = 0 } = await sharp(bytes).metadata();
  const close = vi.fn();
  const decoded = vi.fn(async (_file: Blob, _options: ImageBitmapOptions) => ({ width, height, close }));
  const drawImage = vi.fn();
  const toBlob = vi.fn((done: (blob: Blob) => void, type: string) => done(new Blob([new Uint8Array(8)], { type })));
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage }), toBlob };
  vi.stubGlobal("createImageBitmap", decoded);
  vi.stubGlobal("document", { createElement: () => canvas });
  return { width, height, decoded, close, drawImage, toBlob, canvas };
}

const blobOf = (bytes: Buffer) => new Blob([new Uint8Array(bytes)]);
const picture = (format: "png" | "webp" | "jpeg", width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: color() } })[format]().toBuffer();

/** A WebP of two frames, as the browser's picker would hand it. */
async function animatedWebp(width: number, height: number): Promise<Buffer> {
  const frames = await Promise.all([0, 1].map(() => picture("png", width, height)));
  const bytes = await sharp(frames, { join: { animated: true } }).webp().toBuffer();
  expect((await sharp(bytes, { animated: true }).metadata()).pages, "the file is really animated").toBe(2);
  return bytes;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("an animated WebP (PR 7g-1, the user's answer 6 of 2026-12-17)", () => {
  it.each([
    ["larger than the logo's box, which used to be drawn as a still picture and sent", 2100, 40],
    ["within the logo's box, which used to be sent for the server to refuse", 60, 40],
  ])("is refused before anything is drawn: %s", async (_name, width, height) => {
    const bytes = await animatedWebp(width, height);
    const { decoded, drawImage } = await withCanvas(bytes);
    expect(await inspectImage(blobOf(bytes), PURPOSE_LIMITS.logo)).toEqual({ error: "animated" });
    expect(await prepareImage(blobOf(bytes), PURPOSE_LIMITS.logo)).toEqual({ error: "animated" });
    expect(decoded).not.toHaveBeenCalled();
    expect(drawImage).not.toHaveBeenCalled();
  });

  it("is told from a still WebP, with an extended header (transparency) or without, and from a short file", async () => {
    const still = await picture("webp", randomInt(2, 50), randomInt(2, 50));
    const clear = await sharp({ create: { width: 20, height: 20, channels: 4, background: { ...color(), alpha: 0.4 } } }).webp().toBuffer();
    expect(clear.subarray(12, 16).toString(), "the still one with transparency has the extended header too").toBe("VP8X");
    expect(isAnimatedWebp(await animatedWebp(10, 10))).toBe(true);
    for (const bytes of [still, clear, clear.subarray(0, 14), Buffer.alloc(0)]) expect(isAnimatedWebp(bytes)).toBe(false);
  });
});

describe("an animated PNG or SVG (PR 7g-2)", () => {
  it.each(Object.entries({
    "an animated PNG": animatedPng(),
    "an animated PNG larger than the logo's box, which used to be drawn as a still picture and sent": animatedPng([2100, 4]),
    "an animated PNG that says so after the first 64 KB": animatedPng([64, 64], [pngText("a".repeat(100_000))]),
    "an animated SVG that says so after the first 64 KB": svgFile(`<!-- ${"a".repeat(70_000)} --><animate/>`),
    ...ANIMATED_SVGS,
  }))("is refused before anything is drawn: %s", async (_name, bytes) => {
    const { decoded, drawImage } = await withCanvas(await picture("png", 10, 10));
    for (const space of ["logo", "favicon", "login_background", "glass_background"] as const) {
      expect(await inspectImage(blobOf(bytes), PURPOSE_LIMITS[space]), space).toEqual({ error: "animated" });
      expect(await prepareImage(blobOf(bytes), PURPOSE_LIMITS[space]), space).toEqual({ error: "animated" });
    }
    expect(decoded).not.toHaveBeenCalled();
    expect(drawImage).not.toHaveBeenCalled();
  });

  it("is told from a still one, which is sent as it is", async () => {
    for (const bytes of [pngWith([]), pngWith([pngText("acTL")]), pngWith([], [acTL()]), ...Object.values(STILL_SVGS)]) {
      await withCanvas(pngWith([]));
      const sent = await prepareImage(blobOf(bytes), PURPOSE_LIMITS.logo);
      expect("blob" in sent && Buffer.from(await sent.blob.arrayBuffer()).equals(bytes)).toBe(true);
    }
  });

  it("an SVG over the space's limit is refused for its weight, before it is read", async () => {
    const heavy = blobOf(svgFile(`<!-- ${"a".repeat(PURPOSE_LIMITS.favicon.maxBytes)} -->`));
    const read = vi.spyOn(heavy, "text");
    expect(await inspectImage(heavy, PURPOSE_LIMITS.favicon)).toEqual({ error: "too_large" });
    expect(await prepareImage(heavy, PURPOSE_LIMITS.favicon)).toEqual({ error: "too_large" });
    expect(read).not.toHaveBeenCalled();
    expect(await inspectImage(heavy, PURPOSE_LIMITS.logo)).toEqual({ kind: "svg" });
  });
});

describe("the file before the crop (PR 7g-1)", () => {
  it("is a picture with its size as it is drawn, and its bitmap is let go", async () => {
    const bytes = await picture("jpeg", randomInt(40, 400), randomInt(40, 400));
    const { width, height, decoded, close } = await withCanvas(bytes);
    // Its type is the one its bytes name, whatever the file's name said: the page shows it from a blob: URL.
    const found = await inspectImage(new Blob([new Uint8Array(bytes)], { type: "text/html" }), PURPOSE_LIMITS.favicon);
    expect(found).toMatchObject({ kind: "raster", width, height, picture: { type: "image/jpeg", size: bytes.length } });
    expect(decoded.mock.calls[0]![1]).toEqual({ imageOrientation: "from-image" });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("is an SVG, which is not decoded", async () => {
    const { decoded } = await withCanvas(await picture("png", 10, 10));
    expect(await inspectImage(new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>']), PURPOSE_LIMITS.logo)).toEqual({ kind: "svg" });
    // A drawing program may write a long note before the root.
    const note = `<?xml version="1.0"?>\n<!-- ${"nota ".repeat(randomInt(200, 4000))} -->\n`;
    expect(await inspectImage(new Blob([note, '<svg xmlns="http://www.w3.org/2000/svg"/>']), PURPOSE_LIMITS.logo)).toEqual({ kind: "svg" });
    expect(decoded).not.toHaveBeenCalled();
  });

  it("is refused when it is empty, over 25 MB, of another type, unreadable, or too small for the favicon", async () => {
    const small = await picture("png", 31, 400);
    await withCanvas(small);
    expect(await inspectImage(blobOf(small), PURPOSE_LIMITS.favicon)).toEqual({ error: "too_small" });
    expect(await inspectImage(blobOf(small), PURPOSE_LIMITS.logo)).toMatchObject({ kind: "raster" });
    expect(await inspectImage(new Blob([]), PURPOSE_LIMITS.logo)).toEqual({ error: "unreadable" });
    expect(await inspectImage(new Blob(["GIF89a"]), PURPOSE_LIMITS.logo)).toEqual({ error: "unsupported_type" });
    const heavy = new Blob([new Uint8Array(small), new Uint8Array(MAX_PICKED_BYTES)]);
    expect(await inspectImage(heavy, PURPOSE_LIMITS.logo)).toEqual({ error: "too_heavy" });
    expect(await prepareImage(heavy, PURPOSE_LIMITS.logo)).toEqual({ error: "too_heavy" });
    vi.stubGlobal("createImageBitmap", () => Promise.reject(new Error("broken")));
    expect(await inspectImage(blobOf(small), PURPOSE_LIMITS.logo)).toEqual({ error: "unreadable" });
  });
});

describe("the part kept in the crop (PR 7g-1, the user's answer 13)", () => {
  it("is cut and made smaller in one drawing, and encoded once", async () => {
    const bytes = await picture("jpeg", 3000, 2000);
    const { drawImage, toBlob, canvas } = await withCanvas(bytes);
    expect(await prepareImage(blobOf(bytes), PURPOSE_LIMITS.favicon, { x: 700, y: 300, width: 1024, height: 1024 })).toMatchObject({ blob: { type: "image/png" } });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(drawImage.mock.calls[0]!.slice(1)).toEqual([700, 300, 1024, 1024, 0, 0, 512, 512]);
    expect([canvas.width, canvas.height]).toEqual([512, 512]);
    expect(toBlob).toHaveBeenCalledTimes(1);
  });

  it("is cut from a PNG or a WebP that would have been sent as it is", async () => {
    for (const format of ["png", "webp"] as const) {
      const bytes = await picture(format, 300, 200);
      const { drawImage } = await withCanvas(bytes);
      expect(await prepareImage(blobOf(bytes), PURPOSE_LIMITS.logo, { x: 10, y: 20, width: 100, height: 50 })).toMatchObject({ blob: { type: `image/${format}` } });
      expect(drawImage.mock.calls.map((call) => call.slice(1)), format).toEqual([[10, 20, 100, 50, 0, 0, 100, 50]]);
    }
  });

  it("without one, a PNG that fits is sent byte for byte", async () => {
    const bytes = await picture("png", 300, 200);
    const { drawImage, close } = await withCanvas(bytes);
    const sent = await prepareImage(blobOf(bytes), PURPOSE_LIMITS.logo, null);
    expect("blob" in sent && Buffer.from(await sent.blob.arrayBuffer()).equals(bytes)).toBe(true);
    expect(drawImage).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("is refused for the favicon when it is not a square of at least 32 px, whatever the screen allowed", async () => {
    const bytes = await picture("png", 300, 200);
    const { drawImage } = await withCanvas(bytes);
    expect(await prepareImage(blobOf(bytes), PURPOSE_LIMITS.favicon)).toEqual({ error: "not_square" });
    expect(await prepareImage(blobOf(bytes), PURPOSE_LIMITS.favicon, { x: 0, y: 0, width: 100, height: 99 })).toEqual({ error: "not_square" });
    expect(await prepareImage(blobOf(bytes), PURPOSE_LIMITS.favicon, { x: 0, y: 0, width: 31, height: 31 })).toEqual({ error: "too_small" });
    expect(drawImage).not.toHaveBeenCalled();
  });
});
