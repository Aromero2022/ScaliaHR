"use client";

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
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
// PR 7e-2a: the favicon is a space too. From the review of PR 166: a field is
// described by its status only while that is an error; a write that finds the
// screen out of date says so once, in the editor's alert, and the focus goes
// to «Cargar la versión vigente» (the space's own region stays quiet); and the
// status text carries the radius token, so its focus ring is drawn whole.
// PR 7f-2: Glass's background is a space too; the fields are THEME_IMAGE_SPACES, in its order.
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
  /** «Cargar la versión vigente», which a write that found the screen out of date gives the focus to. */
  reload: RefObject<HTMLButtonElement | null>;
}

export function ThemeImages({ images, stamp, disabled, onBusy, onResult, remove, grounds, reload }: ThemeImagesProps) {
  return (
    <section aria-labelledby="theme-images" className="space-y-4">
      <h3 id="theme-images" className="text-sm font-semibold text-fg">
        {im.heading}
      </h3>
      <p className="text-xs text-fg-subtle">{im.intro}</p>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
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
}: Omit<ThemeImagesProps, "images" | "grounds"> & { space: ThemeImageSpace; image: ThemeImageView | null; ground: CSSProperties }) {
  const [status, setStatus] = useState<Status>(null);
  const input = useRef<HTMLInputElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const statusText = useRef<HTMLParagraphElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // The control a finished write gives the focus back to (WCAG 2.4.3): its own while it is there and enabled, else
  // «Elegir», else the words of what happened (the screen is out of date: nothing here can be used until it is loaded).
  const refocus = useRef<"input" | "remove" | "reload" | null>(null);
  const { label, hint } = im.spaces[space];
  const hintId = `theme-image-${space}-hint`;
  const statusId = `theme-image-${space}-status`;
  const working = status?.kind === "working";

  useEffect(() => {
    const from = refocus.current;
    if (!from || working) return;
    refocus.current = null;
    // Only a focus the write took away comes back: one the person moved elsewhere meanwhile stays there (WCAG 3.2.2).
    const active = document.activeElement;
    if (active && active !== document.body && !box.current?.contains(active)) return;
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

  async function upload(file: File) {
    onBusy(true);
    setStatus({ kind: "working", text: im.uploading });
    // The file is read from `file`: the input is cleared now, so the same file can be picked again.
    if (input.current) input.current.value = "";
    await settle("input", await uploaded(file));
  }

  /** The route's answer. Nothing has been sent while the modules load or the file is prepared; once the request has left, a lost answer is uncertain. */
  async function uploaded(file: File): Promise<ThemeImageActionResult> {
    let request: { body: Blob; read: (status: number, body: unknown) => ThemeImageActionResult };
    try {
      const [{ prepareImage }, { readImageAnswer }] = await Promise.all([import("@/lib/theme/image-prepare"), import("@/lib/theme/theme-image-response")]);
      const prepared = await prepareImage(file, PURPOSE_LIMITS[SPACE_PURPOSE[space]]);
      if ("error" in prepared) return { success: false, error: ie[prepared.error] };
      request = { body: prepared.blob, read: readImageAnswer };
    } catch {
      return { success: false, error: ie.failed };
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
    <div ref={box} className="space-y-2 rounded-lg border border-line p-3" data-theme-image={space}>
      <p className="text-sm font-medium text-fg">{label}</p>
      <p id={hintId} className="text-xs text-fg-subtle">
        {hint}
      </p>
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
          {im.choose(label)}
          <input
            ref={input}
            type="file"
            accept="image/png,image/webp,image/svg+xml,image/jpeg"
            className="sr-only"
            disabled={disabled}
            aria-describedby={status?.kind === "error" ? `${hintId} ${statusId}` : hintId}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void upload(file);
            }}
          />
        </label>
        {image && (
          <Button ref={removeButton} variant="secondary" disabled={disabled} loading={working && status?.text === im.removing} onClick={() => void drop()}>
            {im.remove(label)}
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
    </div>
  );
}
