// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UNREAD } from "@/lib/theme/logo-palettes";
import { logoColorsOf } from "@/lib/theme/logo-pixels";

/**
 * D18 (Phase 11, PR 7g-4): how the browser reads a logo: whole, at 512 px at most, with its own shape and without
 * smoothing, and what it answers when it cannot. jsdom draws nothing, so the canvas is a stand-in that answers blue;
 * real logos are read in Chromium, in e2e/theme-wizard.spec.ts.
 */
const context = {
  imageSmoothingEnabled: true,
  drawImage: vi.fn(),
  getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => ({
    data: new Uint8ClampedArray(Array.from({ length: width * height }, () => [29, 78, 216, 255]).flat()),
    width,
    height,
  })),
};
const getContext = vi.fn<() => typeof context | null>();
const decode = vi.fn<() => Promise<void>>();
let size = { width: 0, height: 0 };

beforeEach(() => {
  context.imageSmoothingEnabled = true;
  context.drawImage.mockReset();
  getContext.mockReset().mockReturnValue(context);
  decode.mockReset().mockResolvedValue();
  vi.stubGlobal(
    "Image",
    class {
      src = "";
      decode = decode;
      naturalWidth = size.width;
      naturalHeight = size.height;
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(getContext as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("reading a logo in the browser", () => {
  it.each([
    ["a wide one", 2048, 512, 512, 128],
    ["a tall one", 300, 1200, 128, 512],
    ["a small one, as it is", 64, 20, 64, 20],
    ["one so long that a side would be nothing", 2048, 1, 512, 1],
  ])("%s keeps its shape, at 512 px at most, without smoothing", async (_, width, height, drawnWidth, drawnHeight) => {
    size = { width, height };
    let smoothed: boolean | null = null;
    context.drawImage.mockImplementation(() => (smoothed = context.imageSmoothingEnabled));
    expect(await logoColorsOf("blob:logo")).toMatchObject({ main: "#1d4ed8", colors: ["#1d4ed8"] });
    expect(context.drawImage.mock.calls[0]!.slice(1)).toEqual([0, 0, drawnWidth, drawnHeight]);
    expect(context.getImageData).toHaveBeenLastCalledWith(0, 0, drawnWidth, drawnHeight);
    expect(smoothed).toBe(false);
  });

  it("answers that it could not, and does not fail, when the image or the canvas cannot be read", async () => {
    size = { width: 100, height: 100 };
    decode.mockRejectedValueOnce(new Error("not an image"));
    expect(await logoColorsOf("blob:logo")).toBe(UNREAD);
    getContext.mockReturnValueOnce(null);
    expect(await logoColorsOf("blob:logo")).toBe(UNREAD);
  });
});
