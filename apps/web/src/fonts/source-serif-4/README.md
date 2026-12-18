# Source Serif 4 (D18, Phase 11 PR 7b)

- Files: `SourceSerif4-Semibold.ttf.woff2` (600) and `SourceSerif4-Bold.ttf.woff2`
  (700), Source Serif 4 static, upright, the full character set (version 4.005).
  Only headings use it (the Editorial preset), and headings are semibold or bold.
- Source: Adobe's own release,
  `https://raw.githubusercontent.com/adobe-fonts/source-serif/release/WOFF2/TTF/`,
  unmodified: not subset and not recompressed.
- SHA-256:
  - `SourceSerif4-Semibold.ttf.woff2`: `457a13ac92e977d82e376038a2daac7fdb5433610910bf5787bdf6c1c3781865`.
  - `SourceSerif4-Bold.ttf.woff2`: `6d4fd4c0f08798a478fe34aafea9bf5cfa1cbc6ae4b834193febaee74254d10c`.
- License: SIL Open Font License 1.1, copied in `OFL.txt` from the same
  release (`LICENSE.md`): Copyright 2014 - 2023 Adobe, with Reserved Font Name
  'Source'.

Why the full files and not a latin subset: the license reserves the name
'Source', and the OFL FAQ (2.6) counts a subset as a Modified Version, which may
not use a Reserved Font Name. Adobe's unmodified WOFF2 keeps the name.

`next/font/local` serves them from the app's own origin with `preload: false`, so
a page downloads them only when its preset uses them.
