# Brooklyn Kitchen — Setup & Operations

The weekly meal-planning dashboard, plus the MCP server that lets Claude read and write it
directly. Deployed on Railway with Postgres.

- **Planning rules and output format** → [INSTRUCTIONS.md](INSTRUCTIONS.md). That file is
  returned in full by the `get_meal_history` tool, so it stays focused on meal planning.
  Setup and ops live here instead, deliberately, to keep it out of every planning prompt.

---

## Connecting the MCP Connector to Claude

One-time setup. After this, the tools are available in any chat.

**1. Get the household access token.** It's the `MCP_ACCESS_TOKENS` env var on the Railway
service. The format is `label:token` (comma-separated for multiple people) — you enter just
the token part, after the colon.

**2. Add the connector.** In Claude → **Settings → Connectors → Add custom connector**, use:

```
https://weekly-menus-manually-generated-production.up.railway.app/mcp
```

**3. Click Connect.** A Brooklyn Kitchen sign-in page appears. Enter the token from step 1.
Claude registers itself automatically (dynamic client registration) — there's no client ID or
secret to configure.

**4. Enable it in a chat.** Open the tools menu and turn on Brooklyn Kitchen. You should see
28 tools:

| Area | Tools |
|------|-------|
| This week | `get_this_week`, `add_shopping_item`, `update_shopping_item`, `edit_shopping_list_item`, `set_item_store`, `update_this_week` |
| Saved prices | `list_item_prices`, `set_item_prices`, `clear_item_price` |
| Planning | `get_meal_history`, `get_planning_notes`, `add_planning_note`, `import_new_week` |
| Pantry | `list_pantry_recipes`, `add_pantry_recipe`, `update_pantry_recipe`, `delete_pantry_recipe` |
| Events | `list_events`, `get_event`, `create_event`, `update_event` (fields, store receipts, X-Ray), `delete_event` |
| Event X-Ray | `get_event_xray`, `move_event_xray_item` |
| Event checklist | `get_event_checklist`, `add_event_checklist_item`, `update_event_checklist_item`, `remove_event_checklist_item` |

The event checklist tools read and write the same `cart_state` row (`event:<id>`) as the
event's Live Checklist, and parse the list with `lib/shopping-list-parser.mjs`, so item
indices always match what the app shows. Changes appear in any open checklist in real time.

The connection survives redeploys — the OAuth client and its refresh token are stored in
Postgres, not in process memory.

### Requirements that are easy to break

- **Node ≥ 20.** The MCP SDK's transport calls the bare global `crypto`, which doesn't exist
  before Node 19. On an older runtime OAuth still completes and then every `initialize` fails
  with a 400 — a connector that authenticates but never attaches. Pinned via `engines` and
  `.nvmrc`, with a `globalThis.crypto` shim in `server.mjs` as backup.
- **`PUBLIC_URL` / `RAILWAY_PUBLIC_DOMAIN`** must match the real hostname. OAuth discovery
  advertises absolute URLs built from it; if it's wrong, Claude is sent to endpoints that
  don't exist.
- **`DATABASE_URL` / `POSTGRES_URL`** must be set. OAuth state lives in Postgres now, so
  without it nothing can connect at all.

---

## Building and Deploying

```bash
npm run deploy
```

Pushes `main` and waits for it to go live. It refuses uncommitted changes in this folder, so the
commit shown in Settings is what shipped. Railway deploys on every push to `main`, so a plain
`git push` does the same without the check.

On Railway, `npm run build` writes `dist/`: the browser files stamped with version, commit and
build time, plus a service worker that precaches them. `server.mjs` serves `dist/` in production
only. Locally it serves the source files, and Settings says "Development build". Either way, only
the files listed in `scripts/app-files.mjs` are public.

An installed app opens from its cached build. Settings compares its build time with
`GET /api/version` and shows **Update now** when the live build is later.

For a critical fix, set `requiredVersion` in `package.json` to the version you're about to ship: the
current `version` plus one, since the commit hook bumps it. Anyone on an older version (1.0.107 or
later, which have the popup) must then update before they can continue. Leave it alone for ordinary
releases.

---

