"use client";

import { useEffect, useState } from "react";

/**
 * PR 7f-2 (its own hook since PR 7g-2, so the assistant of the 7g-3 can show it too): Glass's background as the preview
 * draws it, a blob address made from its signed link, read while the link is fresh. Without it (no `url`, still
 * loading, or a read that failed) `photo` is null and the preview shows the theme's gradient, as the app does without
 * the image.
 */
export function useGlassPhoto(url: string | null): { photo: string | null; failed: boolean } {
  const [read, setRead] = useState<{ url: string; blob: string | null } | null>(null);
  useEffect(() => {
    if (url === null) return;
    let current = true;
    let blob: string | null = null;
    const reading = new AbortController();
    // A read that failed is said under the preview's heading (previewGlassFailed): the field above may well show
    // the image while the samples show the gradient. A read that was dropped (the image changed, the page was
    // left) says nothing.
    const failed = () => {
      if (current) setRead({ url, blob: null });
    };
    void fetch(url, { credentials: "same-origin", signal: reading.signal })
      .then(async (response) => {
        if (!response.ok) return failed();
        const body = await response.blob();
        // A session that ended since the page was drawn is sent to /login, which answers 200 with a page.
        if (!body.type.startsWith("image/")) return failed();
        if (!current) return;
        blob = URL.createObjectURL(body);
        setRead({ url, blob });
      })
      .catch(failed);
    return () => {
      current = false;
      reading.abort();
      if (blob !== null) URL.revokeObjectURL(blob);
    };
  }, [url]);
  // Only the shown image's read: a removed or replaced image's is not drawn, and its failure is not said.
  const shown = read !== null && read.url === url ? read : null;
  return { photo: shown?.blob ?? null, failed: shown !== null && shown.blob === null };
}
