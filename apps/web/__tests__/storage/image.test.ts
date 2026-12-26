import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { MAX_OBJECT_BYTES } from "@scaliahr/storage";
import { ImageRejected, processImage, sniffImageType, SvgRasterizerFailed, type ImageRejection } from "@/lib/storage/image";
import { PURPOSE_LIMITS } from "@/lib/storage/purposes";
import { ANIMATED_SVGS, EMPTY_SVGS, STILL_SVGS, acTL, animatedPng, pngChunk, pngText, pngWith, u32 } from "./image-fixtures";

/**
 * D75 (Phase 11, PR 7a): what the server stores from an upload. Every image is generated here at run time.
 * PR 7g-2: no animated image is stored, whatever its format, and no SVG that draws nothing. The safe SVGs of these
 * tests used to fill their whole canvas with one color, which is now an empty one: each draws something in it.
 */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function solid(width: number, height: number) {
  return sharp({ create: { width, height, channels: 4, background: { r: 15, g: 118, b: 110, alpha: 1 } } });
}
const png = (width: number, height: number) => solid(width, height).png().toBuffer();
const webp = (width: number, height: number) => solid(width, height).webp().toBuffer();
const GRADIENT = "<linearGradient id='g'><stop offset='0' stop-color='#0f766e'/><stop offset='1' stop-color='#1d4ed8'/></linearGradient>";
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
    // Only PNG, WebP and an SVG document pass: JPEG, GIF, AVIF, plain text and HTML around an <svg> are refused.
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

  // PR 7e-2a (the user's answers 4 and 7): a favicon is a square PNG of 32 to 512 px and 256 KB at most, whatever came in.
  it("takes a favicon from 32 to 512 px a side, and refuses a smaller or a bigger one", async () => {
    expect(await rejection(processImage(await png(31, 31), "favicon"))).toBe("too_small");
    expect(await rejection(processImage(await png(16, 16), "favicon"))).toBe("too_small");
    expect(await processImage(await png(32, 32), "favicon")).toMatchObject({ contentType: "image/png", extension: "png", width: 32, height: 32 });
    expect(await processImage(await png(512, 512), "favicon")).toMatchObject({ contentType: "image/png", extension: "png", width: 512, height: 512 });
    expect(await rejection(processImage(await png(513, 513), "favicon"))).toBe("too_many_pixels");
    // Not square is checked as before, and a 31 × 31 favicon is too small whatever its shape would say.
    expect(await rejection(processImage(await png(64, 32), "favicon"))).toBe("not_square");
    expect(await rejection(processImage(await png(32, 31), "favicon"))).toBe("not_square");
  });

  it("refuses a favicon of more than 256 KB, as it arrives and as it is stored", async () => {
    const atLimit = Buffer.concat([await png(32, 32), Buffer.alloc(262_144 - (await png(32, 32)).byteLength)]);
    expect(atLimit.byteLength).toBe(262_144);
    expect(await processImage(atLimit, "favicon")).toMatchObject({ width: 32, height: 32 });
    expect(await rejection(processImage(Buffer.concat([atLimit, Buffer.alloc(1)]), "favicon"))).toBe("too_large");
  });

  // The server takes no JPEG (D75): the browser turns one into a PNG first (image-prepare.test.ts).
  it("stores a WebP or an SVG favicon as a PNG, and a logo's WebP stays a WebP", async () => {
    const fromWebp = await processImage(await webp(64, 64), "favicon");
    expect(fromWebp).toMatchObject({ contentType: "image/png", extension: "png", width: 64, height: 64 });
    expect(sniffImageType(fromWebp.bytes)).toBe("png");
    expect(await rejection(processImage(await solid(48, 48).jpeg().toBuffer(), "favicon"))).toBe("unsupported_type");
    const fromSvg = await processImage(svg("<circle cx='50' cy='50' r='40'/>", 'width="100" height="100" viewBox="0 0 100 100"'), "favicon");
    expect(fromSvg).toMatchObject({ contentType: "image/png", extension: "png", width: 512, height: 512 });
    expect(Buffer.from(fromSvg.bytes).includes("<svg")).toBe(false);
    expect(await processImage(await webp(64, 64), "logo")).toMatchObject({ contentType: "image/webp", extension: "webp" });
  });

  it("refuses an animated WebP", async () => {
    const frames = await Promise.all([png(20, 20), solid(20, 20).negate().png().toBuffer()]);
    const animated = await sharp(frames, { join: { animated: true } }).webp().toBuffer();
    expect((await sharp(animated, { animated: true }).metadata()).pages).toBe(2);
    expect(await rejection(processImage(animated, "logo"))).toBe("animated");
    // PR 7g-2: also when its frames together go over the box, which was said to be too many pixels.
    const [width, height] = [PURPOSE_LIMITS.logo.maxWidth, PURPOSE_LIMITS.logo.maxHeight];
    const wide = await Promise.all(["#f00", "#00f"].map((background) => sharp({ create: { width, height: Math.ceil(height * 0.6), channels: 3, background } }).png().toBuffer()));
    expect(await rejection(processImage(await sharp(wide, { join: { animated: true } }).webp().toBuffer(), "logo"))).toBe("animated");
  });

  // PR 7g-2 (the user's decision of 2026-12-25, which widens answer 6 of 2026-12-17): these were stored as their first frame.
  it.each(Object.entries({
    "of two frames": animatedPng(),
    "of one frame": pngWith([acTL(1)]),
    "whose animation chunk has a wrong checksum": pngWith([pngChunk("acTL", u32(2, 0), true)]),
    "whose animation chunk says no frames": pngWith([acTL(0)]),
    "whose animation chunk is cut short": pngWith([pngChunk("acTL", u32(2))]),
    "whose animation chunk is empty": pngWith([pngChunk("acTL")]),
    "that says so after 100 KB of text": animatedPng([64, 64], [pngText("a".repeat(100_000))]),
    "that says so after thousands of small chunks": animatedPng([64, 64], Array.from({ length: 9_000 }, () => pngText("a"))),
  }))("refuses an animated PNG %s", async (_name, bytes) => {
    for (const purpose of ["logo", "favicon", "login_background", "glass_background"] as const) {
      expect(await rejection(processImage(bytes, purpose)), purpose).toBe("animated");
    }
  });

  it.each(Object.entries({
    "that is still": pngWith([]),
    "with the letters of an animation inside a text": pngWith([pngText("acTL y nada más")]),
    "with an animation chunk after its pixels": pngWith([], [acTL()]),
  }))("stores a PNG %s", async (_name, bytes) => {
    const image = await processImage(bytes, "logo");
    expect(image).toMatchObject({ contentType: "image/png", width: 64, height: 64 });
    expect((await sharp(image.bytes).stats()).dominant.r, "its own pixels").toBeGreaterThan(200);
    expect(Buffer.from(image.bytes).includes("acTL")).toBe(false);
  });

  it("answers that a PNG with no pixels, or a chunk longer than the file, cannot be read", async () => {
    const whole = pngWith([]);
    expect(await rejection(processImage(whole.subarray(0, 33), "logo"))).toBe("unreadable");
    expect(await rejection(processImage(Buffer.concat([whole.subarray(0, 33), u32(0xffffffff), Buffer.from("tEXt")]), "logo"))).toBe("unreadable");
  });

  it.each(Object.entries(ANIMATED_SVGS))("refuses an SVG animated with %s", async (_name, bytes) => {
    expect(await rejection(processImage(bytes, "logo"))).toBe("animated");
  });

  it("says an SVG is animated before it says it is not safe, as the browser does", async () => {
    expect(await rejection(processImage(svg("<rect width='10' height='10'><animate attributeName='x' to='5'/></rect><script/>"), "logo"))).toBe("animated");
  });

  it("refuses an element of any alphabet inside a <style>, which would split a word of its CSS", async () => {
    expect(await rejection(processImage(svg("<style>rect{anim<é>zz</é>ation:g 1s}</style><rect width='60' height='50'/>"), "logo"))).toBe("unsafe_svg");
    expect(await rejection(processImage(svg("<é:script xmlns:é='http://www.w3.org/2000/svg'/><rect width='60' height='50'/>"), "logo"))).toBe("unsafe_svg");
  });

  it.each(Object.entries(STILL_SVGS))("stores an SVG with %s", async (_name, bytes) => {
    for (const purpose of ["logo", "favicon", "login_background", "glass_background"] as const) {
      expect(await processImage(bytes, purpose), purpose).toMatchObject({ contentType: "image/png" });
    }
  });

  it.each(Object.entries(EMPTY_SVGS))("refuses an SVG that comes out empty: %s", async (name, bytes) => {
    for (const purpose of ["logo", "login_background", "glass_background"] as const) {
      expect(await rejection(processImage(bytes, purpose)), purpose).toBe("blank");
    }
    expect(await rejection(processImage(bytes, "favicon")), "favicon").toBe(name.includes("softened") ? "not_square" : "blank");
  });

  it("measures a canvas one or two pixels high whole", async () => {
    for (const height of [1, 2]) {
      const canvas = `viewBox="0 0 2000 ${height}"`;
      expect(await rejection(processImage(svg(`<rect width='2000' height='${height}'/>`, canvas), "logo")), `${height} px`).toBe("blank");
      expect(await processImage(svg(`<rect width='900' height='${height}'/>`, canvas), "logo"), `${height} px`).toMatchObject({ width: 2000, height });
    }
  });

  it("reads an SVG's animation in linear time", async () => {
    for (const hostile of ["<style>animation", " style=\"animation", "<!--", "animation-a", "<style>/*", " style=", "<style>'", " style='\"", "<style>\\", "<é"]) {
      const started = performance.now();
      expect(["animated", "unsafe_svg"]).toContain(await rejection(processImage(svg(`${hostile.repeat(Math.floor(900_000 / Buffer.byteLength(hostile)))}<script/>`), "logo")));
      expect(performance.now() - started, hostile).toBeLessThan(2_000);
    }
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
    const image = await processImage(svg(`<defs>${GRADIENT}</defs><rect width='100' height='50' fill='url(#g)'/>`), "logo");
    expect(image).toMatchObject({ contentType: "image/png", extension: "png", width: 2000, height: 1000 });
    expect(Buffer.from(image.bytes).includes("<svg")).toBe(false);
    const wide = await processImage(svg("<rect width='150' height='100'/>", 'viewBox="0 0 300 100"'), "banner");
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
      svg("<!ENTITY x SYSTEM 'file:///etc/passwd'><text>&x;</text>"),
    ];
    for (const input of unsafe) {
      expect(await rejection(processImage(input, "logo")), input.toString()).toBe("unsafe_svg");
    }
    // The same reaches through character references, CSS escapes and namespace prefixes.
    const disguised = [
      svg("<rect width='10' height='10' style='fill:u&#114;l(https://example.invalid/p.svg#x)'/>"),
      svg("<rect width='10' height='10' style='fill:u&#x72;l(https://example.invalid/p.svg#x)'/>"),
      svg("<rect width='10' height='10' style='fill:u\\72 l(https://example.invalid/p.svg#x)'/>"),
      svg("<rect width='10' height='10' style='fill:u\\rl(https://example.invalid/p.svg#x)'/>"),
      svg("<style>&#64;import 'https://example.invalid/x.css';</style>"),
      svg("<style>@\\69mport 'https://example.invalid/x.css';</style>"),
      svg("<svg:script xmlns:svg='http://www.w3.org/2000/svg'>alert(1)</svg:script>"),
      svg("<x:foreignObject xmlns:x='http://www.w3.org/2000/svg'/>"),
      svg("<rect width='10' height='10' x:onload='alert(1)' xmlns:x='http://www.w3.org/2000/svg'/>"),
      // CSS functions that take a URL as a plain string, and an event attribute right after a quote.
      svg("<rect width='10' height='10' style=\"fill:image-set('https://example.invalid/p.png' 1x)\"/>"),
      svg("<rect width='10' height='10' style=\"fill:cross-fade('https://example.invalid/p.png', red 50%)\"/>"),
      svg("<rect width='10' height='10' fill='red'onload='alert(1)'/>"),
    ];
    for (const input of disguised) {
      expect(await rejection(processImage(input, "logo")), input.toString()).toBe("unsafe_svg");
    }
    // The parser joins the text around a comment, a CDATA section or a processing instruction, and librsvg reads a
    // <style> as the text around any element inside it (dropping the element's own text).
    const split = [
      svg("<style>@imp<!---->ort 'https://example.invalid/x.css';</style>"),
      svg("<style>rect{fill:u<!---->rl(https://example.invalid/p.svg#x)}</style>"),
      svg("<style>@im<![CDATA[port]]> 'https://example.invalid/x.css';</style>"),
      svg("<style>@imp<?x?>ort 'https://example.invalid/x.css';</style>"),
      svg("<style>@imp<x/>ort 'https://example.invalid/x.css';</style>"),
      svg("<style>rect{fill:u<x>zz</x>rl(https://example.invalid/p.svg#x)}</style>"),
      // A quoted value with "/>" or ">" does not end the opening tag (it is not a self-closing <style/>).
      svg("<style title='/>'>rect{fill:u<x>zz</x>rl(https://example.invalid/p.svg#x)}</style>"),
      svg('<style title=">">rect{fill:u<x>zz</x>rl(https://example.invalid/p.svg#x)}</style>'),
    ];
    for (const input of split) {
      expect(await rejection(processImage(input, "logo")), input.toString()).toBe("unsafe_svg");
    }
    // A DOCTYPE before the root (where external entities are declared) is not taken for an SVG at all.
    const doctype = Buffer.from(
      `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>`,
    );
    expect(await rejection(processImage(doctype, "logo"))).toBe("unsupported_type");
  });

  it("keeps a safe SVG that uses character references and #fragment links", async () => {
    const image = await processImage(
      svg(`<defs>${GRADIENT}</defs><rect width='100' height='50' fill='url(#g)'/><text>&#169; &#x41;</text>`),
      "logo",
    );
    expect(image).toMatchObject({ contentType: "image/png", width: 2000, height: 1000 });
  });

  it("bounds what multiplies the drawing before librsvg starts", async () => {
    // Nested <use> elements multiply. This bomb has 51 of them, so the count refuses it; without that count, five
    // levels of ten would draw the circle 100,000 times.
    let levels = "<g id='g0'><circle r='1'/></g>";
    for (let level = 1; level <= 5; level += 1) {
      levels += `<g id='g${level}'>${`<use href='#g${level - 1}'/>`.repeat(10)}</g>`;
    }
    const bomb = svg(`<defs>${levels}</defs><use href='#g5'/>`, 'width="2000" height="2000"');
    const started = performance.now();
    expect(await rejection(processImage(bomb, "logo"))).toBe("unsafe_svg");
    expect(performance.now() - started).toBeLessThan(1_000);

    const uses = (n: number) => svg(`<defs><rect id='r' width='1' height='1'/></defs>${"<use href='#r'/>".repeat(n)}`);
    expect(await processImage(uses(10), "logo")).toMatchObject({ contentType: "image/png" });
    expect(await rejection(processImage(uses(11), "logo"))).toBe("unsafe_svg");
    expect(await rejection(processImage(svg("<marker id='m'><circle r='1'/></marker>"), "logo"))).toBe("unsafe_svg");

    // The root counts as one element: 3,999 more reach the cap of 4,000.
    const rects = (n: number) => svg("<rect width='1' height='1'/>".repeat(n));
    expect(await processImage(rects(3_999), "logo")).toMatchObject({ contentType: "image/png" });
    expect(await rejection(processImage(rects(4_000), "logo"))).toBe("unsafe_svg");
  });

  // A chain of masks, each drawn `width` times by the one before it: the drawing grows as width^depth, not with the file.
  const maskChain = (width: number, depth: number) => {
    let defs = "";
    for (let level = 1; level <= depth; level += 1) {
      const next = level < depth ? ` mask='url(#m${level + 1})'` : "";
      defs += `<mask id='m${level}'>${`<rect width='100' height='100' fill='white'${next}/>`.repeat(width)}</mask>`;
    }
    return svg(`<defs>${defs}</defs><rect width='100' height='100' fill='red' mask='url(#m1)'/>`, 'width="100" height="100" viewBox="0 0 100 100"');
  };

  it("kills a drawing that runs past 10 seconds (sharp's timeout does not stop librsvg)", { timeout: 30_000 }, async () => {
    // Two masks per level, sixteen levels: 2.4 KB that draws 2^16 times. Seven levels already take 9 s on a
    // developer machine, so this one runs past the limit on any machine, and it stays far under the data limit: the
    // timer is what stops it (it is refused at 10 s, not before).
    const bomb = maskChain(2, 16);
    expect(bomb.byteLength).toBeLessThan(3_000);
    const started = performance.now();
    expect(await rejection(processImage(bomb, "logo"))).toBe("unreadable");
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(9_900);
    expect(elapsed).toBeLessThan(15_000);
  });

  it("stops a drawing that holds memory per level, long before 10 seconds", { timeout: 30_000 }, async () => {
    // One mask per level, 200 levels (17 KB): without the child's data limit it holds 3 GB and draws for 12 s.
    const started = performance.now();
    expect(await rejection(processImage(maskChain(1, 200), "logo"))).toBe("unreadable");
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("refuses a drawing whose PNG would pass the purpose's bytes as it arrives", async () => {
    // Turbulence is noise, which PNG cannot compress: 512 × 512 of it is far over the favicon's 256 KB.
    const noise = svg("<filter id='n'><feTurbulence baseFrequency='0.9'/></filter><rect width='100' height='100' filter='url(#n)'/>", 'width="100" height="100" viewBox="0 0 100 100"');
    expect(await rejection(processImage(noise, "favicon"))).toBe("too_large");
  });

  it("reports a rasterizer that cannot run as the server's failure, not the file's", async () => {
    // From a directory where sharp cannot be found the child exits with Node's own error code.
    const cwd = process.cwd();
    process.chdir(tmpdir());
    try {
      await expect(processImage(svg("<rect width='100' height='50'/>"), "logo")).rejects.toThrow(SvgRasterizerFailed);
    } finally {
      process.chdir(cwd);
    }
  });

  it("keeps a safe SVG with a comment and a CDATA style", async () => {
    const image = await processImage(
      svg("<!-- drawn by hand --><style><![CDATA[rect{fill:#0f766e}]]></style><rect width='60' height='50'/>"),
      "logo",
    );
    expect(image).toMatchObject({ contentType: "image/png", width: 2000, height: 1000 });
    // A "<" inside a CDATA section or a comment in a <style> is text, and an empty <style/> holds nothing: both pass.
    const text = await processImage(
      svg("<style><![CDATA[text::after{content:'a<b'}]]><!-- <b> --></style><style/><rect width='60' height='50'/><style>rect{}</style>"),
      "logo",
    );
    expect(text).toMatchObject({ contentType: "image/png", width: 2000, height: 1000 });
  });

  it("tells a run of comments without a root from an SVG in linear time", () => {
    // A long run of comments with no root is refused in time linear in its length.
    const comments = "<!-- a -->".repeat(5_000);
    const started = performance.now();
    expect(sniffImageType(Buffer.from(`${comments}x`))).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
    expect(sniffImageType(Buffer.from(`${comments}<svg xmlns="http://www.w3.org/2000/svg"/>`))).toBe("svg");
  });
});

