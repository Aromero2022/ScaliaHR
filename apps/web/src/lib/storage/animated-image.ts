/**
 * D75 (Phase 11, PR 7g-2): whether an image is animated, read from its content
 * (the user's decision of 2026-12-25, which widens answer 6 of 2026-12-17: no
 * animated image is accepted, whatever its format). One rule for the server,
 * which decides (image.ts), and for the browser, which says it before anything
 * is sent (lib/theme/image-prepare.ts): so no server-only here.
 *
 * - A PNG is animated when it carries an acTL chunk before its pixels (IDAT),
 *   whatever that chunk holds: a damaged one counts. The letters inside another
 *   chunk, or an acTL after the pixels, leave it a still PNG.
 * - An SVG is animated when it has an animation element (<animate>,
 *   <animateTransform>, <animateMotion>, <set>), or @keyframes or an animation
 *   property in a <style> or in a style attribute.
 * - A WebP is animated when its header says so. The server also counts its
 *   frames once sharp opens it.
 */

/** Reads the bytes of a file from one offset up to another: all of them, since neither is past the file's end. */
export type ReadBytes = (from: number, to: number) => Promise<Uint8Array>;

const PNG_FIRST_CHUNK = 8;
const PNG_READ_BYTES = 64 * 1024;
const ACTL = 0x6163544c;
const IDAT = 0x49444154;

/**
 * Whether the PNG of `size` bytes is animated. It goes from chunk to chunk by their lengths, so what a chunk holds is
 * not read; the file is read 64 KB at a time, however small its chunks are.
 */
export async function isAnimatedPng(size: number, read: ReadBytes): Promise<boolean> {
  let part: DataView = new DataView(new ArrayBuffer(0));
  let partStart = 0;
  for (let at = PNG_FIRST_CHUNK; at + 8 <= size; ) {
    if (at + 8 > partStart + part.byteLength) {
      const bytes = await read(at, Math.min(at + PNG_READ_BYTES, size));
      part = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      partStart = at;
    }
    const type = part.getUint32(at - partStart + 4);
    if (type === ACTL) return true;
    if (type === IDAT) return false;
    // The length, the type, the data and the checksum.
    at += 12 + part.getUint32(at - partStart);
  }
  return false;
}

/** Whether a WebP says it is animated: the flag of its extended header (VP8X), in its first bytes. */
export function isAnimatedWebp(head: Uint8Array): boolean {
  return [0x56, 0x50, 0x38, 0x58].every((b, i) => head[12 + i] === b) && ((head[20] ?? 0) & 0x02) !== 0;
}

// An element or attribute name may carry a namespace prefix (<svg:script>, x:onload), with letters of any alphabet:
// only XML's own four spaces end it, since \s also covers characters a name may hold (U+FEFF, U+1680).
export const PREFIX = "(?:[^ \\t\\r\\n<>/=\"':]+:)?";

// The XML parser resolves character references before CSS reads a style, and CSS resolves its own escapes:
// u&#114;l( and u\72l( both reach the renderer as url(. So the patterns also run on the text with both resolved.
export function resolveXmlReferences(text: string): string {
  return text.replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (whole, hex: string | undefined, dec: string | undefined) => {
    const code = hex === undefined ? Number(dec) : Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

export function resolveCssEscapes(text: string): string {
  return text
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (whole, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\\([^\n0-9a-f])/gi, "$1");
}

/**
 * The SVG without its comments and processing instructions, and with each CDATA section as the text it is (its "<" is
 * no tag). An unclosed one runs to the end of the text, so a run of them is read once (linear), not once per opening.
 */
export function svgMarkup(text: string): string {
  return text.replace(/<!--[\s\S]*?(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)/g, (_whole, data: string | undefined) =>
    (data ?? "").replace(/</g, " "),
  );
}

/**
 * What each <style> of `markup` (svgMarkup) holds. The opening tag is read with its quoted values, so title="/>" does
 * not pass for a self-closing <style/>. Each part of the text is read once: every alternative starts with a different
 * character, and an unclosed value or tag runs to the end of the text.
 */
export function styleContents(markup: string): string[] {
  const contents: string[] = [];
  const open = new RegExp(`<${PREFIX}style\\b(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^>"'])*(?:>|$)`, "gi");
  const close = new RegExp(`</${PREFIX}style\\s*>`, "gi");
  for (let start = open.exec(markup); start !== null; start = open.exec(markup)) {
    if (start[0].endsWith("/>")) continue;
    close.lastIndex = open.lastIndex;
    const end = close.exec(markup);
    contents.push(markup.slice(open.lastIndex, end === null ? markup.length : end.index));
    if (end === null) break;
    open.lastIndex = close.lastIndex;
  }
  return contents;
}

const ANIMATION_ELEMENT = new RegExp(`<${PREFIX}(?:set|animate\\w*)\\b`, "i");
// Its value is looked at, not taken: the words style=" in a title do not hide the attribute that follows.
const STYLE_ATTRIBUTE = /[\s"']style\s*=\s*(?=(?:"([^"]*)"|'([^']*)'))/gi;
// What a comment would be inside a string, or after an escape, is no comment (content:"/*").
const CSS_ESCAPE_STRING_OR_COMMENT = /(\\[\s\S])|("(?:[^"\\\n\r\f]|\\[\s\S])*"?|'(?:[^'\\\n\r\f]|\\[\s\S])*'?)|\/\*[\s\S]*?(?:\*\/|$)/g;
// @keyframes, or animation and its longhands (animation-name…), each with a vendor's prefix or without. A selector
// with the word (.animation:hover) and a custom property (--animation) are not the property.
const CSS_ANIMATION = /@(?:-[a-z]+-)?keyframes\b|(?<![\w.#-])(?:-[a-z]+-)?animation(?:-[a-z]+)*\s*:/i;

/** The CSS of the SVG's text, its references resolved, with its comments as a space and its strings empty. */
const cssCode = (css: string) =>
  resolveXmlReferences(css.replace(/&quot;/g, '"').replace(/&apos;/g, "'")).replace(CSS_ESCAPE_STRING_OR_COMMENT, (_whole, escape: string | undefined, string: string | undefined) => escape ?? (string === undefined ? " " : '""'));

/** Whether the SVG is animated. */
export function isAnimatedSvg(text: string): boolean {
  const markup = svgMarkup(text);
  if (ANIMATION_ELEMENT.test(markup)) return true;
  const attributes = [...markup.matchAll(STYLE_ATTRIBUTE)].map((match) => match[1] ?? match[2] ?? "");
  return [...styleContents(markup), ...attributes].some((css) => CSS_ANIMATION.test(resolveCssEscapes(cssCode(css))));
}
