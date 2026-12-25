// D18 + D40, PR 7f-1: the contrast of the text a page really shows, read from the pixels behind it. axe cannot
// judge text over an image or a gradient, and Glass's layer puts translucent panes over one. So:
// - the window grows to the page's height, as captureFullPage does, so no text is under a bar;
// - every text's boxes, color and size are read, and what is painted first under it: one of Glass's panes (the
//   one under the page's content, or the navigation; PR 7f-3: a card or a strip, in the variants where those are
//   the panes), the background itself, a solid color, or «other» (any other translucent layer, which a caller of
//   Glass's does not expect);
// - the text is hidden (its color made transparent), the page is photographed, and each pixel of each box is
//   compared with the text's color (contrast.ts, the formula of the unit tests). A text's ratio is its worst pixel.
// Icons drawn in the text's color (an <svg> with currentColor) are measured the same way, against 3:1 (WCAG
// 1.4.11): at 768 px the navigation shows only its icons.
// PR 7f-3: so is the boundary of every control that draws one (a field, a button, a link with a border), against
// the pixels just outside it and just inside it, each at 3:1 (1.4.11), away from its corners. A card that is
// itself a link, when the cards are the panes, has the bare background around it: no color holds on that and its
// text says what it is, so its boundary is measured against its own pane. A checkbox or a radio button the
// browser draws has no border to read: its edge is found in the picture, and it needs 3:1 with one of its sides.
// Left out, and counted: what a control shows while it is disabled (WCAG 1.4.3 exempts it), what something else
// is painted over, and what the window or a clipping ancestor cuts off whole or down to 2 px (visually hidden
// text, a scroller's columns out of view): that has no pixel on screen. What is not drawn at all is not on the
// page and is not counted: display: none (no box), visibility: hidden, or an opacity of 0.
// Not read as text: what a field draws itself (a value, a placeholder and a closed select's label are no text
// node), generated content (::before, ::marker) and a graphic in a color that is not the text's. For the fields,
// the measure says what each one is painted on, so a caller can require a solid color under every one: there
// D40's pairs and axe judge its text.
import type { Page } from "@playwright/test";
import sharp from "sharp";
import { contrastRatio } from "../../../src/lib/theme/contrast";
import { settle } from "./theme";

/** WCAG 2.2 AA: 4.5:1 for text and 3:1 for large text (24 px, or 18.66 px in bold; 1.4.3); 3:1 for an icon (1.4.11). */
const TEXT_MIN = 4.5;
const LARGE_MIN = 3;
const ICON_MIN = 3;
const BORDER_MIN = 3;

/**
 * What is painted first under a text: a pane of Glass's layer (the content's, the navigation's, a card or a strip),
 * the background with its veil, a solid color, or another translucent layer.
 */
export type Under = "pane" | "nav" | "card" | "strip" | "backdrop" | "solid" | "other";

type Rgba = [red: number, green: number, blue: number, alpha: number];
/** In CSS pixels, inside the window. */
type Box = [left: number, top: number, right: number, bottom: number];

interface Piece {
  kind: "text" | "icon";
  label: string;
  under: Under;
  /** The color it is drawn in and its opacity: the color's own alpha times the ancestors' opacity. */
  color: Rgba;
  /** Large text (1.4.3); false for an icon. */
  large: boolean;
  /** A text's line boxes, or an icon's box. */
  boxes: Box[];
}

/** The boundary of a control: its color, and the lines of pixels just outside and just inside each side it draws. */
interface Boundary {
  label: string;
  color: Rgba;
  lines: Box[];
}

interface Collected {
  pieces: Piece[];
  boundaries: Boundary[];
  /** The box of every checkbox and radio button the browser draws. */
  native: { label: string; box: Box }[];
  /** What each field that shows is painted on. */
  fields: Under[];
  inactive: number;
  covered: number;
  clipped: number;
  unread: string[];
}

