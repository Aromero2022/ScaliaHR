// D75 (Phase 11, PR 7e-1, the user's answer 9 of 2026-12-21): how many images
// one web process checks and re-encodes at once. A background of 3840 × 2160
// decodes to about 33 MB of pixels, and an SVG is drawn in a child process that
// may take 10 seconds of CPU and 1 GiB of data (image.ts), so uploads that
// arrive together wait for a slot instead of each taking its own:
//   - at most 2 images at once (IMAGE_SLOTS), and only 1 of them an SVG
//     (SVG_SLOTS);
//   - at most 4 waiting (IMAGE_QUEUE), each for at most 15 s (IMAGE_WAIT_MS);
//   - a full line, or a wait that runs out, is ImageGateBusy: the route answers
//     503 with Retry-After: the type and the SVG's text were checked before
//     (cheap next to drawing), and nothing was drawn, re-encoded or written.
// A slot is freed when its work ends, however it ends. The count is per
// process: each web process (D36) has its own.
import "server-only";

export const IMAGE_SLOTS = 2;
export const SVG_SLOTS = 1;
export const IMAGE_QUEUE = 4;
export const IMAGE_WAIT_MS = 15_000;
/** What the 503 asks the browser to wait before trying again, in seconds. */
export const IMAGE_RETRY_AFTER_SECONDS = 10;

export type ImageWork = "svg" | "raster";

/** No slot came free in time, or the line was full: try again in `retryAfter` seconds. */
export class ImageGateBusy extends Error {
  readonly retryAfter = IMAGE_RETRY_AFTER_SECONDS;
  constructor() {
    super("image gate: no slot came free");
    this.name = "ImageGateBusy";
  }
}

interface Waiting {
  work: ImageWork;
  start: () => void;
}

let running = 0;
let runningSvg = 0;
const waiting: Waiting[] = [];

function fits(work: ImageWork): boolean {
  return running < IMAGE_SLOTS && (work !== "svg" || runningSvg < SVG_SLOTS);
}

function take(work: ImageWork): void {
  running += 1;
  if (work === "svg") runningSvg += 1;
}

/** Frees a slot and starts, in arrival order, every waiting work that now fits. */
function release(work: ImageWork): void {
  running -= 1;
  if (work === "svg") runningSvg -= 1;
  for (let i = 0; i < waiting.length; ) {
    const next = waiting[i]!;
    if (!fits(next.work)) {
      i += 1;
      continue;
    }
    waiting.splice(i, 1);
    take(next.work);
    next.start();
  }
}

/** Waits for a slot of this kind (ImageGateBusy if the line is full or the wait runs out). */
function acquire(work: ImageWork): Promise<void> {
  if (fits(work)) {
    take(work);
    return Promise.resolve();
  }
  if (waiting.length >= IMAGE_QUEUE) return Promise.reject(new ImageGateBusy());
  return new Promise<void>((resolve, reject) => {
    const entry: Waiting = {
      work,
      start: () => {
        clearTimeout(timer);
        resolve();
      },
    };
    const timer = setTimeout(() => {
      const at = waiting.indexOf(entry);
      if (at !== -1) waiting.splice(at, 1);
      reject(new ImageGateBusy());
    }, IMAGE_WAIT_MS);
    waiting.push(entry);
  });
}

/** Runs `fn` once a slot of this kind is free, and frees it after, whether `fn` resolved or threw. */
export async function withImageSlot<T>(work: ImageWork, fn: () => Promise<T>): Promise<T> {
  await acquire(work);
  try {
    return await fn();
  } finally {
    release(work);
  }
}

/** What the gate holds now: for the tests, which fill it to see the 503. */
export function imageGateState(): { running: number; runningSvg: number; waiting: number } {
  return { running, runningSvg, waiting: waiting.length };
}
