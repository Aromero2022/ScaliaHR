import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { ImageRejected, processImage, sniffImageType, type ImageRejection } from "@/lib/storage/image";

/**
 * D75 (Phase 11, PR 7a): what the server stores from an upload. Every image is generated here at run time.
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function solid(width: number, height: number) {
  return sharp({ create: { width, height, channels: 4, background: { r: 15, g: 118, b: 110, alpha: 1 } } });
}
const png = (width: number, height: number) => solid(width, height).png().toBuffer();
const webp = (width: number, height: number) => solid(width, height).webp().toBuffer();
const svg = (body: string, attrs = 'width="100" height="50" viewBox="0 0 100 50"') =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${body}</svg>`);

async function rejection(promise: Promise<unknown>): Promise<ImageRejection | "accepted"> {
  try {
    await promise;
    return "accepted";
  } catch (error) {
    if (error instanceof ImageRejected) return error.reason;
    throw error;
  }
}

describe("processImage (D75)", () => {
  it("re-encodes a PNG and names its content with the SHA-256 of what is stored", async () => {
    const image = await processImage(await png(120, 40), "logo");
    expect(image).toMatchObject({ contentType: "image/png", extension: "png", width: 120, height: 40 });
    expect(Buffer.from(image.bytes.subarray(0, 8)).equals(PNG_SIGNATURE)).toBe(true);
    expect(image.sha256).toBe(createHash("sha256").update(image.bytes).digest("hex"));
  });

  it("keeps a WebP a WebP", async () => {
    const image = await processImage(await webp(300, 100), "banner");
    expect(image).toMatchObject({ contentType: "image/webp", extension: "webp", width: 300, height: 100 });
    expect(sniffImageType(image.bytes)).toBe("webp");
  });

  it("takes the type from the bytes only, and refuses every other format", async () => {
    // A PNG stays a PNG whatever it was called; JPEG, GIF, AVIF and plain text are refused.
    expect(sniffImageType(await png(10, 10))).toBe("png");
    for (const other of [
      await solid(10, 10).jpeg().toBuffer(),
      await solid(10, 10).gif().toBuffer(),
      await solid(10, 10).avif().toBuffer(),
      Buffer.from("not an image"),
      Buffer.from("<html><svg></svg></html>"),
    ]) {
      expect(await rejection(processImage(other, "logo"))).toBe("unsupported_type");
    }
  });

  it("drops what a polyglot appends after the image", async () => {
    const marker = `polyglot-${Date.now()}`;
    const polyglot = Buffer.concat([await png(32, 32), Buffer.from(`<script>${marker}</script>PK\u0003\u0004`)]);
    const image = await processImage(polyglot, "logo");
    expect(Buffer.from(image.bytes).includes(marker)).toBe(false);
    expect(Buffer.from(image.bytes).includes("PK\u0003\u0004")).toBe(false);
  });

  it("refuses an empty file, a damaged image, and bytes over the purpose's limit", async () => {
    expect(await rejection(processImage(new Uint8Array(), "logo"))).toBe("empty");
    const damaged = Buffer.concat([PNG_SIGNATURE, Buffer.from("garbage that is not a PNG stream")]);
    expect(await rejection(processImage(damaged, "logo"))).toBe("unreadable");
    // A favicon takes 256 KiB at most: the upload is refused before it is decoded.
    const big = Buffer.concat([await png(16, 16), Buffer.alloc(262_144)]);
    expect(await rejection(processImage(big, "favicon"))).toBe("too_large");
  });

  it("refuses an image past the purpose's dimensions or pixel count", async () => {
    expect(await rejection(processImage(await png(2001, 10), "logo"))).toBe("too_many_pixels");
    expect(await rejection(processImage(await png(3000, 3000), "logo"))).toBe("too_many_pixels");
    expect(await rejection(processImage(await png(3001, 100), "banner"))).toBe("too_many_pixels");
  });

  it("asks a favicon to be square", async () => {
    expect(await rejection(processImage(await png(64, 32), "favicon"))).toBe("not_square");
    expect(await processImage(await png(64, 64), "favicon")).toMatchObject({ width: 64, height: 64 });
    expect(await rejection(processImage(svg("<rect width='100' height='50'/>"), "favicon"))).toBe("not_square");
  });

  it("refuses an animated WebP", async () => {
    const frames = await Promise.all([png(20, 20), solid(20, 20).negate().png().toBuffer()]);
    const animated = await sharp(frames, { join: { animated: true } }).webp().toBuffer();
    expect((await sharp(animated, { animated: true }).metadata()).pages).toBe(2);
    expect(await rejection(processImage(animated, "logo"))).toBe("animated");
  });

  it("strips EXIF and other metadata", async () => {
    const secret = `exif-${Date.now()}`;
    for (const [input, purpose] of [
      [await solid(40, 40).withExif({ IFD0: { Copyright: secret } }).png().toBuffer(), "logo"],
      [await solid(40, 40).withExif({ IFD0: { Copyright: secret } }).webp().toBuffer(), "logo"],
    ] as const) {
      expect(input.includes(secret)).toBe(true);
      const image = await processImage(input, purpose);
      expect(Buffer.from(image.bytes).includes(secret)).toBe(false);
      expect((await sharp(image.bytes).metadata()).exif).toBeUndefined();
    }
  });

  it("rasterizes a safe SVG to a PNG that fits the purpose's box", async () => {
    const image = await processImage(svg("<defs><linearGradient id='g'/></defs><rect width='100' height='50' fill='url(#g)'/>"), "logo");
    expect(image).toMatchObject({ contentType: "image/png", extension: "png", width: 2000, height: 1000 });
    expect(Buffer.from(image.bytes).includes("<svg")).toBe(false);
    const wide = await processImage(svg("<rect width='300' height='100'/>", 'viewBox="0 0 300 100"'), "banner");
    expect(wide).toMatchObject({ width: 3000, height: 1000 });
  });

  it("refuses an SVG that could reach outside itself or run anything", async () => {
    const unsafe = [
      svg("<script>alert(1)</script>"),
      svg("<rect width='10' height='10' onload='alert(1)'/>"),
      svg("<foreignObject><div xmlns='http://www.w3.org/1999/xhtml'>x</div></foreignObject>"),
      svg("<image href='https://example.invalid/a.png' width='10' height='10'/>"),
      svg("<image xlink:href='file:///etc/passwd' width='10' height='10'/>"),
      svg("<image href='data:image/png;base64,AAAA' width='10' height='10'/>"),
      svg("<rect width='10' height='10' style='fill:url(https://example.invalid/p.svg#x)'/>"),
      svg("<style>@import url('https://example.invalid/x.css');</style>"),
      svg("<xi:include xmlns:xi='http://www.w3.org/2001/XInclude' href='/etc/passwd'/>"),
      svg("<rect width='10' height='10'><animate attributeName='x' to='5'/></rect>"),
      svg("<rect width='10' height='10'><set attributeName='x' to='5'/></rect>"),
      svg("<!ENTITY x SYSTEM 'file:///etc/passwd'><text>&x;</text>"),
    ];
    for (const input of unsafe) {
      expect(await rejection(processImage(input, "logo")), input.toString()).toBe("unsafe_svg");
    }
    // A DOCTYPE before the root (where external entities are declared) is not taken for an SVG at all.
    const doctype = Buffer.from(
      `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>`,
    );
    expect(await rejection(processImage(doctype, "logo"))).toBe("unsupported_type");
  });
});
