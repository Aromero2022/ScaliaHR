import "server-only";
import { createHash } from "node:crypto";
import type { OutputInfo } from "sharp";
import { FILE_TYPES, type FileContentType, type FileExtension, type FilePurpose } from "@scaliahr/storage";
import { PURPOSE_LIMITS } from "./purposes";

/**
 * D75 (Phase 11, PR 7a): every image is checked and re-encoded on the server
 * before it is stored, whatever the browser did first.
 *
 * 1. The type comes from the bytes (magic bytes), never from a name or a header:
 *    PNG, WebP, or an SVG document. Anything else is refused.
 * 2. An SVG is refused if it could reach outside itself or run anything (DOCTYPE
 *    or entities, scripts, event attributes, foreignObject, XInclude, animation,
 *    a link or url() that is not a #fragment, @import), then rasterized to PNG:
 *    no SVG is ever stored.
 * 3. sharp decodes with a pixel limit and fails on any decoding error; an image
 *    with more than one frame (animated WebP) is refused.
 * 4. Re-encoding drops EXIF, ICC and text chunks, and anything appended to the
 *    file (a polyglot keeps only its image).
 * 5. The result must fit the purpose's size and dimensions; its SHA-256 names
 *    its content.
 */

export type ImageRejection =
  | "empty"
  | "too_large"
  | "unsupported_type"
  | "unsafe_svg"
  | "unreadable"
  | "animated"
  | "too_many_pixels"
  | "not_square";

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

type SniffedType = "png" | "webp" | "svg";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SVG_ROOT = /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/;
const SVG_UNSAFE: readonly RegExp[] = [
  /<!DOCTYPE|<!ENTITY/i,
  /<script/i,
  /<foreignObject/i,
  /<(?:\w+:)?include\b/i,
  /<(?:set|animate\w*)\b/i,
  /\son\w+\s*=/i,
  /\bhref\s*=\s*(?!["']#)/i,
  /url\(\s*(?!["']?#)/i,
  /@import/i,
];
const DECODE_TIMEOUT_SECONDS = 10;

// sharp (libvips) loads on the first upload, not when a route that only reads files starts.
async function loadSharp() {
  return (await import("sharp")).default;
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

function safeSvg(text: string): boolean {
  return !SVG_UNSAFE.some((pattern) => pattern.test(text));
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function rasterizeSvg(bytes: Uint8Array, maxWidth: number, maxHeight: number) {
  const sharp = await loadSharp();
  const pixels = maxWidth * maxHeight;
  const meta = await sharp(bytes, { limitInputPixels: pixels, failOn: "error" }).metadata();
  if (!meta.width || !meta.height) throw new ImageRejected("unreadable");
  // Render at the density that makes the drawing fill the purpose's box, then fit it exactly.
  const scale = Math.min(maxWidth / meta.width, maxHeight / meta.height);
  const density = Math.min(Math.max(72 * scale, 1), 100_000);
  return sharp(bytes, { density, limitInputPixels: false, failOn: "error" })
    .timeout({ seconds: DECODE_TIMEOUT_SECONDS })
    .resize(maxWidth, maxHeight, { fit: "inside" })
    .png({ compressionLevel: 9 })
    .toBuffer({ resolveWithObject: true });
}

async function reencodeRaster(bytes: Uint8Array, type: "png" | "webp", maxWidth: number, maxHeight: number) {
  const sharp = await loadSharp();
  const options = { limitInputPixels: maxWidth * maxHeight, failOn: "error" as const, animated: true };
  const meta = await sharp(bytes, options).metadata();
  if ((meta.pages ?? 1) > 1) throw new ImageRejected("animated");
  if (!meta.width || !meta.height) throw new ImageRejected("unreadable");
  const image = sharp(bytes, { ...options, animated: false })
    .timeout({ seconds: DECODE_TIMEOUT_SECONDS })
    .rotate();
  return (type === "png" ? image.png({ compressionLevel: 9 }) : image.webp({ quality: 90 })).toBuffer({
    resolveWithObject: true,
  });
}

function decodeFailure(error: unknown): never {
  if (error instanceof ImageRejected) throw error;
  if (error instanceof Error && /pixel limit/i.test(error.message)) throw new ImageRejected("too_many_pixels");
  throw new ImageRejected("unreadable");
}

/** Checks and re-encodes an upload for a purpose; throws ImageRejected with the reason. */
export async function processImage(bytes: Uint8Array, purpose: FilePurpose): Promise<ProcessedImage> {
  const limits = PURPOSE_LIMITS[purpose];
  if (bytes.byteLength === 0) throw new ImageRejected("empty");
  if (bytes.byteLength > limits.maxBytes) throw new ImageRejected("too_large");

  const type = sniffImageType(bytes);
  if (!type) throw new ImageRejected("unsupported_type");
  if (type === "svg" && !safeSvg(svgText(bytes)!)) throw new ImageRejected("unsafe_svg");

  let output: { data: Buffer; info: OutputInfo };
  try {
    output =
      type === "svg"
        ? await rasterizeSvg(bytes, limits.maxWidth, limits.maxHeight)
        : await reencodeRaster(bytes, type, limits.maxWidth, limits.maxHeight);
  } catch (error) {
    decodeFailure(error);
  }

  const { width, height } = output.info;
  if (width > limits.maxWidth || height > limits.maxHeight) throw new ImageRejected("too_many_pixels");
  if (limits.square && width !== height) throw new ImageRejected("not_square");
  if (output.data.byteLength > limits.maxBytes) throw new ImageRejected("too_large");

  const extension: FileExtension = type === "webp" ? "webp" : "png";
  return {
    bytes: new Uint8Array(output.data.buffer, output.data.byteOffset, output.data.byteLength),
    contentType: FILE_TYPES[extension],
    extension,
    width,
    height,
    sha256: sha256(output.data),
  };
}
