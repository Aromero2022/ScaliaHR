import type { CSSProperties } from "react";
import { cssUrl } from "@/lib/theme/css-url";
import type { GlassVariant } from "@/lib/theme/glass-variant";

/**
 * D18 (Phase 11): Glass's background inside a picture of the theme (globals.css, [data-glass-preview]): the image, or
 * the theme's gradient without one, under its veil, and with «Panel» the pane over a blurred copy. In one place since
 * PR 7g-4: the editor's preview (theme-manager.tsx) and the assistant's pictures (theme-samples.tsx) draw it, each
 * inside its own [data-glass-preview]. Not the page's own layer (glass-background.ts).
 */
export function GlassPreviewBackdrop({ photo, variant }: { photo: string | null; variant: GlassVariant }) {
  const style = photo === null ? undefined : ({ "--glass-photo": cssUrl(photo) } as CSSProperties);
  return (
    <div data-glass-preview-backdrop>
      <div data-glass-preview-image style={style} />
      <div data-glass-preview-veil />
      {variant === "panel" && (
        <div data-glass-preview-frost>
          <div data-glass-preview-image style={style} />
          <div data-glass-preview-veil />
          <div data-glass-preview-pane />
        </div>
      )}
    </div>
  );
}
