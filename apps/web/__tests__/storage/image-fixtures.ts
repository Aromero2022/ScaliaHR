import { crc32, deflateSync } from "node:zlib";

/**
 * D75 (Phase 11, PR 7g-2): PNG files written chunk by chunk, so a test can put
 * an animation's chunks (acTL, fcTL, fdAT) where it needs them. sharp writes
 * no animated PNG. Shared by the unit, integration and e2e tests.
 */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function u32(...values: number[]): Buffer {
  const bytes = Buffer.alloc(4 * values.length);
  values.forEach((value, i) => bytes.writeUInt32BE(value, i * 4));
  return bytes;
}

/** One chunk: its length, type, data and CRC (a wrong one with `damaged`). */
export function pngChunk(type: string, data: Buffer = Buffer.alloc(0), damaged = false): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  return Buffer.concat([u32(data.length), body, u32(((crc32(body) >>> 0) ^ (damaged ? 1 : 0)) >>> 0)]);
}

/** The pixels of one frame of a single color, compressed as an IDAT holds them. */
function frame(width: number, height: number, color: readonly number[]): Buffer {
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: width }, () => Buffer.from(color)))]);
  return deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
}

/** A red PNG with `before` between its header and its pixels, and `after` between its pixels and its end. */
export function pngWith(before: Buffer[], after: Buffer[] = [], [width, height] = [64, 64]): Buffer {
  const header = Buffer.concat([u32(width, height), Buffer.from([8, 2, 0, 0, 0])]);
  return Buffer.concat([
    SIGNATURE,
    pngChunk("IHDR", header),
    ...before,
    pngChunk("IDAT", frame(width, height, [255, 0, 0])),
    ...after,
    pngChunk("IEND"),
  ]);
}

/** acTL: how many frames the PNG says it has, and how many times they play (0 is for ever). */
export const acTL = (frames = 2) => pngChunk("acTL", u32(frames, 0));

/** A text chunk, which any drawing program may write. */
export const pngText = (text: string) => pngChunk("tEXt", Buffer.from(`Comment\0${text}`, "latin1"));

/** An animated PNG of two frames, red and blue. `extra` goes before the chunk that says it is animated. */
export function animatedPng(size: [number, number] = [64, 64], extra: Buffer[] = []): Buffer {
  const [width, height] = size;
  const control = (sequence: number) => pngChunk("fcTL", Buffer.concat([u32(sequence, width, height, 0, 0), Buffer.from([0, 50, 0, 100, 0, 0])]));
  const second = pngChunk("fdAT", Buffer.concat([u32(2), frame(width, height, [0, 0, 255])]));
  return pngWith([...extra, acTL(), control(0)], [control(1), second], size);
}

