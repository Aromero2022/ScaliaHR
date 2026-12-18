# Source Sans 3 (D18, Phase 11 PR 7b)

- File: `SourceSans3VF-Upright.ttf.woff2`, Source Sans 3 variable (weight axis
  200–900), upright, the full character set (version 3.052).
- Source: Adobe's own release,
  `https://raw.githubusercontent.com/adobe-fonts/source-sans/release/WOFF2/VF/SourceSans3VF-Upright.ttf.woff2`,
  unmodified: not subset and not recompressed.
- SHA-256: `5f16566f7a40d39b339ad26be151fa5a1ab1f0c2574c7a2e619765584a1acbd8`.
- License: SIL Open Font License 1.1, copied in `OFL.txt` from the same
  release (`LICENSE.md`): Copyright 2010-2024 Adobe, with Reserved Font Name
  'Source'.

Why the full file and not a latin subset like Inter's: the license reserves the
name 'Source', and the OFL FAQ (2.6) counts a subset as a Modified Version,
which may not use a Reserved Font Name. Adobe's unmodified WOFF2 keeps the name.

`next/font/local` serves it from the app's own origin with `preload: false`, so a
page downloads it only when its preset uses it.
