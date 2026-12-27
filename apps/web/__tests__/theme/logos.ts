import sharp from "sharp";

/**
 * D18 (Phase 11, PR 7g-4): the 17 made-up logos of the palettes' prototype (2026-12-26), for logo-palettes.test.ts and,
 * in Chromium, theme-wizard.spec.ts. Their letters are strokes, not text: a font would change them from one machine to
 * another.
 */
const GLYPHS: Readonly<Record<string, string>> = {
  A: "M5 100L30 0L55 100M14 65H46",
  C: "M55 15Q45 0 30 0Q5 0 5 50Q5 100 30 100Q45 100 55 85",
  E: "M52 0H5V100H52M5 50H45",
  I: "M30 0V100",
  M: "M5 100V0L30 60L55 0V100",
  N: "M5 100V0L55 100V0",
  O: "M30 0Q5 0 5 50Q5 100 30 100Q55 100 55 50Q55 0 30 0",
  P: "M5 100V0H30Q55 0 55 27Q55 52 30 52H5",
  R: "M5 100V0H30Q55 0 55 27Q55 52 30 52H5M30 52L55 100",
  T: "M0 0H60M30 0V100",
};

/** `text` from `x` on, `size` px high, as strokes of `weight` hundredths of its size. */
const word = (x: number, fill: string, text = "ACME CORP", size = 70, weight = 18) =>
  `<g transform="translate(${x} ${100 - size / 2}) scale(${size / 100})" fill="none" stroke="${fill}" stroke-width="${weight}">${[...text]
    .map((letter, i) => (letter === " " ? "" : `<path transform="translate(${i * 78} 0)" d="${GLYPHS[letter]!}"/>`))
    .join("")}</g>`;
const icon = (fill: string, x = 100, r = 80) => `<circle cx="${x}" cy="100" r="${r}" fill="${fill}"/>`;
const svg = (width: number, height: number, body: string, ground = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${ground ? `<rect width="100%" height="100%" fill="${ground}"/>` : ""}${body}</svg>`;

const FADE = '<defs><linearGradient id="g"><stop offset="0" stop-color="#2563eb"/><stop offset="1" stop-color="#9333ea"/></linearGradient></defs>';
const SMALL_ICON = icon("#f97316", 60, 35) + word(120, "#111111", "ACME CORPORATION", 60);
const THIN = word(20, "#0b1f4b", "ACME CORPORATION", 40, 10);

export const LOGOS = {
  "an orange symbol with black letters": svg(800, 200, icon("#f97316") + word(210, "#111111")),
  "a small orange symbol with black letters": svg(900, 200, SMALL_ICON),
  "the same on a white ground": svg(900, 200, SMALL_ICON, "#ffffff"),
  "navy alone": svg(800, 200, icon("#0b1f4b") + word(210, "#0b1f4b")),
  "navy, thin letters only": svg(900, 200, THIN),
  "navy, thin letters on a white ground": svg(900, 200, THIN, "#ffffff"),
  "sky and blue": svg(800, 200, icon("#38bdf8") + word(210, "#1d4ed8")),
  "yellow and red": svg(800, 200, icon("#facc15") + word(210, "#dc2626")),
  "a fade from blue to purple": svg(800, 200, `${FADE}<rect x="20" y="20" width="760" height="160" fill="url(#g)"/>`),
  "black": svg(800, 200, icon("#111111") + word(210, "#111111")),
  "gray": svg(800, 200, icon("#6b7280") + word(210, "#6b7280")),
  "black on a white ground": svg(800, 200, icon("#111111") + word(210, "#111111"), "#ffffff"),
  "white": svg(800, 200, icon("#ffffff") + word(210, "#ffffff")),
  "white on a full blue ground": svg(800, 200, icon("#ffffff") + word(210, "#ffffff"), "#1d4ed8"),
  "a blue of 16 × 4 px": svg(16, 4, '<rect x="1" y="1" width="14" height="2" fill="#1d4ed8"/>'),
  "a blue that is nearly black": svg(800, 200, icon("#0b1020") + word(210, "#0b1020")),
  "green with gray letters": svg(800, 200, icon("#15803d") + word(210, "#6b7280")),
} as const;
export type LogoName = keyof typeof LOGOS;

/** Letters beside a larger symbol, on a clear ground: white ones are lost on a light bar (the user's answer of 2026-12-27). */
export const withLetters = (symbol: string, letters = "#ffffff") => svg(800, 200, icon(symbol) + word(210, letters));

/** The logo as a file: with a clear ground as PNG, on white as JPEG. */
export const logoFile = (source: string, kind: "png" | "jpeg" = "png"): Promise<Buffer> =>
  kind === "png" ? sharp(Buffer.from(source)).png().toBuffer() : sharp(Buffer.from(source)).flatten({ background: "#ffffff" }).jpeg({ quality: 80 }).toBuffer();

/** One shape of each color, side by side and of the same size, on a clear ground or on `ground`. */
export const shapes = (colors: readonly string[], ground = "") =>
  svg(400, 100, colors.map((fill, i) => `<rect x="${20 + i * (360 / colors.length)}" y="20" width="${360 / colors.length}" height="60" fill="${fill}"/>`).join(""), ground);