describe("the email copy of a logo for light backgrounds (D18, PR 7e-2b)", () => {
  async function copyOf(bytes: Buffer | Uint8Array) {
    const image = await processImage(bytes, "logo", { emailCopy: true });
    const copy = image.emailCopy!;
    const meta = await sharp(copy.bytes).metadata();
    return { image, copy, meta };
  }

  it("is a PNG with an alpha channel, 80 px high at most and 480 wide, of 100 KiB at most, named by its SHA-256", async () => {
    const { image, copy, meta } = await copyOf(await png(2000, 400));
    expect(image).toMatchObject({ width: 2000, height: 400, extension: "png" });
    expect(copy).toMatchObject({ contentType: "image/png", extension: "png", width: 400, height: 80 });
    expect(Buffer.from(copy.bytes.subarray(0, 8)).equals(PNG_SIGNATURE)).toBe(true);
    expect(meta).toMatchObject({ format: "png", width: 400, height: 80, hasAlpha: true });
    expect(copy.bytes.byteLength).toBeLessThanOrEqual(102_400);
    expect(PURPOSE_LIMITS.email_logo).toEqual({ maxBytes: 102_400, maxWidth: 480, maxHeight: 80, square: false, pngOnly: true });
    expect(copy.sha256).toBe(createHash("sha256").update(copy.bytes).digest("hex"));
    expect(copy.sha256).not.toBe(image.sha256);
  });

  it("fits inside 480 × 80 by its width too, and never enlarges a small logo", async () => {
    expect((await copyOf(await png(2000, 100))).copy).toMatchObject({ width: 480, height: 24 });
    expect((await copyOf(await png(120, 40))).copy).toMatchObject({ width: 120, height: 40 });
    expect((await copyOf(await png(480, 80))).copy).toMatchObject({ width: 480, height: 80 });
  });

  it("keeps the logo's transparency", async () => {
    const clear = await sharp({ create: { width: 400, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .png()
      .toBuffer();
    const { copy } = await copyOf(clear);
    const { data, info } = await sharp(copy.bytes).raw().toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(4);
    expect(data[3]).toBe(0);
  });

  it("is made from an SVG as drawn, and from a WebP as a PNG", async () => {
    const drawn = await copyOf(svg("<rect width='60' height='50' fill='#0f766e'/>"));
    expect(drawn.image).toMatchObject({ extension: "png", width: 2000, height: 1000 });
    expect(drawn.copy).toMatchObject({ extension: "png", width: 160, height: 80 });
    const fromWebp = await copyOf(await webp(600, 200));
    expect(fromWebp.image.extension).toBe("webp");
    expect(fromWebp.copy).toMatchObject({ extension: "png", contentType: "image/png", width: 240, height: 80 });
  });

  it("is made only when asked: a dark logo or any other purpose has none", async () => {
    expect((await processImage(await png(400, 100), "logo")).emailCopy).toBeNull();
    expect((await processImage(await png(300, 100), "banner")).emailCopy).toBeNull();
    expect((await processImage(svg("<rect width='60' height='50'/>"), "logo")).emailCopy).toBeNull();
  });

  it("the refusals of the logo come first: a refused logo makes no copy", async () => {
    expect(await rejection(processImage(await png(2001, 100), "logo", { emailCopy: true }))).toBe("too_many_pixels");
    expect(await rejection(processImage(Buffer.from("not an image"), "logo", { emailCopy: true }))).toBe("unsupported_type");
  });
});

describe("PURPOSE_LIMITS (D75)", () => {
  it("never accepts a file larger than the adapter reads back", () => {
    // getBytes refuses an object over MAX_OBJECT_BYTES (too_large): a larger limit would store files nobody can read.
    for (const [purpose, limits] of Object.entries(PURPOSE_LIMITS)) {
      expect(limits.maxBytes, purpose).toBeLessThanOrEqual(MAX_OBJECT_BYTES);
    }
  });
});

describe("sharp's cache (PR 7e-1, the user's answer 9)", () => {
  it("is off once an image was processed, so no decoded image stays in memory between uploads", async () => {
    await processImage(new Uint8Array(await png(12, 8)), "logo");
    const { memory, files, items } = sharp.cache();
    expect([memory.max, files.max, items.max]).toEqual([0, 0, 0]);
  });
});