## Verifying a Deploy

Runs automatically — **[.github/workflows/smoke-mcp.yml](../.github/workflows/smoke-mcp.yml)**
on every push to `main` that touches this folder, daily at 11:00 UTC, and on demand via
*Actions → MCP smoke test → Run workflow*. On a push it waits for Railway to report the new
version before testing, so it checks the new container rather than the one being replaced.

Manually:

```bash
npm run smoke:mcp
```

It walks the whole chain and exits non-zero on the first failure:

1. `GET /api/meta` — asserts Node major ≥ 20
2. `GET /.well-known/oauth-protected-resource/mcp` — discovery metadata resolves
3. `POST /register` → `POST /authorize` → `POST /token` — the full PKCE handshake
4. `POST /mcp` `initialize` — **asserts 200 and a session id** (the step that silently 400'd)
5. `tools/list` — every expected tool present
6. `tools/call get_this_week` — real data comes back
7. `tools/call list_events` — the events tools answer too
8. `GET /authorize` with a pre-existing `client_id` — proves OAuth state survived the redeploy

**Point it at the deployed URL, not localhost.** Both outages were environmental — correct
code on a bad runtime, and state lost on restart — and neither is visible to a local test.

### One-time setup

```bash
npm run smoke:token     # registers a probe client, prints SMOKE_CLIENT_ID
```

Put `SMOKE_CLIENT_ID` in `.env.local`, and set these in **Settings → Secrets and variables →
Actions** so CI can run:

| Name | Kind | Value |
|------|------|-------|
| `SMOKE_TOKEN` | secret | The deployed `MCP_ACCESS_TOKENS` value (just the part after `label:`) |
| `SMOKE_CLIENT_ID` | secret | Output of `npm run smoke:token` |
| `SMOKE_BASE_URL` | variable | Optional — defaults to the production URL |

These live on the **`production` environment**, which is why the workflow job declares
`environment: production`. A job cannot read an environment's secrets without naming it — they
silently resolve to empty strings and the run fails at step 3 as if the token were wrong. If
you move them to repository-level secrets, drop that line from the workflow.

`SMOKE_TOKEN` matters because the deployed token is **not** necessarily your local one. If
step 3 fails with "the access token was rejected", that mismatch is why. Either form works —
bare, or the `label:token` form you copy out of Railway; the label is stripped either way.

Step 7 checks the registered *client*, not a refresh token, on purpose: refresh tokens rotate
on use, so a stored one would pass once and then fail every run after — a check that breaks
itself is worse than no check. It does mean step 7 covers `oauth_clients` but not
`oauth_tokens`; there is no way to verify a refresh token without spending it.

A quick manual version of the two checks that matter most:

```bash
curl -s https://weekly-menus-manually-generated-production.up.railway.app/api/meta
```

That returns `version`, `deployedAt`, `env`, and `node` — if `node` is below v20, stop there,
that's the bug.

---

## Backups

`npm run backup` saves the whole live database to one SQL file in `../backups/`. It only reads.
The folder is gitignored; keep it that way, because the files contain sign-in tokens.
Run it before any change to how data is stored.

`npm run backup:schedule` makes this Mac do it every day at noon, or on waking if it was asleep.
It keeps the last 14 daily copies and one a month for a year; copies you make by hand are never
deleted. If a run fails, a Mac notification says so, and the log is
`~/Library/Logs/brooklyn-kitchen-backup.log`. If you move the project folder, run it again. To
stop: `npm run backup:schedule -- --off`.

To restore, use a **new, empty** database, never the live one:

```bash
psql "$NEW_DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f ../backups/kitchen-<time>.sql
```

It loads everything or nothing. Check the data, then point the app's `DATABASE_URL` at the new
database in Railway. Anything saved after the backup was made won't be in it.

Railway's own scheduled backups need a Pro workspace; this one is on Hobby, so the
copies on the Mac are the only regular backups.

## Seeing Who's Connected

```
https://weekly-menus-manually-generated-production.up.railway.app/masterchef?chef=clintbush
```

Server-rendered, no login. Shows each person (grouped by `MCP_ACCESS_TOKENS` label), when they
were last active, when they first connected, how many Claude clients they have, and how many
live sessions this container is holding.

**This is unlisted, not protected.** The only thing keeping it private is a URL nobody has
been told — and the full URL lands in browser history and in Railway's request logs. It
deliberately exposes no tokens and no secrets, which is what makes that acceptable. Keep it
that way if you extend it; don't add anything here you wouldn't hand to a stranger.

A wrong or missing `chef` returns 404, so probing can't confirm the page exists. Add more
names with `MASTERCHEF_CHEFS=clintbush,someoneelse` on the Railway service. For real
protection, the same data is available token-gated at `GET /api/connections`.

Two things the page cannot tell you, both by design:

- **Who made a given change.** The label identifies who authenticated, but it is never used
  for attribution, so edits are anonymous.
- **Whether someone is "online" right now.** Live sessions are in-memory, so a deploy zeroes
  them while the connections themselves keep working. "Last active" is the useful signal.

Activity comes from `oauth_tokens.last_used_at`, stamped at most once a minute per token so a
busy conversation doesn't turn every tool call into an extra write.

---

## Troubleshooting

**"This connector has a server configuration issue."** Claude's generic message for an
unusable server. It never means your account. Work outward:

| Check | Command / where | What's wrong if it fails |
|-------|-----------------|--------------------------|
| Server is up | `curl .../health` | Deploy crashed — check Railway logs |
| Runtime | `curl .../api/meta` → `node` | Below v20 breaks `initialize` (see above) |
| Discovery | `curl .../.well-known/oauth-protected-resource/mcp` | `PUBLIC_URL` is wrong |
| Auth reaches the server | `curl -X POST .../mcp` with no header | Should be **401** with a `WWW-Authenticate` header. Anything else means the auth middleware isn't wired. |
| Tokens survived | `SELECT count(*) FROM oauth_clients` | Empty after a redeploy means OAuth state isn't persisting |

**Reading the Railway logs.** A healthy connect is `/register` 201 → `/authorize` 302 →
`/token` 200 → `/mcp` 200. If OAuth succeeds and `/mcp` returns 400, the problem is the
transport, not the auth — the two use different code paths, which is exactly why a broken
`initialize` can hide behind a clean handshake.

**Getting the real error.** A 400 from `/mcp` carries the reason in its JSON body, which the
Connectors dialog never shows you. Replay Claude's own request with a valid token to see it:

```bash
curl -s -X POST "$BASE/mcp" -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}'
```

`$TOKEN` can be the static `MCP_ACCESS_TOKENS` value — it's accepted directly as a bearer
token, so you can test without the OAuth dance.

**Forcing a clean reconnect.** Clearing the stored clients makes Claude re-register on the
next Connect; it doesn't affect any meal data:

```sql
DELETE FROM oauth_clients; DELETE FROM oauth_tokens;
```

---

## Local Development

```bash
npm run dev
```

Reads env from `../.env.local` and serves on `PORT` (default 8080). It connects to the
**production** Postgres, so writes are real — use a scratch port and read-only tools when
poking at MCP behavior.

To reproduce an old-runtime bug without installing an old Node, delete the global before the
server loads:

```bash
node --import ./scripts/no-global-crypto.mjs server.mjs
```

### Useful scripts

| Command | What it does |
|---------|--------------|
| `npm start` | Production server |
| `npm run dev` | Local server with `../.env.local` |
| `npm run smoke:mcp` | Post-deploy verification (above) |
| `npm run smoke:mcp:ci` | Same, without `--env-file` — for CI, where env comes from secrets |
| `npm run smoke:token` | Register the smoke-probe client, print `SMOKE_CLIENT_ID` |
| `npm run migrate` | Push on-disk files to the database — the legacy path, still the fallback |
| `npm run prompt` | Generate the meal-plan prompt for pasting into a chat |
| `npm test` | Unit + integration tests (below) |
| `npm run test:watch` | Same, re-running on file changes |

---

## Testing

```bash
npm test
```

Runs on Node's built-in test runner (`node --test`, Node ≥20). The browser test
also needs `npx playwright install chromium`. Lives in `test/`:

- **`shopping-list-parser.test.mjs`** — unit tests for
  `lib/shopping-list-parser.mjs`, the markdown → checklist-item parser. This
  is the exact logic that broke the Live Checklist twice in September 2026
  (see `CHANGELOG.md` 1.0.93 / 1.0.94), so these tests cover every format the
  app has shipped: the old bold-category style, the `## Shopping List by
  Trip` store-grouped style, and the newer plain all-caps style.
- **`shopping-list-data-integrity.test.mjs`** — re-parses every file in
  `shopping-lists/*.md` and asserts each one produces a non-empty item list.
  A stale local archive, but a free regression check on every run.
- **`shopping-list-live-data-integrity.test.mjs`** — the same check against
  the *real* `shopping_lists` table in Postgres (the actual source of truth
  for the current week), which is what would have caught the September
  regression before it shipped. Needs `DATABASE_URL`/`POSTGRES_URL` (falls
  back to `../.env.local` locally); skips itself with a clear reason if
  neither is set, so it never blocks a contributor without DB access.
- **`server.test.mjs`** — boots `server.mjs` as a child process and hits
  `/health`, `/api/meta`, `/`, and a 404 route over real HTTP, to catch a
  startup crash a pure unit test wouldn't see.
- **`item-prices.server.test.mjs`** / **`item-prices.browser.test.mjs`** — saved
  prices through the REST API and MCP tools, and the Prices tab plus Live
  Checklist in a real browser (Playwright). `test-helpers/app.mjs` starts a
  throwaway Postgres for them, so they never touch real data. They skip
  themselves locally if Postgres or Chromium isn't installed.
- **`weeks.server.test.mjs`** — importing, moving, swapping and editing a week,
  and the spend totals.
- **`connector.server.test.mjs`** — connector sign-in, and the weekly, event and
  pantry tools.
- **`checklist-merge.test.mjs`** — combining two people's changes to one checklist, and
  moving checks when the shopping list changes.
- **`checklist.browser.test.mjs`** — the Live Checklist: marks survive a reload
  and sync between two phones.
- **`typed-text.browser.test.mjs`** — text people type is shown as text on every
  screen. Add new fields to it.
- **`public-files.server.test.mjs`** — the server gives out the app's files and
  nothing else, and every screen opens without a missing file.
- **`app-version.test.mjs`** / **`app-update.browser.test.mjs`** — build
  stamps, What's new, and a real update: open build A, deploy build B, tap
  Update now, and check B is running with saved data intact.

Tests marked `todo` reproduce bugs that aren't fixed yet. They show as ✖ with a
reason but don't fail the run. When you fix one, delete its `todo` so it guards
the fix from then on.

`npm run deploy` runs all of this first and pushes nothing if a test fails or
can't run (it needs Postgres and Chromium). A plain `git push` skips that check.

`lib/shopping-list-parser.mjs` is loaded into the browser too (as an ES
module, hung off `window.ShoppingListParser` — see the `<script
type="module">` near the top of `index.html`), so these tests exercise the
exact code the app ships, not a separate copy that can drift out of sync.

CI runs this on every push/PR touching the app (`.github/workflows/test.yml`),
separately from `smoke-mcp.yml`, which checks the *deployed* connector after
a release rather than the code before it ships.

---

## How the Pieces Fit

| Piece | Role |
|-------|------|
| `server.mjs` | Express app: dashboard, JSON API, OAuth server, MCP server |
| Postgres | Source of truth. The dashboard reads the DB, not the files on disk. |
| `index.html` | Dashboard — menu, shopping list, prices, history, archive (audit is hidden, see `SHOW_LEGACY_AUDIT`) |
| `menus/`, `shopping-lists/`, `data.json` | Legacy on-disk copies, pushed up by `npm run migrate` |
| `INSTRUCTIONS.md` | House rules + output format, served to Claude by `get_meal_history` |

**OAuth tables** — `oauth_clients`, `oauth_codes`, `oauth_tokens`. Created by `initDb()` on
boot; expired codes and access tokens are pruned every 15 minutes. Rotated refresh tokens stay
valid for a 2-minute grace window so a retried token request can't strand the connector.
