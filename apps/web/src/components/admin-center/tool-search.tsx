"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { clsx } from "clsx";
import { useSettledAnnouncement } from "@/components/person-search";
import { matchTools } from "@/lib/admin-center/search";
import type { AdminToolView } from "@/lib/admin-center/tools";
import { messages } from "@/lib/i18n/es-MX";

// D61 (Phase 11, PR 1): «Buscar herramientas», like «Search Tools» in
// SuccessFactors' Admin Center. An ARIA 1.2 combobox (the pattern of
// PersonSearch and ⌘K, D49): the input owns a listbox (aria-controls,
// aria-expanded, aria-activedescendant). Typing opens the list; Down and Up
// move through it (Down also opens it with nothing typed), Home and End go to
// the first and last tool, Enter opens the active tool, Esc closes the list
// and a second Esc empties the field. A polite live region says how many
// tools match once the typing settles. It searches only the tools the server
// let through, in the browser: what is typed never leaves it.
const t = messages.adminCenter.hub;

export function ToolSearch({ tools }: { tools: readonly AdminToolView[] }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const results = useMemo(() => matchTools(tools, query), [tools, query]);
  const listId = useId();
  const hintId = useId();
  const optionId = (index: number) => `${listId}-option-${index}`;
  const typed = query.trim().length > 0;
  const announcement = useSettledAnnouncement(typed ? t.results(results.length) : "");
  // The list is open only with tools in it, so aria-expanded never names an empty list.
  const expanded = open && results.length > 0;

  useEffect(() => {
    if (expanded && active >= 0) document.getElementById(`${listId}-option-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [expanded, active, listId]);

  function choose(tool: AdminToolView) {
    setOpen(false);
    setActive(-1);
    router.push(tool.href);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    const count = results.length;
    if (e.key === "ArrowDown" && count > 0) {
      setOpen(true);
      setActive((i) => (expanded ? (i + 1) % count : 0));
    } else if (e.key === "ArrowUp" && count > 0) {
      setOpen(true);
      setActive((i) => (expanded && i > 0 ? i - 1 : count - 1));
    } else if ((e.key === "Home" || e.key === "End") && expanded) {
      setActive(e.key === "Home" ? 0 : count - 1);
    } else if (e.key === "Enter" && expanded && active >= 0) {
      choose(results[active]);
    } else if (e.key === "Escape" && expanded) {
      setOpen(false);
      setActive(-1);
    } else if (e.key === "Escape" && query) {
      setQuery("");
    } else {
      return;
    }
    e.preventDefault();
  }

  return (
    <div className="relative">
      <label htmlFor={`${listId}-input`} className="block text-sm font-medium text-fg">
        {t.searchLabel}
      </label>
      <p id={hintId} className="mt-1 text-sm text-fg-muted">
        {t.searchHint}
      </p>
      <input
        id={`${listId}-input`}
        type="search"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-activedescendant={expanded && active >= 0 ? optionId(active) : undefined}
        aria-describedby={hintId}
        autoComplete="off"
        value={query}
        placeholder={t.searchPlaceholder}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(-1);
          setOpen(e.target.value.trim().length > 0);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setOpen(false)}
        className="mt-2 min-h-11 w-full rounded-lg border border-control bg-surface-raised px-3 text-base text-fg outline-none placeholder:text-fg-subtle focus:border-focus focus:ring-1 focus:ring-focus"
      />
      <ul
        id={listId}
        role="listbox"
        aria-label={t.searchLabel}
        hidden={!expanded}
        className="absolute inset-x-0 z-20 mt-1 max-h-72 overflow-y-auto rounded-lg border border-line bg-surface-raised shadow-lg"
      >
        {results.map((tool, index) => (
          <li
            key={tool.id}
            id={optionId(index)}
            role="option"
            aria-selected={index === active}
            // Named by the tool, described by its section: «Registro de auditoría, Seguridad», not one run-on name.
            aria-labelledby={`${optionId(index)}-name`}
            aria-describedby={`${optionId(index)}-section`}
            // Keeps the focus on the input, which owns the list.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => choose(tool)}
            className={clsx(
              "flex min-h-11 cursor-pointer flex-col justify-center px-3 py-2 text-sm",
              index === active ? "bg-surface-hover" : "hover:bg-surface-hover",
            )}
          >
            <span id={`${optionId(index)}-name`} className="font-medium text-fg">
              {tool.name}
            </span>
            <span id={`${optionId(index)}-section`} className="text-xs text-fg-muted">
              {messages.adminCenter.sections[tool.section]}
            </span>
          </li>
        ))}
      </ul>
      {typed && results.length === 0 && <p className="mt-2 text-sm text-fg-muted">{t.results(0)}</p>}
      {/* Empty as soon as the field is: a count that no longer applies is never read. A fresh region rather
          than its text taken out, so nothing empty is announced. */}
      <p key={typed ? "typed" : "empty"} role="status" className="sr-only">
        {typed ? announcement : ""}
      </p>
    </div>
  );
}
