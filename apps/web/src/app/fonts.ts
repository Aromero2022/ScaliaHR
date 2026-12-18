import localFont from "next/font/local";
import type { FontId } from "@/lib/theme/tokens";

// D18, D40: the closed list of fonts a preset may use (FONT_STACKS in
// lib/theme/tokens.ts). All are SIL OFL 1.1, with the license next to the
// files under src/fonts, and served from the app's own origin: the CSP allows
// fonts from 'self' only. Only Inter, the default preset's font, is preloaded;
// a browser downloads the others only when a preset uses them.
export const inter = localFont({
  src: "../fonts/inter/InterVariable-latin.woff2",
  variable: "--font-inter",
  weight: "100 900",
  display: "swap",
});

const sourceSans3 = localFont({
  src: "../fonts/source-sans-3/SourceSans3VF-Upright.ttf.woff2",
  variable: "--font-source-sans-3",
  weight: "200 900",
  display: "swap",
  preload: false,
});

const atkinsonHyperlegible = localFont({
  src: [
    { path: "../fonts/atkinson-hyperlegible/AtkinsonHyperlegible-Regular-latin.woff2", weight: "400", style: "normal" },
    { path: "../fonts/atkinson-hyperlegible/AtkinsonHyperlegible-Bold-latin.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-atkinson-hyperlegible",
  display: "swap",
  preload: false,
});

// Headings only: semibold and bold, the weights of nearly all of them; a
// font-medium heading gets semibold, the nearest weight (CSS font matching).
const sourceSerif4 = localFont({
  src: [
    { path: "../fonts/source-serif-4/SourceSerif4-Semibold.ttf.woff2", weight: "600", style: "normal" },
    { path: "../fonts/source-serif-4/SourceSerif4-Bold.ttf.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-source-serif-4",
  display: "swap",
  preload: false,
  adjustFontFallback: "Times New Roman",
});

/** The loaded font of each id of FONT_STACKS: the compiler rejects a missing or an extra one. */
export const FONTS = {
  inter,
  "source-sans-3": sourceSans3,
  "atkinson-hyperlegible": atkinsonHyperlegible,
  "source-serif-4": sourceSerif4,
} satisfies Record<FontId, { variable: string }>;

/** Classes for <html> that define every --font-<id> variable of FONT_STACKS. */
export const FONT_VARIABLES = Object.values(FONTS)
  .map((font) => font.variable)
  .join(" ");
