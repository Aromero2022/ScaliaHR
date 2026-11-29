import { clsx } from "clsx";
import { messages } from "@/lib/i18n/es-MX";

// D43: a placeholder while a page loads. It appears only after 400 ms, with
// CSS alone (.skeleton-region starts at opacity 0 and an animation-delay shows
// it), so no script runs and the nonce CSP of D29 is untouched. The shimmer
// stops with prefers-reduced-motion (globals.css).
// D36 (the user's decision of 2026-11-29): the app now draws it only through
// the client's NavigationMain (components/navigation/navigation-skeleton.tsx),
// which waits SKELETON_DELAY_MS with a timer and shows it at once inside
// .skeleton-now (globals.css), in the shape of the page it is waiting for; the
// 400 ms CSS delay applies only to a SkeletonPage drawn outside .skeleton-now.

export type SkeletonShape = "generic" | "list" | "dashboard" | "profile";

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={clsx("skeleton-block rounded-md", className)} />;
}

export function SkeletonPage({ shape = "generic" }: { shape?: SkeletonShape }) {
  return (
    <div role="status" data-shape={shape} className="skeleton-region space-y-6">
      <span className="sr-only">{messages.common.loading}</span>
      {SHAPES[shape]}
    </div>
  );
}

function Heading({ width }: { width: string }) {
  return (
    <div className="space-y-2">
      <Skeleton className={clsx("h-8 max-w-full", width)} />
      <Skeleton className="h-4 w-56 max-w-full" />
    </div>
  );
}

const SHAPES: Record<SkeletonShape, React.ReactNode> = {
  generic: (
    <>
      <Skeleton className="h-8 w-64 max-w-full" />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <Skeleton className="h-48" />
      <Skeleton className="h-32" />
    </>
  ),
  // The employee directory: heading and search, then a table of people.
  list: (
    <>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <Heading width="w-48" />
        <Skeleton className="h-11 w-full sm:w-72" />
      </div>
      <div className="overflow-hidden rounded-xl border border-line bg-surface">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
          <div key={i} className="flex items-center gap-3 border-b border-line px-4 py-4 last:border-b-0 md:px-6">
            <Skeleton className="h-9 w-9 shrink-0" />
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-4 w-40 max-w-full" />
              <Skeleton className="h-3 w-56 max-w-full" />
            </div>
            <Skeleton className="hidden h-4 w-28 md:block" />
            <Skeleton className="hidden h-6 w-16 md:block" />
          </div>
        ))}
      </div>
    </>
  ),
  // The dashboard: greeting, four figures, then two panels.
  dashboard: (
    <>
      <Heading width="w-72" />
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,26rem),1fr))] gap-6">
        <Skeleton className="h-64" />
        <Skeleton className="h-40" />
      </div>
    </>
  ),
  // A person's profile: heading, avatar and name, then sections of fields.
  profile: (
    <div className="mx-auto max-w-3xl space-y-8">
      <Heading width="w-40" />
      <div className="flex items-center gap-5">
        <Skeleton className="h-16 w-16 shrink-0" />
        <div className="min-w-0 flex-1 space-y-2">
          <Skeleton className="h-5 w-48 max-w-full" />
          <Skeleton className="h-4 w-36 max-w-full" />
        </div>
      </div>
      <Skeleton className="h-48" />
      <Skeleton className="h-32" />
    </div>
  ),
};
