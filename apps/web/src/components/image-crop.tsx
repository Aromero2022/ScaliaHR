"use client";

import { useEffect, useId, useRef, useState, type PointerEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { messages } from "@/lib/i18n/es-MX";
import { PURPOSE_LIMITS } from "@/lib/storage/purposes";
import { isWhole, moveArea, resizeArea, sliderOf, startArea, type AreaRule, type CropArea, type ImageSize } from "@/lib/theme/image-crop";
import { fitInside } from "@/lib/theme/image-prepare";
import { SPACE_PURPOSE, SPACE_START_RATIO, type ThemeImageSpace } from "@/lib/theme/image-spaces";

// D18 (Phase 11, PR 7g-1, the user's answer 13 of 2026-12-25): the part of a
// PNG, JPEG or WebP to keep, before it is compressed and sent. Dragging the
// frame or its corner is one way; the sliders do all of it with the keyboard, a
// screen reader or single taps (WCAG 2.5.7), so the frame itself is hidden from
// assistive technology. The size it will be stored at is said in pixels.
// theme-images.tsx loads this with import() when a file is picked.
const c = messages.themeManager.images.crop;

export interface ImageCropProps {
  file: Blob;
  /** Its size as it is drawn, from inspectImage(). */
  image: ImageSize;
  space: ThemeImageSpace;
  /** The part to keep, or null for the whole image. */
  onUse: (area: CropArea | null) => void;
  onCancel: () => void;
}

export function ImageCrop({ file, image, space, onUse, onCancel }: ImageCropProps) {
  const limits = PURPOSE_LIMITS[SPACE_PURPOSE[space]];
  const ratio = limits.square ? 1 : (SPACE_START_RATIO[space] ?? null);
  const rule: AreaRule = { square: limits.square, least: limits.minSide ?? 1 };
  const [area, setArea] = useState(() => startArea(image, ratio));
  const [url, setUrl] = useState<string | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; part: "frame" | "corner"; x: number; y: number; from: CropArea } | null>(null);
  const resultId = useId();

  useEffect(() => {
    const made = URL.createObjectURL(file);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [file]);

  function grab(e: PointerEvent<HTMLElement>, part: "frame" | "corner") {
    if (!e.isPrimary || e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pointer: e.pointerId, part, x: e.clientX, y: e.clientY, from: area };
  }

  function follow(e: PointerEvent<HTMLElement>) {
    const held = drag.current;
    const shown = stage.current?.clientWidth;
    // A second finger on the frame neither moves it nor ends the drag of the first.
    if (held?.pointer !== e.pointerId || !shown) return;
    const { from } = held;
    const scale = image.width / shown;
    const [dx, dy] = [(e.clientX - held.x) * scale, (e.clientY - held.y) * scale];
    if (held.part === "frame") return setArea(moveArea(from, image, from.x + dx, from.y + dy));
    // A square follows the pointer on the axis it moved most, so a drag straight to a side counts too.
    const both = Math.abs(dx) > Math.abs(dy) ? dx : dy;
    const [wider, taller] = rule.square ? [both, both] : [dx, dy];
    setArea(resizeArea(from, image, { width: from.width + wider, height: from.height + taller }, rule, "corner"));
  }

  const resize = (to: Partial<ImageSize>) => setArea((a) => resizeArea(a, image, { width: a.width, height: a.height, ...to }, rule, "center"));
  const least = (side: number) => Math.min(rule.least, side);
  const stored = fitInside(area.width, area.height, limits.maxWidth, limits.maxHeight);
  const percent = (part: number, of: number) => `${(part / of) * 100}%`;

  return (
    <Dialog open onClose={onCancel} title={c.title(messages.themeManager.images.spaces[space].label)}>
      <div className="space-y-4">
        <p className="text-sm text-fg-muted">
          {c.intro} {limits.square ? c.shapes.square : ratio !== null && c.shapes.screen}
        </p>
        <div
          ref={stage}
          data-crop-stage=""
          // As wide as the dialog and at most 16rem high (less in a low window, so a swipe beside it still scrolls), with
          // the picture's own shape: the frame is placed in percentages of it.
          style={{ aspectRatio: `${image.width} / ${image.height}`, width: `min(100%, min(16rem, 40dvh) * ${image.width / image.height})` }}
          className="relative mx-auto overflow-hidden rounded-md bg-surface-muted select-none"
        >
          {url && (
            // The file itself, not sent anywhere yet: next/image has nothing to optimize.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={url} alt={c.picture} draggable={false} className="block h-full w-full" />
          )}
          <div
            aria-hidden="true"
            data-crop-frame=""
            onPointerDown={(e) => grab(e, "frame")}
            onPointerMove={follow}
            onLostPointerCapture={(e) => {
              if (drag.current?.pointer === e.pointerId) drag.current = null;
            }}
            style={{
              left: percent(area.x, image.width),
              top: percent(area.y, image.height),
              width: percent(area.width, image.width),
              height: percent(area.height, image.height),
            }}
            // Two lines, dark and light, so one of them is seen on any picture; what is outside is dimmed. Forced colors
            // paint both lines alike and drop the dimming: there the outline is the second line.
            className="absolute cursor-move touch-none border-2 border-fg outline-[9999px] outline-overlay forced-colors:outline-2 forced-colors:outline-[Canvas]"
          >
            <span className="pointer-events-none absolute inset-0 border-2 border-canvas" />
            <span
              data-crop-corner=""
              onPointerDown={(e) => grab(e, "corner")}
              className="absolute right-0 bottom-0 h-6 max-h-1/2 w-6 max-w-1/2 cursor-nwse-resize touch-none border-2 border-canvas bg-fg"
            />
          </div>
        </div>
        <div className="space-y-2">
          {limits.square ? (
            <Slider
              label={c.size}
              least={least(Math.min(image.width, image.height))}
              most={Math.min(image.width, image.height)}
              value={area.width}
              shown={c.box(area.width, area.height)}
              onChange={(side) => resize({ width: side, height: side })}
            />
          ) : (
            <>
              <Slider
                label={c.width.short}
                name={c.width.name}
                least={least(image.width)}
                most={image.width}
                value={area.width}
                shown={c.pixels(area.width)}
                onChange={(width) => resize({ width })}
              />
              <Slider
                label={c.height.short}
                name={c.height.name}
                least={least(image.height)}
                most={image.height}
                value={area.height}
                shown={c.pixels(area.height)}
                onChange={(height) => resize({ height })}
              />
            </>
          )}
          <Slider
            label={c.across}
            least={0}
            most={image.width - area.width}
            value={area.x}
            shown={c.pixels(area.x)}
            said={c.fromLeft(area.x)}
            onChange={(x) => setArea((a) => moveArea(a, image, x, a.y))}
          />
          <Slider
            label={c.down}
            least={0}
            most={image.height - area.height}
            value={area.y}
            shown={c.pixels(area.y)}
            said={c.fromTop(area.y)}
            onChange={(y) => setArea((a) => moveArea(a, image, a.x, y))}
          />
        </div>
        <p id={resultId} className="text-sm text-fg" data-crop-result="">
          {c.result(c.box(stored.width, stored.height), c.box(limits.maxWidth, limits.maxHeight))}
        </p>
        <div className="flex flex-wrap gap-3">
          <Button aria-describedby={resultId} onClick={() => onUse(isWhole(area, image) ? null : area)}>
            {c.use}
          </Button>
          {(!limits.square || image.width === image.height) && (
            <Button variant="secondary" onClick={() => onUse(null)}>
              {c.whole}
            </Button>
          )}
          <Button variant="ghost" onClick={onCancel}>
            {c.cancel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

interface SliderProps {
  label: string;
  /** Its accessible name, where `label` is a short form of it (WCAG 2.5.3: the name starts with the label). */
  name?: string;
  least: number;
  most: number;
  value: number;
  /** Its value on the screen, and what a screen reader hears of it when that is not the same. */
  shown: string;
  said?: string;
  onChange: (pixels: number) => void;
}

/** The browser's own slider over pixels, from `least` to `most`. With no room it cannot move. */
function Slider({ label, name, least, most, value, shown, said = shown, onChange }: SliderProps) {
  const id = useId();
  const slider = sliderOf(most - least, value - least);
  return (
    <div>
      <div className="flex flex-wrap justify-between gap-x-4 text-sm">
        <label htmlFor={id} className="font-medium text-fg-muted">
          {label}
        </label>
        <span aria-hidden="true" className="text-fg">
          {shown}
        </span>
      </div>
      <input
        id={id}
        type="range"
        min={0}
        max={slider.max}
        value={slider.value}
        disabled={slider.max === 0}
        aria-label={name}
        aria-valuetext={said}
        onChange={(e) => onChange(least + slider.pixelsAt(Number(e.target.value)))}
        className="mt-1 block h-11 w-full cursor-pointer accent-accent disabled:cursor-not-allowed"
      />
    </div>
  );
}
