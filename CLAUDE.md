# Brooklyn Kitchen

The live app is in `weekly-menus-manually-generated/`; `archive/` is the old one. Setup, tests and
deploys are covered in `weekly-menus-manually-generated/README.md`.

- Changes people would notice get an entry at the top of the changelog file,
  `weekly-menus-manually-generated/lib/changelog.mjs` (shown in Settings → What's new). Write it in
  plain language: what changed for them and where to find it. Technical notes go in `CHANGELOG.md`.
- Pushing `main` deploys to production. Use `npm run deploy`, which refuses uncommitted changes.
- For a critical fix (security or lost data), set `requiredVersion` in `package.json` to the version
  being shipped (current `version` plus one), so older copies must update. Otherwise leave it.
- New browser files outside `index.html`, `styles.css`, `lib/` and `icons/` must be added to
  `scripts/app-files.mjs`, or the server won't serve them and they won't work offline.
