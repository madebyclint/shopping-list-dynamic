# Changelog

All notable changes to this app are recorded here, one entry per version bump
in `package.json` (shown in the app's Settings tab and at `/api/meta`). The
plain-language version people see in the app is `lib/changelog.mjs`.

## 1.0.113 — 2026-12-31

### Fixed
- `/api/rename-list-item` replaced the text anywhere in the list and menu. It now
  renames only that item's lines (`renameListItem()`), and in the menu only whole
  words that aren't part of another ingredient's or a meal's name (`renameInText()`).
- For `event:<id>` it renames the item in the event's list and X-Ray. It used to skip
  the event and change this week's X-Ray.
- Escape in the rename box saved the typed name. A rename that can't be saved now
  shows a message and puts the old name back.

## 1.0.112 — 2026-12-31

### Fixed
- Weekly checks are stored by position, and rewriting the list left them where they
  were. Every rewrite (`update_this_week`, `set_item_store`, `/api/set-item-store`,
  renames, and importing the same week again) now goes through `rewriteWeekList()`,
  which moves them with their items in the same transaction. Events use the same code.
- Checklists sent to and from the server carry `names`, the items their positions
  refer to, so changes made on an old copy of the list land on the right items.
  `names` is never stored; the database is unchanged.
- Open checklists load the new list when it changes, including event checklists.
- Two items moved to other stores at the same time are both moved.

## 1.0.111 — 2026-12-31

### Fixed
- Saving a checklist replaced all of it, so two phones saving at once lost one
  phone's change. Pages now send `base`, the saved checklist they started from, and
  the server applies only the difference (`lib/checklist-merge.mjs`), one save at a
  time per checklist. The connector's checklist tools, the event X-Ray and event
  prep do the same.
- Live updates no longer discard a tap that hasn't been sent yet.
- Each device stores `base` with its copy, so changes made offline (including
  unchecking) survive a reload and are sent on reconnecting.
- A device that couldn't load the checklist no longer replaces the saved one.

### Changed
- `/api/cart` returns a revision (`X-Checklist-Rev`, and `rev` in live updates), so
  pages ignore updates older than what they have. It comes from `updated_at`; the
  database is unchanged.
- `requiredVersion` is 1.0.111, because older pages don't send `base` and still
  replace the whole checklist.

## 1.0.110 — 2026-12-31

### Added
- `npm run backup` saves the whole database as one SQL file in `../backups/`.
  A test restores one into an empty database and compares every row. Restore
  steps are in the README.
- `npm run backup:schedule` runs it daily on a Mac through launchd, keeping 14
  daily and 12 monthly copies.

## 1.0.109 — 2026-12-31

### Fixed
- `get_meal_history`, `/api/generate-prompt` and `/api/search-past-meals` read old
  files on disk. They now read meals from `weekly_menus`, which has every week in
  one format; the `meal-history` document's headings vary too much to parse.
- `get_meal_history` also returns `recentWeeks`, the same meals grouped by week.
- A menu that opened with a meal lost that meal in past-meal search.

## 1.0.108 — 2026-12-31

### Fixed
- `importWeekToDb()` (the app's New Week and Claude's `import_new_week`) runs in
  one transaction, so a failed import changes nothing.
- Imports copy the outgoing week into the manifest's `lastWeek`, which nothing had
  updated. Importing the same week again, or an earlier date, leaves it alone.

## 1.0.107 — 2026-12-31

### Added
- Required updates. `requiredVersion` in `package.json` is the oldest version
  people may keep using; `/api/version` reports it, and older pages show a popup
  they can't dismiss (`lib/required-update.mjs`). The build fails if it is newer
  than the version being built.

## 1.0.106 — 2026-12-31

### Security
- Typed text could run as HTML on most screens. Every value now goes through
  `esc()` before it enters an HTML string, and `renderMD()` cleans Markdown with
  DOMPurify 3.5.3 (`lib/purify.min.js`, unmodified). Recipe source and pasted
  links must start with `http://` or `https://`.
- `test/typed-text.browser.test.mjs` puts hostile text in every field and opens
  every screen.

## 1.0.105 — 2026-12-31

### Security
- The server no longer gives out its whole folder. Only the browser app's files
  (`scripts/app-files.mjs`, shared with the build) are public, in production and
  development. Source, `INSTRUCTIONS.md`, `node_modules` and old data files are 404.

### Changed
- Week data comes only from the database. A missing row is a 404 and a database
  error is a 503; neither falls back to the old files on disk any more. On a 5xx
  the service worker uses the last saved copy.

## 1.0.104 — 2026-12-31

### Fixed
- "+ list" (weekly X-Ray and Pantry) and the X-Ray's pantry/list moves saved
  whatever `_clState` held, which could be empty, stale or an event's, over the
  week's whole checklist. They now go through `clEditWeek()`, which loads the
  saved checklist, applies the change and saves, one change at a time. If the
  checklist can't be read or saved, the app says so.
- `POST /api/recompute-dates` returned its 404 without ending the transaction,
  so later writes on that pooled connection were never committed.

### Added
- Regression tests for the Live Checklist, week editing, connector sign-in and
  tools, and the files production serves. Known bugs are marked `todo`.
- `npm run deploy` runs the tests first and pushes nothing if they fail.

## 1.0.103 — 2026-12-30

### Added
- Build step (`npm run build`, run by Railway) that writes `dist/` with
  `{ version, commit, builtAt }` stamped into the page and `version.json`.
  Production serves `dist/`; development still serves the source files.
- `GET /api/version`: the live build. Settings compares its `builtAt` with the
  running page's and offers "Update now".
- Settings tab with a What's new page (`lib/changelog.mjs`) and version footer.
- `npm run deploy`: pushes `main` and waits until it is live, refusing
  uncommitted app changes.

### Changed
- Service worker: each build precaches its own app files and serves them
  cache-first. Week data stays network-first and its offline copy survives
  updates. It no longer touches server-owned pages such as `/authorize`.
- The service worker is registered only for built pages, not in development.

## 1.0.102 — 2026-12-30

### Added
- Prices tab: search, add, edit and clear each item's permanent price and
  default unit. Stored in `item_prices` (new `unit` and `display_name` columns).
- MCP tools `list_item_prices`, `set_item_prices` and `clear_item_price`.
- Regression tests for saved prices: parser, REST + MCP, and a Playwright
  browser test, run against a throwaway Postgres.

### Changed
- The old audit UI (Log a Trip, spend report, Home spending card) and the static
  Price List tab are hidden behind `SHOW_LEGACY_AUDIT` in `index.html`. No code
  or data was removed, and spend totals keep saving in the background.

### Fixed
- Saved prices are per unit but were used as line totals, ignoring quantity.
  They are now multiplied when the list uses the same unit; otherwise the list's
  estimate stands. Prices saved before units existed are not multiplied until
  they are given a unit.
- A saved price could apply to a different item sharing its first word
  ("almond milk" pricing "almond flour"). Names must now match exactly.
- `npm test` no longer runs the production database's startup migrations, and
  the CI test workflow installs its dependencies.

## 1.0.101 — 2026-11-07

### Fixed
- Event Live Checklist showed stale prices, quantities and notes (and could
  show wrong checked items) after an event's shopping list was rewritten. The
  checklist's saved state is keyed by item position, which shifts when the list
  changes. Editing an event's `shopping_list_md` (app form or `update_event`)
  now carries checked/skipped state and qty/price/note overrides over to each
  item's new position by name, and drops state for items no longer on the list.

## 1.0.99 — 2026-10-04

### Added
- MCP tool `update_this_week`: edit the current week in place (label, shopping
  date, meals lineup, menu markdown, shopping-list markdown, X-Ray document)
  with partial updates, instead of having to re-import the whole week via
  `import_new_week`. Leaves meal history, planning notes and cart state alone.

## 1.0.97 — 2026-09-26

### Added
- Event-only Ingredient X-Ray. Each event can carry its own per-dish
  ingredient breakdown (`special_events.xray`, same `{ meals: [{ name, day?,
  emoji?, buy_these, pantry }] }` shape as the weekly `meals-ingredients`
  document), checked against that event's shopping list. An "🔬 X-Ray" button
  appears on the event's Shopping List subtab when it has one, opening the
  same drawer as the weekly X-Ray; "+ list", "↓ pantry" and "↑ to list" save
  through new `/api/special-events/:id/xray-move` and `/checklist-item`
  routes that update the event's Live Checklist server-side (the page's
  in-memory checklist may belong to a different list). Editable as JSON in
  the event form.
