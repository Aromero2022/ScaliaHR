"use client";

import { useEffect } from "react";
import { useToast } from "@/components/ui/toast";
import { takeReloadNotice } from "@/lib/navigation/full-reload";

/**
 * D59 (PR 7): after a full reload that a saved change asked for (fullReload),
 * the focus goes to the page's content (#contenido, the skip link's target)
 * and then the toast says what was saved (4.1.3), instead of a message torn
 * down mid-sentence by the reload.
 */
export function ReloadNotice() {
  const toast = useToast();
  useEffect(() => {
    const notice = takeReloadNotice();
    if (notice === null) return;
    document.getElementById("contenido")?.focus();
    toast.success(notice);
  }, [toast]);
  return null;
}
