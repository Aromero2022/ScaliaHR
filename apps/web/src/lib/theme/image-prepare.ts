// D18 (Phase 11, PR 7e-1): what the browser does with a file before the
// upload (the user's answer 7). A JPEG is drawn and sent as WebP, or as PNG
// when the browser cannot write WebP (it answers another type: Safari); a PNG
// or WebP larger than the purpose's box is made smaller in its own type (or
// PNG); an SVG goes as it is. The orientation the photo carries is applied
// (imageOrientation "from-image"). The server still accepts only PNG, WebP and
// SVG and checks everything again (image.ts): this only spares a refusal.
// PR 7e-2a: for the favicon (square, from 32 px, PNG only) a raster that is not
// square or is smaller than 32 px is refused here, and any raster is sent as
// PNG; an SVG still goes as it is (the server draws it to a square PNG).
// Loaded with import() when a file is picked, on the main thread (the CSP has
// no worker-src). No zod and no preset: pure checks and the canvas.
import type { PurposeLimits } from "@/lib/storage/purposes";

export type PickedKind = "png" | "webp" | "jpeg" | "svg";
export type PrepareError = "unsupported_type" | "too_large" | "unreadable" | "not_square" | "too_small";

/** A file past this is refused before it is decoded: no logo or background needs more to start from. */
export const MAX_PICKED_BYTES = 25 * 1024 * 1024;

/** The type the first bytes name (the same signatures as the server's), or null. */
export function sniffKind(head: Uint8Array): PickedKind | null {
  const at = (offset: number, bytes: number[]) => bytes.every((b, i) => head[offset + i] === b);
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return "webp";
  if (at(0, [0xff, 0xd8, 0xff])) return "jpeg";
  const text = new TextDecoder("utf-8", { fatal: false }).decode(head).replace(/^\uFEFF/, "").trimStart();
  return text.startsWith("<") && /<svg[\s>]/i.test(text) ? "svg" : null;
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

/** The file to send for a purpose, or why it cannot be. */
export async function prepareImage(file: Blob, limits: PurposeLimits): Promise<{ blob: Blob } | { error: PrepareError }> {
  if (file.size === 0) return { error: "unreadable" };
  if (file.size > MAX_PICKED_BYTES) return { error: "too_large" };
  const kind = sniffKind(new Uint8Array(await file.slice(0, 512).arrayBuffer()));
  if (kind === null) return { error: "unsupported_type" };
  if (kind === "svg") {
    return file.size > limits.maxBytes ? { error: "too_large" } : { blob: new Blob([file], { type: "image/svg+xml" }) };
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return { error: "unreadable" };
  }
  try {
    if (limits.square && bitmap.width !== bitmap.height) return { error: "not_square" };
    if (limits.minSide !== undefined && Math.min(bitmap.width, bitmap.height) < limits.minSide) return { error: "too_small" };
    const size = fitInside(bitmap.width, bitmap.height, limits.maxWidth, limits.maxHeight);
    const fits = size.width === bitmap.width && size.height === bitmap.height;
    const pngOnly = limits.pngOnly === true;
    // A PNG or WebP that already fits goes untouched: drawing it again would only lose detail. A WebP for a purpose
    // that stores only PNG is drawn again as PNG.
    if (kind !== "jpeg" && fits && file.size <= limits.maxBytes && (kind === "png" || !pngOnly)) {
      return { blob: new Blob([file], { type: kind === "png" ? "image/png" : "image/webp" }) };
    }
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d");
    if (!context) return { error: "unreadable" };
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    let blob = await encode(canvas, outputType(kind, true, pngOnly));
    // A browser that cannot write WebP answers PNG (or nothing): then PNG it is.
    if (blob === null || (blob.type !== "image/webp" && blob.type !== "image/png")) blob = await encode(canvas, "image/png");
    if (blob === null) return { error: "unreadable" };
    return blob.size > limits.maxBytes ? { error: "too_large" } : { blob };
  } finally {
    bitmap.close();
  }
}
