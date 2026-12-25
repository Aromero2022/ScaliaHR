// D18 (Phase 11, PR 7g-1): why an image was refused, in words, with the limit
// of the space it was for and what to do. The same text in the browser, before
// anything is sent, and in the upload route's answer; the limits are
// PURPOSE_LIMITS, never repeated in the messages.
import { messages } from "@/lib/i18n/es-MX";
import type { ImageRejection } from "@/lib/storage/image";
import { MAX_PICKED_BYTES, type PurposeLimits } from "@/lib/storage/purposes";
import type { PrepareError } from "./image-prepare";

const ie = messages.themeManager.imageErrors;

export type ImageProblem = ImageRejection | PrepareError;

/** 262144 is "256 KB" and 4194304 is "4 MB", as the hints say them. */
export function sizeText(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${bytes / (1024 * 1024)} MB` : `${bytes / 1024} KB`;
}

export function imageErrorText(problem: ImageProblem, limits: PurposeLimits): string {
  const box = `${limits.maxWidth} × ${limits.maxHeight} px`;
  switch (problem) {
    case "too_large":
      return ie.too_large(sizeText(limits.maxBytes), limits.pngOnly === true);
    case "too_heavy":
      return ie.too_heavy(sizeText(MAX_PICKED_BYTES), box);
    case "too_many_pixels":
      return ie.too_many_pixels(box);
    case "too_small":
      return ie.too_small(limits.minSide ?? 1);
    default:
      return ie[problem];
  }
}
