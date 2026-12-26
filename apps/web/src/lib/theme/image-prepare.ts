// D18 (Phase 11, PR 7e-1): what the browser does with a file before the
// upload (the user's answer 7). A JPEG is drawn and sent as WebP, or as PNG
// when the browser cannot write WebP (it answers another type: Safari); a PNG
// or WebP larger than the purpose's box is made smaller in its own type (or
// PNG); an SVG goes as it is. The orientation the photo carries is applied
// (imageOrientation "from-image"). The server still accepts only PNG, WebP and
// SVG and checks everything again (image.ts): this only spares a refusal.
// PR 7e-2a: for the favicon (square, from 32 px, PNG only) a raster smaller than
// 32 px is refused here, as is a part that is not square (the crop of PR 7g-1
// never keeps one), and any raster is sent as PNG; an SVG still goes as it is
// (the server draws it to a square PNG).
// PR 7g-1: inspectImage() opens the file before the crop, and prepareImage()
// cuts the part kept (image-crop.ts) and encodes it once, so nothing is
// compressed twice. An animated WebP is refused before it is drawn: drawing one
// larger than the box sent its first frame as a still picture, without a word.
// PR 7g-2: so is an animated PNG or SVG, with the server's own rule
// (animated-image.ts). A PNG may say it after its first 64 KB, so it is read by
// parts, from chunk to chunk; an SVG is read whole, once it is within its limit.
// Loaded with import() when a file is picked, on the main thread (the CSP has
// no worker-src). No zod and no preset: pure checks and the canvas.
import { isAnimatedPng, isAnimatedSvg } from "@/lib/storage/animated-image";
import { MAX_PICKED_BYTES, type PurposeLimits } from "@/lib/storage/purposes";
import { isWhole, type CropArea, type ImageSize } from "./image-crop";

export type PickedKind = "png" | "webp" | "jpeg" | "svg";
export type PrepareError = "unsupported_type" | "too_heavy" | "too_large" | "unreadable" | "animated" | "not_square" | "too_small";

/** The type the first bytes name (the same signatures as the server's), or null. */
export function sniffKind(head: Uint8Array): PickedKind | null {
  const at = (offset: number, bytes: number[]) => bytes.every((b, i) => head[offset + i] === b);
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return "webp";
  if (at(0, [0xff, 0xd8, 0xff])) return "jpeg";
  const text = new TextDecoder("utf-8", { fatal: false }).decode(head).replace(/^\uFEFF/, "").trimStart();
  return text.startsWith("<") && /<svg[\s>]/i.test(text) ? "svg" : null;
}

/** Whether a WebP says it is animated: the flag of its extended header (VP8X), in its first bytes. */
export function isAnimatedWebp(head: Uint8Array): boolean {
  return [0x56, 0x50, 0x38, 0x58].every((b, i) => head[12 + i] === b) && ((head[20] ?? 0) & 0x02) !== 0;
}

/** The size that fits inside the box, never larger than the image. */
export function fitInside(width: number, height: number, maxWidth: number, maxHeight: number): { width: number; height: number } {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * What a raster is sent as: a JPEG as WebP; a PNG or WebP keeps its type; PNG whenever WebP cannot be written, and
 * always for a purpose that stores only PNG (the favicon).
 */
export function outputType(kind: Exclude<PickedKind, "svg">, canWriteWebp: boolean, pngOnly = false): "image/webp" | "image/png" {
  if (kind === "png" || pngOnly) return "image/png";
  return canWriteWebp ? "image/webp" : "image/png";
}

function encode(canvas: HTMLCanvasElement, type: string): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, 0.92));
}

/** How much of a file is read to name its type: a drawing program may write a long note before the SVG's root. */
const HEAD_BYTES = 64 * 1024;

const bytesOf = async (file: Blob, from: number, to: number) => new Uint8Array(await file.slice(from, to).arrayBuffer());

