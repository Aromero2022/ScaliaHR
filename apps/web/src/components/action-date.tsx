"use client";

import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { loadActionOptions, type ActionOptions } from "@/app/(protected)/employees/[id]/actions";
import { messages } from "@/lib/i18n/es-MX";

// PR B of PR 127 (D73): a change may start in the middle of the person's history, and it carries what is in
// force on ITS date. So the "Tomar Acción" dialog shows the values in force on its effective date: when the
// date changes it reads them again (loadActionOptions with the date, on the server), never on opening (the
// dialog opens with today's), and what the person already typed stays.

/** How long the dialog waits after the date changes before it reads the values in force on it. */
export const RELOAD_DELAY_MS = 400;

// A date the person finished typing: while a year is typed a date input yields 0002-…, 0020-… and 0202-…, so a
// year that starts with 0 is not read (nor announced).
const WHOLE_DATE = /^[1-9]\d{3}-\d{2}-\d{2}$/;

export interface OptionsOnDate {
  /** The date the values shown are in force on. */
  on: string;
  /** The options read for `on`; null: the ones the dialog opened with (today's). */
  options: ActionOptions | null;
  /** The date in the field is `on`: the values shown are the ones in force on it. Otherwise nothing can be sent. */
  onFieldDate: boolean;
  /** A read for the date in the field is on its way; nothing can be sent until it answers. */
  reloading: boolean;
  /** Why the values on the date in the field could not be read; nothing can be sent until they are. */
  error: string | null;
  /** The date field's value changed; a whole date (YYYY-MM-DD) other than `on` is read after a pause, and any change drops a read on its way. */
  dateChanged: (value: string) => void;
}

export function useOptionsOnDate(employeeId: string, today: string): OptionsOnDate {
  const [loaded, setLoaded] = useState<{ on: string; options: ActionOptions | null }>({ on: today, options: null });
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The date field's value: a date still being typed (or emptied) is not read, and the values shown are not its.
  const [inField, setInField] = useState(today);
  // Each read's number: the answer for a date the person has already left is dropped.
  const latest = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  function dateChanged(value: string) {
    setInField(value);
    clearTimeout(timer.current);
    const read = ++latest.current;
    // A new date drops the read on its way and the error of the one before.
    setError(null);
    if (!WHOLE_DATE.test(value) || value === loaded.on) {
      // Back on the date shown, or a date still being typed (or emptied): nothing to read.
      setReloading(false);
      return;
    }
    setReloading(true);
    timer.current = setTimeout(async () => {
      let result: Awaited<ReturnType<typeof loadActionOptions>> | null;
      try {
        result = await loadActionOptions({ employeeId, on: value });
      } catch {
        // The action threw (network failure, server crash).
        result = null;
      }
      if (read !== latest.current) return;
      setReloading(false);
      if (result?.success) {
        setLoaded({ on: value, options: result.data });
        setError(null);
      } else {
        // The server's message carries its request id (D45).
        setError(result ? result.error : messages.ecFields.reloadFailed);
      }
    }, RELOAD_DELAY_MS);
  }

  return { on: loaded.on, options: loaded.options, onFieldDate: inField === loaded.on, reloading, error, dateChanged };
}

/**
 * What the person changed in a form's fields, kept when the form shows the values in force on another date
 * (ROADMAP: «sin perder lo que la persona ya escribió»). `starts` is each field's value as the form starts it
 * on the date shown; a field set back to it is no longer an edit. Fields outside `starts` (the date, the
 * reason) are the form's own and never remounted.
 */
export function useKeptEdits(starts: Readonly<Record<string, string>>) {
  const [edited, setEdited] = useState<Readonly<Record<string, string>>>({});
  function onChange(event: FormEvent<HTMLFormElement>) {
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement) || !Object.hasOwn(starts, target.name)) return;
    const { name, value } = target;
    setEdited((prev) => {
      if (value !== starts[name]) return { ...prev, [name]: value };
      const next = { ...prev };
      delete next[name];
      return next;
    });
  }
  /** The value a field starts with: the person's edit, or the value in force on the date shown. */
  const value = (name: string): string | undefined => edited[name] ?? starts[name];
  return { onChange, value };
}

/**
 * The fields shown are mounted again when the date shown changes (they start from other values); the one that
 * had the focus gets it back, so it is not lost to the page (WCAG 2.4.3).
 */
export function useFocusKept(formRef: RefObject<HTMLFormElement | null>, on: string) {
  const focused = useRef<string | null>(null);
  useEffect(() => {
    const name = focused.current;
    if (!name || document.activeElement !== document.body) return;
    const element = formRef.current?.elements.namedItem(name);
    if (element instanceof HTMLElement) element.focus();
  }, [formRef, on]);
  /** The form's onFocus: remembers the field that has the focus. */
  return (event: FormEvent<HTMLFormElement>) => {
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) focused.current = target.name || null;
  };
}

/**
 * Says, politely, that the values on another date are loading and then that they arrived (with until when the
 * change applies). It stays in the page and only its text changes (4.1.3); the date field shows the same to the eye.
 */
export function DateStatus({ text }: { text: string }) {
  return (
    <p role="status" className="sr-only">
      {text}
    </p>
  );
}

/**
 * Why nothing can be sent yet, next to the button that sends it: a disabled button cannot take the focus to say
 * it, and the date field that shows the same may be out of view or on another step. Not a live region:
 * DateStatus already announces it.
 */
export function HeldReason({ text }: { text: string | undefined }) {
  return text ? <p className="text-xs text-fg-subtle">{text}</p> : null;
}
