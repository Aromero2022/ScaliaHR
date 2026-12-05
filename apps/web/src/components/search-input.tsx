"use client";

import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";

// Phase 11, PR 0: a visible label of its own (WCAG 3.3.2 and 1.3.1; the
// placeholder is only a hint), and a search of the person's that answers late
// never replaces a newer one, in the field or in the results.
// - The field: the input pushes its term to the URL after `debounceMs`; the
//   URL then comes back through useSearchParams. It takes the URL's value only
//   when the URL changed from outside (back, forward, a link): while a term
//   waits for its debounce, or when one of the terms this input sent arrives,
//   what was typed stays.
// - The results: one search in flight at a time. Two navigations to the same
//   path with different search params can mix in Next's router (its prefetch
//   cache matches an entry by path alone, «aliased», in prefetch-cache-utils.js
//   of Next 15.5 outside development builds, here the first search's entry
//   while its answer is in flight), and the older
//   answer could land last (table.spec.ts holds one back and saw it). A term
//   typed while a search is in flight waits, and only the newest one goes out
//   once that search has landed.
export default function SearchInput({
  label,
  placeholder = "Buscar…",
  paramName = "q",
  debounceMs = 400,
}: {
  label: string;
  placeholder?: string;
  paramName?: string;
  debounceMs?: number;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const id = useId();
  const urlValue = searchParams.get(paramName) ?? "";
  const [value, setValue] = useState(urlValue);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The terms this input sent to the URL that have not all arrived yet, the newest last.
  const sent = useRef<string[]>([]);
  const [navigating, startTransition] = useTransition();
  // A search is in flight (set at once, before `navigating` renders), and the newest term waiting for it.
  const inFlight = useRef(false);
  const waiting = useRef<string | null>(null);
  // The term the URL has now, for push(), which may run from a closure of an earlier render.
  const landed = useRef(urlValue);

  useEffect(() => {
    landed.current = urlValue;
    if (sent.current.includes(urlValue)) {
      // One of this input's own searches arrived: the newest settles them all; an older one, late, changes nothing.
      if (urlValue === sent.current.at(-1)) sent.current = [];
      return;
    }
    // Still typing: what was typed wins, and its own search follows.
    if (timer.current) return;
    sent.current = [];
    waiting.current = null;
    setValue(urlValue);
  }, [urlValue]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  // The search in flight landed: the newest term that waited for it goes out.
  useEffect(() => {
    if (navigating) return;
    inFlight.current = false;
    const term = waiting.current;
    waiting.current = null;
    if (term !== null) push(term);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the end of a search runs this; push reads this render's URL.
  }, [navigating]);

  function push(term: string) {
    if (inFlight.current) {
      waiting.current = term;
      return;
    }
    // Already the URL's: no search to send (and none in flight to wait for).
    if (term === landed.current) return;
    inFlight.current = true;
    const params = new URLSearchParams(searchParams.toString());
    if (term) {
      params.set(paramName, term);
    } else {
      params.delete(paramName);
    }
    params.delete("page");
    sent.current = [...sent.current, term];
    startTransition(() => router.push(`${pathname}?${params.toString()}`));
  }

  function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    const v = e.target.value;
    setValue(v);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      push(v);
    }, debounceMs);
  }

  return (
    <div className="w-full sm:max-w-sm">
      <label htmlFor={id} className="mb-2 block text-sm font-medium text-fg-muted">
        {label}
      </label>
      <input
        id={id}
        type="search"
        value={value}
        onChange={handleChange}
        placeholder={placeholder}
        className="min-h-11 w-full rounded-lg border border-control bg-surface-raised px-4 text-sm text-fg placeholder:text-fg-subtle outline-none transition focus:border-focus focus:ring-1 focus:ring-focus"
      />
    </div>
  );
}
