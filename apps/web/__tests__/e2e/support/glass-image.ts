// D18 + D40 + D75, PR 7f-2: what the suite of «Tema» (admin-theme.spec.ts) uses to see the company's image behind
// Glass's layer: the published version's image as stored, the images served in its place at its own address (the
// company's picture, or the three adverse ones of PR 7f-1), whether the page's background shows an image (the
// strip beside the pane against the same strip under the gradient alone), the image's framing as the page
// computes it, and what the page's own fetch gets at an address. It names no account and opens no page.
import { expect, type Page } from "@playwright/test";
import sharp from "sharp";
import { withDb } from "./local-stack";
import { DEMO_TENANT } from "./tenant-zone";
import { MODES, settle } from "./theme";

const LIGHT = MODES[0];
const DARK = MODES[1];
/** Light and dark with the layer on: the two modes in which the image shows. */
export const LIGHT_AND_DARK = [LIGHT, DARK] as const;
/** The page names the image on the layer's boxes: its address in --glass-photo, as React writes the attribute. */
export const PHOTO_IN_PAGE = /--glass-photo:url\(&quot;\/api\/brand\/[0-9a-f-]{36}\/[0-9a-f]{64}&quot;\)/;
/** How far a strip must be from the gradient's, a channel's mean of 255, to count as showing an image. */
export const SHOWS = 8;

/** The published version's image for Glass, as stored. */
export interface Published {
  version: number;
  preset: string;
  fileId: string;
  sha256: string;
  contentType: string;
  width: number;
  height: number;
  bytes: number;
  purpose: string;
}

export async function published(): Promise<Published | null> {
  const { rows } = await withDb((db) =>
    db.query<Published>(
      `SELECT v.version, v.preset_id AS preset, f.id::text AS "fileId", f.sha256, f.content_type AS "contentType",
              f.width, f.height, f.byte_size AS bytes, f.purpose
         FROM public.theme_versions v
         JOIN public.stored_files f ON f.tenant_id = v.tenant_id AND f.id = v.glass_background_file_id
        WHERE v.tenant_id = $1 AND v.status = 'published'`,
      [DEMO_TENANT],
    ),
  );
  return rows[0] ?? null;
}

export const photoPath = (image: Published) => `/api/brand/${image.fileId}/${image.sha256}`;

/** As postgres: what is published goes to retired (the guard lets it go only there). Returns whether something was. */
export async function retirePublished(): Promise<boolean> {
  const { rowCount } = await withDb((db) => db.query("UPDATE public.theme_versions SET status = 'retired' WHERE tenant_id = $1 AND status = 'published'", [DEMO_TENANT]));
  return (rowCount ?? 0) > 0;
}

/** As postgres: a draft left behind is discarded as it is (the guard lets a draft go only there, or be published). */
export const discardDraft = () => withDb((db) => db.query("UPDATE public.theme_versions SET status = 'discarded' WHERE tenant_id = $1 AND status = 'draft'", [DEMO_TENANT]));

