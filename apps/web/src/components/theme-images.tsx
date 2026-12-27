"use client";

import { useEffect, useRef, useState, type ComponentType, type CSSProperties, type RefObject } from "react";
import type { ImageCropProps } from "@/components/image-crop";
import { SeenIn } from "@/components/seen-in";
import { Button } from "@/components/ui/button";
import { messages } from "@/lib/i18n/es-MX";
import { PURPOSE_LIMITS } from "@/lib/storage/purposes";
import type { CropArea } from "@/lib/theme/image-crop";
import { imageErrorText } from "@/lib/theme/image-error-text";
import { SPACE_PURPOSE, THEME_IMAGE_SPACES, type ThemeImageSpace } from "@/lib/theme/image-spaces";
import type { RemoveThemeImageInput, ThemeDraftStamp, ThemeImageActionResult, ThemeImageView } from "@/lib/theme/theme-input";

// D18 (Phase 11, PR 7e-1): the draft's logos and the login's background (the
// user's answers 4, 6 and 7). Picking a file prepares it in the browser
// (image-prepare.ts, loaded then) and sends it to PUT /api/theme/images/<space>
// with the draft the screen shows; «Quitar» is a Server Action. Either answers
// the draft as it is now, which the editor keeps (no reload: the form keeps
// what is not saved yet). What happened is said in each space's own live
// region, the new image once it has been decoded; a refusal stays there in
// words. The size limits are said in text, never as ratios.
// PR 7e-2a: the favicon is a space too. From the review of PR 166: a field is
// described by its status only while that is an error; a write that finds the
// screen out of date says so once, in the editor's alert, and the focus goes
// to «Cargar la versión vigente» (the space's own region stays quiet); and the
// status text carries the radius token, so its focus ring is drawn whole.
// PR 7f-2: Glass's background is a space too; the fields are THEME_IMAGE_SPACES, in its order.
// PR 7g-1: a PNG, JPEG or WebP opens the crop (image-crop.tsx, loaded then)
// before anything is sent; an SVG is sent as it is, and leaving the crop sends
// nothing. The editor stays busy meanwhile. Each space says where it is seen,
// and a refusal says the space's limit and what to do (image-error-text.ts).
// PR 7g-2: while an image is opened, sent or removed the focus waits on its
// space, a named group, instead of falling to the page.
const t = messages.themeManager;
const im = t.images;
const ie = t.imageErrors;

/** The picture being cropped, and the dialog that crops it. */
type Crop = Pick<ImageCropProps, "file" | "image"> & { Dialog: ComponentType<ImageCropProps> };

type Status = { kind: "working" | "done" | "error"; text: string } | null;

export interface ThemeImagesProps {
  images: Readonly<Record<ThemeImageSpace, ThemeImageView | null>>;
  stamp: ThemeDraftStamp | null;
  /** Another write runs, or the screen is out of date: nothing is sent. */
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  onResult: (space: ThemeImageSpace, result: ThemeImageActionResult) => void;
  remove: (input: RemoveThemeImageInput) => Promise<ThemeImageActionResult>;
  /** The preview's light and dark modes (their --theme-* variables): each logo is seen on the ground it is for. */
  grounds: { light: CSSProperties; dark: CSSProperties };
  /** «Cargar la versión vigente», which a write that found the screen out of date gives the focus to. */
  reload: RefObject<HTMLButtonElement | null>;
  /** PR 7g-3: the assistant asks for the logos alone, with words of its own; without it, every space. */
  only?: { spaces: readonly ThemeImageSpace[]; heading: string; intro: string };
}

export function ThemeImages({ images, stamp, disabled, onBusy, onResult, remove, grounds, reload, only }: ThemeImagesProps) {
  return (
    <section aria-labelledby="theme-images" className="space-y-4">
      <h3 id="theme-images" className="text-sm font-semibold text-fg">
        {only?.heading ?? im.heading}
      </h3>
      <p className="text-xs text-fg-subtle">{only?.intro ?? im.intro}</p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {(only?.spaces ?? THEME_IMAGE_SPACES).map((space) => (
          <ImageSpace
            key={space}
            space={space}
            image={images[space]}
            stamp={stamp}
            disabled={disabled}
            onBusy={onBusy}
            onResult={onResult}
            remove={remove}
            reload={reload}
            ground={space === "logo_dark" ? grounds.dark : grounds.light}
          />
        ))}
      </div>
    </section>
  );
}

