// D18 (Phase 11, PR 7g-4): the browser's half of logo-palettes.ts, which is only arithmetic. The assistant alone loads
// it (theme-style.test.ts), and no image leaves the browser. «Tema» reads its logo with logo-read.ts, as before.
import { type LogoColors, readLogo, UNREAD } from "./logo-palettes";

/** Enough for thin letters to keep their color, and few enough to count at once. */
const MOST = 512;

/** The colors of the logo at `src`, read with its own shape and without smoothing, which would mix them; UNREAD if it cannot be read. */
export async function logoColorsOf(src: string): Promise<LogoColors> {
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const scale = Math.min(1, MOST / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return UNREAD;
    context.imageSmoothingEnabled = false;
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    return readLogo(context.getImageData(0, 0, canvas.width, canvas.height));
  } catch {
    // No color comes from it: with no other logo, the screen offers the fixed palettes and says that they are not the logo's.
    return UNREAD;
  }
}
