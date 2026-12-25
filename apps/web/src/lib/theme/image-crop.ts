// D18 (Phase 11, PR 7g-1, the user's answer 13 of 2026-12-25): the part of an
// image the person keeps before it is sent, in whole pixels of the image as it
// is drawn (its orientation applied). Pure: components/image-crop.tsx draws it
// and image-prepare.ts cuts it. An area never leaves the image, and a square
// one stays square.

export interface ImageSize {
  width: number;
  height: number;
}

export interface CropArea extends ImageSize {
  x: number;
  y: number;
}

/** What an area may measure: the favicon's is square and has a smallest side (PURPOSE_LIMITS). */
export interface AreaRule {
  square: boolean;
  least: number;
}

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(Math.round(value), low), high);

/** The frame the crop opens with: the largest of `ratio` (width over height) in the middle, or the whole image. */
export function startArea(image: ImageSize, ratio: number | null): CropArea {
  const width = ratio === null ? image.width : clamp(image.height * ratio, 1, image.width);
  const height = ratio === null ? image.height : clamp(width / ratio, 1, image.height);
  return { x: Math.round((image.width - width) / 2), y: Math.round((image.height - height) / 2), width, height };
}

/** The same area with its corner at (x, y), or as near as the image allows. */
export function moveArea(area: CropArea, image: ImageSize, x: number, y: number): CropArea {
  return { ...area, x: clamp(x, 0, image.width - area.width), y: clamp(y, 0, image.height - area.height) };
}

/**
 * The area with another size. From its "corner" the top left stays and the
 * area grows up to the image's edges; from its "center" it grows to every
 * side, and moves when it meets an edge. A square takes the larger side asked.
 */
export function resizeArea(area: CropArea, image: ImageSize, to: ImageSize, rule: AreaRule, from: "corner" | "center"): CropArea {
  const room = from === "corner" ? { width: image.width - area.x, height: image.height - area.y } : image;
  const side = (value: number, most: number) => clamp(value, Math.min(rule.least, most), most);
  const both = rule.square ? side(Math.max(to.width, to.height), Math.min(room.width, room.height)) : null;
  const width = both ?? side(to.width, room.width);
  const height = both ?? side(to.height, room.height);
  if (from === "corner") return { ...area, width, height };
  return moveArea({ ...area, width, height }, image, area.x + (area.width - width) / 2, area.y + (area.height - height) / 2);
}

/** Whether the area is the whole image: then nothing is cut. */
export function isWhole(area: CropArea, image: ImageSize): boolean {
  return area.width === image.width && area.height === image.height;
}

/** About how many presses of an arrow key take a slider from end to end; Page Up and Page Down move a tenth. */
const SLIDER_STEPS = 400;

/**
 * A slider over `room` pixels. Its steps are of `unit` pixels, so a press is
 * seen on a large image too and always moves a small one; its last step is the
 * very end, whatever the unit, and is shown only there.
 */
export function sliderOf(room: number, pixels: number): { max: number; value: number; pixelsAt: (step: number) => number } {
  const unit = Math.max(1, Math.round(room / SLIDER_STEPS));
  const max = Math.ceil(room / unit);
  return {
    max,
    value: pixels >= room ? max : Math.min(max - 1, Math.round(pixels / unit)),
    pixelsAt: (step) => Math.min(room, step * unit),
  };
}
