import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";

/**
 * D18 (Phase 11, PR 7e-2b): the copy's limit of 100 KiB, its palette fallback and EmailLogoTooComplex. A palette PNG
 * of 480 × 80 px is at most about 40 KB, so no real logo reaches the refusal: this file lowers the limit instead.
 */
const limit = vi.hoisted(() => ({ maxBytes: 102_400 }));
vi.mock("@/lib/storage/purposes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage/purposes")>();
  return {
    ...actual,
    PURPOSE_LIMITS: {
      ...actual.PURPOSE_LIMITS,
      email_logo: {
        ...actual.PURPOSE_LIMITS.email_logo,
        get maxBytes() {
          return limit.maxBytes;
        },
      },
    },
  };
});

const { EmailLogoTooComplex, processImage } = await import("@/lib/storage/image");

/** A logo of random pixels (no PNG compresses it), 400 × 80. */
const noise = () => sharp(randomBytes(400 * 80 * 4), { raw: { width: 400, height: 80, channels: 4 } }).png().toBuffer();

describe("the email copy's limit (PR 7e-2b, the user's precision 3 of 2026-12-22)", () => {
  it("over the limit as a full PNG, it is made again as a palette PNG that fits", async () => {
    limit.maxBytes = 102_400;
    const source = await noise();
    // The full PNG of these 400 × 80 random pixels is over 100 KiB: what fits is the palette one.
    expect((await sharp(source).ensureAlpha().png({ compressionLevel: 9 }).toBuffer()).byteLength).toBeGreaterThan(102_400);
    const image = await processImage(source, "logo", { emailCopy: true });
    const copy = image.emailCopy!;
    expect(copy.bytes.byteLength).toBeLessThanOrEqual(102_400);
    expect(await sharp(copy.bytes).metadata()).toMatchObject({ format: "png", width: 400, height: 80, isPalette: true });
  });

  it("still over the limit as a palette PNG: EmailLogoTooComplex, and no copy", async () => {
    limit.maxBytes = 4_096;
    try {
      await expect(processImage(await noise(), "logo", { emailCopy: true })).rejects.toBeInstanceOf(EmailLogoTooComplex);
      // The same logo without its copy (a logo for dark backgrounds) is not refused.
      await expect(processImage(await noise(), "logo")).resolves.toMatchObject({ emailCopy: null });
    } finally {
      limit.maxBytes = 102_400;
    }
  });
});
