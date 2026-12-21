"use client";

import { useRef, useState, type CSSProperties } from "react";
import { Button } from "@/components/ui/button";
import { messages } from "@/lib/i18n/es-MX";
import { PURPOSE_LIMITS } from "@/lib/storage/purposes";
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
const t = messages.themeManager;
const im = t.images;
const ie = t.imageErrors;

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
}

export function ThemeImages({ images, stamp, disabled, onBusy, onResult, remove, grounds }: ThemeImagesProps) {
  return (
    <section aria-labelledby="theme-images" className="space-y-4">
      <h3 id="theme-images" className="text-sm font-semibold text-fg">
        {im.heading}
      </h3>
      <p className="text-xs text-fg-subtle">{im.intro}</p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {THEME_IMAGE_SPACES.map((space) => (
          <ImageSpace
            key={space}
            space={space}
            image={images[space]}
            stamp={stamp}
            disabled={disabled}
            onBusy={onBusy}
            onResult={onResult}
            remove={remove}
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
  ground,
}: Omit<ThemeImagesProps, "images" | "grounds"> & { space: ThemeImageSpace; image: ThemeImageView | null; ground: CSSProperties }) {
  const [status, setStatus] = useState<Status>(null);
  const input = useRef<HTMLInputElement>(null);
  const { label, hint } = im.spaces[space];
  const hintId = `theme-image-${space}-hint`;
  const statusId = `theme-image-${space}-status`;
  const working = status?.kind === "working";

  async function settle(result: ThemeImageActionResult) {
    if (result.success && result.data.image) await decoded(result.data.image.url);
    onResult(space, result);
    setStatus(result.success ? { kind: "done", text: result.data.message } : { kind: "error", text: result.error });
  }

  async function upload(file: File) {
    onBusy(true);
    setStatus({ kind: "working", text: im.uploading });
    try {
      const { prepareImage } = await import("@/lib/theme/image-prepare");
      const prepared = await prepareImage(file, PURPOSE_LIMITS[SPACE_PURPOSE[space]]);
      if ("error" in prepared) {
        setStatus({ kind: "error", text: ie[prepared.error] });
        return;
      }
      const query = stamp ? `?${new URLSearchParams({ draft: stamp.id, updatedAt: stamp.updatedAt }).toString()}` : "";
      const response = await fetch(`/api/theme/images/${space}${query}`, {
        method: "PUT",
        body: prepared.blob,
        headers: { "Content-Type": prepared.blob.type },
        credentials: "same-origin",
        cache: "no-store",
      });
      const body: unknown = await response.json().catch(() => null);
      const { readImageAnswer } = await import("@/lib/theme/theme-image-response");
      await settle(readImageAnswer(response.status, body));
    } catch {
      // The request may have reached the server: the screen offers to load the draft as it is now.
      await settle({ success: false, error: t.errors.uncertain, stale: true });
    } finally {
      if (input.current) input.current.value = "";
      onBusy(false);
    }
  }

  async function drop() {
    onBusy(true);
    setStatus({ kind: "working", text: im.removing });
    try {
      await settle(await remove({ draft: stamp && { id: stamp.id, updatedAt: stamp.updatedAt }, space }));
    } catch {
      await settle({ success: false, error: t.errors.uncertain, stale: true });
    } finally {
      onBusy(false);
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-line p-3" data-theme-image={space}>
      <p className="text-sm font-medium text-fg">{label}</p>
      <p id={hintId} className="text-xs text-fg-subtle">
        {hint}
      </p>
      {/* The light logo on the preview's light canvas, the dark one on its dark canvas: as each will be seen. */}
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
        <label className="inline-flex min-h-11 cursor-pointer items-center rounded-md border border-control bg-surface px-3 text-sm font-medium text-fg focus-within:ring-2 focus-within:ring-focus has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50">
          {im.choose(label)}
          <input
            ref={input}
            type="file"
            accept="image/png,image/webp,image/svg+xml,image/jpeg"
            className="sr-only"
            disabled={disabled}
            aria-describedby={`${hintId} ${statusId}`}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void upload(file);
            }}
          />
        </label>
        {image && (
          <Button variant="secondary" disabled={disabled} loading={working && status?.text === im.removing} onClick={() => void drop()}>
            {im.remove(label)}
          </Button>
        )}
      </div>
      <p id={statusId} aria-live="polite" className={`min-h-5 text-sm ${status?.kind === "error" ? "text-danger-fg" : "text-fg-muted"}`}>
        {status?.text}
      </p>
    </div>
  );
}
