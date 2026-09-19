# Changelog

All notable changes to this app are recorded here, one entry per version bump
in `package.json` (shown in the footer of the app and at `/api/meta`).

## 1.0.94 — 2026-09-19

### Fixed
- Live Checklist lost its in-store section grouping (Produce, Refrigerated,
  Deli, Aisles, Other…) for shopping lists that use plain all-caps category
  headers like `🥬 PRODUCE` instead of the older bold `🥬 **PRODUCE & FRESH**`
  format. The checklist parser only recognized bold `**Category**` headers, so
  plain-caps headers fell through unmatched and every item landed in a single
  unsectioned group. The parser now also recognizes an emoji followed by a
  plain all-caps phrase as a category header. (`index.html`)

## 1.0.93 — 2026-09-19

### Fixed
- Live Checklist rendered blank for shopping lists whose markdown opens with an
  `## ` (H2) title line, like `## Shopping List — Week of Sep 22, 2026 —
  $185.17`. The checklist parser used any `## ` heading as a signal that a
  trailing summary section (e.g. `## Totals`, `## Notes`) had started and
  everything after it should be skipped — but with no items parsed yet, an H2
  used as the document's own title tripped that same rule on line one and
  discarded the entire list. The parser now only starts skipping at a `## `
  heading once it has already collected at least one item, so a leading H2
  title no longer wipes out the list. (`index.html`)