export interface TextContrast {
  /** Texts measured, by what is painted under them. */
  measured: Record<Under, number>;
  /** The lowest ratio found under each, of the texts measured there. */
  worst: Partial<Record<Under, number>>;
  /** The same for the icons. */
  icons: Record<Under, number>;
  worstIcon: Partial<Record<Under, number>>;
  /** Fields that show (their own text is not read), by what each is painted on. */
  fields: Record<Under, number>;
  /** Controls whose boundary was measured, and the lowest ratio of one with a side of it; null with none. */
  borders: number;
  worstBorder: number | null;
  /** Whose it is, its color and what it is on, so a report can tell a field's border from the edge of a filled button. */
  worstBorderOf: string | null;
  /** The same for the checkboxes and radio buttons the browser draws. */
  native: number;
  worstNative: number | null;
  /** Texts, icons and fields left out: a disabled control's, those something else is painted over, and those cut off whole. */
  inactive: number;
  covered: number;
  clipped: number;
  /** One line per text or icon under its minimum, or whose color could not be read. */
  misses: string[];
}

const HIDE_TEXT =
  "*, *::before, *::after, ::marker, ::placeholder { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; transition: none !important; }";

const frames = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

function collect(page: Page): Promise<Collected> {
  return page.evaluate(() => {
    const parse = (c: string): Rgba | null => {
      let m = /^rgba?\((\d+(?:\.\d+)?), (\d+(?:\.\d+)?), (\d+(?:\.\d+)?)(?:, (\d+(?:\.\d+)?))?\)$/.exec(c);
      if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      m = /^color\(srgb (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)(?: \/ (\d+(?:\.\d+)?))?\)$/.exec(c);
      if (m) return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255, m[4] === undefined ? 1 : Number(m[4])];
      return null;
    };
    const drawnOpacity = (el: Element) => {
      let o = 1;
      for (let p: Element | null = el; p; p = p.parentElement) o *= Number(getComputedStyle(p).opacity);
      return o;
    };
    /** Whether the layer paints something of its own: a background color or image. A color it cannot read counts. */
    const paints = (layer: Element) => {
      const s = getComputedStyle(layer);
      const c = parse(s.backgroundColor);
      return s.backgroundImage !== "none" || c === null || c[3] > 0;
    };
    /** The part of a box that no clipping ancestor cuts away, inside the window. */
    const visiblePart = (el: Element, rect: DOMRect): Box | null => {
      let [left, top, right, bottom] = [Math.max(rect.left, 0), Math.max(rect.top, 0), Math.min(rect.right, innerWidth), Math.min(rect.bottom, innerHeight)];
      for (let p: Element | null = el; p && p !== document.body; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (s.overflowX === "visible" && s.overflowY === "visible") continue;
        const r = p.getBoundingClientRect();
        [left, top, right, bottom] = [Math.max(left, r.left), Math.max(top, r.top), Math.min(right, r.right), Math.min(bottom, r.bottom)];
      }
      return right - left > 2 && bottom - top > 2 ? [left, top, right, bottom] : null;
    };

    const out: Collected = { pieces: [], boundaries: [], native: [], fields: [], inactive: 0, covered: 0, clipped: 0, unread: [] };
    /**
     * What is painted first under `el`, at the middle of its first box; null when it is left out, and counted: a
     * disabled control's, one something else is painted over at the middle of any of its boxes, or one under a
     * layer whose color cannot be read (reported).
     */
    const underOf = (el: Element, boxes: Box[], label: string): Under | null => {
      if (el.closest(":disabled, [aria-disabled='true'], [inert]")) {
        out.inactive++;
        return null;
      }
      let under: Under = "other";
      for (const [index, [left, top, right, bottom]] of boxes.entries()) {
        const layers = document.elementsFromPoint((left + right) / 2, (top + bottom) / 2);
        const at = layers.findIndex((layer) => layer === el || el.contains(layer));
        const over = at === -1 ? [] : layers.slice(0, at).filter((layer) => !layer.contains(el));
        const unreadable = over.map((layer) => getComputedStyle(layer).backgroundColor).find((color) => parse(color) === null);
        if (unreadable !== undefined) {
          out.unread.push(`${label}: a layer over it has the background ${unreadable}`);
          return null;
        }
        if (at === -1 || over.some(paints)) {
          out.covered++;
          return null;
        }
        if (index > 0) continue;
        const first = layers.slice(at).find(paints);
        if (!first) continue;
        const fs = getComputedStyle(first);
        const c = parse(fs.backgroundColor);
        const translucent = c !== null && c[3] < 1;
        if (first.matches("[data-glass-pane]")) under = "pane";
        // PR 7f-3: in «Tarjetas» and «Intenso» a card and a strip are the panes; in «Panel» a card is solid and a strip paints nothing.
        else if (translucent && first.matches("[data-glass-card]")) under = "card";
        else if (translucent && first.matches("[data-glass-strip]")) under = "strip";
        // PR 7f-2: the navigation's pane is a box of its frost; until then the navigation itself had the pane's color.
        else if (first.matches("[data-glass-nav-pane]")) under = "nav";
        else if (first.matches("[data-glass-veil], [data-glass-image], [data-glass-backdrop]")) under = "backdrop";
        else if (fs.backgroundImage === "none" && c !== null && c[3] === 1 && drawnOpacity(first) === 1) under = "solid";
      }
      return under;
    };
    /** Keeps a text or an icon to measure, with what is painted first under it. */
    const add = (kind: "text" | "icon", el: Element, label: string, boxes: Box[], large: boolean) => {
      const under = underOf(el, boxes, label);
      if (under === null) return;
      const s = getComputedStyle(el);
      const color = parse(s.color);
      if (!color) {
        out.unread.push(`${label}: color ${s.color}`);
        return;
      }
      out.pieces.push({ kind, label, under, color: [color[0], color[1], color[2], color[3] * drawnOpacity(el)], large, boxes });
    };
    const shows = (el: Element) => getComputedStyle(el).visibility === "visible" && drawnOpacity(el) > 0;
    // Every layer takes pointer events while this runs, so elementsFromPoint reads them all.
    const everyLayer = document.createElement("style");
    everyLayer.textContent = "*, *::before, *::after { pointer-events: auto !important; }";
    document.head.append(everyLayer);
    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const el = node.parentElement;
        const text = node.textContent?.trim() ?? "";
        if (!el || text === "" || el.closest("script,style,noscript") || !shows(el)) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const rects = [...range.getClientRects()];
        if (rects.length === 0) continue;
        const boxes: Box[] = [];
        for (const rect of rects) {
          const box = visiblePart(el, rect);
          if (box) boxes.push(box);
        }
        if (boxes.length === 0) {
          out.clipped++;
          continue;
        }
        const s = getComputedStyle(el);
        const size = Number.parseFloat(s.fontSize);
        const bold = Number(s.fontWeight) >= 700;
        add("text", el, `${el.tagName.toLowerCase()} «${text.replace(/\s+/g, " ").slice(0, 30)}»`, boxes, size >= 24 || (bold && size >= 18.66));
      }
      for (const svg of document.body.querySelectorAll("svg")) {
        if (!shows(svg)) continue;
        // Drawn in the text's color: the icon itself or one of its shapes strokes or fills with it.
        const color = getComputedStyle(svg).color;
        const inked = [svg, ...svg.querySelectorAll("*")].some((shape) => {
          const ss = getComputedStyle(shape);
          return ss.stroke === color || ss.fill === color;
        });
        if (!inked || svg.getClientRects().length === 0) continue;
        const box = visiblePart(svg, svg.getBoundingClientRect());
        if (!box) out.clipped++;
        else add("icon", svg, `icon in ${svg.parentElement?.tagName.toLowerCase() ?? "?"} «${(svg.parentElement?.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30)}»`, [box], false);
      }
      // The fields: their text is their own to draw, so only what each one is painted on is read.
      const NO_TEXT = ["hidden", "checkbox", "radio", "range", "color", "image"];
      for (const field of document.body.querySelectorAll("input, textarea, select")) {
        if ((field instanceof HTMLInputElement && NO_TEXT.includes(field.type)) || !shows(field) || field.getClientRects().length === 0) continue;
        const box = visiblePart(field, field.getBoundingClientRect());
        if (!box) {
          out.clipped++;
          continue;
        }
        const under = underOf(field, [box], `${field.tagName.toLowerCase()} «${field.getAttribute("name") ?? field.id}»`);
        if (under !== null) out.fields.push(under);
      }
      // PR 7f-3: the boundary of every control that draws one. A disabled control is counted with its text.
      const CONTROLS = "a[href], button, input, textarea, select, summary, label:has(input), [role='button'], [role='combobox'], [role='switch'], [role='checkbox'], [role='radio'], [role='tab']";
      for (const el of document.body.querySelectorAll(CONTROLS)) {
        if (!shows(el) || el.closest(":disabled, [aria-disabled='true'], [inert]") || el.getClientRects().length === 0) continue;
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const box = visiblePart(el, r);
        const label = `${el.tagName.toLowerCase()} «${(el.getAttribute("aria-label") ?? el.getAttribute("name") ?? el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30)}»`;
        const drawnByBrowser = el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") && s.appearance !== "none";
        if (!box) continue;
        if (drawnByBrowser) {
          if (box[0] === r.left && box[1] === r.top && box[2] === r.right && box[3] === r.bottom) out.native.push({ label, box });
          else out.clipped++;
          continue;
        }
        const [top, right, bottom, left] = (["Top", "Right", "Bottom", "Left"] as const).map((side) => ({
          width: s[`border${side}Style`] === "none" ? 0 : Number.parseFloat(s[`border${side}Width`]),
          color: s[`border${side}Color`],
        }));
        // A card that is the pane itself: the background lies around it.
        const pane = el.matches("[data-glass-card]") && (parse(s.backgroundColor)?.[3] ?? 0) < 1;
        // The straight part of each side, at most its middle half: along a rounded corner a pixel mixes the line with what is beside it.
        const radius = Math.max(...[s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius].flatMap((v) => v.split(" ").map(Number.parseFloat)));
        const straight = (from: number, to: number): [number, number] => {
          const cut = Math.min(Math.max((to - from) / 4, radius), (to - from) / 2 - 1);
          return [Math.floor(from + cut), Math.ceil(to - cut)];
        };
        const [x0, x1] = straight(r.left, r.right);
        const [y0, y1] = straight(r.top, r.bottom);
        // The row or column of whole pixels just outside each side, and the one just inside its line; a side a scroller cuts away has none.
        const sides: { side: { width: number; color: string }; seen: boolean; outside: Box; inside: Box }[] = [
          { side: top, seen: box[1] === r.top, outside: [x0, Math.floor(r.top) - 1, x1, Math.floor(r.top)], inside: [x0, Math.ceil(r.top + top.width), x1, Math.ceil(r.top + top.width) + 1] },
          { side: bottom, seen: box[3] === r.bottom, outside: [x0, Math.ceil(r.bottom), x1, Math.ceil(r.bottom) + 1], inside: [x0, Math.floor(r.bottom - bottom.width) - 1, x1, Math.floor(r.bottom - bottom.width)] },
          { side: left, seen: box[0] === r.left, outside: [Math.floor(r.left) - 1, y0, Math.floor(r.left), y1], inside: [Math.ceil(r.left + left.width), y0, Math.ceil(r.left + left.width) + 1, y1] },
          { side: right, seen: box[2] === r.right, outside: [Math.ceil(r.right), y0, Math.ceil(r.right) + 1, y1], inside: [Math.floor(r.right - right.width) - 1, y0, Math.floor(r.right - right.width), y1] },
        ];
        const drawn = sides.filter(({ side }) => side.width > 0 && parse(side.color)?.[3] !== 0);
        if (drawn.length === 0) continue;
        const colors = new Set(drawn.map(({ side }) => side.color));
        const color = colors.size === 1 ? parse(drawn[0].side.color) : null;
        if (!color || color[3] * drawnOpacity(el) !== 1) {
          out.unread.push(`${label}: a boundary in ${[...colors].join(", ")} at opacity ${drawnOpacity(el)}`);
          continue;
        }
        // A side the window or a scroller cuts short is measured only where it shows.
        const [sx, sy, ex, ey] = box;
        const lines = drawn
          .filter(({ seen }) => seen)
          .flatMap(({ side, outside, inside }) =>
            (pane ? [inside] : [outside, inside]).map(([l, t, rt, b]): Box => (side === top || side === bottom ? [Math.max(l, sx), t, Math.min(rt, ex), b] : [l, Math.max(t, sy), rt, Math.min(b, ey)])),
          )
          .filter(([l, t, rt, b]) => rt - l >= 1 && b - t >= 1);
        if (lines.length === 0) out.clipped++;
        else out.boundaries.push({ label, color, lines });
      }
    } finally {
      everyLayer.remove();
    }
    return out;
  });
}

