import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18 (Phase 11, PR 7e-1, the user's answer 9): the image slots of a web
 * process. Two images at a time, only one of them an SVG; four more wait, in
 * arrival order, at most 15 s; past that, or with the line full, ImageGateBusy
 * (the route's 503 with Retry-After). A slot is freed whether the work ended
 * or threw, and a waiting raster is not held back by a waiting SVG.
 */

vi.mock("server-only", () => ({}));

type Gate = typeof import("@/lib/storage/image-gate");
let gate: Gate;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  gate = await import("@/lib/storage/image-gate");
});

afterEach(() => {
  vi.useRealTimers();
});

/** A job that runs until its release is called. */
function held(work: "svg" | "raster") {
  let release!: () => void;
  let started = false;
  const done = gate.withImageSlot(work, () => {
    started = true;
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  return { done, started: () => started, release: () => release() };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

describe("the image slots (PR 7e-1)", () => {
  it("runs two images at a time and queues four more; the next one is refused at once", async () => {
    const jobs = Array.from({ length: gate.IMAGE_SLOTS + gate.IMAGE_QUEUE }, () => held("raster"));
    await flush();
    expect(gate.imageGateState()).toEqual({ running: 2, runningSvg: 0, waiting: 4 });
    expect(jobs.map((j) => j.started())).toEqual([true, true, false, false, false, false]);
    await expect(gate.withImageSlot("raster", async () => "never")).rejects.toBeInstanceOf(gate.ImageGateBusy);
    // Freeing a slot starts the first in line, in arrival order.
    jobs[0]!.release();
    await flush();
    expect(jobs.map((j) => j.started())).toEqual([true, true, true, false, false, false]);
  });

  it("runs one SVG at a time, and a waiting SVG does not hold back a raster behind it", async () => {
    const svg = held("svg");
    const svg2 = held("svg");
    const raster = held("raster");
    await flush();
    expect(svg.started()).toBe(true);
    expect(svg2.started()).toBe(false);
    expect(raster.started()).toBe(true);
    expect(gate.imageGateState()).toEqual({ running: 2, runningSvg: 1, waiting: 1 });
    svg.release();
    await flush();
    expect(svg2.started()).toBe(true);
  });

  it("gives up after 15 s with ImageGateBusy, which says when to try again", async () => {
    held("raster");
    held("raster");
    const late = gate.withImageSlot("raster", async () => "late");
    const refused = expect(late).rejects.toMatchObject({ name: "ImageGateBusy", retryAfter: gate.IMAGE_RETRY_AFTER_SECONDS });
    await vi.advanceTimersByTimeAsync(gate.IMAGE_WAIT_MS - 1);
    expect(gate.imageGateState().waiting).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await refused;
    expect(gate.imageGateState().waiting).toBe(0);
  });

  it("frees the slot when the work throws", async () => {
    await expect(gate.withImageSlot("svg", async () => Promise.reject(new Error("broken")))).rejects.toThrow("broken");
    expect(gate.imageGateState()).toEqual({ running: 0, runningSvg: 0, waiting: 0 });
    await expect(gate.withImageSlot("svg", async () => "next")).resolves.toBe("next");
  });
});
