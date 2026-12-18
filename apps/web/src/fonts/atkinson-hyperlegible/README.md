# Atkinson Hyperlegible (D18, Phase 11 PR 7b)

- Files: `AtkinsonHyperlegible-Regular-latin.woff2` (400) and
  `AtkinsonHyperlegible-Bold-latin.woff2` (700), latin subset (U+0000–00FF and
  common punctuation), which covers Spanish. The family has no other weights.
- Source: npm package `@fontsource/atkinson-hyperlegible` 5.3.1,
  `files/atkinson-hyperlegible-latin-400-normal.woff2` and
  `files/atkinson-hyperlegible-latin-700-normal.woff2`.
- SHA-256:
  - `AtkinsonHyperlegible-Regular-latin.woff2`: `d64ba838ef5472bba248620ec4fd8b5aa7cf0db2908e0bb230600caf279ba7bc`.
  - `AtkinsonHyperlegible-Bold-latin.woff2`: `140e2bd25a7315c8a062508391426b0d8c3297400c947b8d847be28f73a199f0`.
- License: SIL Open Font License 1.1, copied in `OFL.txt` from the package
  (Copyright 2020 Braille Institute of America, Inc.). It reserves no font
  name, so the subset keeps the family name.

No preset uses it by default; it is on the closed list for the Theme Manager's
font choice (PR 7d). `next/font/local` serves it from the app's own origin with
`preload: false`, so a page downloads it only when its theme uses it.
