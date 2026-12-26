import "server-only";
import { signedFileUrl } from "@/lib/storage/signed-link";
import type { ThemeImageSpace } from "./image-spaces";
import type { ThemeImageView } from "./theme-input";
import type { ThemeVersionRow } from "./theme-read";

/**
 * D18 (Phase 11, PR 7e-1; its own module since PR 7g-3, for «Tema» and its assistant): the images of a version with
 * links signed for this session. Throws FileLinkUnavailable in a deployment without the link secret.
 */
export function signedThemeImages(
  version: ThemeVersionRow | null,
  session: { tenantId: string; authUid: string },
): Record<ThemeImageSpace, ThemeImageView | null> {
  const signed = (space: ThemeImageSpace): ThemeImageView | null => {
    const image = version?.images[space] ?? null;
    return image && { ...image, url: signedFileUrl({ ...session, fileId: image.fileId }) };
  };
  return {
    logo_light: signed("logo_light"),
    logo_dark: signed("logo_dark"),
    // PR 7e-2a: the tab's icon.
    favicon: signed("favicon"),
    login_background: signed("login_background"),
    // PR 7f-2: Glass's background, shown in the field and in the preview's Glass.
    glass_background: signed("glass_background"),
  };
}
