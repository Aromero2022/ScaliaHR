# Bytes per response: ae25e87 against the head's app tree (72cb20f)

The HTML that route-cpu.js receives, one GET per route with a load-big session
(`html-run.sh`, `html-fetch.mjs`), broken down by `html-breakdown.mjs` (markup
against the inline RSC payload) and `rsc-rows.mjs` (the payload decoded into its
rows). Files: `<tree>/html-_employees.txt`, `<tree>/html-_dashboard.txt`,
`<tree>/rsc-_employees.txt`, `<tree>/rsc-_dashboard.txt`.

| | ae25e87 | 72cb20f | difference |
|---|---:|---:|---:|
| `/employees` total | 63,350 | 189,002 | +125,652 |
| · inline RSC payload (HTML bytes) | 38,083 | 98,290 | +60,207 |
| · markup without scripts | 23,752 | 87,153 | +63,401 |
| `/dashboard` total | 22,167 | 83,211 | +61,044 |
| · inline RSC payload (HTML bytes) | 11,707 | 36,878 | +25,171 |
| · markup without scripts | 9,082 | 42,774 | +33,692 |

Where the difference comes from (bytes; same in every protected page unless noted):

1. Theme CSS of D40 (`DEFAULT_THEME_CSS`, `app/layout.tsx`): a `<style>` of
   15,102 bytes in the markup and the same text again as RSC row `11:T3aef`
   (15,784 decoded bytes). About 31 KB per page; ae25e87 has neither. The
   string is built once per process (`lib/theme/index.ts`); what each request
   pays is writing and serializing it twice.
2. Navigation rendered three times (`<nav aria-label="Principal">` × 3: sidebar,
   rail and dock): 19,362 bytes of `<nav>` markup (6,961 + 8,521 + 3,880) against
   4,447 in ae25e87, with 24 `<svg>` in the page against 7. The RSC payload names
   the items once (client props), so this is markup.
3. `/employees` only: the responsive table rows (`role="row"`, card layout below
   md). 2,870 decoded RSC bytes per row against 1,175 (`<tr>`), 54,530 against
   19,973 for the page's rows, and the markup grows with them (about 29 KB once
   the theme CSS and the navigation are taken out).
4. Two Suspense boundaries streamed (`<template>` and hidden `S:` segments) in
   the head; none in ae25e87.

Not proportional to CPU: `/dashboard` grows 61 KB and `/employees` 126 KB, yet the
busy CPU per request grows by a similar amount (21.2→31.0 ms and 26.2→36.6 ms in
the profiles). The bytes explain part of the transform/encode/escape/GC time in
the profiles, not all of it; the rest is the render of the extra elements.
