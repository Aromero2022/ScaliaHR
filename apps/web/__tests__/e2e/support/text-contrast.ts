// D18 + D40, PR 7f-1: the contrast of the text a page really shows, read from the pixels behind it. axe cannot
// judge text over an image or a gradient, and Glass's layer puts translucent panes over one. So:
// - the window grows to the page's height, as captureFullPage does, so no text is under a bar;
// - every text's boxes, color and size are read, and what is painted first under it: one of Glass's panes (the
//   one under the page's content, or the navigation), the background itself, or a solid color;
// - the text is hidden (its color made transparent), the page is photographed, and each pixel of each box is
//   compared with the text's color (contrast.ts, the formula of the unit tests). A text's ratio is its worst pixel.
// Icons drawn in the text's color (an <svg> with currentColor) are measured the same way, against 3:1 (WCAG
// 1.4.11): at 768 px the navigation shows only its icons.
// Left out, and counted: what a control shows while it is disabled (WCAG 1.4.3 exempts it), and what
// something else is painted over. Text no wider or taller than 2 px (visually hidden) is not text on screen.
import type { Page } from "@playwright/test";
import sharp from "sharp";
import { contrastRatio } from "../../../src/lib/theme/contrast";
import { settle } from "./theme";

/** WCAG 2.2 AA: 4.5:1 for text and 3:1 for large text (24 px, or 18.66 px in bold; 1.4.3); 3:1 for an icon (1.4.11). */
const TEXT_MIN = 4.5;
const LARGE_MIN = 3;
const ICON_MIN = 3;

/** What is painted first under a text: a pane of Glass's layer, the background with its veil, a solid color, or another translucent layer. */
export type Under = "pane" | "nav" | "backdrop" | "solid" | "other";
export const UNDERS: readonly Under[] = ["pane", "nav", "backdrop", "solid", "other"];

interface Piece {
  kind: "text" | "icon";
  label: string;
  under: Under;
  /** The color it is drawn in and its opacity: the color's own alpha times the ancestors' opacity. */
  color: [number, number, number, number];
  /** Large text (1.4.3); false for an icon. */
  large: boolean;
  /** A text's line boxes, or an icon's box, inside the window, in CSS pixels: left, top, right, bottom. */
  boxes: [number, number, number, number][];
}

interface Collected {
  pieces: Piece[];
  inactive: number;
  covered: number;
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
  /** Texts and icons left out: a disabled control's, and those something else is painted over. */
  inactive: number;
  covered: number;
  /** One line per text or icon under its minimum, or whose color could not be read. */
  misses: string[];
}

const HIDE_TEXT =
  "*, *::before, *::after, ::marker, ::placeholder { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; transition: none !important; }";

const frames = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

