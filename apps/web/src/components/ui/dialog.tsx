"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { messages } from "@/lib/i18n/es-MX";

// D43: every modal is the native <dialog> opened with showModal(). The browser
// keeps the focus inside (and Tab wraps from its last control to its first,
// D63 PR 2a), closes it with Esc (a "close" event), makes the rest
// of the page inert and gives the focus back to the element that opened it.
// The title names it (aria-labelledby). Content renders only while open, so a
// form starts empty each time. What is inside a Dialog is its own view for the
// one-primary rule. D59 (PR 5): `busy` keeps it open while what it started
// runs (the close button waits and Esc does nothing), so its result, an error
// above all, is never shown to a view that is gone. D68 (PR 6e-1):
// `dismissible={false}` leaves its own button as the only way out (no X, and
// Esc does nothing), for a view that shows something once.

const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";

/**
 * The controls Tab stops at inside `root`, in order: not disabled, not with a
 * negative tabindex, not hidden, and of a group of radios only the one Tab
 * reaches (the checked one, when there is one).
 */
function tabStops(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => {
    if (el.tabIndex < 0 || el.matches(":disabled") || el.closest("[hidden], [inert]")) return false;
    if (typeof el.checkVisibility === "function" && !el.checkVisibility()) return false;
    if (el instanceof HTMLInputElement && el.type === "radio" && el.name && !el.checked) {
      const group = [...root.querySelectorAll<HTMLInputElement>("input[type=radio]")].filter((r) => r.name === el.name);
      if (group.some((r) => r.checked)) return false;
    }
    return true;
  });
}

export function Dialog({
  open,
  onClose,
  title,
  busy = false,
  dismissible = true,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  busy?: boolean;
  dismissible?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  // Set when the parent already heard of this closing (Esc, the X, or the parent closed it): the «close»
  // event that follows tells it nothing new, so onClose runs once per closing.
  const closingHandled = useRef(false);

  // Esc and the X: the modal closes first, then the parent hears it at once. Closed first, so the focus
  // the parent gives back in onClose lands (the page is inert while the modal is open); at once, so its
  // button opens the dialog again without waiting for the late «close» event.
  const closeNow = () => {
    if (busy || !dismissible) return;
    closingHandled.current = true;
    if (ref.current?.open) ref.current.close();
    onClose();
  };

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      closingHandled.current = false;
      dialog.showModal();
    }
    if (!open && dialog.open) {
      closingHandled.current = true;
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      // The native «close» event comes as a task after close(): if the dialog opened again meanwhile
      // (Esc, then its button at once), that late event belongs to the earlier closing and is ignored.
      onClose={() => {
        if (closingHandled.current) {
          closingHandled.current = false;
          return;
        }
        if (ref.current?.open) return;
        // Not dismissible: a second Esc the page could not hold back closed it natively; it opens again, so what
        // it shows once is not lost.
        if (!dismissible && open) {
          ref.current?.showModal();
          return;
        }
        onClose();
      }}
      onCancel={(e) => {
        e.preventDefault();
        closeNow();
      }}
      // Also on the key itself: with the focused button disabled while busy, a second Esc may not be cancelable.
      onKeyDown={(e) => {
        if ((busy || !dismissible) && e.key === "Escape") e.preventDefault();
        // D63 (PR 2a), «Copy dialog focus»: past its last control a native modal sends Tab to the browser's own
        // interface, one press in five in a dialog of four controls. The focus stays in the dialog instead, as
        // the APG modal dialog pattern asks: from the last control to the first, Shift+Tab from the first to the last.
        if (e.key !== "Tab" || !ref.current) return;
        const stops = tabStops(ref.current);
        if (stops.length === 0) return;
        const [first, last] = [stops[0], stops[stops.length - 1]];
        const wrapTo = e.shiftKey ? (document.activeElement === first ? last : null) : document.activeElement === last ? first : null;
        if (!wrapTo) return;
        e.preventDefault();
        wrapTo.focus();
      }}
      className="m-auto max-h-[85dvh] w-[min(100%-2rem,32rem)] overflow-y-auto rounded-xl border border-line bg-surface p-0 text-fg shadow-2xl backdrop:bg-overlay"
    >
      {open && (
        <>
          <div className="flex items-center justify-between gap-4 border-b border-line px-6 py-3">
            <h2 id={titleId} className="text-lg font-semibold text-fg">
              {title}
            </h2>
            {dismissible && (
              <button
                type="button"
                onClick={closeNow}
                disabled={busy}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-fg-muted transition hover:bg-surface-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
              >
                <svg aria-hidden="true" focusable="false" className="h-5 w-5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
                <span className="sr-only">{messages.common.close}</span>
              </button>
            )}
          </div>
          <div className="px-6 py-5">{children}</div>
        </>
      )}
    </dialog>
  );
}
