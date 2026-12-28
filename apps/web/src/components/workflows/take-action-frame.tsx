import type { ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { messages } from "@/lib/i18n/es-MX";

// D59 (PR 6b): the frame of the Home's «Tomar acción» card, the same while it
// loads, when its read fails and with its list: its heading is in place from
// the first byte, and only the body below it changes when the card arrives.
// No hooks: the server renders the skeleton and the error, the client its
// list.

const t = messages.takeAction;

/** The card's heading: the focus goes there when its last request is gone. */
export const TAKE_ACTION_TITLE_ID = "tomar-accion";

export function TakeActionFrame({ summary, children }: { summary?: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={TAKE_ACTION_TITLE_ID} data-glass-card className="rounded-xl border border-line bg-surface p-card">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id={TAKE_ACTION_TITLE_ID} tabIndex={-1} className="text-lg font-semibold text-fg">
          {t.title}
        </h2>
        {summary}
      </div>
      {children}
    </section>
  );
}

/** While the card's read runs (Suspense): the heading at once, the placeholders after 400 ms (D43). */
export function TakeActionSkeleton() {
  return (
    <TakeActionFrame>
      <div role="status" className="skeleton-region space-y-3">
        <span className="sr-only">{t.loading}</span>
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
    </TakeActionFrame>
  );
}
