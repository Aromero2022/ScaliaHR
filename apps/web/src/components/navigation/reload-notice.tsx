"use client";

import { useEffect, useRef } from "react";
import { useToast } from "@/components/ui/toast";
import { hasPendingNotice } from "@/lib/navigation/full-reload";

/**
 * D59 (PR 7): after a full reload that a saved change asked for (fullReload),
 * the focus goes to the page's content (#contenido, the skip link's target)
 * and then the toast says what was saved (4.1.3), instead of a message torn
 * down mid-sentence by the reload.
 *
 * D68 (PR 6a): the notice is looked for once, when the page has loaded. The
 * toast context once changed whenever the layout rendered again, which ran
 * this effect again (it holds one value since D51's Phase 11 amendment; the
 * guard stays); an action that revalidates (revalidateTag) renders it in the
 * page that is about to unload, and that page must not take the notice
 * fullReload has just left for the next load.
 *
 * D70 (Phase 11): the notice is the destination's (takePendingNotice): the page
 * that left it never says it, even when it renders the destination itself
 * before it unloads. It is said once the destination's whole document has been
 * parsed (readyState past "loading", else DOMContentLoaded: the streamed parts
 * included), so the toast's time starts on that page. The focus goes to the content only if nothing has it
 * yet: the notice never takes it from where the person already is. Its check
 * (zod) loads only when something waits under the notice's key, so a page with
 * nothing to say loads none of it; a layout that left before it loaded takes
 * nothing, and a check that cannot load loses only the toast (its error goes
 * to the console, unhandled).
 */
export function ReloadNotice() {
  const toast = useToast();
  const looked = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const say = () => {
      looked.current = true;
      if (!hasPendingNotice()) return;
      void import("@/lib/navigation/pending-notice").then(({ takePendingNotice }) => {
        if (!mounted.current) return;
        const notice = takePendingNotice();
        if (notice === null) return;
        const focused = document.activeElement;
        if (!focused || focused === document.body) document.getElementById("contenido")?.focus({ preventScroll: true });
        toast.success(notice);
      });
    };
    const leave = () => {
      mounted.current = false;
      document.removeEventListener("DOMContentLoaded", say);
    };
    if (looked.current) return leave;
    if (document.readyState !== "loading") say();
    else document.addEventListener("DOMContentLoaded", say, { once: true });
    return leave;
  }, [toast]);
  return null;
}
