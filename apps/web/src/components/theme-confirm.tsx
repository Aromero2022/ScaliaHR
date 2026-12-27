"use client";

import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { messages } from "@/lib/i18n/es-MX";

const t = messages.themeManager;

export type ThemeDialogState = { kind: "publish" } | { kind: "reset" } | { kind: "discard" } | { kind: "restore"; id: string; version: number } | null;

/**
 * The confirmations of «Tema» (PR 7c, 7d), which its assistant asks too (their own module since PR 7g-3). `replaces`:
 * a published version is in use, so publishing or restoring retires it; without one the dialog does not say so (PR
 * 7g-3 and 7g-4).
 * `children`: what publishing changes besides what the screen shows.
 */
export function ThemeConfirmDialog({
  state,
  replaces,
  busy,
  onClose,
  onConfirm,
  children,
}: {
  state: ThemeDialogState;
  replaces: boolean;
  busy: boolean;
  onClose: () => void;
  onConfirm: (state: NonNullable<ThemeDialogState>) => void;
  children?: ReactNode;
}) {
  // PR 7e-1: while the dialog closes, it keeps the text it was opened with, not the publish dialog's.
  const [shown, setShown] = useState<NonNullable<ThemeDialogState> | null>(state);
  if (state !== null && state !== shown) setShown(state);
  const view = state ?? shown;
  const text =
    view?.kind === "restore"
      ? { ...t.restoreDialog, title: t.restoreDialog.title(view.version), body: replaces ? t.restoreDialog.body : t.restoreDialog.firstBody }
      : view?.kind === "reset"
        ? t.resetDialog
        : view?.kind === "discard"
          ? t.discardDialog
          : { ...t.publishDialog, body: replaces ? t.publishDialog.body : t.publishDialog.firstBody };
  return (
    <Dialog open={state !== null} onClose={onClose} title={text.title} busy={busy}>
      <div className="space-y-5">
        <div className="space-y-2 text-sm text-fg-muted">
          <p>{text.body}</p>
          {view?.kind === "publish" && children}
        </div>
        <div className="flex flex-wrap gap-3 pt-1">
          <Button
            variant={view?.kind === "reset" || view?.kind === "discard" ? "danger" : "primary"}
            className="flex-1"
            loading={busy}
            onClick={() => state && onConfirm(state)}
          >
            {text.submit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {t.cancel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