export const svgFile = (body: string, attributes = 'width="64" height="64"') => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${body}</svg>`);

const SHAPE = '<rect x="8" y="8" width="40" height="40" fill="#0f766e"/>';

/** Each way an SVG is animated, by name. */
export const ANIMATED_SVGS: Readonly<Record<string, Buffer>> = {
  animate: svgFile('<rect x="8" y="8" width="40" height="40"><animate attributeName="x" from="0" to="9" dur="1s"/></rect>'),
  animateTransform: svgFile('<rect x="8" y="8" width="40" height="40"><animateTransform attributeName="transform" type="rotate" to="90" dur="1s"/></rect>'),
  animateMotion: svgFile('<rect x="8" y="8" width="40" height="40"><animateMotion path="M0 0h9" dur="1s"/></rect>'),
  set: svgFile('<rect x="8" y="8" width="40" height="40"><set attributeName="x" to="9" begin="1s"/></rect>'),
  "animate with a namespace prefix": svgFile(`<svg:animate xmlns:svg="http://www.w3.org/2000/svg" attributeName="x" to="9"/>${SHAPE}`),
  "@keyframes in a <style>": svgFile(`<style>@keyframes g{to{transform:translate(9px)}} rect{animation:g 1s infinite}</style>${SHAPE}`),
  "@keyframes alone, with no rule that plays it": svgFile(`<style>@keyframes g{to{transform:translate(9px)}}</style>${SHAPE}`),
  "@-webkit-keyframes in a CDATA section": svgFile(`<style><![CDATA[@-webkit-keyframes g{to{opacity:.5}}]]></style>${SHAPE}`),
  "@keyframes in a style attribute": svgFile(`<g style="@keyframes g{to{opacity:.5}}">${SHAPE}</g>`),
  "the animation property in a style attribute": svgFile(`<g style="fill:red;animation:g 1s infinite">${SHAPE}</g>`),
  "a longhand of animation": svgFile(`<style>rect{animation-name:g}</style>${SHAPE}`),
  "animation split by a CSS comment": svgFile(`<style>rect{animation/* x */: g 1s}</style>${SHAPE}`),
  "animation written with a character reference": svgFile(`<g style='anim&#97;tion:g 1s'>${SHAPE}</g>`),
  "animation written with a CSS escape": svgFile(`<style>rect{\\61nimation:g 1s}</style>${SHAPE}`),
  "a vendor's animation property": svgFile(`<style>rect{-webkit-animation:g 1s}</style>${SHAPE}`),
  "a longhand of two words": svgFile(`<style>rect{animation-timing-function:ease}</style>${SHAPE}`),
  "a style attribute with spaces around its equals sign": svgFile(`<g style = "animation:g 1s">${SHAPE}</g>`),
  "an animation after a string that looks like a comment": svgFile(`<style>text{font-family:"/*"} rect{animation:g 1s}</style>${SHAPE}`),
  "an animation after such a string in a style attribute": svgFile(`<g style="font-family:'/*';animation:g 1s">${SHAPE}</g>`),
  "an animation after such a string written with named references": svgFile(`<g style="font-family:&quot;/*&quot;;animation:g 1s">${SHAPE}</g>`),
  "an animation after a string that a carriage return ends": svgFile(`<style>text{font-family:"&#13;} rect{animation:g 1s}</style>${SHAPE}`),
  "animate with a prefix that holds a character \\s would take for a space": svgFile(`<a\u1680:animate xmlns:a\u1680="http://www.w3.org/2000/svg" attributeName="x" to="9"/>${SHAPE}`),
  "an animation after a title that holds the start of one": svgFile(`<title> style="</title><g style="animation:g 1s">${SHAPE}</g>`),
  "animate with a prefix of another alphabet": svgFile(`<é:animate xmlns:é="http://www.w3.org/2000/svg" attributeName="x" to="9"/>${SHAPE}`),
  "an animation that starts invisible": svgFile(`<style>@keyframes g{to{opacity:1}} rect{opacity:0;animation:g 1s forwards}</style>${SHAPE}`),
};

/** SVGs that say «animation» or «animate» without being animated. */
export const STILL_SVGS: Readonly<Record<string, Buffer>> = {
  "a plain drawing": svgFile(SHAPE),
  "a drawing with a transition, which nothing plays in a picture": svgFile(`<style>rect{transition:fill 1s}</style>${SHAPE}`),
  "the words in its title": svgFile(`<title>animation: el logo de @keyframes</title>${SHAPE}`),
  "a class and an id with those names": svgFile(`<style>.animation:hover{fill:red} #animation:target{fill:red}</style><g id="animation" class="animation">${SHAPE}</g>`),
  "a variable with that name": svgFile(`<style>rect{--animation:1;--my-animation:2}</style>${SHAPE}`),
  "the property inside a string": svgFile(`<style>text{font-family:"animation: x"}</style>${SHAPE}`),
  "the property inside a CSS comment": svgFile(`<style>/* rect{animation:g 1s} */</style>${SHAPE}`),
  "an animation inside a comment": svgFile(`<!-- <animate attributeName="x"/> <style>@keyframes g{}</style> -->${SHAPE}`),
  "a drawing two pixels from the edge": svgFile('<rect x="2" y="2" width="1" height="1"/>', 'width="512" height="512"'),
  "one color over a transparent canvas": svgFile('<path d="M8 8h40v12H8z M8 28h20v20H8z" fill="#000"/>'),
};

/** SVGs that pass every check and draw nothing: the canvas comes out clear, or of one color. */
export const EMPTY_SVGS: Readonly<Record<string, Buffer>> = {
  "nothing inside": svgFile(""),
  "a drawing that is not visible": svgFile('<rect x="8" y="8" width="40" height="40" opacity="0"/>'),
  "a drawing outside the canvas": svgFile('<rect x="900" y="900" width="40" height="40"/>'),
  "one rectangle over the whole canvas": svgFile('<rect width="64" height="64" fill="#0f766e"/>'),
  // The canvas does not divide evenly into the space's box, so the drawing's own edge is softened.
  "one rectangle over a canvas whose edge is softened": svgFile('<rect width="300" height="77" fill="#0f766e"/>', 'viewBox="0 0 300 77"'),
  "white over the whole canvas": svgFile('<rect width="100%" height="100%" fill="#fff"/><circle cx="32" cy="32" r="20" fill="#fff"/>'),
};
