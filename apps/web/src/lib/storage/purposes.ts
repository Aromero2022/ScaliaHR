import type { FilePurpose } from "@scaliahr/storage";

/**
 * D75 (Phase 11, PR 7a): what each purpose accepts, as the user decided on
 * 2026-12-17. `maxBytes` bounds both the upload and the re-encoded file; the
 * dimensions bound the stored image (an SVG is rasterized to fit inside them).
 * stored_files_limits_check repeats these numbers in the database.
 */
export interface PurposeLimits {
  maxBytes: number;
  maxWidth: number;
  maxHeight: number;
  square: boolean;
  /** PR 7e-2a: the smallest side the stored image may have (the favicon: 32 px). */
  minSide?: number;
  /** PR 7e-2a: stored as PNG whatever came in (the favicon: Safari shows neither SVG nor every WebP as a tab icon). */
  pngOnly?: true;
}

export const PURPOSE_LIMITS: Readonly<Record<FilePurpose, PurposeLimits>> = {
  logo: { maxBytes: 1_048_576, maxWidth: 2000, maxHeight: 2000, square: false },
  favicon: { maxBytes: 262_144, maxWidth: 512, maxHeight: 512, square: true, minSide: 32, pngOnly: true },
  login_background: { maxBytes: 4_194_304, maxWidth: 3840, maxHeight: 2160, square: false },
  glass_background: { maxBytes: 4_194_304, maxWidth: 3840, maxHeight: 2160, square: false },
  banner: { maxBytes: 2_097_152, maxWidth: 3000, maxHeight: 1000, square: false },
  // PR 7e-2b (D18): the copy of a logo for light backgrounds that the emails attach inline, made by the server from
  // the stored logo (never uploaded): at most 80 px high (shown at 40), 480 px wide and 102,400 bytes (100 KiB), the
  // user's precisions of 2026-12-22.
  email_logo: { maxBytes: 102_400, maxWidth: 480, maxHeight: 80, square: false, pngOnly: true },
};

/**
 * PR 7e-1: the browser refuses a file past this before it opens it: no logo or background needs more to start from
 * (image-prepare.ts). Here since PR 7g-1, so its error can say it without loading that module.
 */
export const MAX_PICKED_BYTES = 25 * 1024 * 1024;
