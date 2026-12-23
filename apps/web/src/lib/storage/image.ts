import "server-only";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { FILE_TYPES, type FileContentType, type FileExtension, type FilePurpose } from "@scaliahr/storage";
import { withImageSlot } from "./image-gate";
import { PURPOSE_LIMITS } from "./purposes";

/**
 * D75 (Phase 11, PR 7a): every image is checked and re-encoded on the server
 * before it is stored, whatever the browser did first.
 *
 * 1. The type comes from the bytes (magic bytes), never from a name or a header:
 *    PNG, WebP, or an SVG document. Anything else is refused.
 * 2. An SVG is refused if it could reach outside itself or run anything (DOCTYPE
 *    or entities, scripts, event attributes, foreignObject, XInclude, animation,
 *    a link or url() that is not a #fragment, image-set(), cross-fade(),
 *    @import, a marker, an element inside a <style>, more than 10 <use> or
 *    more than 4,000 elements). Any
 *    other is rasterized to PNG in a child process that is killed after 10
 *    seconds and may not take more than 1 GiB of data: no SVG is ever stored.
 * 3. sharp decodes with a pixel limit and fails on any decoding error; an image
 *    with more than one frame (animated WebP) is refused.
 * 4. Re-encoding drops EXIF, ICC and text chunks, and anything appended to the
 *    file (a polyglot keeps only its image).
 * 5. The result must fit the purpose's size and dimensions; its SHA-256 names
 *    its content.
 * 6. PR 7e-2a: a favicon is stored as a square PNG of 32 to 512 px, whatever
 *    came in: an SVG is drawn to PNG as any other, and a WebP is re-encoded to
 *    PNG, so the tab icon is always a PNG (Safari shows no SVG favicon).
 * 7. PR 7e-2b: a logo for light backgrounds also gets its email copy (the
 *    purpose email_logo), made from the stored image in the same slot: a PNG
 *    that keeps the transparency, inside 480 x 80 px and never enlarged (a logo
 *    shorter than 80 px keeps its height), and of 100 KiB at most. A PNG over
 *    that is made again as a palette PNG; one still over it is EmailLogoTooComplex,
 *    and the upload fails (the user's answers of 2026-12-22).
 */

export type ImageRejection =
  | "empty"
  | "too_large"
  | "unsupported_type"
  | "unsafe_svg"
  | "unreadable"
  | "animated"
  | "too_many_pixels"
  | "not_square"
  | "too_small";

export class ImageRejected extends Error {
  constructor(readonly reason: ImageRejection) {
    super(`image rejected: ${reason}`);
    this.name = "ImageRejected";
  }
}

export interface ProcessedImage {
  bytes: Uint8Array;
  contentType: FileContentType;
  extension: FileExtension;
  width: number;
  height: number;
  sha256: string;
}

/** PR 7e-2b: the stored image and, when it was asked for, its email copy (always a PNG). */
export type ProcessedUpload = ProcessedImage & { readonly emailCopy: ProcessedImage | null };

/**
 * PR 7e-2b: the logo's email copy is over 100 KiB even as a palette PNG. Not one of the file's refusals of
 * ImageRejected: the logo itself passed every check, and the route says why the email cannot carry it.
 */
export class EmailLogoTooComplex extends Error {
  constructor() {
    super("the logo's email copy is over its limit, even as a palette PNG");
    this.name = "EmailLogoTooComplex";
  }
}

