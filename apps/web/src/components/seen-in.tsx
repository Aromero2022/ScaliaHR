/**
 * D18 (Phase 11, PR 7g-1): «Se ve en…», where a choice of «Tema» is seen, as
 * text always in sight beside an information icon. Never a tooltip: it has to
 * work on a phone. The icon is decoration; the text says it all. Inline, so it
 * goes in a paragraph or in a field's hint.
 */
export function SeenIn({ children }: { children: string }) {
  return (
    <span className="flex items-start gap-1.5">
      <svg aria-hidden="true" focusable="false" className="mt-px h-3.5 w-3.5 shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
        <circle cx="12" cy="12" r="9" />
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 11v5M12 8h.01" />
      </svg>
      <span>{children}</span>
    </span>
  );
}
