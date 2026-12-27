import { describe, expect, it } from "vitest";
import { messages } from "@/lib/i18n/es-MX";
import { PURPOSE_LIMITS } from "@/lib/storage/purposes";
import { imageErrorText, sizeText, type ImageProblem } from "@/lib/theme/image-error-text";
import { SPACE_PURPOSE, THEME_IMAGE_SPACES, type ThemeImageSpace } from "@/lib/theme/image-spaces";

/**
 * D18 (Phase 11, PR 7g-1, accepted on 2026-12-25): every refusal of an image
 * says what to do, and the space's own limit when it is about one. And each
 * choice of «Tema» says where it is seen.
 */

const PROBLEMS = {
  empty: true,
  too_large: true,
  too_heavy: true,
  unsupported_type: true,
  unsafe_svg: true,
  unreadable: true,
  animated: true,
  blank: true,
  too_many_pixels: true,
  not_square: true,
  too_small: true,
} satisfies Record<ImageProblem, true>;

/** What each space accepts, written out: a limit that changes has to change here too. */
const LIMITS: Readonly<Record<ThemeImageSpace, { bytes: string; box: string }>> = {
  logo_light: { bytes: "1 MB", box: "2000 × 2000 px" },
  logo_dark: { bytes: "1 MB", box: "2000 × 2000 px" },
  favicon: { bytes: "256 KB", box: "512 × 512 px" },
  login_background: { bytes: "4 MB", box: "3840 × 2160 px" },
  glass_background: { bytes: "4 MB", box: "3840 × 2160 px" },
};

const textOf = (problem: ImageProblem, space: ThemeImageSpace) => imageErrorText(problem, PURPOSE_LIMITS[SPACE_PURPOSE[space]]);

describe("why an image was refused (PR 7g-1)", () => {
  it.each(THEME_IMAGE_SPACES)("says the limit of %s and what to do", (space) => {
    const { bytes, box } = LIMITS[space];
    expect(textOf("too_large", space)).toBe(`La imagen pesa más de ${bytes}, lo máximo en este espacio. Sube una más pequeña o con menos detalle.`);
    expect(textOf("too_many_pixels", space)).toBe(`La imagen mide más de ${box}, lo máximo en este espacio. Achícala y vuelve a subirla.`);
    expect(textOf("too_heavy", space)).toBe(`El archivo pesa más de 25 MB y no podemos abrirlo. Achica la imagen antes de subirla: en este espacio basta con ${box}.`);
    // The hint beside the button says the same limits.
    const { hint } = messages.themeManager.images.spaces[space];
    expect(hint).toContain(bytes);
    // PR 7g-4 (the user's answer 1 of 2026-12-27): the logos' is short, word for word; the crop says how large they are kept.
    if (space === "logo_light" || space === "logo_dark") expect(hint).toBe("PNG, WebP, SVG o JPEG, de hasta 1 MB.");
    else expect(hint).toContain(box);
  });

  it("says the favicon's smallest side, and to crop what is not square", () => {
    expect(textOf("too_small", "favicon")).toBe("La imagen tiene que medir al menos 32 × 32 px. Sube una más grande.");
    expect(textOf("not_square", "favicon")).toBe("La imagen tiene que ser cuadrada. Sube una cuadrada, o súbela en PNG, WebP o JPEG para recortarla aquí.");
  });

  it("tells whoever picked an animated image to upload a still one", () => {
    expect(textOf("animated", "logo_light")).toBe("Las imágenes animadas no se aceptan. Sube una imagen fija, por ejemplo en PNG o JPEG.");
  });

  it("tells whoever sent an SVG that draws nothing that it came out empty (PR 7g-2)", () => {
    expect(textOf("blank", "logo_light")).toBe(
      "La imagen quedó vacía: el SVG sale todo transparente o todo de un mismo color, sin ningún dibujo. Revisa que el dibujo se vea, expórtalo de nuevo y vuelve a subirlo, o súbelo en PNG.",
    );
  });

  it("always asks for something: no refusal only says no", () => {
    const action = /(Elige|Sube|Achica|Achícala|Guárdalo|Exporta|Revisa|súbelo)/;
    for (const problem of Object.keys(PROBLEMS) as ImageProblem[]) {
      for (const space of THEME_IMAGE_SPACES) expect(textOf(problem, space), `${problem}, ${space}`).toMatch(action);
    }
    const { busy, tooMany, badRequest, failed } = messages.themeManager.imageErrors;
    for (const text of [busy, tooMany, badRequest, failed]) expect(text).toMatch(/(Intenta|vuelve a intentarlo|Vuelve a intentarlo)/);
  });

  it("writes a size as the hints do", () => {
    expect([262_144, 102_400, 1_048_576, 4_194_304, 25 * 1024 * 1024].map(sizeText)).toEqual(["256 KB", "100 KB", "1 MB", "4 MB", "25 MB"]);
  });
});

describe("what is said once an image is saved or removed (PR 7g-2)", () => {
  it("is a whole sentence for every space, with its article", () => {
    const { uploaded, removed, spaces } = messages.themeManager.images;
    expect(THEME_IMAGE_SPACES.map((space) => uploaded(spaces[space].label, 3))).toEqual([
      "Guardamos el logo para fondos claros en el borrador 3.",
      "Guardamos el logo para fondos oscuros en el borrador 3.",
      "Guardamos el favicon en el borrador 3.",
      "Guardamos el fondo del inicio de sesión en el borrador 3.",
      "Guardamos el fondo de Glass en el borrador 3.",
    ]);
    expect(THEME_IMAGE_SPACES.map((space) => removed(spaces[space].label, 3))).toEqual([
      "Quitamos el logo para fondos claros del borrador 3.",
      "Quitamos el logo para fondos oscuros del borrador 3.",
      "Quitamos el favicon del borrador 3.",
      "Quitamos el fondo del inicio de sesión del borrador 3.",
      "Quitamos el fondo de Glass del borrador 3.",
    ]);
  });

  it("the editor speaks of the style, never of a «preset» (PR 7g-2)", () => {
    const t = messages.themeManager;
    expect([t.usePresetColor, t.usePresetFont]).toEqual(["Usar el del estilo", "Usar la del estilo"]);
    expect(t.brandSummary(null, null, null)).toBe("Color principal: el del estilo. Encabezado: el del estilo. Tipografía: la del estilo.");
    const texts: string[] = [];
    const collect = (value: unknown): void => {
      if (typeof value === "string") texts.push(value);
      // A sentence with values in it, written with numbers in their place.
      else if (typeof value === "function") texts.push(String((value as (...args: unknown[]) => unknown)(...Array.from({ length: value.length }, () => 1).map(String))));
      else if (value !== null && typeof value === "object") Object.values(value).forEach(collect);
    };
    collect(t);
    expect(texts.length).toBeGreaterThan(100);
    expect(texts.filter((text) => /preset/i.test(text))).toEqual([]);
  });
});

describe("«Se ve en…» (PR 7g-1)", () => {
  it("is said of every image and every choice of «Tema»", () => {
    const t = messages.themeManager;
    for (const space of THEME_IMAGE_SPACES) expect(t.images.spaces[space].seenIn, space).toMatch(/^Se ve (en|detrás de)/);
    for (const [name, text] of Object.entries(t.seenIn)) expect(text, name).toMatch(/^Se ve en/);
  });
});