type SniffedType = "png" | "webp" | "svg";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// A comment's body is matched one character at a time up to the first "-->" (no lazy [\s\S]*? inside a repeated
// group), so a run of comments without a root fails in linear time.
const SVG_ROOT = /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--(?:(?!-->)[\s\S])*-->\s*)*<svg[\s>]/;
// An element or attribute name may carry a namespace prefix (<svg:script>, x:onload).
const PREFIX = "(?:[\\w.-]+:)?";
const SVG_UNSAFE: readonly RegExp[] = [
  /<!DOCTYPE|<!ENTITY/i,
  new RegExp(`<${PREFIX}script`, "i"),
  new RegExp(`<${PREFIX}foreignObject`, "i"),
  new RegExp(`<${PREFIX}include\\b`, "i"),
  new RegExp(`<${PREFIX}(?:set|animate\\w*)\\b`, "i"),
  new RegExp(`[\\s/"']${PREFIX}on\\w+\\s*=`, "i"),
  /\bhref\s*=\s*(?!["']#)/i,
  /url\(\s*(?!["']?#)/i,
  // CSS functions that take a plain string as a URL, with no url( around it.
  /image-set\s*\(|cross-fade\s*\(/i,
  /@import/i,
  // A marker is drawn at every vertex of each path that names it, and one path element can hold any number of
  // vertices, so the element cap does not bound that drawing: no marker is allowed.
  new RegExp(`<${PREFIX}marker\\b`, "i"),
];
// Refused before any drawing starts: each <use> draws what it names again, and nested ones multiply (ten levels of
// ten would be ten billion draws). SVG_MAX_USES caps the <use> elements in all; SVG_MAX_ELEMENTS caps the opening
// tags, the root included. These caps refuse the known bombs early; the child process below is the bound that holds
// for every other way to make librsvg draw without end (nested masks, filters, dashes).
const SVG_MAX_USES = 10;
const SVG_MAX_ELEMENTS = 4_000;
const DECODE_TIMEOUT_SECONDS = 10;

// An SVG is drawn in a child process: sharp's timeout does not stop librsvg once it draws, and a chain of nested
// masks a few KB long draws for minutes and holds a surface per level (3 GB for 200 levels). The child is killed
// after DECODE_TIMEOUT_SECONDS, and `ulimit -d` caps its data segment, so a drawing that keeps allocating fails
// instead of taking the server's memory. Its environment is NODE_ENV alone (no secret reaches it), and it finds
// sharp from the server's working directory. Its exit code says why it refused; any other failure is the server's,
// not the file's (SvgRasterizerFailed).
const SVG_CHILD_DATA_KIB = 1_048_576;
// Codes no shell or Node failure uses (a failing `ulimit` exits 1 or 2, Node's own errors 1 to 13).
const SVG_EXIT_TOO_MANY_PIXELS = 40;
const SVG_EXIT_UNREADABLE = 41;
const SVG_CHILD_SOURCE = `"use strict";
const sharp = require("sharp");
const [maxWidth, maxHeight] = JSON.parse(process.argv[1]);
async function render(bytes) {
  const meta = await sharp(bytes, { limitInputPixels: maxWidth * maxHeight, failOn: "error" }).metadata();
  if (meta.format !== "svg" || !meta.width || !meta.height) throw new Error("not an SVG");
  const scale = Math.min(maxWidth / meta.width, maxHeight / meta.height);
  const density = Math.min(Math.max(72 * scale, 1), 100000);
  return sharp(bytes, { density, limitInputPixels: false, failOn: "error" })
    .resize(maxWidth, maxHeight, { fit: "inside" })
    .png({ compressionLevel: 9 })
    .toBuffer();
}
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  render(Buffer.concat(chunks)).then(
    (png) => process.stdout.write(png, (error) => process.exit(error ? 1 : 0)),
    (error) => process.exit(/pixel limit/i.test(String(error && error.message)) ? ${SVG_EXIT_TOO_MANY_PIXELS} : ${SVG_EXIT_UNREADABLE}),
  );
});`;

/** The child process could not draw for a reason that is not the file's (it did not start, or sharp is missing). */
export class SvgRasterizerFailed extends Error {
  constructor(message: string) {
    super(`svg rasterizer: ${message}`);
    this.name = "SvgRasterizerFailed";
  }
}

interface Raster {
  data: Buffer;
  width: number;
  height: number;
}

// sharp (libvips) loads on the first upload, not when a route that only reads files starts.
// PR 7e-1 (the user's answer 9): its cache is off. Every upload is a new file, so nothing it keeps is read again,
// and a background's decoded pixels would stay in the process's memory after the upload ended.
type Sharp = typeof import("sharp").default;
let sharpModule: Sharp | null = null;
async function loadSharp(): Promise<Sharp> {
  if (sharpModule === null) {
    const loaded = (await import("sharp")).default;
    loaded.cache(false);
    sharpModule = loaded;
  }
  return sharpModule;
}

function startsWith(bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  return prefix.every((value, index) => bytes[offset + index] === value);
}

function ascii(text: string): number[] {
  return [...text].map((char) => char.charCodeAt(0));
}

function svgText(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    return SVG_ROOT.test(text) ? text : null;
  } catch {
    return null;
  }
}

export function sniffImageType(bytes: Uint8Array): SniffedType | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return "png";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "webp";
  return svgText(bytes) ? "svg" : null;
}

// The XML parser resolves character references before CSS reads a style, and CSS resolves its own escapes:
// u&#114;l( and u\72l( both reach the renderer as url(. So the patterns also run on the text with both resolved.
function resolveXmlReferences(text: string): string {
  return text.replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (whole, hex: string | undefined, dec: string | undefined) => {
    const code = hex === undefined ? Number(dec) : Number.parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function resolveCssEscapes(text: string): string {
  return text
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (whole, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\\([^\n0-9a-f])/gi, "$1");
}

// The parser joins the text around a comment, a CDATA section or a processing instruction: @imp<!---->ort and
// u<![CDATA[r]]>l( reach CSS as @import and url(. So the patterns also run on the text without them.
function withoutMarkup(text: string): string {
  // An unclosed one runs to the end of the text, so a run of them is read once (linear), not once per opening.
  return text.replace(/<!--[\s\S]*?(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<!\[CDATA\[|\]\]>/g, "");
}

// librsvg reads a <style> as the text around any element inside it and drops the element's own text, so
// u<x>zz</x>rl( reaches CSS as url(: a <style> may hold text only. Comments, processing instructions and whole CDATA
// sections are removed first (what they hold is not an element). The opening tag is read with its quoted values, so
// title="/>" does not pass for a self-closing <style/>. Each part of the text is read once: every alternative starts
// with a different character, and an unclosed value or tag runs to the end of the text.
function styleHoldsElement(text: string): boolean {
  const content = text.replace(/<!--[\s\S]*?(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, "");
  const open = new RegExp(`<${PREFIX}style\\b(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^>"'])*(?:>|$)`, "gi");
  const close = new RegExp(`</${PREFIX}style\\s*>`, "gi");
  for (let start = open.exec(content); start !== null; start = open.exec(content)) {
    if (start[0].endsWith("/>")) continue;
    close.lastIndex = open.lastIndex;
    const end = close.exec(content);
    if (/<[A-Za-z_]/.test(content.slice(open.lastIndex, end === null ? content.length : end.index))) return true;
    if (end === null) return false;
    open.lastIndex = close.lastIndex;
  }
  return false;
}

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

function safeSvg(text: string): boolean {
  if (count(text, new RegExp(`<${PREFIX}use\\b`, "gi")) > SVG_MAX_USES) return false;
  if (count(text, /<[A-Za-z_]/g) > SVG_MAX_ELEMENTS) return false;
  if (styleHoldsElement(text)) return false;
  const texts = [text, resolveCssEscapes(resolveXmlReferences(text)), resolveCssEscapes(resolveXmlReferences(withoutMarkup(text)))];
  return !SVG_UNSAFE.some((pattern) => texts.some((candidate) => pattern.test(candidate)));
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// A whole PNG: the signature, IHDR first and IEND last (the output did not break off).
function pngSize(png: Buffer): { width: number; height: number } {
  if (
    png.byteLength < 45 ||
    !startsWith(png, PNG_SIGNATURE) ||
    png.toString("latin1", 12, 16) !== "IHDR" ||
    png.toString("latin1", png.byteLength - 8, png.byteLength - 4) !== "IEND"
  ) {
    throw new SvgRasterizerFailed("its output is not a PNG");
  }
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

// The child checks that libvips reads the bytes as an SVG (never another decoder), renders at the density that makes
// the drawing as large as the purpose's box allows (clamped to 1..100,000 dpi), then fits it inside that box. Output
// past the purpose's byte limit is refused as soon as it arrives (too_large). The promise settles only on "close",
// once the child has exited.
function rasterizeSvg(bytes: Uint8Array, maxWidth: number, maxHeight: number, maxBytes: number): Promise<Raster> {
  return new Promise<Raster>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(
        "/bin/sh",
        ["-c", `ulimit -d ${SVG_CHILD_DATA_KIB} && exec "$0" -e "$1" "$2"`, process.execPath, SVG_CHILD_SOURCE, JSON.stringify([maxWidth, maxHeight])],
        { cwd: process.cwd(), env: { NODE_ENV: process.env.NODE_ENV }, stdio: ["pipe", "pipe", "pipe"] },
      );
    } catch (error) {
      // A working directory that is gone, or arguments spawn refuses: the server's failure.
      return reject(new SvgRasterizerFailed(`it did not start (${error instanceof Error ? error.name : "unknown"})`));
    }
    const output: Buffer[] = [];
    let outputBytes = 0;
    let stderr = "";
    let refused: ImageRejection | null = null;
    const refuse = (reason: ImageRejection) => {
      refused ??= reason;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => refuse("unreadable"), DECODE_TIMEOUT_SECONDS * 1000);
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > maxBytes) refuse("too_large");
      else output.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString("utf8");
    });
    // The child may exit before it reads every byte (a refusal); its exit code says why, not the broken pipe.
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new SvgRasterizerFailed(`it did not start (${error.name})`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (refused !== null) return reject(new ImageRejected(refused));
      // Killed by the drawing itself (a crash in librsvg, or memory past the data limit): the file's fault.
      if (signal !== null || code === SVG_EXIT_UNREADABLE) return reject(new ImageRejected("unreadable"));
      if (code === SVG_EXIT_TOO_MANY_PIXELS) return reject(new ImageRejected("too_many_pixels"));
      if (code !== 0) return reject(new SvgRasterizerFailed(`exit code ${code}: ${stderr.slice(0, 512)}`));
      try {
        const data = Buffer.concat(output);
        resolve({ data, ...pngSize(data) });
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(bytes);
  });
}

/** `out` is the stored type: the input's own, or PNG for a purpose that stores only PNG (PR 7e-2a, the favicon). */
async function reencodeRaster(
  sharp: Sharp,
  bytes: Uint8Array,
  type: "png" | "webp",
  out: "png" | "webp",
  maxWidth: number,
  maxHeight: number,
): Promise<Raster> {
  const options = { limitInputPixels: maxWidth * maxHeight, failOn: "error" as const, animated: true };
  const meta = await sharp(bytes, options).metadata();
  if (meta.format !== type) throw new ImageRejected("unreadable");
  if ((meta.pages ?? 1) > 1) throw new ImageRejected("animated");
  if (!meta.width || !meta.height) throw new ImageRejected("unreadable");
  const image = sharp(bytes, { ...options, animated: false })
    .timeout({ seconds: DECODE_TIMEOUT_SECONDS })
    .rotate();
  const { data, info } = await (out === "png" ? image.png({ compressionLevel: 9 }) : image.webp({ quality: 90 })).toBuffer({
    resolveWithObject: true,
  });
  return { data, width: info.width, height: info.height };
}

/**
 * The email copy of a stored logo (its PNG or WebP, already re-encoded): inside 480 x 80 px without enlarging it,
 * with an alpha channel, as a PNG; a palette PNG when the full one is over the limit.
 */
async function emailCopyOf(sharp: Sharp, stored: Buffer): Promise<Raster> {
  const copy = PURPOSE_LIMITS.email_logo;
  const source = PURPOSE_LIMITS.logo;
  const image = sharp(stored, { limitInputPixels: source.maxWidth * source.maxHeight, failOn: "error" })
    .timeout({ seconds: DECODE_TIMEOUT_SECONDS })
    .resize(copy.maxWidth, copy.maxHeight, { fit: "inside", withoutEnlargement: true })
    .ensureAlpha();
  for (const options of [{ compressionLevel: 9 }, { compressionLevel: 9, palette: true }] as const) {
    const { data, info } = await image.clone().png(options).toBuffer({ resolveWithObject: true });
    if (data.byteLength <= copy.maxBytes) return { data, width: info.width, height: info.height };
  }
  throw new EmailLogoTooComplex();
}

function decodeFailure(error: unknown): never {
  if (error instanceof ImageRejected || error instanceof SvgRasterizerFailed) throw error;
  if (error instanceof Error && /pixel limit/i.test(error.message)) throw new ImageRejected("too_many_pixels");
  throw new ImageRejected("unreadable");
}

/** The stored image or its email copy, as the caller gets it. */
function processed(raster: Raster, extension: FileExtension): ProcessedImage {
  return {
    bytes: new Uint8Array(raster.data.buffer, raster.data.byteOffset, raster.data.byteLength),
    contentType: FILE_TYPES[extension],
    extension,
    width: raster.width,
    height: raster.height,
    sha256: sha256(raster.data),
  };
}

/**
 * Checks and re-encodes an upload for a purpose; throws ImageRejected with the reason. PR 7e-2b: with `emailCopy`
 * (a logo for light backgrounds), also its email copy, or EmailLogoTooComplex.
 */
export async function processImage(bytes: Uint8Array, purpose: FilePurpose, options: { emailCopy?: boolean } = {}): Promise<ProcessedUpload> {
  const limits = PURPOSE_LIMITS[purpose];
  if (bytes.byteLength === 0) throw new ImageRejected("empty");
  if (bytes.byteLength > limits.maxBytes) throw new ImageRejected("too_large");

  const type = sniffImageType(bytes);
  if (!type) throw new ImageRejected("unsupported_type");
  if (type === "svg") {
    const text = svgText(bytes);
    if (text === null || !safeSvg(text)) throw new ImageRejected("unsafe_svg");
  }

  // sharp loads outside the try: a server that cannot load it fails as the server's error, not as the file's.
  // PR 7e-2b: an SVG that needs its email copy loads it too, to make the copy from the drawn PNG.
  const emailCopy = options.emailCopy === true;
  const sharp = type === "svg" && !emailCopy ? null : await loadSharp();
  const stored: "png" | "webp" = type === "webp" && limits.pngOnly !== true ? "webp" : "png";
  // PR 7e-1 (the user's answer 9): the drawing and the re-encoding wait for a slot of the process (image-gate.ts),
  // only once the cheap checks above passed. A full line is ImageGateBusy, never the file's refusal.
  const { output, copy } = await withImageSlot(type === "svg" ? "svg" : "raster", async () => {
    let output: Raster;
    try {
      output =
        sharp === null || type === "svg"
          ? await rasterizeSvg(bytes, limits.maxWidth, limits.maxHeight, limits.maxBytes)
          : await reencodeRaster(sharp, bytes, type, stored, limits.maxWidth, limits.maxHeight);
    } catch (error) {
      decodeFailure(error);
    }
    const { width, height } = output;
    if (width > limits.maxWidth || height > limits.maxHeight) throw new ImageRejected("too_many_pixels");
    if (limits.square && width !== height) throw new ImageRejected("not_square");
    if (limits.minSide !== undefined && Math.min(width, height) < limits.minSide) throw new ImageRejected("too_small");
    if (output.data.byteLength > limits.maxBytes) throw new ImageRejected("too_large");
    // PR 7e-2b: the copy comes from the image as stored, in the same slot (no second wait after the checks). Its
    // failures are the server's, or EmailLogoTooComplex, never one of the file's refusals.
    return { output, copy: emailCopy && sharp !== null ? await emailCopyOf(sharp, output.data) : null };
  });

  return { ...processed(output, stored), emailCopy: copy && processed(copy, "png") };
}
