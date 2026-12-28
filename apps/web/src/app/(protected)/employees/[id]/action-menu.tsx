"use client";

import { useState, useRef, useId, useTransition } from "react";
import ActionModal, { ACTION_TITLES, type ActionKind } from "@/components/action-modal";
import { Button } from "@/components/ui/button";
import { ExpandIcon, JobIcon, PayIcon, PersonIcon } from "@/components/ui/icons";
import { BASE_EC_FORM_CONFIGS } from "@/lib/ec/form-config";
import { NO_FORM_ACCESS } from "@/lib/ec/field-access";
import { loadActionOptions, type ActionOptions } from "./actions";

const NO_OPTIONS: ActionOptions = {
  positions: [],
  departments: [],
  jobClassifications: [],
  managers: [],
  locations: [],
  employeeName: "",
  picklists: {},
  current: {},
  currentJob: null,
  currentPay: null,
  currentPersonal: null,
  access: NO_FORM_ACCESS,
  configs: BASE_EC_FORM_CONFIGS,
  periods: { job: null, compensation: null, personal: null },
};

const actions = [
  { key: "job" as const, label: ACTION_TITLES.job, icon: JobIcon },
  { key: "compensation" as const, label: ACTION_TITLES.compensation, icon: PayIcon },
  { key: "personal" as const, label: ACTION_TITLES.personal, icon: PersonIcon },
];

/**
 * 9c PR 6b: the menu button pattern of ARIA. The button says it opens a menu
 * (aria-haspopup, aria-expanded, aria-controls); Enter, Space or Down open it
 * on the first option and Up on the last; the arrows, Home and End move
 * between options; Esc closes it and gives the focus back to the button; Tab,
 * a click outside or the focus leaving it close it. While the dialog's lists
 * load, the button shows its loading state (aria-busy) and takes no second
 * click.
 * `today` is the tenant's date (YYYY-MM-DD), computed on the server (D42).
 */
export default function ActionMenu({ employeeId, today }: { employeeId: string; today: string }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [modalAction, setModalAction] = useState<ActionKind | null>(null);
  const [options, setOptions] = useState<ActionOptions | null>(null);
  // D45: why the lists could not be loaded; the dialog shows it and does not send.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();
  const containerRef = useRef<HTMLDivElement>(null);
  // 9c PR 6a: the dialog opens from a menu item that is gone once it closes; the focus goes back here.
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const buttonId = useId();
  const menuId = useId();

  function openMenu(focusIndex: number) {
    setMenuOpen(true);
    // The items exist after this render; focus the one asked for.
    requestAnimationFrame(() => itemRefs.current.at(focusIndex)?.focus());
  }

  function closeMenu(returnFocus: boolean) {
    setMenuOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }

  function onTriggerKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openMenu(0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      openMenu(-1);
    }
  }

  function onMenuKeyDown(e: React.KeyboardEvent<HTMLUListElement>) {
    const items = itemRefs.current.filter((item): item is HTMLButtonElement => item !== null);
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const move = (index: number) => items.at(index % items.length)?.focus();
    if (e.key === "ArrowDown") move(current + 1);
    else if (e.key === "ArrowUp") move(current - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(-1);
    else if (e.key === "Escape") closeMenu(true);
    else if (e.key === "Tab") {
      closeMenu(false);
      return;
    } else return;
    e.preventDefault();
  }

  // The focus left the button and the menu (Tab from the button, a click elsewhere, another window).
  function onBlur(e: React.FocusEvent<HTMLDivElement>) {
    if (!containerRef.current?.contains(e.relatedTarget as Node | null)) setMenuOpen(false);
  }

  function choose(action: ActionKind) {
    closeMenu(true);
    if (options) {
      setModalAction(action);
      return;
    }
    // D45: read on the server (zod, rate limit, can(), safeError); retried on the next open if it failed. PR B
    // of PR 127: the values in force today, the dialog's first date (it reads another date's itself).
    startLoading(async () => {
      const result = await loadActionOptions({ employeeId, on: today });
      if (result.success) {
        setOptions(result.data);
        setLoadError(null);
      } else {
        setLoadError(result.error);
      }
      setModalAction(action);
    });
  }

  return (
    <>
      <div className="relative" ref={containerRef} onBlur={onBlur}>
        <Button
          ref={triggerRef}
          id={buttonId}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuId}
          loading={loading}
          onClick={() => (menuOpen ? closeMenu(false) : openMenu(0))}
          onKeyDown={onTriggerKeyDown}
        >
          Tomar Acción
          <ExpandIcon className={`h-4 w-4 transition-transform ${menuOpen ? "rotate-180" : ""}`} />
        </Button>

        <ul
          id={menuId}
          role="menu"
          aria-labelledby={buttonId}
          hidden={!menuOpen}
          onKeyDown={onMenuKeyDown}
          className="absolute right-0 z-10 mt-2 w-64 rounded-xl border border-line bg-surface-raised py-1 shadow-lg"
        >
          {actions.map((a, index) => (
            <li key={a.key} role="none">
              <button
                ref={(el) => {
                  itemRefs.current[index] = el;
                }}
                type="button"
                role="menuitem"
                tabIndex={-1}
                onClick={() => choose(a.key)}
                className="flex min-h-11 w-full items-center gap-3 px-4 text-left text-sm text-fg transition hover:bg-surface-hover focus:bg-surface-hover"
              >
                <a.icon className="h-4 w-4 text-fg-muted" />
                {a.label}
              </button>
            </li>
          ))}
        </ul>
      </div>

      <ActionModal
        action={modalAction && (options || loadError) ? modalAction : null}
        onClose={() => {
          setModalAction(null);
          triggerRef.current?.focus();
        }}
        employeeId={employeeId}
        today={today}
        employeeName={(options ?? NO_OPTIONS).employeeName}
        positions={(options ?? NO_OPTIONS).positions}
        departments={(options ?? NO_OPTIONS).departments}
        jobClassifications={(options ?? NO_OPTIONS).jobClassifications}
        managers={(options ?? NO_OPTIONS).managers}
        locations={(options ?? NO_OPTIONS).locations}
        currentJob={(options ?? NO_OPTIONS).currentJob}
        currentPay={(options ?? NO_OPTIONS).currentPay}
        currentPersonal={(options ?? NO_OPTIONS).currentPersonal}
        loadError={options ? null : loadError}
        picklists={(options ?? NO_OPTIONS).picklists}
        currentCodes={(options ?? NO_OPTIONS).current}
        configs={(options ?? NO_OPTIONS).configs}
        access={(options ?? NO_OPTIONS).access}
        periods={(options ?? NO_OPTIONS).periods}
      />
    </>
  );
}