/** A PNG of `width` × `height` px, each pixel a gray from 0 (black) to 255 (white). */
export async function gray(width: number, height: number, pixel: (x: number, y: number) => number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.fill(pixel(x, y), (y * width + x) * 3, (y * width + x) * 3 + 3);
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

/**
 * What the page gets at the image's address: the company's own picture (null: the app answers), or one of the
 * three images of PR 7f-1 at its worst. `seenIn` is the mode in which the image is told from the gradient beside
 * the pane (a white image under a light veil is not).
 */
export async function images(): Promise<{ name: string; bytes: Buffer | null; seenIn: (typeof LIGHT_AND_DARK)[number]; axe: boolean; capture: boolean }[]> {
  return [
    { name: "foto", bytes: null, seenIn: LIGHT, axe: true, capture: true },
    { name: "imagen negra", bytes: await gray(16, 16, () => 0), seenIn: LIGHT, axe: false, capture: false },
    { name: "imagen blanca", bytes: await gray(16, 16, () => 255), seenIn: DARK, axe: false, capture: false },
    // Black and white squares of 24 px with hard edges, as large as a wide window, so «cover» keeps them small.
    { name: "imagen de tablero", bytes: await gray(1920, 1200, (x, y) => (Math.floor(x / 24) % 2 === Math.floor(y / 24) % 2 ? 0 : 255)), seenIn: LIGHT, axe: true, capture: false },
  ];
}

/**
 * Answers the image's address (and no other of the company's files) in the app's place while `serve.bytes` holds
 * an image, or with `serve.status` when it is not 200, and counts every request for it. With routing on, the
 * browser keeps nothing in its HTTP cache, so each load asks again.
 */
export async function intercept(page: Page, address: string): Promise<{ serve: { bytes: Buffer | null; status: number }; asked: string[] }> {
  const state = { serve: { bytes: null as Buffer | null, status: 200 }, asked: [] as string[] };
  await page.route(`**${address}`, async (route) => {
    state.asked.push(new URL(route.request().url()).pathname);
    if (state.serve.status !== 200) return route.fulfill({ status: state.serve.status, headers: { "cache-control": "private, no-store" }, body: "" });
    if (state.serve.bytes === null) return route.continue();
    return route.fulfill({ status: 200, contentType: "image/png", headers: { "cache-control": "private, max-age=31536000, immutable" }, body: state.serve.bytes });
  });
  return state;
}

/** The strip of the page's background beside the pane (<main>'s 8 px between its edge and the pane), as raw pixels. */
export async function strip(page: Page): Promise<Buffer> {
  const clip = await page.evaluate(() => {
    const box = document.querySelector("main")!.getBoundingClientRect();
    return { x: box.left + 1, y: box.top + 48, width: 6, height: 240 };
  });
  return sharp(await page.screenshot({ clip, scale: "css" })).removeAlpha().raw().toBuffer();
}

/** The mean distance between two pictures of the same size, per channel, of 255. */
export function distance(a: Buffer, b: Buffer): number {
  if (a.length !== b.length || a.length === 0) throw new Error(`pictures of ${a.length} and ${b.length} bytes cannot be compared`);
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

/** Reads something with the image taken off the given boxes (the gradient alone), and puts it back. */
export async function withoutPhoto<T>(page: Page, boxes: string, read: () => Promise<T>): Promise<T> {
  const set = (off: boolean) =>
    page.locator(boxes).evaluateAll((els, take) => {
      for (const el of els as HTMLElement[]) {
        if (take) {
          el.dataset.e2ePhoto = el.style.getPropertyValue("--glass-photo");
          el.style.setProperty("--glass-photo", "none");
        } else {
          el.style.setProperty("--glass-photo", el.dataset.e2ePhoto ?? "");
          delete el.dataset.e2ePhoto;
        }
      }
    }, off);
  await set(true);
  await settle(page);
  try {
    return await read();
  } finally {
    await set(false);
    await settle(page);
  }
}

/**
 * Waits until the page's background shows the image: a browser may paint a large picture a moment after the
 * rest. The strip beside the pane is compared with the same strip under the gradient alone.
 */
export async function untilImageShows(page: Page, where: string): Promise<void> {
  const gradient = await withoutPhoto(page, "[data-glass-image]", () => strip(page));
  await expect.poll(async () => distance(await strip(page), gradient), { message: `${where}: the image shows beside the pane`, timeout: 20_000 }).toBeGreaterThan(SHOWS);
}

/** The image's framing, as the page computes it on each of the background's boxes, and the background's own box. */
export const framing = (page: Page) =>
  page.evaluate(() => {
    const backdrop = document.querySelector("[data-glass-backdrop]")!;
    const box = backdrop.getBoundingClientRect();
    return {
      position: getComputedStyle(backdrop).position,
      box: [box.left, box.top, box.width - document.documentElement.clientWidth, box.height - window.innerHeight],
      images: [...document.querySelectorAll("[data-glass-image]")].map((el) => {
        const s = getComputedStyle(el);
        return {
          photo: /^url\("[^"]*\/api\/brand\/[0-9a-f-]{36}\/[0-9a-f]{64}"\), radial-gradient\(/.test(s.backgroundImage),
          size: s.backgroundSize,
          position: s.backgroundPosition,
          repeat: s.backgroundRepeat,
          attachment: s.backgroundAttachment,
        };
      }),
    };
  });

export const FRAMED = {
  position: "fixed",
  // The window's own box, whatever the page's scroll.
  box: [0, 0, 0, 0],
  // The background, its copy under the content and its copy under the navigation: the same image, the same way.
  images: Array.from({ length: 3 }, () => ({ photo: true, size: "cover, auto, auto", position: "50% 50%", repeat: "no-repeat", attachment: "scroll" })),
};

/**
 * What the page's own fetch gets at an address, with the session's cookies: the answer's status, its size and the
 * headers the file routes set for the browser. Not its length (the browser does not always get one) nor its
 * Content-Security-Policy: the middleware has already set the app's, which is the one that reaches the browser
 * (D75, the note of PR 7e-2a); the route's own headers, those two included, are asserted on its Response in
 * __tests__/integration/theme-glass-background.test.ts.
 */
export const fetched = (page: Page, url: string) =>
  page.evaluate(async (address) => {
    const response = await fetch(address, { credentials: "include", cache: "no-store" });
    const headers = Object.fromEntries(response.headers);
    const own = ["cache-control", "content-type", "content-disposition", "x-content-type-options", "cross-origin-resource-policy"];
    return { status: response.status, headers: Object.fromEntries(own.filter((name) => name in headers).map((name) => [name, headers[name]])), size: (await response.arrayBuffer()).byteLength };
  }, url);

/**
 * The 404 of a file that does not exist, as the page's own fetch reads it: the route's one header, and the nosniff
 * that next.config.ts puts on every answer of the app.
 */
export const NOT_FOUND = { status: 404, headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" }, size: 0 };