const hex = (rgb: readonly number[]) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;

/**
 * Measures every text the page shows now. `where` starts each miss. The page is left as it was: its window, its
 * scroll and its text.
 */
export async function textContrast(page: Page, where: string): Promise<TextContrast> {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("no viewport to restore");
  // PR 7f-3: a caller that measures one page many times grows the window itself (growToPage); nothing is resized then.
  const [scrollX, scrollY, pageHeight] = await page.evaluate(() => [window.scrollX, window.scrollY, document.documentElement.scrollHeight]);
  const grown = { width: viewport.width, height: Math.max(pageHeight, viewport.height) };
  const resized = grown.height !== viewport.height;
  let collected: Collected;
  let png: Buffer;
  try {
    if (resized) await page.setViewportSize(grown);
    await frames(page);
    // A page that grows with its window would leave its end out of the picture, and the texts there only counted as cut off.
    const tall = await page.evaluate(() => document.documentElement.scrollHeight);
    if (tall > grown.height) throw new Error(`${where}: the page is ${tall} px tall in a window of ${grown.height} px`);
    // Read first, with the text's own colors; hiding it afterwards moves nothing.
    collected = await collect(page);
    const hide = await page.addStyleTag({ content: HIDE_TEXT });
    try {
      await frames(page);
      png = await page.screenshot({ scale: "css" });
    } finally {
      await hide.evaluate((style) => (style as Element).remove());
    }
  } finally {
    if (resized) {
      await page.setViewportSize(viewport);
      await page.evaluate(([x, y]) => window.scrollTo(x, y), [scrollX, scrollY]);
    }
    await settle(page);
  }
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  // Every box was read in the grown window: a smaller picture would leave some of them unmeasured.
  if (info.width !== grown.width || info.height !== grown.height) throw new Error(`${where}: the picture is ${info.width} × ${info.height} px, not the window's ${grown.width} × ${grown.height}`);

  const zero = (): Record<Under, number> => ({ pane: 0, nav: 0, card: 0, strip: 0, backdrop: 0, solid: 0, other: 0 });
  const report: TextContrast = {
    measured: zero(),
    worst: {},
    icons: zero(),
    worstIcon: {},
    fields: zero(),
    borders: 0,
    worstBorder: null,
    worstBorderOf: null,
    native: 0,
    worstNative: null,
    inactive: collected.inactive,
    covered: collected.covered,
    clipped: collected.clipped,
    misses: collected.unread.map((line) => `${where}: cannot read ${line}`),
  };
  for (const under of collected.fields) report.fields[under]++;
  const pixel = (x: number, y: number): number[] => {
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };
  /** The lowest ratio of a color with the pixels of some boxes, and the pixel it has it on; null when no pixel of them is in the picture. */
  const worstOver = ([r, g, b, a]: Rgba, boxes: readonly Box[]): { ratio: number; on: string } | null => {
    const seen = new Map<number, number>();
    let worst: { ratio: number; on: string } | null = null;
    for (const [left, top, right, bottom] of boxes) {
      for (let y = Math.max(Math.ceil(top), 0); y < Math.min(Math.floor(bottom), info.height); y++) {
        for (let x = Math.max(Math.ceil(left), 0); x < Math.min(Math.floor(right), info.width); x++) {
          const behind = pixel(x, y);
          const key = (behind[0] << 16) | (behind[1] << 8) | behind[2];
          let ratio = seen.get(key);
          if (ratio === undefined) {
            // The text as it is drawn: its color at its opacity over the pixel.
            const drawn = [r, g, b].map((v, c) => v * a + behind[c] * (1 - a));
            ratio = contrastRatio(hex(drawn), hex(behind));
            seen.set(key, ratio);
          }
          if (worst === null || ratio < worst.ratio) worst = { ratio, on: hex(behind) };
        }
      }
    }
    return worst;
  };
  for (const piece of collected.pieces) {
    const worst = worstOver(piece.color, piece.boxes);
    if (worst === null) {
      report.misses.push(`${where}: ${piece.label}: no pixel of its boxes is in the picture`);
      continue;
    }
    const [count, lowest] = piece.kind === "icon" ? [report.icons, report.worstIcon] : [report.measured, report.worst];
    count[piece.under]++;
    lowest[piece.under] = Math.min(lowest[piece.under] ?? Number.POSITIVE_INFINITY, worst.ratio);
    const min = piece.kind === "icon" ? ICON_MIN : piece.large ? LARGE_MIN : TEXT_MIN;
    if (worst.ratio < min) report.misses.push(`${where}: ${piece.label} (${piece.under}): ${worst.ratio.toFixed(2)}:1 on ${worst.on}, under ${min}:1`);
  }
  for (const boundary of collected.boundaries) {
    const worst = worstOver(boundary.color, boundary.lines);
    if (worst === null) {
      report.misses.push(`${where}: ${boundary.label}: no pixel beside its boundary is in the picture`);
      continue;
    }
    report.borders++;
    if (worst.ratio < (report.worstBorder ?? Number.POSITIVE_INFINITY)) {
      report.worstBorder = worst.ratio;
      report.worstBorderOf = `${boundary.label}: ${hex(boundary.color.slice(0, 3))} on ${worst.on}`;
    }
    if (worst.ratio < BORDER_MIN) report.misses.push(`${where}: ${boundary.label}: its boundary ${worst.ratio.toFixed(2)}:1 on ${worst.on}, under ${BORDER_MIN}:1`);
  }
  for (const { label, box } of collected.native) {
    const [left, top, right, bottom] = box;
    const [cx, cy] = [Math.round((left + right) / 2), Math.round((top + bottom) / 2)];
    // Across the middle of each side: a pixel outside, past the 2 px line «Intenso» draws around it, and the ones that
    // line and the control's own edge may be drawn on. They are judged against the outside alone: against the control's
    // own inside an unchecked one would always pass.
    const across = [
      [-3, -2, -1, 0, 1, 2].map((d) => [Math.floor(left) + d, cy]),
      [-3, -2, -1, 0, 1, 2].map((d) => [Math.ceil(right) - 1 - d, cy]),
      [-3, -2, -1, 0, 1, 2].map((d) => [cx, Math.floor(top) + d]),
      [-3, -2, -1, 0, 1, 2].map((d) => [cx, Math.ceil(bottom) - 1 - d]),
    ];
    const lowest = Math.min(
      ...across.map((points) => {
        const [outside, ...edge] = points.map(([x, y]) => hex(pixel(Math.min(Math.max(x, 0), info.width - 1), Math.min(Math.max(y, 0), info.height - 1))));
        return Math.max(...edge.map((color) => contrastRatio(color, outside)));
      }),
    );
    report.native++;
    report.worstNative = Math.min(report.worstNative ?? Number.POSITIVE_INFINITY, lowest);
    if (lowest < BORDER_MIN) report.misses.push(`${where}: ${label}: the edge the browser draws ${lowest.toFixed(2)}:1, under ${BORDER_MIN}:1`);
  }
  return report;
}

/** Grows the window to the page's height, for many measures of one page: textContrast() then resizes nothing. */
export async function growToPage(page: Page): Promise<void> {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("no viewport to grow");
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  if (height > viewport.height) await page.setViewportSize({ width: viewport.width, height });
  await settle(page);
}