function collect(page: Page): Promise<Collected> {
  return page.evaluate(() => {
    const parse = (c: string): [number, number, number, number] | null => {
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
    /** Whether the layer paints something of its own: a background color or image. */
    const paints = (layer: Element) => {
      const s = getComputedStyle(layer);
      const c = parse(s.backgroundColor);
      return s.backgroundImage !== "none" || c === null || c[3] > 0;
    };
    type Box = [number, number, number, number];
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

    const out: Collected = { pieces: [], inactive: 0, covered: 0, unread: [] };
    /** Keeps a text or an icon to measure, with what is painted first under it; or counts why it is left out. */
    const add = (kind: "text" | "icon", el: Element, label: string, boxes: Box[], large: boolean) => {
      if (el.closest(":disabled, [aria-disabled='true'], [inert]")) {
        out.inactive++;
        return;
      }
      // What is over and under it, at the middle of its first box.
      const [left, top, right, bottom] = boxes[0];
      const layers = document.elementsFromPoint((left + right) / 2, (top + bottom) / 2);
      const at = layers.findIndex((layer) => layer === el || el.contains(layer));
      if (at === -1 || layers.slice(0, at).some((layer) => !layer.contains(el) && paints(layer))) {
        out.covered++;
        return;
      }
      const first = layers.slice(at).find(paints);
      let under: Under = "other";
      if (first) {
        const fs = getComputedStyle(first);
        const c = parse(fs.backgroundColor);
        if (first.matches("[data-glass-pane]")) under = "pane";
        else if (first.matches("[data-glass-veil], [data-glass-image], [data-glass-backdrop]")) under = "backdrop";
        else if (fs.backgroundImage === "none" && c !== null && c[3] === 1 && drawnOpacity(first) === 1) under = "solid";
        else if (first.matches("[data-glass-nav]")) under = "nav";
      }
      const s = getComputedStyle(el);
      const color = parse(s.color);
      if (!color) {
        out.unread.push(`${label}: color ${s.color}`);
        return;
      }
      out.pieces.push({ kind, label, under, color: [color[0], color[1], color[2], color[3] * drawnOpacity(el)], large, boxes });
    };
    // Every layer takes pointer events while this runs, so elementsFromPoint reads them all.
    const everyLayer = document.createElement("style");
    everyLayer.textContent = "*, *::before, *::after { pointer-events: auto !important; }";
    document.head.append(everyLayer);
    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const el = node.parentElement;
        const text = node.textContent?.trim() ?? "";
        if (!el || text === "" || el.closest("script,style,noscript")) continue;
        const s = getComputedStyle(el);
        const opacity = drawnOpacity(el);
        if (s.visibility !== "visible" || opacity === 0) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const boxes: Box[] = [];
        for (const rect of range.getClientRects()) {
          const box = visiblePart(el, rect);
          if (box) boxes.push(box);
        }
        if (boxes.length === 0) continue;
        const size = Number.parseFloat(s.fontSize);
        const bold = Number(s.fontWeight) >= 700;
        add("text", el, `${el.tagName.toLowerCase()} «${text.replace(/\s+/g, " ").slice(0, 30)}»`, boxes, size >= 24 || (bold && size >= 18.66));
      }
      for (const svg of document.body.querySelectorAll("svg")) {
        const s = getComputedStyle(svg);
        if (s.visibility !== "visible" || drawnOpacity(svg) === 0) continue;
        // Drawn in the text's color: the icon itself or one of its shapes strokes or fills with it.
        const inked = [svg, ...svg.querySelectorAll("*")].some((shape) => {
          const ss = getComputedStyle(shape);
          return ss.stroke === s.color || ss.fill === s.color;
        });
        const box = inked ? visiblePart(svg, svg.getBoundingClientRect()) : null;
        if (box) add("icon", svg, `icon in ${svg.parentElement?.tagName.toLowerCase() ?? "?"} «${(svg.parentElement?.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30)}»`, [box], false);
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
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: viewport.width, height: Math.max(height, viewport.height) });
  await frames(page);
  let collected: Collected;
  let png: Buffer;
  try {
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
    await page.setViewportSize(viewport);
    await settle(page);
  }
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });

  const report: TextContrast = {
    measured: { pane: 0, nav: 0, backdrop: 0, solid: 0, other: 0 },
    worst: {},
    icons: { pane: 0, nav: 0, backdrop: 0, solid: 0, other: 0 },
    worstIcon: {},
    inactive: collected.inactive,
    covered: collected.covered,
    misses: collected.unread.map((line) => `${where}: cannot read ${line}`),
  };
  for (const piece of collected.pieces) {
    const [r, g, b, a] = piece.color;
    const seen = new Map<number, number>();
    let worst = Number.POSITIVE_INFINITY;
    let worstOn = "";
    for (const [left, top, right, bottom] of piece.boxes) {
      for (let y = Math.ceil(top); y < Math.min(Math.floor(bottom), info.height); y++) {
        for (let x = Math.ceil(left); x < Math.min(Math.floor(right), info.width); x++) {
          const i = (y * info.width + x) * info.channels;
          const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
          let ratio = seen.get(key);
          if (ratio === undefined) {
            const behind = [data[i], data[i + 1], data[i + 2]];
            // The text as it is drawn: its color at its opacity over the pixel.
            const drawn = [r, g, b].map((v, c) => v * a + behind[c] * (1 - a));
            ratio = contrastRatio(hex(drawn), hex(behind));
            seen.set(key, ratio);
          }
          if (ratio < worst) {
            worst = ratio;
            worstOn = hex([data[i], data[i + 1], data[i + 2]]);
          }
        }
      }
    }
    if (worst === Number.POSITIVE_INFINITY) {
      report.misses.push(`${where}: ${piece.label}: no pixel of its boxes is in the picture`);
      continue;
    }
    const [count, lowest] = piece.kind === "icon" ? [report.icons, report.worstIcon] : [report.measured, report.worst];
    count[piece.under]++;
    lowest[piece.under] = Math.min(lowest[piece.under] ?? Number.POSITIVE_INFINITY, worst);
    const min = piece.kind === "icon" ? ICON_MIN : piece.large ? LARGE_MIN : TEXT_MIN;
    if (worst < min) report.misses.push(`${where}: ${piece.label} (${piece.under}): ${worst.toFixed(2)}:1 on ${worstOn}, under ${min}:1`);
  }
  return report;
}
