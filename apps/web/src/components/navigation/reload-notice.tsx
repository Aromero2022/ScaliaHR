"use client";

import { useEffect, useRef } from "react";
import { useToast } from "@/components/ui/toast";
import { takeReloadNotice } from "@/lib/navigation/full-reload";

/**
 * D59 (PR 7): after a full reload that a saved change asked for (fullReload),
 * the focus goes to the page's content (#contenido, the skip link's target)
 * and then the toast says what was saved (4.1.3), instead of a message torn
 * down mid-sentence by the reload.
 *
 * D68 (PR 6a): the notice is looked for once, when the page has loaded. The
 * toast context is a new object whenever the layout renders again, which runs
 * this effect again; an action that revalidates (revalidateTag) renders it in
 * the page that is about to unload, and that page must not take the notice
 * fullReload has just left for the next load.
 */
export function ReloadNotice() {
  const toast = useToast();
  const looked = useRef(false);
  useEffect(() => {
    if (looked.current) return;
    looked.current = true;
    const notice = takeReloadNotice();
    if (notice === null) return;
    document.getElementById("contenido")?.focus();
    toast.success(notice);
  }, [toast]);
  return null;
}