/** The file's type, or why it is refused before it is decoded. */
async function readKind(file: Blob, limits: PurposeLimits): Promise<{ kind: PickedKind } | { error: PrepareError }> {
  if (file.size === 0) return { error: "unreadable" };
  if (file.size > MAX_PICKED_BYTES) return { error: "too_heavy" };
  const head = await bytesOf(file, 0, HEAD_BYTES);
  const kind = sniffKind(head);
  if (kind === null) return { error: "unsupported_type" };
  // An SVG is sent as it is, so its limit is the file's own.
  if (kind === "svg" && file.size > limits.maxBytes) return { error: "too_large" };
  const animated =
    (kind === "webp" && isAnimatedWebp(head)) ||
    (kind === "png" && (await isAnimatedPng(file.size, (from, to) => bytesOf(file, from, to)))) ||
    (kind === "svg" && isAnimatedSvg(await file.text()));
  return animated ? { error: "animated" } : { kind };
}

/** The picture as it is seen, its orientation applied, or null when it cannot be decoded. */
async function decode(file: Blob): Promise<ImageBitmap | null> {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return null;
  }
}

const tooSmall = (size: ImageSize, limits: PurposeLimits) => limits.minSide !== undefined && Math.min(size.width, size.height) < limits.minSide;

/**
 * What the person picked: an SVG, sent as it is, or a picture and its size, to be cropped; or why it cannot be used.
 * The picture carries the type its bytes name, not the one its file name says: the page shows it from a blob: URL.
 */
export async function inspectImage(file: Blob, limits: PurposeLimits): Promise<{ kind: "svg" } | ({ kind: "raster"; picture: Blob } & ImageSize) | { error: PrepareError }> {
  const read = await readKind(file, limits);
  if ("error" in read) return read;
  if (read.kind === "svg") return { kind: "svg" };
  const bitmap = await decode(file);
  if (bitmap === null) return { error: "unreadable" };
  const { width, height } = bitmap;
  bitmap.close();
  // Then no part of it is large enough either.
  if (tooSmall({ width, height }, limits)) return { error: "too_small" };
  return { kind: "raster", picture: new Blob([file], { type: `image/${read.kind}` }), width, height };
}

/** The file to send for a purpose, whole or only the `area` kept, or why it cannot be. */
export async function prepareImage(file: Blob, limits: PurposeLimits, area: CropArea | null = null): Promise<{ blob: Blob } | { error: PrepareError }> {
  const read = await readKind(file, limits);
  if ("error" in read) return read;
  const { kind } = read;
  if (kind === "svg") return { blob: new Blob([file], { type: "image/svg+xml" }) };
  const bitmap = await decode(file);
  if (bitmap === null) return { error: "unreadable" };
  try {
    const kept = area ?? { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
    if (limits.square && kept.width !== kept.height) return { error: "not_square" };
    if (tooSmall(kept, limits)) return { error: "too_small" };
    const size = fitInside(kept.width, kept.height, limits.maxWidth, limits.maxHeight);
    const untouched = isWhole(kept, bitmap) && size.width === bitmap.width && size.height === bitmap.height;
    const pngOnly = limits.pngOnly === true;
    // A PNG or WebP that already fits goes untouched: drawing it again would only lose detail. A WebP for a purpose
    // that stores only PNG is drawn again as PNG.
    if (kind !== "jpeg" && untouched && file.size <= limits.maxBytes && (kind === "png" || !pngOnly)) {
      return { blob: new Blob([file], { type: kind === "png" ? "image/png" : "image/webp" }) };
    }
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d");
    if (!context) return { error: "unreadable" };
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, kept.x, kept.y, kept.width, kept.height, 0, 0, size.width, size.height);
    let blob = await encode(canvas, outputType(kind, true, pngOnly));
    // A browser that cannot write WebP answers PNG (or nothing): then PNG it is.
    if (blob === null || (blob.type !== "image/webp" && blob.type !== "image/png")) blob = await encode(canvas, "image/png");
    if (blob === null) return { error: "unreadable" };
    return blob.size > limits.maxBytes ? { error: "too_large" } : { blob };
  } finally {
    bitmap.close();
  }
}