async function decoded(url: string): Promise<void> {
  const img = new Image();
  img.src = url;
  // The notice waits for the image; one that cannot be decoded here still says the draft changed.
  await img.decode().catch(() => undefined);
}

function ImageSpace({
  space,
  image,
  stamp,
  disabled,
  onBusy,
  onResult,
  remove,
  reload,
  ground,
}: Omit<ThemeImagesProps, "images" | "grounds" | "only"> & { space: ThemeImageSpace; image: ThemeImageView | null; ground: CSSProperties }) {
  const [status, setStatus] = useState<Status>(null);
  const [crop, setCrop] = useState<Crop | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const statusText = useRef<HTMLParagraphElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // The control a finished write gives the focus back to (WCAG 2.4.3): its own while it is there and enabled, else
  // «Elegir», else the words of what happened (the screen is out of date: nothing here can be used until it is loaded).
  const refocus = useRef<"input" | "remove" | "reload" | null>(null);
  const { label, seenIn, hint } = im.spaces[space];
  const limits = PURPOSE_LIMITS[SPACE_PURPOSE[space]];
  const labelId = `theme-image-${space}-label`;
  const hintId = `theme-image-${space}-hint`;
  const statusId = `theme-image-${space}-status`;
  const working = status?.kind === "working";

  useEffect(() => {
    const from = refocus.current;
    if (!from && !working) return;
    if (!working) refocus.current = null;
    // Only a focus the write took away comes back: one the person moved elsewhere meanwhile stays there (WCAG 3.2.2).
    const active = document.activeElement;
    if (active && active !== document.body && !box.current?.contains(active)) return;
    // PR 7g-2: the controls wait while the image is opened, sent or removed, so the focus waits on the space itself,
    // which a screen reader names; what happens is said by the live region, once.
    if (working) {
      box.current?.focus();
      return;
    }
    // Out of date: the editor's alert says it, beside the button that loads the theme as it is now.
    if (from === "reload" && reload.current) {
      reload.current.focus();
      return;
    }
    const control = [from === "remove" ? removeButton.current : null, input.current].find((element) => element && !element.disabled);
    (control ?? statusText.current)?.focus();
  }, [status, disabled, working, reload]);

  async function settle(from: "input" | "remove", result: ThemeImageActionResult) {
    if (result.success && result.data.image) await decoded(result.data.image.url);
    // One render: the editor takes the answer, the space says it and is enabled again, then the focus comes back.
    const stale = !result.success && result.stale === true;
    try {
      onResult(space, result);
      // A screen out of date is said once, by the editor's alert: this space says nothing more.
      setStatus(result.success ? { kind: "done", text: result.data.message } : stale ? null : { kind: "error", text: result.error });
    } finally {
      refocus.current = stale ? "reload" : from;
      onBusy(false);
    }
  }

  async function pick(file: File) {
    onBusy(true);
    setStatus({ kind: "working", text: im.opening });
    // The file is read from `file`: the input is cleared now, so the same file can be picked again.
    if (input.current) input.current.value = "";
    const opened = await openPicked(file);
    if ("error" in opened) return settle("input", { success: false, error: opened.error });
    if (opened.crop === null) return upload(file, null);
    setStatus(null);
    setCrop(opened.crop);
  }

  /** What the crop needs, null for an SVG, or why the file cannot be used. Nothing is sent. */
  async function openPicked(file: File): Promise<{ crop: Crop | null } | { error: string }> {
    try {
      const [{ inspectImage }, { ImageCrop }] = await Promise.all([import("@/lib/theme/image-prepare"), import("@/components/image-crop")]);
      const found = await inspectImage(file, limits);
      if ("error" in found) return { error: imageErrorText(found.error, limits) };
      return { crop: found.kind === "svg" ? null : { file: found.picture, image: { width: found.width, height: found.height }, Dialog: ImageCrop } };
    } catch {
      return { error: ie.notOpened };
    }
  }

  /** The crop was left: nothing was sent, and the focus goes back to «Subir». */
  function leaveCrop() {
    refocus.current = "input";
    setCrop(null);
    onBusy(false);
  }

  async function upload(file: Blob, area: CropArea | null) {
    setCrop(null);
    setStatus({ kind: "working", text: im.uploading });
    await settle("input", await uploaded(file, area));
  }

  /** The route's answer. Nothing has been sent while the modules load or the file is prepared; once the request has left, a lost answer is uncertain. */
  async function uploaded(file: Blob, area: CropArea | null): Promise<ThemeImageActionResult> {
    let request: { body: Blob; read: (status: number, body: unknown) => ThemeImageActionResult };
    try {
      const [{ prepareImage }, { readImageAnswer }] = await Promise.all([import("@/lib/theme/image-prepare"), import("@/lib/theme/theme-image-response")]);
      const prepared = await prepareImage(file, limits, area);
      if ("error" in prepared) return { success: false, error: imageErrorText(prepared.error, limits) };
      request = { body: prepared.blob, read: readImageAnswer };
    } catch {
      return { success: false, error: ie.notOpened };
    }
    const query = stamp ? `?${new URLSearchParams({ draft: stamp.id, updatedAt: stamp.updatedAt }).toString()}` : "";
    try {
      const response = await fetch(`/api/theme/images/${space}${query}`, {
        method: "PUT",
        body: request.body,
        headers: { "Content-Type": request.body.type },
        credentials: "same-origin",
        cache: "no-store",
      });
      const body: unknown = await response.json().catch(() => null);
      return request.read(response.status, body);
    } catch {
      // The request may have reached the server: the screen offers to load the draft as it is now.
      return { success: false, error: t.errors.uncertain, stale: true };
    }
  }

  async function drop() {
    onBusy(true);
    setStatus({ kind: "working", text: im.removing });
    const result = await remove({ draft: stamp && { id: stamp.id, updatedAt: stamp.updatedAt }, space }).catch(
      // The action may have run: as for an upload whose answer was lost.
      (): ThemeImageActionResult => ({ success: false, error: t.errors.uncertain, stale: true }),
    );
    await settle("remove", result);
  }

  return (
    <div ref={box} role="group" aria-labelledby={labelId} tabIndex={-1} className="space-y-2 rounded-lg border border-line p-3" data-theme-image={space}>
      <p id={labelId} className="text-sm font-medium text-fg">
        {label}
      </p>
      <div id={hintId} className="space-y-1 text-xs text-fg-subtle">
        <p>
          <SeenIn>{seenIn}</SeenIn>
        </p>
        <p>{hint}</p>
      </div>
      {/* The light logo and the login's background on the preview's light canvas, the dark logo on its dark canvas: as each will be seen. */}
      <div style={ground} className="flex h-24 items-center justify-center rounded-md border border-line bg-canvas">
        {image ? (
          // A signed link of this session (/api/files), valid for minutes: next/image would cache it.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={image.url} alt={im.preview(label)} width={image.width} height={image.height} className="max-h-20 w-auto max-w-full object-contain" />
        ) : (
          <p className="text-xs text-fg-muted">{im.empty}</p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="relative inline-flex min-h-11 cursor-pointer items-center rounded-md border border-control bg-surface px-3 text-sm font-medium text-fg focus-within:ring-2 focus-within:ring-focus has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50">
          {im.chooseShort}
          <input
            ref={input}
            type="file"
            aria-label={im.choose(label)}
            accept="image/png,image/webp,image/svg+xml,image/jpeg"
            className="sr-only"
            disabled={disabled}
            aria-describedby={status?.kind === "error" ? `${hintId} ${statusId}` : hintId}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void pick(file);
            }}
          />
        </label>
        {image && (
          <Button
            ref={removeButton}
            variant="secondary"
            aria-label={im.remove(label)}
            disabled={disabled}
            loading={working && status?.text === im.removing}
            onClick={() => void drop()}
          >
            {im.removeShort}
          </Button>
        )}
      </div>
      <p
        ref={statusText}
        id={statusId}
        tabIndex={-1}
        aria-live="polite"
        className={`min-h-5 rounded-md text-sm ${status?.kind === "error" ? "text-danger-fg" : "text-fg-muted"}`}
      >
        {status?.text}
      </p>
      {crop && <crop.Dialog file={crop.file} image={crop.image} space={space} onUse={(area) => void upload(crop.file, area)} onCancel={leaveCrop} />}
    </div>
  );
}
