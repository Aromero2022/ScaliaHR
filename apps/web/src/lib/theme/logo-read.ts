// D18 (Phase 11, PR 7e-1; its own module since PR 7g-2): the browser's half of logo-colors.ts, which is only arithmetic,
// for «Tema». The assistant reads the logo its own way (logo-pixels.ts, PR 7g-4). No image leaves the browser.
import { paletteOf } from "./logo-colors";

/** The logo's colors, read from its pixels (logo-colors.ts); none when the image cannot be read. */
export async function logoPaletteOf(url: string): Promise<string[]> {
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const side = 64;
    const canvas = document.createElement("canvas");
    canvas.width = side;
    canvas.height = side;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return [];
    context.drawImage(img, 0, 0, side, side);
    return paletteOf(context.getImageData(0, 0, side, side).data);
  } catch {
    // Only suggestions: without them the editor offers its own.
    return [];
  }
}
