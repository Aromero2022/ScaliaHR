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
}

export const PURPOSE_LIMITS: Readonly<Record<FilePurpose, PurposeLimits>> = {
  logo: { maxBytes: 1_048_576, maxWidth: 2000, maxHeight: 2000, square: false },
  favicon: { maxBytes: 262_144, maxWidth: 512, maxHeight: 512, square: true },
  login_background: { maxBytes: 4_194_304, maxWidth: 3840, maxHeight: 2160, square: false },
  glass_background: { maxBytes: 4_194_304, maxWidth: 3840, maxHeight: 2160, square: false },
  banner: { maxBytes: 2_097_152, maxWidth: 3000, maxHeight: 1000, square: false },
};