- MCP tools `get_event_xray` (on-list / to-verify / pantry per dish) and
  `move_event_xray_item`; `create_event` / `update_event` accept `xray`.
- `xrayOnList` / `xrayFindItemIndex` in `lib/shopping-list-parser.mjs`
  (ported from the weekly drawer's matching) with unit tests.

## 1.0.96 — 2026-09-26

### Added
- MCP connector tools for the Events tab: `list_events`, `get_event`,
  `create_event`, `update_event` (field edits and per-store receipts), and
  `delete_event`. The REST `/api/special-events` routes now share the same
  create/update/receipt helpers, so the two can't drift.
- MCP tools for an event's shopping checklist: `get_event_checklist`,
  `add_event_checklist_item`, `update_event_checklist_item` (check, skip,
  unmark, qty, price, note on planned or ad-hoc items), and
  `remove_event_checklist_item` (ad-hoc items only). They read and write the
  event's `cart_state` row (`event:<id>`) and parse the list with
  `lib/shopping-list-parser.mjs`, the same module the Live Checklist uses, so
  item indices always match. Changes show up in any open checklist in real time.
- `smoke-mcp` now expects the new tools and makes a read-only `list_events` call.

### Fixed
- `edit_shopping_list_item` and `set_item_store` no longer use a separate,
  hand-maintained copy of the checklist parser in `server.mjs`
  (`clNormServer`/`parseShoppingListMdItems`, now deleted). That copy had
  drifted from the shared parser. It treated a leading `## ` title as a
  trailing summary section and didn't recognize plain all-caps category
  headers, so its item indices could differ from the client's
  `cart_state.c/s/qtys/prices` and check off the wrong item. The weekly and
  event MCP tools now use `parseShoppingList`, `clNorm` and a new shared
  `findItemIndex` matcher from `lib/shopping-list-parser.mjs`, which has unit
  tests.

## 1.0.95 — 2026-09-19

### Added
- Unit and integration test suite (`test/`, run with `npm test` — Node's
  built-in test runner, no new dependencies). See the "Testing" section in
  `README.md` for what each file covers. Extracted the Live Checklist's
  markdown parser out of `index.html` into `lib/shopping-list-parser.mjs`, a
  pure module with no DOM/fetch dependencies, so it can be unit tested
  directly; `index.html` now loads it as an ES module (`window.ShoppingListParser`)
  instead of keeping its own copy of the logic, closing off the exact kind of
  drift that caused the 1.0.93/1.0.94 regressions. Added a data-integrity
  test that re-parses every archived `shopping-lists/*.md` file and — more
  importantly — a live-data integrity test that re-parses the current
  `shopping_lists` rows straight out of Postgres, which is what would have
  caught last week's blank-checklist bug before it shipped.
- CI workflow (`.github/workflows/test.yml`) running the suite on every
  push/PR that touches the app, separate from `smoke-mcp.yml` (which checks
  the deployed connector after a release, not the code before it ships).

### Fixed
- `clNorm()` (item-name normalization, used for price lookups, dedup, and
  rename matching) was silently stripping every UPPERCASE letter as if it
  weren't alphanumeric — e.g. `"Ground Beef"` normalized to `"round eef"` —
  because its character-class regex ran before `.toLowerCase()` and was
  missing the `/i` flag. `server.mjs` keeps its own mirror of this function
  (`clNormServer`, explicitly commented as needing to match) and already had
  the `/i` flag, so the two had quietly drifted apart. Found while writing
  the unit tests above; fixed by adding `/i` in `lib/shopping-list-parser.mjs`
  so both copies agree again.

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
