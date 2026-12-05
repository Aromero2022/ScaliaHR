"use client";

import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";

// Phase 11, PR 0: a visible label of its own (WCAG 3.3.2 and 1.3.1; the
// placeholder is only a hint), and what the person types is never overwritten
// by a search of theirs that arrives late. The input pushes its term to the
// URL after `debounceMs`; the URL then comes back through useSearchParams. It
// takes the URL's value only when the URL changed from outside (back, forward,
// a link): while a term waits for its debounce, or when one of the terms this
// input sent arrives, what was typed stays. The results need nothing here:
// Next's router drops a pending navigation once a newer one starts
// (app-router-instance.js, «discarded»), so an older search's results never
// replace a newer one's.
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

  useEffect(() => {
    if (sent.current.includes(urlValue)) {
      // One of this input's own searches arrived: the newest settles them all; an older one, late, changes nothing.
      if (urlValue === sent.current.at(-1)) sent.current = [];
      return;
    }
    // Still typing: what was typed wins, and its own search follows.
    if (timer.current) return;
    sent.current = [];
    setValue(urlValue);
  }, [urlValue]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  function push(term: string) {
    const params = new URLSearchParams(searchParams.toString());
    if (term) {
      params.set(paramName, term);
    } else {
      params.delete(paramName);
    }
    params.delete("page");
    sent.current = [...sent.current, term];
    router.push(`${pathname}?${params.toString()}`);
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
