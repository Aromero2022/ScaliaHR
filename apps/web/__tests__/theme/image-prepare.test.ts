import { describe, expect, it } from "vitest";
import { randomInt } from "node:crypto";
import sharp from "sharp";
import { fitInside, outputType, sniffKind } from "@/lib/theme/image-prepare";

/**
 * D18 (Phase 11, PR 7e-1, the user's answer 7): the browser's checks before an
 * upload. The type comes from the bytes, never the name; the size fits inside
 * the purpose's box without ever growing; a JPEG goes as WebP, or as PNG when
 * the browser cannot write WebP, and a PNG stays PNG. The canvas part runs in
 * the e2e (admin-theme-images.spec.ts).
 *
 * PR 7e-2a (the user's answer 4): a favicon always goes as PNG, from a JPEG or
 * a WebP too.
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
