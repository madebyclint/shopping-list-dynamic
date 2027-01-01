/**
 * Brooklyn Kitchen — Express server
 *
 * Serves the static site AND provides DB-backed content routes so all
 * menus, shopping lists, audits, and price data live in Railway Postgres
 * instead of only on disk.  Real-time cart sync is pushed to all open
 * browsers via Server-Sent Events (SSE).
 *
 * Environment variables (set in Railway):
 *   DATABASE_URL  — provided automatically by Railway Postgres
 *   PORT          — provided automatically by Railway (default 3000 locally)
 *
 * Tables
 * ──────
 *   cart_state      — live checklist state per week
 *   manifest        — current data.json (single row, id=1)
 *   weekly_menus    — one row per week: week_date, label, content_md
 *   shopping_lists  — one row per week: week_date, content_md
 *   shopping_audits — one row per trip: shopping_date, week_date, data (JSONB)
 *   documents       — key/value: meal-history, price-list, meals-ingredients,
 *                     price-history
 */

import express from 'express';
import pg      from 'pg';
import { fileURLToPath } from 'url';
import path    from 'path';
import { readFileSync, existsSync, statSync } from 'fs';
import { timingSafeEqual, randomUUID, randomBytes, webcrypto } from 'crypto';

// The MCP SDK's streamable-HTTP transport calls the bare global `crypto`
// (webStandardStreamableHttp.js: `crypto.randomUUID()`) when it opens a
// response stream. That global only exists on Node >= 19, so on an older
// runtime every `initialize` fails with "ReferenceError: crypto is not
// defined", surfacing as a 400 and a connector that won't attach — while
// /register and /token keep working, since they don't touch it. package.json
// pins the runtime; this is belt-and-braces in case the host ignores that.
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod/v4';
import { APP_FILES } from './scripts/app-files.mjs';
// The Live Checklist's own parser — the event checklist tools use it directly so
// their item indices always match what the client writes to cart_state.
import { emptyChecklist, mergeChecklist, alignChecklist, itemNames } from './lib/checklist-merge.mjs';
import { parseShoppingList, renameListItem, renameInText, clNorm, normUnit, findItemIndex, xrayOnList, xrayFindItemIndex } from './lib/shopping-list-parser.mjs';

// ── Load .env.local as fallback when env vars are missing (local dev) ─────────
if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL) {
  const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env.local');
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app  = express();
const PORT = process.env.PORT || 3000;

// Railway (and most PaaS platforms) sit the app behind a reverse proxy that
// adds X-Forwarded-For. Without this, Express's default trust-proxy=false
// causes express-rate-limit (used internally by the MCP SDK's OAuth
// endpoints) to throw ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on every request.
app.set('trust proxy', 1);

const { version } = JSON.parse(
  readFileSync(path.join(__dirname, 'package.json'), 'utf8'),
);
// The built app (npm run build). Production serves it; development serves the
// source files directly. APP_DIST_DIR lets tests point at their own build.
const DIST_DIR = process.env.APP_DIST_DIR
  || (process.env.RAILWAY_ENVIRONMENT || process.env.NODE_ENV === 'production' ? path.join(__dirname, 'dist') : null);
const HAS_BUILD = !!DIST_DIR && existsSync(path.join(DIST_DIR, 'version.json'));
if (DIST_DIR && !HAS_BUILD) {
  console.error(`⚠️  No build in ${DIST_DIR}: run "npm run build". Serving source files instead.`);
}
const DEPLOY_TIME = new Date().toISOString();
const ENV = process.env.RAILWAY_ENVIRONMENT || process.env.NODE_ENV || 'local';

// ── Database ──────────────────────────────────────────────────────────────────
const DB_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;

if (!DB_URL) {
  console.error('⚠️  No DATABASE_URL or POSTGRES_URL env var found — DB features will not work.');
} else {
  // Log a masked version so you can confirm which host is being used
  const masked = DB_URL.replace(/:([^:@]+)@/, ':***@');
  console.log('🗄️  DB connecting to:', masked);
}

const pool = new Pool({
  connectionString: DB_URL,
  // DATABASE_SSL=off is for a local Postgres (tests) that doesn't speak TLS.
  ssl: DB_URL && process.env.DATABASE_SSL !== 'off' ? { rejectUnauthorized: false } : false,
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cart_state (
      week_key   TEXT        PRIMARY KEY,
      state      JSONB       NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS manifest (
      id         INT         PRIMARY KEY DEFAULT 1,
      data       JSONB       NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT manifest_single_row CHECK (id = 1)
    );
    CREATE TABLE IF NOT EXISTS weekly_menus (
      week_date   TEXT        PRIMARY KEY,
      label       TEXT,
      content_md  TEXT        NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS shopping_lists (
      week_date   TEXT        PRIMARY KEY,
      content_md  TEXT        NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS shopping_audits (
      shopping_date TEXT        PRIMARY KEY,
      week_date     TEXT,
      data          JSONB       NOT NULL,
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS documents (
      key        TEXT        PRIMARY KEY,
      content    TEXT        NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS item_prices (
      name       TEXT        PRIMARY KEY,
      price      NUMERIC     NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS special_events (
      id               SERIAL PRIMARY KEY,
      name             TEXT NOT NULL,
      date             TEXT NOT NULL,
      slug             TEXT UNIQUE NOT NULL,
      week             TEXT,
      budget           NUMERIC(10,2) DEFAULT 0,
      total_spent      NUMERIC(10,2) DEFAULT 0,
      by_store         JSONB DEFAULT '{}',
      shopping_list_md TEXT,
      recipes_md       TEXT,
      prep_md          TEXT,
      packing_list_md  TEXT,
      notes            TEXT,
      created_at       TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS pantry_recipes (
      id          SERIAL      PRIMARY KEY,
      name        TEXT        NOT NULL,
      category    TEXT,
      yield_desc  TEXT,
      keeps_desc  TEXT,
      recipe_md   TEXT,
      ingredients JSONB       DEFAULT '[]',
      notes       TEXT,
      source_url  TEXT,
      last_made   TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS planning_notes (
      id                 SERIAL      PRIMARY KEY,
      content            TEXT        NOT NULL,
      created_at         TIMESTAMPTZ DEFAULT NOW(),
      resolved_at        TIMESTAMPTZ,
      resolved_week_date TEXT
    );
    -- OAuth state for the MCP connector. This MUST be durable: Claude stores
    -- the client_id and refresh token it got at connect time, so if these are
    -- lost on redeploy the connector breaks with "server configuration issue".
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id   TEXT        PRIMARY KEY,
      data        JSONB       NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code           TEXT        PRIMARY KEY,
      client_id      TEXT        NOT NULL,
      redirect_uri   TEXT,
      code_challenge TEXT,
      label          TEXT,
      scopes         JSONB       NOT NULL DEFAULT '[]'::jsonb,
      expires_at     TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token      TEXT        PRIMARY KEY,
      kind       TEXT        NOT NULL,          -- 'access' | 'refresh'
      client_id  TEXT        NOT NULL,
      label      TEXT,
      scopes     JSONB       NOT NULL DEFAULT '[]'::jsonb,
      expires_at TIMESTAMPTZ,                   -- NULL = no expiry (refresh tokens)
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS oauth_tokens_client_idx ON oauth_tokens (client_id);
  `);
  // Safe migrations for existing installs
  await pool.query(`
    ALTER TABLE special_events ADD COLUMN IF NOT EXISTS packing_list_md TEXT;
    -- Event-only Ingredient X-Ray: { meals: [{ name, day?, emoji?, buy_these, pantry }] },
    -- same shape as the weekly meals-ingredients document.
    ALTER TABLE special_events ADD COLUMN IF NOT EXISTS xray JSONB;
    ALTER TABLE pantry_recipes  ADD COLUMN IF NOT EXISTS source_url TEXT;
    -- Powers the Connections panel: without it there is no way to tell an
    -- actively-used connection from one that authenticated weeks ago.
    ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;
    -- item_prices.price is per "unit". A NULL unit marks a price saved before
    -- units existed: it may be a line total, so it is never multiplied by qty.
    ALTER TABLE item_prices ADD COLUMN IF NOT EXISTS display_name TEXT;
    ALTER TABLE item_prices ADD COLUMN IF NOT EXISTS unit TEXT;
  `);
}

initDb()
  .then(() => seedKamayanFeast())
  .catch(err => console.error('DB init error:', err));

// ── DB status diagnostic ──────────────────────────────────────────────────────
app.get('/api/db-status', async (_req, res) => {
  if (!DB_URL) {
    return res.status(503).json({ ok: false, error: 'no_db_url', detail: 'DATABASE_URL / POSTGRES_URL env var not set' });
  }
  try {
    const { rows } = await pool.query('SELECT NOW() AS now');
    const tableCheck = await pool.query(
      `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = 'cart_state'`
    );
    res.json({ ok: true, db_time: rows[0].now, cart_state_table_exists: tableCheck.rows[0].n === '1' });
  } catch (err) {
    res.status(503).json({ ok: false, error: err.message });
  }
});

// ── In-memory SSE clients  weekKey → Set<Response> ────────────────────────────
const sseClients = new Map();

// `rev` grows with every save, so a page can ignore updates older than what it has.
function broadcast(weekKey, state, reqId, rev) {
  const clients = sseClients.get(weekKey);
  if (!clients || clients.size === 0) return;
  const payload = `data: ${JSON.stringify({ state, reqId: reqId || null, rev })}\n\n`;
  for (const res of clients) {
    try { res.write(payload); } catch { /* client disconnected */ }
  }
}

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(express.json({ limit: '64kb' }));

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ ok: true }));

// ── Meta (version + deploy time) ─────────────────────────────────────────────
app.get('/api/meta', (_req, res) => {
  // `node` is here deliberately: an old runtime silently breaks the MCP
  // transport (see the webcrypto shim up top), so make it checkable.
  res.json({ version, deployedAt: DEPLOY_TIME, env: ENV, node: process.version });
});

// ── Live build { version, requiredVersion, commit, builtAt } — Settings compares it with its own ─
// Unlike deployedAt above, builtAt doesn't change when the container restarts.
app.get('/api/version', (_req, res) => {
  res.set('Cache-Control', 'no-cache');
  try {
    res.json(JSON.parse(readFileSync(path.join(DIST_DIR, 'version.json'), 'utf8')));
  } catch {
    res.json({ version, commit: '', builtAt: null }); // development, or no build
  }
});

// ── DB-backed content routes ──────────────────────────────────────────────────
// These intercept the same URLs the frontend already fetches, serving data
// from Postgres.  A missing row is a 404. A database error is a 503, which the
// service worker answers with the phone's last saved copy.
function dataUnavailable(res, err) {
  console.error('Could not read week data:', err.message);
  res.status(503).json({ error: 'db_error' });
}

// data.json  (manifest)
app.get('/data.json', async (_req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT data FROM manifest WHERE id = 1');
    if (!rows[0]) return next();
    res.json(rows[0].data);
  } catch (err) { dataUnavailable(res, err); }
});

// menus/index.json  — rebuilt from weekly_menus table
app.get('/menus/index.json', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      'SELECT week_date, label FROM weekly_menus ORDER BY week_date DESC',
    );
    if (!rows.length) return next();
    res.json({
      menus: rows.map(r => ({
        filename: `${r.week_date}-menu.md`,
        date:     r.week_date,
        label:    r.label || `Week of ${r.week_date}`,
      })),
    });
  } catch (err) { dataUnavailable(res, err); }
});

// menus/YYYY-MM-DD-menu.md
app.get('/menus/:filename', async (req, res, next) => {
  const m = req.params.filename.match(/^(\d{4}-\d{2}-\d{2})-menu\.md$/);
  if (!m) return next();
  try {
    const { rows } = await pool.query(
      'SELECT content_md FROM weekly_menus WHERE week_date = $1', [m[1]],
    );
    if (!rows[0]) return next();
    res.type('text/plain; charset=utf-8').send(rows[0].content_md);
  } catch (err) { dataUnavailable(res, err); }
});

// shopping-lists/YYYY-MM-DD-shopping-list.md
app.get('/shopping-lists/:filename', async (req, res, next) => {
  const m = req.params.filename.match(/^(\d{4}-\d{2}-\d{2})-shopping-list\.md$/);
  if (!m) return next();
  try {
    const { rows } = await pool.query(
      'SELECT content_md FROM shopping_lists WHERE week_date = $1', [m[1]],
    );
    if (!rows[0]) return next();
    res.type('text/plain; charset=utf-8').send(rows[0].content_md);
  } catch (err) { dataUnavailable(res, err); }
});

// shopping-audits/price-history.json  (must come before the :filename route)
app.get('/shopping-audits/price-history.json', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT content FROM documents WHERE key = 'price-history'",
    );
    if (!rows[0]) return next();
    res.type('application/json').send(rows[0].content);
  } catch (err) { dataUnavailable(res, err); }
});

// shopping-audits/YYYY-MM-DD-audit.json
app.get('/shopping-audits/:filename', async (req, res, next) => {
  const m = req.params.filename.match(/^(\d{4}-\d{2}-\d{2})-audit\.json$/);
  if (!m) return next();
  try {
    const { rows } = await pool.query(
      'SELECT data FROM shopping_audits WHERE shopping_date = $1', [m[1]],
    );
    if (!rows[0]) return next();
    res.json(rows[0].data);
  } catch (err) { dataUnavailable(res, err); }
});

// meal-history.md
app.get('/meal-history.md', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT content FROM documents WHERE key = 'meal-history'",
    );
    if (!rows[0]) return next();
    res.type('text/plain; charset=utf-8').send(rows[0].content);
  } catch (err) { dataUnavailable(res, err); }
});

// price-list.md
app.get('/price-list.md', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT content FROM documents WHERE key = 'price-list'",
    );
    if (!rows[0]) return next();
    res.type('text/plain; charset=utf-8').send(rows[0].content);
  } catch (err) { dataUnavailable(res, err); }
});

// meals-ingredients.json
app.get('/meals-ingredients.json', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT content FROM documents WHERE key = 'meals-ingredients'",
    );
    if (!rows[0]) return next();
    res.type('application/json').send(rows[0].content);
  } catch (err) { dataUnavailable(res, err); }
});

// The browser app's own files, and nothing else: this folder also holds the
// server's source, the house rules and old data files. Production serves the
// build. Without one, serve the same files from source.
if (HAS_BUILD) {
  // File names stay the same between builds, so browsers must revalidate every
  // file rather than reuse an old one.
  app.use(express.static(DIST_DIR, { setHeaders: res => res.set('Cache-Control', 'no-cache') }));
} else {
  for (const name of APP_FILES) {
    const file = path.join(__dirname, name);
    // A folder gets its own static root, so "/lib/../server.mjs" can't climb out.
    if (statSync(file).isDirectory()) app.use(`/${name}`, express.static(file));
    else app.get(name === 'index.html' ? ['/', '/index.html'] : `/${name}`, (_req, res) => res.sendFile(file));
  }
}

// ── GET /api/cart?week=YYYY-MM-DD ────────────────────────────────────────────
// readCart/updateCart/mergeCart — shared by the /api/cart routes below, events
// and the MCP checklist tools.
const CART_COLUMNS = 'state, (EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint AS rev';

// The item names a checklist's indices refer to, or undefined if it has no list.
async function listNames(weekKey, db = pool) {
  const event = /^event:(\d{1,9})$/.exec(weekKey);
  const { rows } = event
    ? await db.query('SELECT shopping_list_md AS md FROM special_events WHERE id = $1', [event[1]])
    : await db.query('SELECT content_md AS md FROM shopping_lists WHERE week_date = $1', [weekKey]);
  const names = itemNames(rows[0]?.md);
  return names.length ? names : undefined;
}

// `names` is added here and never stored: saved indices always match the saved list.
async function readCart(weekKey, db = pool) {
  const { rows } = await db.query(`SELECT ${CART_COLUMNS} FROM cart_state WHERE week_key = $1`, [weekKey]);
  const names = await listNames(weekKey, db);
  const state = rows[0]?.state ?? null;
  return { state: state && { ...state, names }, rev: Number(rows[0]?.rev ?? 0), names };
}

async function readCartState(weekKey) {
  return (await readCart(weekKey)).state;
}

// Until the transaction ends, other saves to this checklist wait their turn.
async function lockCart(db, weekKey) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('cart:' || $1))", [weekKey]);
}

async function writeCart(db, weekKey, { names: _, ...state }, names) {
  // clock_timestamp(), not NOW(): NOW() is when this save started waiting.
  const { rows } = await db.query(
    `INSERT INTO cart_state (week_key, state, updated_at)
     VALUES ($1, $2, clock_timestamp())
     ON CONFLICT (week_key)
     DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at
     RETURNING ${CART_COLUMNS}`,
    [weekKey, JSON.stringify(state)],
  );
  return { state: { ...rows[0].state, names }, rev: Number(rows[0].rev) };
}

// Saves change(current state) and returns the saved { state, rev }. `change` gets
// null if there is no checklist yet, and returns null to leave it as it is.
async function updateCart(weekKey, change, reqId) {
  let changed = false;
  const saved = await inTransaction(async db => {
    await lockCart(db, weekKey);
    const current = await readCart(weekKey, db);
    const next = change(current.state);
    if (!next) return current;
    changed = true;
    return writeCart(db, weekKey, alignChecklist(next, current.names), current.names);
  });
  // Push to all connected clients for this week (real-time sync)
  if (changed) broadcast(weekKey, saved.state, reqId || null, saved.rev);
  return saved;
}

// Call in the transaction that changes a shopping list, after lockCart(): moves the
// saved checks, prices and notes to where their items are now. Renaming an item
// leaves the order alone, so there the positions are right and the names aren't.
async function moveChecks(db, weekKey, oldMd, newMd, { renaming = false } = {}) {
  const { rows } = await db.query('SELECT state FROM cart_state WHERE week_key = $1', [weekKey]);
  if (!rows[0]) return;
  const from = itemNames(oldMd), to = itemNames(newMd);
  const state = renaming && from.length === to.length ? rows[0].state : alignChecklist({ ...rows[0].state, names: from }, to);
  await writeCart(db, weekKey, state);
}

// Tells open checklists that their shopping list changed. Call after the commit.
async function announceList(weekKey) {
  try {
    const { state, rev, names } = await readCart(weekKey);
    broadcast(weekKey, state || { ...emptyChecklist(), names }, null, rev);
  } catch (err) { // the list is saved; phones catch up when they reconnect
    console.error('announceList:', err.message);
  }
}

// Saves rewrite(current list) as a week's shopping list (null = leave it alone).
// Every change to a saved weekly list goes through here, so checks stay with their
// items. Call announceList() once it is committed.
async function rewriteWeekList(db, weekKey, rewrite, options) {
  await lockCart(db, weekKey);
  const { rows } = await db.query('SELECT content_md FROM shopping_lists WHERE week_date = $1', [weekKey]);
  const before = rows[0]?.content_md ?? null;
  const after = rewrite(before);
  if (after == null || after === before) return;
  await db.query(
    `INSERT INTO shopping_lists (week_date, content_md, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (week_date)
     DO UPDATE SET content_md = EXCLUDED.content_md, updated_at = NOW()`,
    [weekKey, after],
  );
  await moveChecks(db, weekKey, before, after, options);
}

async function saveWeekList(weekKey, rewrite, options) {
  await inTransaction(db => rewriteWeekList(db, weekKey, rewrite, options));
  await announceList(weekKey);
}

// Moves an item to another store. Returns moveItemToStore()'s result, or null if
// the week has no list.
async function setItemStore(weekKey, name, store) {
  let result = null;
  await saveWeekList(weekKey, md => {
    if (md == null) return null;
    result = moveItemToStore(md, name, store);
    return result.changed ? result.md : null;
  });
  return result;
}

// Saves only what changed between `base` (what the caller read) and `state`, so
// anything saved by someone else in the meantime is kept.
function mergeCart(weekKey, base, state, reqId) {
  return updateCart(weekKey, current => mergeChecklist(base || emptyChecklist(), state, current || emptyChecklist()), reqId);
}

const normItemName = s => String(s || '').toLowerCase().trim();

function findExtraIndex(state, name) {
  const target = normItemName(name);
  return (state.x || []).findIndex(it => normItemName(it.n) === target);
}

// Cheap duplicate check for add_shopping_item: does this name already show up
// as an extra, or as a substring in the current week's raw shopping-list text?
// Intentionally simple (no attempt to replicate the client's markdown parser
// in clParseMd()/index.html) — good enough to catch "already added this" cases.
async function findLikelyDuplicate(weekKey, name, listMd) {
  const target = normItemName(name);
  if (!target) return null;
  const state = (await readCartState(weekKey)) || emptyChecklist();
  const extraIdx = findExtraIndex(state, name);
  if (extraIdx !== -1) return { where: 'extras', item: state.x[extraIdx] };
  if (listMd && listMd.toLowerCase().includes(target)) return { where: 'shopping_list', item: null };
  return null;
}

// ── Planned-item lookup for the edit_shopping_list_item / set_item_store MCP tools ──
// Parses with the same parseShoppingList() the Live Checklist runs, so
// the indices edit_shopping_list_item writes into cart_state.c/s/prices/qtys
// line up with the client's own item order.

// Move a shopping-list item's bullet line from its current "### Store" section
// to a different one, creating the section if it doesn't exist yet. Operates on
// raw lines (rather than the block-based parse above) so it can splice a single
// line without needing to reconstruct subgroup formatting. Used by set_item_store.
function moveItemToStore(md, itemName, targetStore) {
  const lines = md.split('\n');
  const tripIdx = lines.findIndex(l => l.trim() === '## Shopping List by Trip');
  if (tripIdx === -1) return { found: false };

  const norm = clNorm;
  const targetNorm = norm(targetStore);
  const itemNorm = norm(itemName);

  let itemLineIdx = -1, itemLine = null, itemDisplayName = null, oldStore = null;
  let currentStore = null, bestScore = 0;
  for (let i = tripIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    const storeHeaderMatch = t.match(/^### (.+)/);
    if (storeHeaderMatch) { currentStore = storeHeaderMatch[1].trim(); continue; }
    if (!t.startsWith('- ') && !t.startsWith('* ')) continue;
    const raw = t.replace(/^[-*]\s+/, '').trim();
    const clean = raw.replace(/\s*\*?\(.*?\)\*?/g, '').replace(/\s*—.*$/, '').trim();
    const cleanNorm = norm(clean);
    let score = 0;
    if (cleanNorm === itemNorm) score = 1000;
    else if (cleanNorm.includes(itemNorm) || itemNorm.includes(cleanNorm)) score = Math.min(cleanNorm.length, itemNorm.length);
    if (score > bestScore) {
      bestScore = score; itemLineIdx = i; itemLine = lines[i]; itemDisplayName = clean; oldStore = currentStore;
    }
  }
  if (itemLineIdx === -1) return { found: false };
  if (oldStore && norm(oldStore) === targetNorm) {
    return { found: true, changed: false, store: oldStore, displayName: itemDisplayName };
  }

  lines.splice(itemLineIdx, 1);

  let targetHeaderIdx = -1;
  for (let i = tripIdx + 1; i < lines.length; i++) {
    const m = lines[i].trim().match(/^### (.+)/);
    if (m && norm(m[1].trim()) === targetNorm) { targetHeaderIdx = i; break; }
  }
  if (targetHeaderIdx !== -1) {
    lines.splice(targetHeaderIdx + 1, 0, itemLine);
  } else {
    lines.push(`### ${targetStore}`, itemLine);
  }

  return { found: true, changed: true, store: targetStore, displayName: itemDisplayName, md: lines.join('\n') };
}

app.get('/api/cart', async (req, res) => {
  try {
    const weekKey = String(req.query.week || 'current').slice(0, 50);
    const { state, rev } = await readCart(weekKey);
    res.set('X-Checklist-Rev', String(rev)).json(state);
  } catch (err) {
    console.error('GET /api/cart:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── POST /api/cart  body: { week, state, base } ───────────────────────────────
// `base` is the saved checklist the page started from. Versions before 1.0.111
// don't send it, and replace the whole checklist.
app.post('/api/cart', async (req, res) => {
  try {
    const weekKey = String(req.body.week || 'current').slice(0, 50);
    const state   = req.body.state;

    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      return res.status(400).json({ error: 'invalid_state' });
    }

    const reqId = String(req.body.reqId || '').slice(0, 64) || null;
    const { base } = req.body;
    const saved = base && typeof base === 'object' && !Array.isArray(base)
      ? await mergeCart(weekKey, base, state, reqId)
      : await updateCart(weekKey, () => state, reqId);
    res.json({ ok: true, ...saved });
  } catch (err) {
    console.error('POST /api/cart:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── GET /api/item-prices  ─────────────────────────────────────────────────────
app.get('/api/item-prices', async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT name, price FROM item_prices');
    const result = {};
    for (const r of rows) result[r.name] = parseFloat(r.price);
    res.json(result);
  } catch (err) {
    console.error('GET /api/item-prices:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── Item prices: permanent per-unit price + default unit for each item ────────
// Shared by the Prices tab, the Live Checklist and the item-price MCP tools.
// Rows are keyed by clNorm(name), the same key the checklist parser looks up.
const itemPriceRow = r => ({
  key: r.name, name: r.display_name || r.name, price: parseFloat(r.price), unit: r.unit,
  updatedAt: r.updated_at,
});

async function listItemPrices() {
  const { rows } = await pool.query('SELECT * FROM item_prices ORDER BY name');
  return rows.map(itemPriceRow);
}

// Create or update one saved price. Omitted fields keep their current value;
// `defaultUnit` applies only when neither the caller nor the row has a unit.
// Returns { item, created }, or null when a new item has no price.
async function saveItemPrice(db, { name, price, unit, defaultUnit }) {
  const key = clNorm(name);
  const cleanUnit = normUnit(unit) || null;
  const cleanPrice = price == null ? null : Math.round(price * 100) / 100;
  if (cleanPrice == null) {
    const { rows } = await db.query(
      `UPDATE item_prices SET unit = COALESCE($2, unit), updated_at = NOW()
       WHERE name = $1 RETURNING *`,
      [key, cleanUnit],
    );
    return rows[0] ? { item: itemPriceRow(rows[0]), created: false } : null;
  }
  const { rows } = await db.query(
    `INSERT INTO item_prices AS p (name, display_name, price, unit, updated_at)
     VALUES ($1, $2, $3, COALESCE($4, $5), NOW())
     ON CONFLICT (name) DO UPDATE SET
       price = EXCLUDED.price,
       unit = COALESCE($4, p.unit, $5),
       display_name = COALESCE(p.display_name, EXCLUDED.display_name),
       updated_at = NOW()
     RETURNING *, (xmax = 0) AS created`,
    [key, name.replace(/\s*\(.*?\)/g, '').trim(), cleanPrice, cleanUnit, defaultUnit || null],
  );
  return { item: itemPriceRow(rows[0]), created: rows[0].created };
}

async function deleteItemPrice(name) {
  const { rows } = await pool.query('DELETE FROM item_prices WHERE name = $1 RETURNING *', [clNorm(name)]);
  return rows[0] ? itemPriceRow(rows[0]) : null;
}

// ── GET /api/item-prices/details — everything the Prices tab and checklist need
// (GET /api/item-prices keeps its old name → number shape for cached clients.)
app.get('/api/item-prices/details', async (_req, res) => {
  try {
    res.json(await listItemPrices());
  } catch (err) {
    console.error('GET /api/item-prices/details:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── PUT /api/item-prices  body: { name, price, unit? } ─────────────────────────
app.put('/api/item-prices', async (req, res) => {
  try {
    const name  = String(req.body.name || '').slice(0, 200).trim();
    const unit  = String(req.body.unit || '').slice(0, 30);
    const price = Number(req.body.price ?? NaN);
    if (!clNorm(name) || req.body.price === '' || !Number.isFinite(price) || price < 0) {
      return res.status(400).json({ error: 'invalid_params' });
    }
    const { item } = await saveItemPrice(pool, { name, price, unit });
    res.json({ ok: true, item });
  } catch (err) {
    console.error('PUT /api/item-prices:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── DELETE /api/item-prices/:name — forget a saved price ───────────────────────
app.delete('/api/item-prices/:name', async (req, res) => {
  try {
    const removed = await deleteItemPrice(req.params.name);
    if (!removed) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/item-prices:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// Strip trailing " (4/17 — tx1)" / " (3/21)" style suffixes from old store names.
// Only removes a trailing parenthetical whose first char is a digit (date-like).
// Also merges known aliases to a canonical name.
const STORE_ALIASES = {
  'ideal foods': 'Ideal Food Basket',
  'ideal food basket': 'Ideal Food Basket',
};
function normalizeStore(name) {
  const stripped = String(name).replace(/\s*\(\d[^)]*\)\s*$/, '').trim();
  return STORE_ALIASES[stripped.toLowerCase()] ?? stripped;
}
// Merge a by_store object, normalizing all keys and summing amounts.
function normByStore(bs) {
  if (!bs || typeof bs !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(bs)) {
    const nk = normalizeStore(k);
    out[nk] = parseFloat(((out[nk] || 0) + v).toFixed(2));
  }
  return out;
}

// ── GET /api/audits — all trips for reporting (includes special event spend) ───
app.get('/api/audits', async (_req, res) => {
  try {
    const [auditsResult, eventsResult] = await Promise.all([
      pool.query('SELECT week_date, data FROM shopping_audits ORDER BY week_date DESC'),
      pool.query('SELECT id, name, week, budget, total_spent, by_store FROM special_events WHERE total_spent > 0 ORDER BY week DESC'),
    ]);

    // Build week map from audit rows
    const weekMap = new Map();
    for (const r of auditsResult.rows) {
      const d = r.data || {};
      weekMap.set(r.week_date, {
        week:            r.week_date,
        budget:          d.budget          ?? d.list_estimate       ?? 0,
        actual:          d.actual          ?? d.total_spent         ?? null,
        checklist_total: d.checklist_total ?? d.on_list_total_est   ?? null,
        item_count:           d.item_count           ?? null,
        budget_item_count:    d.budget_item_count    ?? null,
        receipt_line_items:   d.receipt_line_items   ?? null,
        by_store:        normByStore(d.by_store ?? {}),
        variance:        d.variance        ?? (
          (d.actual ?? d.total_spent ?? null) != null
            ? (d.actual ?? d.total_spent) - (d.budget ?? d.list_estimate ?? 0)
            : null
        ),
      });
    }

    // Merge special event spend into matching week rows (or create synthetic rows)
    for (const ev of eventsResult.rows) {
      const spent    = parseFloat(ev.total_spent || 0);
      const weekKey  = ev.week || '';
      const storeKey = `🎉 ${ev.name}`;
      if (weekMap.has(weekKey)) {
        const row = weekMap.get(weekKey);
        row.by_store[storeKey] = spent;
        row.actual = parseFloat(((row.actual || 0) + spent).toFixed(2));
        row.variance = parseFloat((row.actual - row.budget).toFixed(2));
      } else if (weekKey) {
        weekMap.set(weekKey, {
          week:            weekKey,
          budget:          parseFloat(ev.budget || 0),
          actual:          spent,
          checklist_total: null,
          item_count:      null,
          budget_item_count: null,
          receipt_line_items: null,
          by_store:        { [storeKey]: spent },
          variance:        parseFloat((spent - parseFloat(ev.budget || 0)).toFixed(2)),
          special_event_only: true,
        });
      }
    }

    const result = [...weekMap.values()].sort((a, b) => b.week.localeCompare(a.week));
    res.json(result);
  } catch (err) {
    console.error('GET /api/audits:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── POST /api/audits — two modes: receipt entry OR checklist auto-save ─────────
// Receipt mode:   { week, store, receipt_amount }       — sets store → amount in by_store
// Checklist mode: { week, budget, checklist_total, item_count } — updates estimates only
app.post('/api/audits', async (req, res) => {
  try {
    const week = String(req.body.week || '').slice(0, 20).trim();
    if (!week) return res.status(400).json({ error: 'week_required' });

    // Fetch existing row so we can merge
    const { rows } = await pool.query(
      'SELECT data FROM shopping_audits WHERE shopping_date = $1', [week],
    );
    const existing = rows[0]?.data || {};

    let data;
    if (req.body.store != null && req.body.receipt_amount != null) {
      // ── Receipt entry mode ──────────────────────────────────────────────────
      const store  = normalizeStore(String(req.body.store).slice(0, 150));
      const amount = parseFloat(req.body.receipt_amount);
      if (!store || isNaN(amount) || amount < 0) {
        return res.status(400).json({ error: 'invalid_params' });
      }
      const by_store = normByStore(existing.by_store || {});
      by_store[store] = parseFloat(amount.toFixed(2));  // replaces existing amount for this store
      const actual = parseFloat(
        Object.values(by_store).reduce((s, v) => s + v, 0).toFixed(2),
      );
      // If this row has no budget, pull it from the nearest row within ±14 days
      // (handles the case where a receipt date differs from the checklist week key).
      let budget = existing.budget || 0;
      if (!budget) {
        const { rows: nearby } = await pool.query(
          `SELECT data FROM shopping_audits
           WHERE shopping_date != $1
             AND (data->>'budget')::numeric > 0
           ORDER BY ABS(shopping_date::date - $1::date)
           LIMIT 1`,
          [week],
        );
        if (nearby.length > 0) budget = parseFloat(nearby[0].data?.budget) || 0;
      }
      const lineItems = req.body.receipt_line_items != null
        ? parseInt(req.body.receipt_line_items, 10) : undefined;
      data = {
        ...existing,
        by_store,
        actual,
        variance: parseFloat((actual - budget).toFixed(2)),
        ...(lineItems > 0 ? { receipt_line_items: lineItems } : {}),
      };
    } else {
      // ── Checklist auto-save mode ────────────────────────────────────────────
      const budget              = typeof req.body.budget              === 'number' ? req.body.budget              : (existing.budget ?? 0);
      const budget_item_count   = typeof req.body.budget_item_count   === 'number' ? req.body.budget_item_count   : (existing.budget_item_count ?? null);
      const checklist_total     = typeof req.body.checklist_total     === 'number' ? req.body.checklist_total     : (existing.checklist_total ?? null);
      const item_count          = typeof req.body.item_count          === 'number' ? req.body.item_count          : (existing.item_count ?? 0);
      // Never overwrite receipt-entered actual / by_store
      const actual = existing.actual ?? null;
      data = {
        ...existing,
        budget,
        budget_item_count,
        checklist_total,
        item_count,
        actual,
        variance: actual != null
          ? parseFloat((actual   - budget).toFixed(2))
          : parseFloat(((checklist_total ?? 0) - budget).toFixed(2)),
      };
    }

    await pool.query(
      `INSERT INTO shopping_audits (shopping_date, week_date, data, updated_at)
       VALUES ($1, $1, $2, NOW())
       ON CONFLICT (shopping_date)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [week, JSON.stringify(data)],
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /api/audits:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── GET /api/audit-stores — distinct store names for autocomplete ──────────────
app.get('/api/audit-stores', async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT data FROM shopping_audits');
    const stores = new Set();
    for (const r of rows) {
      const bs = r.data?.by_store;
      if (bs && typeof bs === 'object') Object.keys(bs).forEach(k => stores.add(normalizeStore(k)));
    }
    res.json([...stores].sort());
  } catch (err) {
    console.error('GET /api/audit-stores:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── DELETE /api/audits/:date — remove a single trip record ──────────────────────
app.delete('/api/audits/:date', async (req, res) => {
  try {
    const date = String(req.params.date || '').slice(0, 20).trim();
    if (!date) return res.status(400).json({ error: 'date_required' });
    const { rowCount } = await pool.query(
      'DELETE FROM shopping_audits WHERE shopping_date = $1', [date],
    );
    res.json({ ok: true, deleted: rowCount });
  } catch (err) {
    console.error('DELETE /api/audits:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── GET /api/cart/events?week=YYYY-MM-DD  (Server-Sent Events) ────────────────
app.get('/api/cart/events', (req, res) => {
  const weekKey = String(req.query.week || 'current').slice(0, 50);

  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // prevent nginx buffering
  res.flushHeaders();

  // Let the client know the connection is open
  res.write(': connected\n\n');

  // Register client
  if (!sseClients.has(weekKey)) sseClients.set(weekKey, new Set());
  sseClients.get(weekKey).add(res);

  // Heartbeat every 25 s keeps the connection alive through proxies / Railway
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { clearInterval(heartbeat); }
  }, 25_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.get(weekKey)?.delete(res);
  });
});

// ── Planning Notes API ────────────────────────────────────────────────────────
// Freeform notes for the next week's meal plan (replaces the old separate
// "Meal Ideas" + "Next Week Notes" features — Claude doesn't need structured
// fields a human-scannable UI wanted, just plain text). Resolved automatically
// by /api/import-week, or manually from the UI.

app.get('/api/planning-notes', async (req, res) => {
  try {
    const q = req.query.all === '1'
      ? 'SELECT * FROM planning_notes ORDER BY created_at DESC'
      : 'SELECT * FROM planning_notes WHERE resolved_at IS NULL ORDER BY created_at DESC';
    const { rows } = await pool.query(q);
    res.json({ notes: rows });
  } catch (err) {
    console.error('GET /api/planning-notes:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

app.post('/api/planning-notes', async (req, res) => {
  try {
    const content = String(req.body.content || '').trim();
    if (!content) return res.status(400).json({ error: 'content required' });
    const { rows } = await pool.query(
      `INSERT INTO planning_notes (content) VALUES ($1) RETURNING *`,
      [content],
    );
    res.status(201).json({ note: rows[0] });
  } catch (err) {
    console.error('POST /api/planning-notes:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

app.patch('/api/planning-notes/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (req.body.content != null) {
      const content = String(req.body.content).trim();
      if (!content) return res.status(400).json({ error: 'content required' });
      const { rows } = await pool.query(
        'UPDATE planning_notes SET content = $1 WHERE id = $2 RETURNING *', [content, id],
      );
      return res.json({ note: rows[0] });
    }
    if (req.body.resolved) {
      const { rows } = await pool.query(
        'UPDATE planning_notes SET resolved_at = NOW() WHERE id = $1 RETURNING *', [id],
      );
      return res.json({ note: rows[0] });
    }
    res.status(400).json({ error: 'no valid fields' });
  } catch (err) {
    console.error('PATCH /api/planning-notes:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

app.delete('/api/planning-notes/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM planning_notes WHERE id = $1', [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/planning-notes:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── Prompt Generator API ──────────────────────────────────────────────────────

function pgNextMonday() {
  const today = new Date();
  const day = today.getDay();
  const daysUntilMonday = day === 1 ? 7 : (8 - day) % 7;
  const next = new Date(today);
  next.setDate(today.getDate() + daysUntilMonday);
  return next.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

// The meals written up in a menu, in order: each starts "**Name** *(Day…)*".
// Menus are the record of past meals because every week has one in this format;
// the meal-history document is free-form notes.
function mealsInMenu(menuMd) {
  return menuMd.split(/^(?=\*\*[^*\n]+\*\*[ \t]*\*\()/m)
    .filter(block => /^\*\*[^*\n]+\*\*[ \t]*\*\(/.test(block)) // not the text before the first meal
    .map(block => ({ title: block.match(/^\*\*([^*\n]+)\*\*/)[1].trim(), block }))
    .filter(m => !/^(Cooking Overview|Garnishes|Ingredients)/i.test(m.title));
}

// The latest weeks' meals, newest week first.
async function getRecentWeeks(count = 6) {
  const { rows } = await pool.query(
    'SELECT week_date, content_md FROM weekly_menus ORDER BY week_date DESC LIMIT $1', [count],
  );
  return rows.map(r => ({ weekDate: r.week_date, meals: mealsInMenu(r.content_md).map(m => m.title) }));
}

app.get('/api/generate-prompt', async (_req, res) => {
  try {
    const weekDate = pgNextMonday();
    const recentMeals = (await getRecentWeeks()).flatMap(w => w.meals);

    // Get open planning notes
    const notesRes = await pool.query(
      `SELECT id, content FROM planning_notes WHERE resolved_at IS NULL ORDER BY created_at`
    );
    const openNotes = notesRes.rows;

    // Get pantry recipes
    const pantryRes = await pool.query(
      `SELECT name, category, yield_desc, keeps_desc, notes, source_url FROM pantry_recipes ORDER BY name`
    );
    const pantryItems = pantryRes.rows;

    // Build optional context blocks
    let notesBlock = '';
    if (openNotes.length) {
      const lines = openNotes.map(n => `- ${n.content}`).join('\n');
      notesBlock = `\n**Notes for next week (please honor these):**\n${lines}\n`;
    }

    let pantryBlock = '';
    if (pantryItems.length) {
      const lines = pantryItems.map(p => {
        let line = `- **${p.name}**`;
        if (p.category) line += ` (${p.category})`;
        if (p.yield_desc) line += ` — ${p.yield_desc}`;
        if (p.keeps_desc) line += ` · keeps ${p.keeps_desc}`;
        if (p.source_url) line += ` · recipe: ${p.source_url}`;
        if (p.notes) line += `\n  Notes: ${p.notes.split('\n')[0]}`;
        return line;
      }).join('\n');
      pantryBlock = `\n**Homemade pantry items available (already made — do NOT add their ingredients to the shopping list. Feel free to suggest using them in meals or as condiments):**\n${lines}\n`;
    }

    const prompt = `I need a meal plan for the next week. Here is the criteria:

1. Needs to be 5 dinners to cook + 1 breakfast
2. Keep them to under an hour to make, preferably closer to 30 min
3. Keep them budget friendly
4. Diversify the meals (cuisine) — don't be shy about non-mainstream, think outside the box, and **avoid repeating the same cuisine twice in one week**
5. Rainbow plate mentality — always a serving of veggie and protein. Veggie proteins are ok too. **Every meal must include a fresh fruit as a side** — list it in both the meal summary and ingredients. Pick fruits that pair with the cuisine where possible.
6. If we do pork, we need to do a pork portion and a non-pork portion for a couple family members.
7. We are a family of 4 with two teens
8. **Tuesday must be a super fast meal (≤20 min)** — we get home at 8pm. Think mac and cheese, hot dogs, quesadillas, charcuterie board, ramen, grilled cheese, etc. No-cook is fine but not required — speed is the priority.
9. **Thursday must be a kid-friendly prep meal** — the teens make it themselves. Keep it simple with clear steps (tacos, pasta, stir fry, sheet pan, etc.)

**Health goals to keep in mind (soft guidelines, not hard rules):**
- Reduce bloating: pull back on high-FODMAP ingredients (onions, garlic, beans, cruciferous veggies) where possible — don't eliminate, just don't lead with them. Prefer meals that are easy to digest on weeknights.
- Weight loss: protein at every meal, half the plate veggies, sensible portions. Ginger, lemon/lime, avocado, sweet potato, and banana are all good additions where they fit naturally.
- Lighter weeknight dinners preferred — the family does a short walk after dinner.

**Context:**
- Week of ${weekDate}
- Recent meals to avoid repeating (last 6 weeks): ${recentMeals.join(', ')}
- We are in Brooklyn buying at small markets (higher prices than chain stores)
${notesBlock}${pantryBlock}
**Pantry staples — do NOT add these to the shopping list:**
- Olive oil, vegetable oil, canola oil, butter
- Soy sauce, fish sauce, rice vinegar, sesame oil
- Chicken broth, vegetable broth
- Salt, black pepper, red pepper flakes
- Cumin, paprika, chili powder, garlic powder, oregano, turmeric, coriander, cinnamon, bay leaves
- Jasmine rice, all-purpose flour, sugar
- Canned tomatoes, tomato paste, canned chickpeas, black beans, kidney beans
- Couscous, pasta
- Hot sauce, Worcestershire sauce, ketchup
- Fresh garlic, fresh ginger

**Weekly recurring items — always include in the shopping list:**
- Chips (2 bags — always specify type, e.g. tortilla, salt & vinegar; note the meal if applicable)
- Cereal (2 boxes)
- Lactaid whole milk (1 half-gallon)
- Almond milk (1 gallon)
- Eggs (1 dozen)
- Assorted fresh fruit (~$10–$15)
- Ice cream (1 container)
- Trail mix (1 bag)
- Mango juice (1 bottle/carton)
- Condensed milk (1 can)
- Toilet paper (1 pack)
- Paper towels (1 pack)

---

Please present 5 dinners + 1 breakfast for approval first (name + key components + estimated time), label which is **Tuesday (fast/easy)** and which is **Thursday (kids prep)**, then after I confirm generate the full output in these sections:

**FILE 1 — \`menus/YYYY-MM-DD-menu.md\`**

Use the Monday date for the filename. Structure:
\`\`\`
# Menu — [Week Label]

## Quick Glance Meals

### Sun–Fri Plan
- [emoji] [Meal Name] *([DAY LABEL, Date])* — [key components] — [fruit side] — [X] min
...

### For Following Week
(optional ideas)

[One short narrative paragraph summarizing the week's theme/flow]

---

## Deeper View

**[Meal Name]** *([Day, Date])*
Total time: ~X min · Approx calories: ~XXX per adult

> [1–2 sentence flavor/background note]

**Ingredients Used**

- Ingredient
- [Fruit] (served on the side)

**Cooking Overview**

1. Step
2. Step

---
\`\`\`
Format rules: title + day on same line; blank line after bold labels before lists; numbered steps only; fruit in both Quick Glance and Ingredients Used.

**FILE 2 — \`shopping-lists/YYYY-MM-DD-shopping-list.md\`**

\`\`\`
# Shopping List — [Date Range] — ~$XXX

> [Notes blurb: where to find specialty items, substitutes, tips]

---

🥬 **PRODUCE**
- Item (qty) — Meal Name — ~$price ea — **~$total**
...
Produce Subtotal: **~$XX.XX**

🥩 **PROTEINS**
...

🧀 **DAIRY & REFRIGERATED**
...

🛒 **PANTRY & DRY GOODS**
...

🧻 **HOUSEHOLD**
...

🛍 **WEEKLY STAPLES**
...

---
| Category | Est. Total |
|---|---|
| Produce | $XX |
| **GRAND TOTAL** | **~$XXX** |
\`\`\`
Every line item includes the meal it's for. After the grand total, add:
\`\`\`
## Shopping List by Trip

### [Store Name]

**— Produce —**
- Item (qty) — Meal Name

**— Proteins —**
- Item (qty) — Meal Name

**— Dairy —**
- Item (qty) — Meal Name

**— Aisles —**
- Item (qty) — Meal Name or weekly

**— Household —**
- Item (qty) — weekly
\`\`\`

**FILE 3 — \`data.json\` currentWeek block**

Output only the updated \`currentWeek\` JSON block:
\`\`\`json
"currentWeek": "YYYY-MM-DD",
"weekLabel": "Sun Mon D - Fri Mon D, YYYY",
"shoppingDate": "YYYY-MM-DD",
"files": {
  "menu": "menus/YYYY-MM-DD-menu.md",
  "shoppingList": "shopping-lists/YYYY-MM-DD-shopping-list.md"
},
"meals": [
  { "name": "...", "day": "Sunday, Mon D", "emoji": "...", "time": "X min", "tag": "", "tagType": "" }
]
\`\`\`
tagType values: "fast" (Tuesday), "teen" (Thursday), "special", "" (none).

**FILE 4 — \`meal-history.md\` entry**

\`\`\`
## [Week Label]

### Dinners
- [emoji] [Meal Name] *([DAY LABEL])* — key components — X min

### Breakfast / Brunch
- [emoji] [Meal Name] *([DAY LABEL])* — key components — X min

### Notes
- Any substitutions or "For Following Week" ideas
\`\`\`

**FILE 5 — \`menus/index.json\` entry**

\`\`\`json
{ "filename": "YYYY-MM-DD-menu.md", "date": "YYYY-MM-DD", "label": "Week of Month D, YYYY" }
\`\`\`

**FILE 6 — \`meals-ingredients.json\` (FULL FILE REPLACEMENT)**

\`\`\`json
{
  "week": "YYYY-MM-DD",
  "meals": [
    {
      "name": "Exact Meal Name from data.json",
      "day": "Monday",
      "emoji": "🍽",
      "buy_these": ["Every ingredient from the shopping list for this meal"],
      "pantry": ["Oil, salt, garlic, broth, pantry spices assumed at home"]
    }
  ]
}
\`\`\`

**FILE 7 — MACHINE-READABLE IMPORT BLOCK**

After all files above, output this exact block so the dashboard can auto-import the week:

\`\`\`
<!--WEEK_IMPORT_START-->
{
  "weekDate": "YYYY-MM-DD",
  "weekLabel": "Week of Mon May 11 - Fri May 16, 2026",
  "shoppingDate": "YYYY-MM-DD",
  "meals": [
    { "name": "...", "day": "Monday, May 11", "emoji": "...", "time": "X min", "tag": "", "tagType": "" }
  ],
  "mealHistoryEntry": "## Week of ...\\n\\n### Dinners\\n- ...\\n\\n### Breakfast / Brunch\\n- ...\\n\\n### Notes\\n- ...",
  "followingWeekIdeas": "idea 1; idea 2",
  "menuMd": "[exact full content of FILE 1 — every character]",
  "shoppingListMd": "[exact full content of FILE 2 — every character]",
  "mealsIngredients": [exact JSON object from FILE 6 — embed as JSON not a string]
}
<!--WEEK_IMPORT_END-->
\`\`\`

Rules for FILE 7: weekDate = Monday in YYYY-MM-DD; meals exactly match FILE 3; menuMd/shoppingListMd = complete raw text with newlines escaped as \\n; mealsIngredients = full JSON object from FILE 6 embedded as JSON; mealHistoryEntry = full FILE 4 text with newlines escaped. The block must be valid JSON — do NOT truncate any field.`;

    res.json({ prompt, weekDate, recentMeals, openNotes });
  } catch (err) {
    console.error('GET /api/generate-prompt:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── Past Meal Search API ──────────────────────────────────────────────────────
app.get('/api/search-past-meals', async (req, res) => {
  const q = String(req.query.q || '').toLowerCase().trim();
  if (q.length < 2) return res.json({ results: [] });
  try {
    const { rows } = await pool.query('SELECT week_date, content_md FROM weekly_menus ORDER BY week_date DESC');
    const results = rows.flatMap(row => mealsInMenu(row.content_md)
      .filter(m => m.title.toLowerCase().includes(q))
      .map(m => {
        const overview = m.block.match(/\*\*Cooking Overview\*\*\s*\n([\s\S]*?)(?=\n---|\n\*\*[A-Z]|\n##|$)/);
        return { title: m.title, weekDate: row.week_date, cookingSteps: overview ? overview[1].trim() : null };
      }));
    res.json({ results: results.slice(0, 8) });
  } catch (err) {
    console.error('GET /api/search-past-meals:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// Runs fn(client) in one transaction: everything it writes is saved, or nothing is.
async function inTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {}); // keep the original error
    throw err;
  } finally {
    client.release();
  }
}

// ── importWeekToDb — save a full AI-generated week to the database ────────────
// Shared by POST /api/import-week (below) and the MCP `import_new_week` tool.
// Throws { status, error, detail } on validation failure.
async function importWeekToDb(payload) {
  const {
    weekDate, weekLabel, shoppingDate,
    meals, mealHistoryEntry,
    menuMd, shoppingListMd, mealsIngredients,
    resolvedNoteIds,
  } = payload;

  // Validate required fields
  if (!weekDate || !/^\d{4}-\d{2}-\d{2}$/.test(weekDate)) {
    throw { status: 400, error: 'invalid_week_date', detail: 'weekDate must be YYYY-MM-DD' };
  }
  if (!menuMd || typeof menuMd !== 'string' || menuMd.trim().length < 10) {
    throw { status: 400, error: 'menu_md_required' };
  }
  if (!shoppingListMd || typeof shoppingListMd !== 'string' || shoppingListMd.trim().length < 10) {
    throw { status: 400, error: 'shopping_list_md_required' };
  }
  if (!Array.isArray(meals) || !meals.length) {
    throw { status: 400, error: 'meals_array_required' };
  }

  const effectiveShoppingDate = (shoppingDate && /^\d{4}-\d{2}-\d{2}$/.test(shoppingDate))
    ? shoppingDate : weekDate;
  const effectiveLabel = (weekLabel && typeof weekLabel === 'string')
    ? weekLabel.trim() : `Week of ${weekDate}`;

  // All or nothing: a week that fails part-way must not replace the current one.
  await inTransaction(async db => {
    // 1. Upsert weekly_menus
    await db.query(
      `INSERT INTO weekly_menus (week_date, label, content_md, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (week_date)
       DO UPDATE SET label = EXCLUDED.label, content_md = EXCLUDED.content_md, updated_at = NOW()`,
      [weekDate, effectiveLabel, menuMd.trim()],
    );

    // 2. Save the shopping list. If this week is being imported again, its checks stay
    // with their items.
    await rewriteWeekList(db, weekDate, () => shoppingListMd.trim());

    // 3. Update manifest: the current week becomes Last Week, and the new one replaces
    // it. All other top-level keys are kept. Importing the same week again, or an
    // earlier one to correct a wrong date, leaves Last Week as it was.
    const { rows: manifestRows } = await db.query('SELECT data FROM manifest WHERE id = 1 FOR UPDATE');
    const old = manifestRows[0]?.data || {};
    const lastWeek = old.currentWeek && weekDate > old.currentWeek
      ? { currentWeek: old.currentWeek, weekLabel: old.weekLabel, shoppingDate: old.shoppingDate, files: old.files, meals: old.meals }
      : old.lastWeek;
    const updatedManifest = {
      ...old,
      lastWeek,
      currentWeek:  weekDate,
      weekLabel:    effectiveLabel,
      shoppingDate: effectiveShoppingDate,
      files: {
        menu:         `menus/${weekDate}-menu.md`,
        shoppingList: `shopping-lists/${weekDate}-shopping-list.md`,
      },
      meals,
    };
    await db.query(
      `INSERT INTO manifest (id, data, updated_at)
       VALUES (1, $1, NOW())
       ON CONFLICT (id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [JSON.stringify(updatedManifest)],
    );

    // 4. Prepend mealHistoryEntry to meal-history document
    if (mealHistoryEntry && typeof mealHistoryEntry === 'string' && mealHistoryEntry.trim()) {
      const { rows: histRows } = await db.query(
        "SELECT content FROM documents WHERE key = 'meal-history'",
      );
      const existing = histRows[0]?.content || '';
      const updated  = mealHistoryEntry.trim() + '\n\n' + existing;
      await db.query(
        `INSERT INTO documents (key, content, updated_at)
         VALUES ('meal-history', $1, NOW())
         ON CONFLICT (key)
         DO UPDATE SET content = EXCLUDED.content, updated_at = NOW()`,
        [updated],
      );
    }

    // 5. Replace meals-ingredients document
    if (mealsIngredients && typeof mealsIngredients === 'object') {
      await db.query(
        `INSERT INTO documents (key, content, updated_at)
         VALUES ('meals-ingredients', $1, NOW())
         ON CONFLICT (key)
         DO UPDATE SET content = EXCLUDED.content, updated_at = NOW()`,
        [JSON.stringify(mealsIngredients)],
      );
    }

    // 6. Resolve planning notes — either the specific ones named, or (default,
    // matching the old meal_ideas behavior) every note still open.
    if (Array.isArray(resolvedNoteIds) && resolvedNoteIds.length) {
      await db.query(
        'UPDATE planning_notes SET resolved_at = NOW(), resolved_week_date = $1 WHERE id = ANY($2::int[]) AND resolved_at IS NULL',
        [weekDate, resolvedNoteIds],
      );
    } else {
      await db.query(
        'UPDATE planning_notes SET resolved_at = NOW(), resolved_week_date = $1 WHERE resolved_at IS NULL',
        [weekDate],
      );
    }
  });
  await announceList(weekDate);

  return { ok: true, weekDate, weekLabel: effectiveLabel };
}

// ── POST /api/import-week — save a full AI-generated week to the database ─────
app.post('/api/import-week', async (req, res) => {
  try {
    const result = await importWeekToDb(req.body);
    res.json(result);
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.error, detail: err.detail });
    console.error('POST /api/import-week:', err.message);
    res.status(500).json({ error: 'db_error', detail: err.message });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

// ── Pantry Recipes API ────────────────────────────────────────────────────────

// GET /api/pantry-recipes — list all pantry recipes
app.get('/api/pantry-recipes', async (_req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM pantry_recipes ORDER BY category, name',
    );
    res.json({ recipes: rows });
  } catch (err) {
    console.error('GET /api/pantry-recipes:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// POST /api/pantry-recipes — create a new pantry recipe
app.post('/api/pantry-recipes', async (req, res) => {
  try {
    const { name, category, yield_desc, keeps_desc, recipe_md, ingredients, notes, source_url } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name required' });
    const { rows } = await pool.query(
      `INSERT INTO pantry_recipes (name, category, yield_desc, keeps_desc, recipe_md, ingredients, notes, source_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [name.trim(), category || null, yield_desc || null, keeps_desc || null,
       recipe_md || null, JSON.stringify(ingredients || []), notes || null, source_url || null],
    );
    res.status(201).json({ recipe: rows[0] });
  } catch (err) {
    console.error('POST /api/pantry-recipes:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// PATCH /api/pantry-recipes/:id — update fields or mark last made
app.patch('/api/pantry-recipes/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (req.body.mark_made) {
      const today = new Date().toISOString().slice(0, 10);
      const { rows } = await pool.query(
        'UPDATE pantry_recipes SET last_made = $1 WHERE id = $2 RETURNING *', [today, id],
      );
      return res.json({ recipe: rows[0] });
    }
    const allowed = ['name', 'category', 'yield_desc', 'keeps_desc', 'recipe_md', 'ingredients', 'notes', 'source_url', 'last_made'];
    const fields = [], vals = [];
    for (const [k, v] of Object.entries(req.body)) {
      if (allowed.includes(k)) {
        fields.push(`${k} = $${fields.length + 1}`);
        vals.push(k === 'ingredients' ? JSON.stringify(v) : v);
      }
    }
    if (!fields.length) return res.status(400).json({ error: 'no valid fields' });
    vals.push(id);
    const { rows } = await pool.query(
      `UPDATE pantry_recipes SET ${fields.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals,
    );
    res.json({ recipe: rows[0] });
  } catch (err) {
    console.error('PATCH /api/pantry-recipes/:id:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// DELETE /api/pantry-recipes/:id
app.delete('/api/pantry-recipes/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM pantry_recipes WHERE id = $1', [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /api/pantry-recipes/:id:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── Special Events API ────────────────────────────────────────────────────────

function evSlug(name, date) {
  return date + '-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// GET /api/special-events — list all events
app.get('/api/special-events', async (_req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM special_events ORDER BY date DESC',
    );
    res.json({ events: rows });
  } catch (err) {
    console.error('GET /api/special-events:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// GET /api/special-events/:id
app.get('/api/special-events/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { rows } = await pool.query('SELECT * FROM special_events WHERE id = $1', [id]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    res.json({ event: rows[0] });
  } catch (err) {
    console.error('GET /api/special-events/:id:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// Shared by the REST routes below and the MCP event tools.
const EVENT_FIELDS = ['name','date','week','budget','shopping_list_md','recipes_md','prep_md','packing_list_md','notes','xray'];

// pg sends a JS array as a Postgres array, not JSON, so JSONB values are
// stringified explicitly. null/'' clears the X-Ray.
const eventXrayParam = v => (v == null || v === '') ? null : JSON.stringify(v);

async function createSpecialEvent({ name, date, week, budget, shopping_list_md, recipes_md, prep_md, packing_list_md, notes, xray }) {
  if (!name?.trim() || !date?.trim()) {
    throw { status: 400, error: 'name and date are required' };
  }
  const slug = evSlug(name.trim(), date.trim());
  try {
    const { rows } = await pool.query(
      `INSERT INTO special_events (name, date, slug, week, budget, shopping_list_md, recipes_md, prep_md, packing_list_md, notes, xray)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [name.trim(), date.trim(), slug,
       week || null,
       parseFloat(budget) || 0,
       shopping_list_md || null, recipes_md || null, prep_md || null, packing_list_md || null, notes || null,
       eventXrayParam(xray)],
    );
    return rows[0];
  } catch (err) {
    if (err.code === '23505') throw { status: 409, error: 'slug_conflict', detail: 'An event with this name and date already exists.' };
    throw err;
  }
}

// Sets (or replaces) one store's receipt total and recomputes total_spent.
async function logSpecialEventReceipt(ev, rawStore, rawAmount) {
  const store  = normalizeStore(String(rawStore).slice(0, 150));
  const amount = parseFloat(rawAmount);
  if (!store || isNaN(amount) || amount < 0) throw { status: 400, error: 'invalid_params' };
  const by_store = normByStore(ev.by_store || {});
  by_store[store] = parseFloat(amount.toFixed(2));
  const total_spent = parseFloat(
    Object.values(by_store).reduce((s, v) => s + v, 0).toFixed(2),
  );
  const { rows } = await pool.query(
    `UPDATE special_events SET by_store=$1, total_spent=$2 WHERE id=$3 RETURNING *`,
    [JSON.stringify(by_store), total_spent, ev.id],
  );
  return rows[0];
}

async function updateSpecialEventFields(id, updates, options) {
  const fields = [], vals = [];
  for (const [k, v] of Object.entries(updates)) {
    if (EVENT_FIELDS.includes(k)) { fields.push(`${k} = $${fields.length + 1}`); vals.push(k === 'xray' ? eventXrayParam(v) : v); }
  }
  if (!fields.length) throw { status: 400, error: 'no_valid_fields' };
  vals.push(id);
  const key = `event:${id}`;
  const newList = 'shopping_list_md' in updates;
  const rows = await inTransaction(async db => {
    if (newList) await lockCart(db, key);
    const old = newList && (await db.query('SELECT shopping_list_md FROM special_events WHERE id = $1', [id])).rows[0];
    const saved = await db.query(
      `UPDATE special_events SET ${fields.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals,
    );
    if (old) await moveChecks(db, key, old.shopping_list_md, saved.rows[0].shopping_list_md, options);
    return saved.rows;
  });
  if (newList && rows[0]) await announceList(key);
  return rows[0];
}

// POST /api/special-events — create a new event
app.post('/api/special-events', async (req, res) => {
  try {
    res.status(201).json({ event: await createSpecialEvent(req.body) });
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ error: err.error, detail: err.detail });
    console.error('POST /api/special-events:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// PATCH /api/special-events/:id — update fields OR log a receipt
// Receipt mode: { store, receipt_amount }
// Update mode: any of EVENT_FIELDS
app.patch('/api/special-events/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { rows: existing } = await pool.query('SELECT * FROM special_events WHERE id = $1', [id]);
    if (!existing[0]) return res.status(404).json({ error: 'not_found' });

    if (req.body.store != null && req.body.receipt_amount != null) {
      return res.json({ event: await logSpecialEventReceipt(existing[0], req.body.store, req.body.receipt_amount) });
    }
    res.json({ event: await updateSpecialEventFields(id, req.body) });
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ error: err.error });
    console.error('PATCH /api/special-events/:id:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── Event Ingredient X-Ray ───────────────────────────────────────────────────
// Shared by the REST routes below and the MCP event X-Ray tools. Unlike the
// weekly X-Ray (whose drawer mirrors moves into the checklist client-side),
// the event X-Ray mirrors server-side: the event checklist may not be the one
// loaded in the page, and MCP calls have no page at all.

// Per-meal found/missing/pantry breakdown, matching what the drawer shows.
function describeEventXray(ev, state) {
  const listMd = ev.shopping_list_md || '';
  const extras = (state?.x || []).map(it => it.n);
  let found = 0, missing = 0, pantry = 0;
  const meals = (ev.xray?.meals || []).map((meal, i) => {
    const onList = [], toVerify = [];
    (meal.buy_these || []).forEach(item => {
      (xrayOnList(item, listMd) || extras.includes(item) ? onList : toVerify).push(item);
    });
    found += onList.length; missing += toVerify.length; pantry += (meal.pantry || []).length;
    return { index: i, name: meal.name, day: meal.day, emoji: meal.emoji, onList, toVerify, pantry: meal.pantry || [] };
  });
  return { summary: { found, toVerify: missing, pantry }, meals };
}

function findXrayMealIndex(ev, { mealIdx, mealName }) {
  const meals = ev.xray?.meals || [];
  if (Number.isInteger(mealIdx)) return meals[mealIdx] ? mealIdx : -1;
  const target = String(mealName || '').trim().toLowerCase();
  if (!target) return -1;
  const exact = meals.findIndex(m => String(m.name || '').toLowerCase() === target);
  return exact !== -1 ? exact : meals.findIndex(m => String(m.name || '').toLowerCase().includes(target));
}

// Move an item between a meal's buy_these and pantry lists and mirror it onto
// the event checklist, same as the weekly drawer does: to pantry = check off
// the matching list item (or ad-hoc item); back to list = uncheck it, adding it
// as an ad-hoc item if it isn't on the list at all. Returns { event, state }.
async function moveEventXrayItem(ev, mealIdx, item, direction) {
  const xray = structuredClone(ev.xray || { meals: [] });
  const meal = xray.meals[mealIdx];
  if (direction === 'toPantry') {
    meal.buy_these = (meal.buy_these || []).filter(i => i !== item);
    meal.pantry = meal.pantry || [];
    if (!meal.pantry.includes(item)) meal.pantry.push(item);
  } else {
    meal.pantry = (meal.pantry || []).filter(i => i !== item);
    meal.buy_these = meal.buy_these || [];
    if (!meal.buy_these.includes(item)) meal.buy_these.unshift(item);
  }
  const { rows } = await pool.query(
    'UPDATE special_events SET xray = $1 WHERE id = $2 RETURNING *', [JSON.stringify(xray), ev.id],
  );

  const key = `event:${ev.id}`;
  const base = await readCartState(key);
  const state = structuredClone(base) || emptyChecklist();
  state.c = state.c || []; state.s = state.s || []; state.x = state.x || [];
  const items = ev.shopping_list_md ? parseShoppingList(ev.shopping_list_md).items : [];
  const idx = xrayFindItemIndex(items, item);
  const cIdx = findExtraIndex(state, item);
  if (idx !== -1) {
    state.c = state.c.filter(i => i !== idx);
    state.s = state.s.filter(i => i !== idx);
    if (direction === 'toPantry') state.c.push(idx);
  } else if (cIdx !== -1) {
    state.x[cIdx].st = direction === 'toPantry' ? 'c' : '';
  } else if (direction === 'toList') {
    state.x.push({ n: item, p: null, st: '' });
  }
  const saved = await mergeCart(key, base, state);
  return { event: rows[0], state: saved.state };
}

// PATCH /api/special-events/:id/xray-move — body: { mealIdx, item, direction }
app.patch('/api/special-events/:id/xray-move', async (req, res) => {
  const { mealIdx, item, direction } = req.body || {};
  if (!Number.isInteger(mealIdx) || !item || !['toPantry', 'toList'].includes(direction)) {
    return res.status(400).json({ error: 'mealIdx, item, direction are required' });
  }
  try {
    const { rows } = await pool.query('SELECT * FROM special_events WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    if (!rows[0].xray?.meals?.[mealIdx]) return res.status(404).json({ error: 'meal_not_found' });
    res.json(await moveEventXrayItem(rows[0], mealIdx, item, direction));
  } catch (err) {
    console.error('PATCH /api/special-events/:id/xray-move:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// POST /api/special-events/:id/checklist-item — body: { name }
// The event X-Ray's "+ list" button: add a missing ingredient to the event
// checklist as an ad-hoc item (no-op if it's already there). Returns { state }.
app.post('/api/special-events/:id/checklist-item', async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 200);
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    const { rows } = await pool.query('SELECT id FROM special_events WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    const key = `event:${rows[0].id}`;
    const { state } = await updateCart(key, current => {
      const next = current || emptyChecklist();
      if (findExtraIndex(next, name) !== -1) return null;
      next.x = [...(next.x || []), { n: name, p: null, st: '' }];
      return next;
    });
    res.json({ state });
  } catch (err) {
    console.error('POST /api/special-events/:id/checklist-item:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// DELETE /api/special-events/:id
app.delete('/api/special-events/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { rowCount } = await pool.query('DELETE FROM special_events WHERE id = $1', [id]);
    res.json({ ok: true, deleted: rowCount });
  } catch (err) {
    console.error('DELETE /api/special-events/:id:', err.message);
    res.status(500).json({ error: 'db_error' });
  }
});

// ── Seed Kamayan Feast on first run ───────────────────────────────────────────
const KAMAYAN_SHOPPING_LIST = `# Kamayan Feast — Shopping List (Serves 6)

> **Notes:** Most items available at any supermarket. Kecap manis, bagoong, bihon noodles, white cane vinegar, kangkung, calamansi, green mangoes, banana leaves, and palm sugar → Asian grocery (H Mart, 99 Ranch, Seafood City). Pick up rotisserie chickens and ice the day of the feast.

---

🥬 **PRODUCE & FRESH**

> Most at any supermarket. Kangkung and calamansi at Asian grocery.

- 2 whole Rotisserie chickens — pick up day-of
- 800g (1.75 lbs) Beef sirloin or flank steak — sliced thin; Beef Tapa
- 800g (1.75 lbs) Chicken thighs — boneless; Chicken Satay
- 3 Green (unripe) mangoes — Ensaladang Mangga *(sub: Granny Smith apple)*
- 3–4 Ripe Philippine mangoes — Ataulfo/champagne are closest
- 1 whole Seedless watermelon — fresh slices + Rujak
- 1 small Pineapple — Rujak
- 3 large Cucumbers — Ensaladang Pipino + Rujak
- 1 Jicama — Rujak (optional) *(sub: water chestnut or Asian pear)*
- 2 bunches Kangkung (water spinach) — Adobong Kangkung *(sub: baby spinach)*
- 2 bags Baby spinach — mix with kangkung or use solo
- 1 small head Cabbage — Pancit Bihon
- 2 Carrots — Pancit Bihon
- 1 cup Green beans — Pancit Bihon
- 2 cups Bean sprouts — Pancit Bihon
- 2 stalks Celery — Pancit Bihon
- 3 Tomatoes — Ensaladang Mangga + Pipino
- 2 heads Garlic — you'll use a lot!
- 3 Red onions — Ensaladang Mangga + Pipino
- 2 Yellow onions — Pancit Bihon
- 1 bunch Green onions / scallions — Sinangag garnish
- 1 bunch Fresh cilantro — optional garnish
- 1 bunch Fresh red chilies or bird's eye chilies
- 4–5 stalks Lemongrass — satay marinade + ginger drink
- 1 large piece Fresh ginger — ginger drink + marinades
- 20–30 Calamansi — for squeezing over everything *(sub: 4–5 limes)*

---

🛒 **PANTRY & DRY GOODS**

> Kecap manis, bagoong, bihon noodles, cane vinegar at Asian grocery. Everything else at supermarket.

- 4 cups Jasmine or long-grain white rice — Sinangag (cook day before)
- 400g (14oz) Bihon rice vermicelli noodles — Pancit Bihon *(sub: glass noodles or thin rice noodles)*
- 1 bottle Soy sauce — regular, not low-sodium
- 1 bottle Kecap manis — Indonesian sweet soy sauce *(sub: 2 tbsp soy + 1 tbsp brown sugar per 3 tbsp)*
- 1 jar Sambal oelek — Huy Fong brand (red rooster) recommended
- 1 jar Bagoong — Filipino shrimp paste *(sub: fish sauce)*
- 1 bottle White cane vinegar — adobo and sawsawan *(sub: white wine vinegar)*
- 1 jar/block Tamarind paste or concentrate — Rujak dressing *(sub: lime juice + Worcestershire sauce)*
- 1 jar Oyster sauce — Pancit and Kangkung (use vegetarian version if needed)
- 1 cup Smooth peanut butter — peanut sauce
- 2 cans Coconut milk (14oz each) — peanut sauce
- 1 bag Palm sugar or brown sugar — Rujak, tapa marinade, drinks
- 1 bag White sugar — iced tea, Pipino dressing
- 1 small jar Ground turmeric — satay marinade
- 1 small jar Ground coriander — satay marinade
- 1 bottle Neutral vegetable oil — frying and grilling
- 1 bottle Sesame oil — optional, for kangkung

---

☕ **BEVERAGES**

- 1 box Black tea bags or loose leaf — iced tea
- Ice — large bag or make your own
- Lemon or calamansi — iced tea garnish

---

🌿 **SPECIALTY ITEMS**

> Filipino or Indonesian grocery store recommended.

- 1 pack Banana leaves — table presentation, often in freezer section *(sub: large ti leaves or foil)*

---

🛍 **NON-FOOD ITEMS**

- 1 pack Bamboo skewers — soak in water 30 min before grilling
- Small bowls or ramekins — for sauces and condiments
- Paper towels or hand towels — for hand washing (it's kamayan!)

---

## Shopping by Store

### Regular Supermarket (Whole Foods, Stop & Shop, etc.)
- Chicken, beef, produce (except kangkung/calamansi), coconut milk, peanut butter, soy sauce, sambal oelek, tamarind, oyster sauce, bamboo skewers, tea, sugar, oil

### Asian Grocery (H Mart, 99 Ranch, Seafood City, etc.)
- Kecap manis, bagoong, bihon noodles, white cane vinegar, kangkung, calamansi, green mangoes, banana leaves, palm sugar, lemongrass

### Pick Up Day-Of
- 2 rotisserie chickens
- Ice`;

const KAMAYAN_RECIPES = `# Kamayan Feast — Recipes (Serves 6)

*Inspired by Yasmin Newman's 7000 Islands & Pat Tanumihardja's The Asian Grandmothers Cookbook*

> ✓ **MAKE AHEAD** = Can be fully or partially made ahead of the day
> ↺ **SUB** = Easy ingredient substitutions

---

## 🍚 Rice

### 1. Sinangag — Garlic Fried Rice
*Inspired by Yasmin Newman, 7000 Islands — Rice & Noodles chapter*

> ✓ **MAKE AHEAD:** Cook plain rice the day before. Fry with garlic on the day — takes 10 minutes.

**Ingredients**
- 4 cups day-old cooked white rice
- 8 cloves garlic, minced
- 3 tbsp neutral oil
- Salt to taste
- 2 eggs (optional)
- Green onions to garnish

**Method**
1. Use day-old rice — fresh rice is too wet and will clump.
2. Heat oil in a large wok or wide pan over high heat. Fry garlic until golden, about 2 minutes.
3. Add rice, breaking up any clumps. Toss and press against the wok for 5–7 minutes until lightly crispy.
4. Season with salt. Push rice to the side, scramble in eggs if using, then fold through.
5. Top with green onions and extra fried garlic to serve.

> ↺ **SUB:** No wok? A wide non-stick skillet on the highest heat you have works fine.

---

## 🍗 Proteins

### 2. Rotisserie Chicken
*Store-bought — no recipe needed!*

Pick up 2 whole rotisserie chickens on the day of the feast. Quarter them before laying on the banana leaf, or pull the meat and pile it. Drizzle with calamansi juice and a little kecap manis for a Filipino-Indonesian finish.

> ✓ **MAKE AHEAD:** Keep warm in a 200°F oven for up to 1 hour before serving.

---

### 3. Chicken Satay with Peanut Sauce
*Inspired by Pat Tanumihardja, The Asian Grandmothers Cookbook — Indonesian recipes section*

> ✓ **MAKE AHEAD:** Marinate chicken overnight. Make peanut sauce up to 3 days ahead. Grill on the day.

**Ingredients** (~24 skewers)
- 800g (1.75 lbs) chicken thighs, cut into 1-inch cubes
- 3 tbsp kecap manis (sweet soy sauce)
- 2 tbsp soy sauce
- 1 tbsp vegetable oil
- 2 tsp ground turmeric
- 2 tsp ground coriander
- 3 cloves garlic, minced
- 1 stalk lemongrass, white part minced
- Bamboo skewers, soaked in water 30 min

**Method**
1. Mix all marinade ingredients. Toss chicken to coat. Marinate minimum 2 hours or overnight in the fridge.
2. Thread 3–4 chicken pieces onto each skewer.
3. Grill over high heat (or under broiler) 3–4 minutes per side until charred and cooked through.
4. Serve with peanut sauce alongside.

*Shortcut: Skip skewering — grill whole marinated thighs and slice to serve. Same flavor, half the work.*

**Peanut Sauce**
- 1 cup smooth peanut butter
- 1 cup coconut milk
- 2 tbsp kecap manis
- 1 tbsp soy sauce
- 1 tbsp lime juice
- 2 tsp sambal oelek
- 2 cloves garlic, minced
- Water to thin as needed

1. Combine all ingredients in a small saucepan over medium-low heat.
2. Stir until smooth and warmed through, about 5 minutes.
3. Add water a tablespoon at a time until it coats a spoon easily.
4. Taste and adjust: more lime for tang, more kecap manis for sweetness, more sambal for heat.

> ↺ **SUB:** No kecap manis? Mix 2 tbsp soy sauce + 1 tbsp brown sugar as a substitute.
> ↺ **SUB:** Nut allergy? Sunflower seed butter works in the peanut sauce.

---

### 4. Beef Tapa
*Inspired by Yasmin Newman, 7000 Islands — Everyday Food chapter*

> ✓ **MAKE AHEAD:** Marinate overnight. Cook on the day — takes only 10 minutes.

**Ingredients**
- 800g (1.75 lbs) beef sirloin or flank steak, sliced very thin
- 4 tbsp soy sauce
- 2 tbsp sugar (white or brown)
- 1 tbsp calamansi juice or lime juice
- 4 cloves garlic, minced
- 1 tsp black pepper
- Oil for frying

**Method**
1. Combine soy sauce, sugar, calamansi, garlic, and pepper. Toss with sliced beef until fully coated.
2. Marinate in the fridge at least 2 hours, ideally overnight.
3. Heat a little oil in a pan over high heat. Fry beef in batches — don't crowd the pan.
4. Cook 2–3 minutes per side until caramelized at the edges.
5. Fan out on the banana leaf to serve.

> ↺ **SUB:** No calamansi? Regular lime juice is a perfect substitute.
> ↺ **SUB:** No sirloin? Ribeye works beautifully and stays tender.

---

## 🥬 Vegetables & Noodles

### 5. Vegetarian Pancit Bihon
*Inspired by Pat Tanumihardja and Yasmin Newman*

> ✓ **MAKE AHEAD:** Make up to 4 hours ahead. Cover and keep at room temperature. Reheat in a wok with a splash of water if needed.

**Ingredients**
- 400g (14oz) bihon rice vermicelli noodles
- 2 cups cabbage, shredded
- 2 carrots, julienned
- 1 cup green beans, halved
- 1 cup bean sprouts
- 1 cup celery, sliced
- 6 cloves garlic, minced
- 1 onion, sliced
- 4 tbsp soy sauce
- 2 tbsp oyster sauce (or vegetarian oyster sauce)
- 1 cup vegetable broth
- Oil for cooking
- Calamansi or lime to serve

**Method**
1. Soak noodles in cold water 10 minutes until pliable. Drain and set aside.
2. Heat oil in a large wok over high heat. Sauté garlic and onion until soft.
3. Add carrots, green beans, and celery first. Stir-fry 3 minutes.
4. Add cabbage and bean sprouts. Toss.
5. Add noodles, soy sauce, oyster sauce, and broth. Toss everything over high heat until noodles absorb the liquid, about 5 minutes.
6. Taste and adjust seasoning. Serve with calamansi halves for squeezing.

> ↺ **SUB:** No bihon? Glass noodles or thin rice noodles are good substitutes.

---

### 6. Adobong Kangkung with Spinach
*Inspired by Yasmin Newman, 7000 Islands — Vegetables & Salads chapter*

> ✓ **MAKE AHEAD:** Prep garlic and mix the sauce a day ahead. Cook the greens just before serving — 10 minutes.

**Ingredients**
- 2 large bunches kangkung (water spinach) OR all baby spinach
- 2 cups baby spinach
- 6 cloves garlic, minced
- 3 tbsp soy sauce
- 2 tbsp white vinegar
- 1 tbsp oyster sauce
- 1 tsp black pepper
- 2 tbsp oil
- Optional: 1 red chili, sliced

**Method**
1. Wash and trim kangkung into 3-inch pieces. If using kale instead, blanch 1 minute first.
2. Heat oil in a wok over high heat. Add garlic (and chili if using). Stir-fry 30 seconds.
3. Add kangkung stems first, then leaves and spinach. Toss quickly.
4. Pour in soy sauce, vinegar, and oyster sauce. Toss 2–3 minutes until wilted but still bright green.
5. Season with pepper. Serve immediately.

> ↺ **SUB:** Can't find kangkung? Use all baby spinach, or spinach and kale combined.
> ↺ **SUB:** Vegetarian? Skip oyster sauce and add a dash of sesame oil instead.

---

## 🥗 Salads

### 7. Ensaladang Pipino — Cucumber Salad
*Inspired by Yasmin Newman, 7000 Islands — Vegetables & Salads chapter*

> ✓ **MAKE AHEAD:** Make up to 4 hours ahead. Gets better as it sits in the fridge.

**Ingredients**
- 3 large cucumbers, thinly sliced
- 1 small red onion, thinly sliced
- 3 tbsp white cane vinegar or white wine vinegar
- 1 tbsp sugar
- 1 tsp salt
- Optional: 2 tomatoes, sliced
- Optional: handful of fresh cilantro

**Method**
1. Combine vinegar, sugar, and salt. Stir until dissolved.
2. Toss cucumbers and onion in the dressing.
3. Chill at least 30 minutes. Add tomatoes and cilantro just before serving.

> ↺ **SUB:** No cane vinegar? White wine vinegar or rice vinegar both work well.

---

### 8. Ensaladang Mangga — Green Mango Salad
*Inspired by Yasmin Newman, 7000 Islands — Vegetables & Salads chapter*

> ✓ **MAKE AHEAD:** Prep mango and tomato a day ahead. Add bagoong dressing just before serving.

**Ingredients**
- 3 green (unripe) mangoes, peeled and julienned or coarsely grated
- 2 tomatoes, chopped
- 1 small red onion, thinly sliced
- 2–3 tbsp bagoong (shrimp paste)
- Juice of 2 calamansi or 1 lime
- Optional: 1 red chili, sliced

**Method**
1. Combine mango, tomato, and onion in a bowl.
2. Mix bagoong with calamansi juice. Toss through the salad.
3. Taste — it should be sharp, salty, and a little funky. Adjust with more lime or bagoong.
4. Garnish with chili if using. Serve chilled.

> ↺ **SUB:** Can't find green mango? Granny Smith apple + extra lime is a great substitute.
> ↺ **SUB:** No bagoong? Use 1 tbsp fish sauce, or omit for a vegetarian version.

---

## 🍉 Fruit

### 9. Rujak — Indonesian Spiced Fruit Salad
*Inspired by Pat Tanumihardja, The Asian Grandmothers Cookbook — Indonesian section*

> ✓ **MAKE AHEAD:** Make dressing up to 3 days ahead. Cut fruit day-of. Dress just before serving.

**Ingredients**
- 1 green mango, peeled and sliced
- 1 small pineapple, cubed
- 1 cucumber, sliced
- 1 cup watermelon, cubed
- Optional: jicama, papaya, or starfruit
- **DRESSING:** 2 tbsp tamarind paste, 2 tbsp palm sugar or brown sugar, 1–2 tsp sambal oelek, 1 tbsp lime juice, pinch of salt

**Method**
1. Mix tamarind, sugar, sambal, lime, and salt. Stir until sugar dissolves — should be sweet, sour, spicy, and a little salty.
2. Arrange all fruit on a plate or in a bowl.
3. Drizzle dressing over just before serving, or serve on the side.

> ↺ **SUB:** No tamarind paste? Use 1 tbsp lime juice + 1 tbsp Worcestershire sauce.
> ↺ **SUB:** No palm sugar? Brown sugar works perfectly.

---

### 10. Watermelon Slices & Fresh Mango

Slice a whole seedless watermelon into thick wedges. Slice 3–4 ripe Philippine mangoes. Arrange around the edges of the banana leaf — the red and green are beautiful. Optional: a tiny pinch of chili flakes or tajin on the watermelon.

> ✓ **MAKE AHEAD:** Slice up to 4 hours ahead and refrigerate.

---

## 🫙 Sauces & Condiments

*Yasmin Newman devotes an entire chapter to sawsawan (dipping sauces) in 7000 Islands.*

Place all sauces in small bowls directly on or alongside the banana leaf:

- **Peanut sauce** — recipe above, already made for the satay
- **Sambal oelek** — store-bought is perfect. Look for Huy Fong brand (red rooster jar)
- **Kecap manis** — Indonesian sweet soy. Available at most Asian grocery stores
- **Spiced Filipino vinegar** — heat ½ cup white cane vinegar with 2 sliced garlic cloves, 1 bird's eye chili, pinch of salt. Serve warm or at room temperature
- **Calamansi halves** — for squeezing over everything. Substitute with lime
- **Bagoong** — Filipino shrimp paste, served alongside the ensaladang mangga

---

## ☕ Drinks

### Sweet Iced Tea
Brew a large batch of black tea (or oolong), sweeten while hot, cool, and refrigerate. Serve over ice with lemon or calamansi slices.

### Ginger & Lemongrass Hot Drink
Simmer 3–4 inches of sliced fresh ginger and 3 bruised lemongrass stalks in 6 cups of water for 20–25 minutes. Sweeten with sugar to taste. Strain and serve hot. Fragrant and soothing — especially wonderful with the rich satay and tapa.

> ✓ **MAKE AHEAD:** Make both drinks the day before and refrigerate. Reheat the ginger drink on the day.

---

*Kain na tayo! — Let's eat! May your table be full, your hands busy, and your family together.*`;

const KAMAYAN_PREP = `## 2 Days Before
- [ ] Make peanut sauce — refrigerate
- [ ] Make rujak dressing — refrigerate
- [ ] Make ginger lemongrass drink — refrigerate
- [ ] Brew and sweeten iced tea — refrigerate

## 1 Day Before
- [ ] Marinate beef tapa overnight
- [ ] Marinate chicken satay overnight
- [ ] Cook rice for sinangag (must be cold for frying)
- [ ] Prep ensaladang pipino — refrigerate
- [ ] Julienne mango and tomato for ensaladang mangga — refrigerate

## Day of Feast
- [ ] Morning: Cut all fruit (rujak, watermelon, mango slices) — refrigerate
- [ ] Morning: Prep all vegetable ingredients for pancit and kangkung
- [ ] 2 hrs before: Pick up rotisserie chickens — keep warm at 200°F
- [ ] 1 hr before: Cook pancit bihon
- [ ] 45 min before: Grill chicken satay
- [ ] 30 min before: Cook beef tapa
- [ ] 20 min before: Make sinangag
- [ ] 15 min before: Dress ensaladang mangga and rujak
- [ ] 10 min before: Make adobong kangkung — serve immediately
- [ ] Just before: Lay banana leaves, arrange everything, scatter calamansi & sauces
- [ ] Reheat ginger lemongrass drink on the stove — fill iced tea glasses`;

async function seedKamayanFeast() {
  try {
    const { rows } = await pool.query('SELECT COUNT(*) AS n FROM special_events');
    if (parseInt(rows[0].n, 10) > 0) return; // already seeded
    await pool.query(
      `INSERT INTO special_events (name, date, slug, week, budget, shopping_list_md, recipes_md, prep_md, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (slug) DO NOTHING`,
      [
        'Kamayan Feast',
        '2026-05-16',
        '2026-05-16-kamayan-feast',
        '2026-05-11',
        200,
        KAMAYAN_SHOPPING_LIST,
        KAMAYAN_RECIPES,
        KAMAYAN_PREP,
        'Filipino & Indonesian feast for 6. Inspired by Yasmin Newman\'s 7000 Islands & Pat Tanumihardja\'s The Asian Grandmothers Cookbook. Kamayan = eating with your hands from banana leaves.',
      ],
    );
    console.log('🎉 Kamayan Feast seeded.');
  } catch (err) {
    console.error('Kamayan seed error:', err.message);
  }
}

// ── POST /api/move-menu-week — reassign a menu to a different week date ────────
app.post('/api/move-menu-week', async (req, res) => {
  try {
    const fromDate = String(req.body.fromDate || '').trim();
    const toDate   = String(req.body.toDate   || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) return res.status(400).json({ error: 'invalid_from_date' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(toDate))   return res.status(400).json({ error: 'invalid_to_date' });
    if (fromDate === toDate)                     return res.status(400).json({ error: 'dates_identical' });

    const { rows: srcRows } = await pool.query(
      'SELECT label, content_md FROM weekly_menus WHERE week_date = $1', [fromDate],
    );
    if (!srcRows[0]) return res.status(404).json({ error: 'source_week_not_found', detail: `No menu found for ${fromDate}` });

    const { rows: tgtRows } = await pool.query(
      'SELECT 1 FROM weekly_menus WHERE week_date = $1', [toDate],
    );
    if (tgtRows[0]) return res.status(409).json({ error: 'target_week_exists', detail: `A menu already exists for ${toDate}. Delete it first or choose a different date.` });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Move weekly_menus (PK = week_date)
      await client.query(
        'INSERT INTO weekly_menus (week_date, label, content_md, updated_at) VALUES ($1, $2, $3, NOW())',
        [toDate, srcRows[0].label, srcRows[0].content_md],
      );
      await client.query('DELETE FROM weekly_menus WHERE week_date = $1', [fromDate]);

      // Move shopping_lists (if exists) and shift date references in its content
      const { rows: listRow } = await client.query(
        'SELECT content_md FROM shopping_lists WHERE week_date = $1', [fromDate],
      );
      if (listRow[0]) {
        const _delta  = Math.round((new Date(toDate + 'T12:00:00Z') - new Date(fromDate + 'T12:00:00Z')) / 86400000);
        const _MLNG   = ['January','February','March','April','May','June','July','August','September','October','November','December'];
        const _shiftD = s => { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + _delta); return d.toISOString().slice(0, 10); };
        const _mRe    = _MLNG.join('|');
        let listMd = listRow[0].content_md;
        // Shift ISO dates (e.g. 2026-05-18 → 2026-05-25)
        listMd = listMd.replace(/\b(\d{4}-\d{2}-\d{2})\b/g, _shiftD);
        // Shift "Month D–D" or "Month D" date ranges in markdown heading lines only
        listMd = listMd.split('\n').map(line => {
          if (!line.startsWith('#')) return line;
          return line.replace(new RegExp(`(${_mRe})\\s+(\\d{1,2})(?:[–\\-](\\d{1,2}))?`, 'g'), (m, mo, d1, d2) => {
            const mi = _MLNG.indexOf(mo);
            if (mi < 0) return m;
            const yr = parseInt(fromDate, 10);
            const s  = new Date(Date.UTC(yr, mi, +d1));
            s.setUTCDate(s.getUTCDate() + _delta);
            if (d2 != null) {
              const e = new Date(Date.UTC(yr, mi, +d2));
              e.setUTCDate(e.getUTCDate() + _delta);
              return s.getUTCMonth() === e.getUTCMonth()
                ? `${_MLNG[s.getUTCMonth()]} ${s.getUTCDate()}–${e.getUTCDate()}`
                : `${_MLNG[s.getUTCMonth()]} ${s.getUTCDate()}–${_MLNG[e.getUTCMonth()]} ${e.getUTCDate()}`;
            }
            return `${_MLNG[s.getUTCMonth()]} ${s.getUTCDate()}`;
          });
        }).join('\n');
        await client.query(
          'INSERT INTO shopping_lists (week_date, content_md, updated_at) VALUES ($1, $2, NOW())',
          [toDate, listMd],
        );
        await client.query('DELETE FROM shopping_lists WHERE week_date = $1', [fromDate]);
      }

      // Move cart_state (if exists)
      await lockCart(client, fromDate);
      await lockCart(client, toDate);
      const { rows: cartRow } = await client.query(
        'SELECT state FROM cart_state WHERE week_key = $1', [fromDate],
      );
      if (cartRow[0]) {
        await client.query(
          `INSERT INTO cart_state (week_key, state, updated_at) VALUES ($1, $2, NOW())
           ON CONFLICT (week_key) DO UPDATE SET state = EXCLUDED.state, updated_at = NOW()`,
          [toDate, JSON.stringify(cartRow[0].state)],
        );
        await client.query('DELETE FROM cart_state WHERE week_key = $1', [fromDate]);
      }

      // Update shopping_audits week_date references
      await client.query(
        'UPDATE shopping_audits SET week_date = $1 WHERE week_date = $2', [toDate, fromDate],
      );

      // Update manifest if it references fromDate
      const { rows: manifestRows } = await client.query('SELECT data FROM manifest WHERE id = 1');
      if (manifestRows[0]) {
        let manifest = manifestRows[0].data;
        let changed  = false;

        // Helpers: shift date labels by deltaDays
        const deltaDays = Math.round(
          (new Date(toDate + 'T12:00:00Z') - new Date(fromDate + 'T12:00:00Z')) / 86400000,
        );
        const MLNG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
        const MSHT = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const DSHT = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

        // Shift an ISO date string (YYYY-MM-DD) by deltaDays
        const shiftISO = iso => {
          if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
          const d = new Date(iso + 'T12:00:00Z');
          d.setUTCDate(d.getUTCDate() + deltaDays);
          return d.toISOString().slice(0, 10);
        };

        // Shift "DayName, MonthName D" by deltaDays — preserves the day name label,
        // only advances the date number (matches user's entered labels exactly)
        const shiftMealDay = str => {
          const m = str.match(/^(\w[^,]*),\s+(\w+)\s+(\d+)$/);
          if (!m) return str;
          const mIdx = MLNG.indexOf(m[2]);
          if (mIdx < 0) return str;
          const yr = parseInt(fromDate, 10); // year from fromDate (e.g. 2026)
          const d  = new Date(Date.UTC(yr, mIdx, parseInt(m[3], 10)));
          d.setUTCDate(d.getUTCDate() + deltaDays);
          return `${m[1]}, ${MLNG[d.getUTCMonth()]} ${d.getUTCDate()}`;
        };

        // Shift a week label like "Sun May 18 - Fri May 23, 2026"
        const shiftWeekLabel = label => {
          const re = /^(\w{2,3})\s+(\w+)\s+(\d+)\s*[-–]\s*(\w{2,3})\s+(\w+)\s+(\d+),?\s*(\d{4})$/;
          const m  = (label || '').trim().match(re);
          if (!m) return label;
          const yr  = parseInt(m[7], 10);
          const lookupMonth = n => { const i = MLNG.indexOf(n); return i >= 0 ? i : MSHT.indexOf(n); };
          const mS = lookupMonth(m[2]);
          const mE = lookupMonth(m[5]);
          if (mS < 0 || mE < 0) return label;
          const s = new Date(Date.UTC(yr, mS, parseInt(m[3], 10)));
          const e = new Date(Date.UTC(yr, mE, parseInt(m[6], 10)));
          s.setUTCDate(s.getUTCDate() + deltaDays);
          e.setUTCDate(e.getUTCDate() + deltaDays);
          return `${DSHT[s.getUTCDay()]} ${MSHT[s.getUTCMonth()]} ${s.getUTCDate()} - ${DSHT[e.getUTCDay()]} ${MSHT[e.getUTCMonth()]} ${e.getUTCDate()}, ${e.getUTCFullYear()}`;
        };

        const shiftWeekBlock = w => ({
          ...w,
          currentWeek:  toDate,
          shoppingDate: shiftISO(w.shoppingDate),
          weekLabel:    shiftWeekLabel(w.weekLabel),
          files: {
            menu:         `menus/${toDate}-menu.md`,
            shoppingList: `shopping-lists/${toDate}-shopping-list.md`,
          },
          meals: Array.isArray(w.meals)
            ? w.meals.map(meal => ({ ...meal, day: shiftMealDay(meal.day) }))
            : w.meals,
        });

        if (manifest.currentWeek === fromDate) {
          manifest = { ...manifest, ...shiftWeekBlock(manifest) };
          changed  = true;
        }
        if (manifest.lastWeek && manifest.lastWeek.currentWeek === fromDate) {
          manifest = { ...manifest, lastWeek: { ...manifest.lastWeek, ...shiftWeekBlock(manifest.lastWeek) } };
          changed  = true;
        }
        if (changed) {
          await client.query(
            'UPDATE manifest SET data = $1, updated_at = NOW() WHERE id = 1',
            [JSON.stringify(manifest)],
          );
        }
      }

      await client.query('COMMIT');
      res.json({ ok: true, fromDate, toDate });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('POST /api/move-menu-week:', err.message);
    res.status(500).json({ error: 'db_error', detail: err.message });
  }
});

// ── POST /api/recompute-dates — fix day-date labels in manifest after a mismatched move ──
// Given the currentWeek ISO date and the delta between that and the old dates,
// re-derives all meal day dates by shifting from the old first-meal date.
// Body: { weekDate: "YYYY-MM-DD", fromDate: "YYYY-MM-DD" (the original week date before the move) }
app.post('/api/recompute-dates', async (req, res) => {
  try {
    const weekDate  = String(req.body.weekDate  || '').trim();
    const fromDate  = String(req.body.fromDate  || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(weekDate)) return res.status(400).json({ error: 'invalid_week_date' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate))  return res.status(400).json({ error: 'invalid_from_date' });

    const deltaDays = Math.round(
      (new Date(weekDate + 'T12:00:00Z') - new Date(fromDate + 'T12:00:00Z')) / 86400000,
    );

    const MLNG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const MSHT = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const DSHT = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

    const shiftISO = iso => {
      if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
      const d = new Date(iso + 'T12:00:00Z');
      d.setUTCDate(d.getUTCDate() + deltaDays);
      return d.toISOString().slice(0, 10);
    };

    const shiftMealDay = str => {
      const m = str.match(/^(\w[^,]*),\s+(\w+)\s+(\d+)$/);
      if (!m) return str;
      const mIdx = MLNG.indexOf(m[2]);
      if (mIdx < 0) return str;
      const yr = parseInt(fromDate, 10);
      const d  = new Date(Date.UTC(yr, mIdx, parseInt(m[3], 10)));
      d.setUTCDate(d.getUTCDate() + deltaDays);
      return `${m[1]}, ${MLNG[d.getUTCMonth()]} ${d.getUTCDate()}`;
    };

    const shiftWeekLabel = label => {
      const re = /^(\w{2,3})\s+(\w+)\s+(\d+)\s*[-–]\s*(\w{2,3})\s+(\w+)\s+(\d+),?\s*(\d{4})$/;
      const m  = (label || '').trim().match(re);
      if (!m) return label;
      const yr = parseInt(m[7], 10);
      const lookupMonth = n => { const i = MLNG.indexOf(n); return i >= 0 ? i : MSHT.indexOf(n); };
      const mS = lookupMonth(m[2]);
      const mE = lookupMonth(m[5]);
      if (mS < 0 || mE < 0) return label;
      const s = new Date(Date.UTC(yr, mS, parseInt(m[3], 10)));
      const e = new Date(Date.UTC(yr, mE, parseInt(m[6], 10)));
      s.setUTCDate(s.getUTCDate() + deltaDays);
      e.setUTCDate(e.getUTCDate() + deltaDays);
      return `${DSHT[s.getUTCDay()]} ${MSHT[s.getUTCMonth()]} ${s.getUTCDate()} - ${DSHT[e.getUTCDay()]} ${MSHT[e.getUTCMonth()]} ${e.getUTCDate()}, ${e.getUTCFullYear()}`;
    };

    const applyShift = w => ({
      ...w,
      shoppingDate: shiftISO(w.shoppingDate),
      weekLabel:    shiftWeekLabel(w.weekLabel),
      meals: Array.isArray(w.meals)
        ? w.meals.map(meal => ({ ...meal, day: shiftMealDay(meal.day) }))
        : w.meals,
    });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT data FROM manifest WHERE id = 1');
      if (!rows[0]) throw new Error('manifest_not_found');
      let manifest = rows[0].data;
      let changed  = false;

      if (manifest.currentWeek === weekDate) {
        manifest = { ...manifest, ...applyShift(manifest) };
        changed  = true;
      } else if (manifest.lastWeek && manifest.lastWeek.currentWeek === weekDate) {
        manifest = { ...manifest, lastWeek: { ...manifest.lastWeek, ...applyShift(manifest.lastWeek) } };
        changed  = true;
      }

      if (!changed) {
        // End the transaction: the connection is reused, and saves made inside
        // an open one are never committed.
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'week_not_found_in_manifest' });
      }

      await client.query('UPDATE manifest SET data = $1, updated_at = NOW() WHERE id = 1', [JSON.stringify(manifest)]);
      await client.query('COMMIT');
      res.json({ ok: true, weekDate, delta: deltaDays });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('POST /api/recompute-dates:', err.message);
    res.status(500).json({ error: 'db_error', detail: err.message });
  }
});

// ── POST /api/swap-meal-days — swap two meals between day slots ────────────────
app.post('/api/swap-meal-days', async (req, res) => {
  try {
    const weekDate = String(req.body.weekDate || '').trim();
    const dayA     = String(req.body.dayA || '').trim(); // e.g. "Monday"
    const dayB     = String(req.body.dayB || '').trim(); // e.g. "Friday"

    if (!weekDate || !/^\d{4}-\d{2}-\d{2}$/.test(weekDate)) {
      return res.status(400).json({ error: 'invalid_week_date' });
    }
    if (!dayA || !dayB || dayA.toLowerCase() === dayB.toLowerCase()) {
      return res.status(400).json({ error: 'invalid_days' });
    }

    const { rows: manifestRows } = await pool.query('SELECT data FROM manifest WHERE id = 1');
    if (!manifestRows[0]) return res.status(404).json({ error: 'no_manifest' });
    const manifest = manifestRows[0].data;

    if (manifest.currentWeek !== weekDate) {
      return res.status(400).json({ error: 'week_not_current', detail: 'Can only swap days in the current week.' });
    }

    const meals = [...(manifest.meals || [])];

    const dayAbbr = { monday:'MON', tuesday:'TUE', wednesday:'WED', thursday:'THU', friday:'FRI', saturday:'SAT', sunday:'SUN' };
    const DAYS_ORDER = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

    // Find meals by day name prefix (e.g. "Monday" matches "Monday, May 11")
    const idxA = meals.findIndex(m => m.day.toLowerCase().startsWith(dayA.toLowerCase()));
    const idxB = meals.findIndex(m => m.day.toLowerCase().startsWith(dayB.toLowerCase()));
    if (idxA === -1) return res.status(404).json({ error: 'day_not_found', detail: `No meal for "${dayA}"` });

    const dayStringA = meals[idxA].day;

    // ── MOVE (dayB slot is empty) ────────────────────────────────────────────
    if (idxB === -1) {
      const dayBFull = String(req.body.dayBFull || '').trim();
      if (!dayBFull) return res.status(400).json({ error: 'day_b_full_required', detail: 'dayBFull is required when moving to an empty slot.' });

      meals[idxA] = { ...meals[idxA], day: dayBFull };
      // Re-sort by day-of-week order
      meals.sort((a, b) => {
        const iA = DAYS_ORDER.findIndex(d => a.day.toLowerCase().startsWith(d.toLowerCase()));
        const iB = DAYS_ORDER.findIndex(d => b.day.toLowerCase().startsWith(d.toLowerCase()));
        return (iA < 0 ? 99 : iA) - (iB < 0 ? 99 : iB);
      });
      await pool.query('UPDATE manifest SET data = $1, updated_at = NOW() WHERE id = 1', [JSON.stringify({ ...manifest, meals })]);

      // Update markdown: rename day label from dayStringA to dayBFull
      const { rows: menuRows } = await pool.query('SELECT content_md FROM weekly_menus WHERE week_date = $1', [weekDate]);
      if (menuRows[0]) {
        let md = menuRows[0].content_md;
        const abbrA    = dayAbbr[dayA.toLowerCase()] || dayA.slice(0, 3).toUpperCase();
        const abbrB    = dayAbbr[dayB.toLowerCase()] || dayB.slice(0, 3).toUpperCase();
        const datePartA = dayStringA.includes(', ') ? dayStringA.slice(dayStringA.indexOf(', ') + 2) : '';
        const dayBDate  = dayBFull.includes(', ')   ? dayBFull.slice(dayBFull.indexOf(', ') + 2)   : '';
        if (datePartA && dayBDate) {
          const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          md = md.replace(new RegExp(escRe(`*(${dayStringA})*`), 'g'), `*(${dayBFull})*`);
          md = md.split(`*(${abbrA}, ${datePartA})*`).join(`*(${abbrB}, ${dayBDate})*`);
        }
        await pool.query('UPDATE weekly_menus SET content_md = $1, updated_at = NOW() WHERE week_date = $2', [md, weekDate]);
      }
      return res.json({ ok: true, moved: true, meals });
    }

    // ── SWAP (both slots occupied) ───────────────────────────────────────────
    const dayStringB = meals[idxB].day;

    // Swap meal details but keep the day strings pinned to their calendar positions
    const { day: _dA, ...fieldsA } = meals[idxA];
    const { day: _dB, ...fieldsB } = meals[idxB];
    meals[idxA] = { day: dayStringA, ...fieldsB };
    meals[idxB] = { day: dayStringB, ...fieldsA };

    await pool.query(
      'UPDATE manifest SET data = $1, updated_at = NOW() WHERE id = 1',
      [JSON.stringify({ ...manifest, meals })],
    );

    // Update weekly_menus markdown — swap day/date labels in menu text
    const { rows: menuRows } = await pool.query(
      'SELECT content_md FROM weekly_menus WHERE week_date = $1', [weekDate],
    );
    if (menuRows[0]) {
      let md = menuRows[0].content_md;
      const PLACEHOLDER = '\x00SWAPTMP\x00';
      const abbrA   = dayAbbr[dayA.toLowerCase()] || dayA.slice(0, 3).toUpperCase();
      const abbrB   = dayAbbr[dayB.toLowerCase()] || dayB.slice(0, 3).toUpperCase();
      const datePartA = dayStringA.includes(', ') ? dayStringA.slice(dayStringA.indexOf(', ') + 2) : '';
      const datePartB = dayStringB.includes(', ') ? dayStringB.slice(dayStringB.indexOf(', ') + 2) : '';
      if (datePartA && datePartB) {
        const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        md = md.replace(new RegExp(escRe(`*(${dayStringA})*`), 'g'), `*(${PLACEHOLDER}A)*`);
        md = md.replace(new RegExp(escRe(`*(${dayStringB})*`), 'g'), `*(${dayStringA})*`);
        md = md.split(`*(${PLACEHOLDER}A)*`).join(`*(${dayStringB})*`);
        const abbrPatA = `*(${abbrA}, ${datePartA})*`;
        const abbrPatB = `*(${abbrB}, ${datePartB})*`;
        md = md.split(abbrPatA).join(`(${PLACEHOLDER}B)`);
        md = md.split(abbrPatB).join(abbrPatA);
        md = md.split(`(${PLACEHOLDER}B)`).join(abbrPatB);
      }
      await pool.query(
        'UPDATE weekly_menus SET content_md = $1, updated_at = NOW() WHERE week_date = $2',
        [md, weekDate],
      );
    }

    res.json({ ok: true, meals });
  } catch (err) {
    console.error('POST /api/swap-meal-days:', err.message);
    res.status(500).json({ error: 'db_error', detail: err.message });
  }
});

// ── Reorder meals (batch save from swap-mode) ────────────────────────────────
app.post('/api/reorder-meals', async (req, res) => {
  const weekDate = String(req.body.weekDate || '').trim();
  const newMeals = req.body.meals;
  if (!weekDate || !Array.isArray(newMeals) || newMeals.length === 0) {
    return res.status(400).json({ error: 'invalid', detail: 'weekDate and non-empty meals[] required' });
  }
  try {
    const [mRows, menuRows] = await Promise.all([
      pool.query('SELECT data FROM manifest WHERE id = 1'),
      pool.query('SELECT content_md FROM weekly_menus WHERE week_date = $1', [weekDate]),
    ]);
    if (!mRows.rows[0]) return res.status(404).json({ error: 'no_manifest' });
    const manifest = mRows.rows[0].data;
    const oldMeals = manifest.meals || [];

    await pool.query(
      'UPDATE manifest SET data = $1, updated_at = NOW() WHERE id = 1',
      [JSON.stringify({ ...manifest, meals: newMeals })],
    );

    if (menuRows.rows[0]) {
      const DAYS_ABBR = { sunday:'SUN', monday:'MON', tuesday:'TUE', wednesday:'WED', thursday:'THU', friday:'FRI', saturday:'SAT' };
      const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      let md = menuRows.rows[0].content_md;

      // Collect meals whose day label changed (matched by name)
      const changes = newMeals
        .map(nm => ({ nm, om: oldMeals.find(m => m.name === nm.name) }))
        .filter(({ nm, om }) => om && om.day !== nm.day)
        .map(({ nm, om }, i) => {
          const oldDayName = om.day.split(',')[0].trim().toLowerCase();
          const oldDate    = om.day.includes(', ') ? om.day.slice(om.day.indexOf(', ') + 2) : '';
          const newDayName = nm.day.split(',')[0].trim().toLowerCase();
          const newDate    = nm.day.includes(', ') ? nm.day.slice(nm.day.indexOf(', ') + 2) : '';
          return {
            oldDay: om.day, newDay: nm.day,
            oldAbbr: DAYS_ABBR[oldDayName] || oldDayName.slice(0,3).toUpperCase(), oldDate,
            newAbbr: DAYS_ABBR[newDayName] || newDayName.slice(0,3).toUpperCase(), newDate,
            ph: `\x00R${i}\x00`,
          };
        });

      // Pass 1: old day labels → placeholders
      for (const c of changes) {
        md = md.replace(new RegExp(escRe(`*(${c.oldDay})*`), 'g'), `*(${c.ph})*`);
        if (c.oldDate) md = md.split(`*(${c.oldAbbr}, ${c.oldDate})*`).join(`*(${c.ph}_A)*`);
      }
      // Pass 2: placeholders → new day labels
      for (const c of changes) {
        md = md.split(`*(${c.ph})*`).join(`*(${c.newDay})*`);
        if (c.oldDate && c.newDate) md = md.split(`*(${c.ph}_A)*`).join(`*(${c.newAbbr}, ${c.newDate})*`);
      }

      await pool.query(
        'UPDATE weekly_menus SET content_md = $1, updated_at = NOW() WHERE week_date = $2',
        [md, weekDate],
      );
    }

    res.json({ ok: true, meals: newMeals });
  } catch (err) {
    console.error('POST /api/reorder-meals:', err.message);
    res.status(500).json({ error: 'db_error', detail: err.message });
  }
});

// Renames an item in an X-Ray's ingredient lists. Returns whether it was there.
function renameInXray(xray, oldName, newName) {
  let changed = false;
  for (const meal of xray?.meals || []) {
    for (const field of ['buy_these', 'pantry']) {
      if (!Array.isArray(meal[field]) || !meal[field].includes(oldName)) continue;
      meal[field] = meal[field].map(item => (item === oldName ? newName : item));
      changed = true;
    }
  }
  return changed;
}

// ── PATCH /api/rename-list-item — rename one item in the shopping list, X-Ray and menu ──
// body: { weekDate, oldName, newName }. weekDate is a week, or `event:<id>`.
app.patch('/api/rename-list-item', async (req, res) => {
  const { weekDate, oldName, newName } = req.body || {};
  if (!weekDate || !oldName || !newName) {
    return res.status(400).json({ error: 'weekDate, oldName, newName are required' });
  }
  if (oldName === newName) return res.json({ updated: [] });

  const updated = [];
  try {
    const event = /^event:(\d{1,9})$/.exec(weekDate);
    if (event) {
      const { rows } = await pool.query('SELECT shopping_list_md, xray FROM special_events WHERE id = $1', [event[1]]);
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      const { shopping_list_md: md, xray } = rows[0];
      const changes = {};
      const newMd = md && renameListItem(md, oldName, newName);
      if (newMd !== md) { changes.shopping_list_md = newMd; updated.push('shopping_list'); }
      if (renameInXray(xray, oldName, newName)) { changes.xray = xray; updated.push('xray'); }
      if (updated.length) await updateSpecialEventFields(event[1], changes, { renaming: true });
      return res.json({ updated });
    }

    // 1. Update shopping list markdown
    let listMd = '';
    await saveWeekList(weekDate, md => {
      if (md == null) return null;
      listMd = renameListItem(md, oldName, newName);
      if (listMd !== md) updated.push('shopping_list');
      return listMd;
    }, { renaming: true });

    // 2. Update meals-ingredients (X-Ray)
    const mi = await pool.query(
      "SELECT content FROM documents WHERE key = 'meals-ingredients'",
    );
    let xray = null;
    try { xray = JSON.parse(mi.rows[0]?.content ?? 'null'); } catch { /* malformed JSON — skip */ }
    if (renameInXray(xray, oldName, newName)) {
      await pool.query(
        "UPDATE documents SET content = $1 WHERE key = 'meals-ingredients'",
        [JSON.stringify(xray)],
      );
      updated.push('xray');
    }

    // 3. Update the menu, but not other ingredients or meals whose names contain this
    // one. Meal names must match the week's meal cards.
    const mn = await pool.query(
      'SELECT content_md FROM weekly_menus WHERE week_date = $1', [weekDate],
    );
    if (mn.rows.length) {
      const before = mn.rows[0].content_md;
      const meals = [...mealsInMenu(before).map(m => m.title), ...(xray?.meals || []).map(m => m.name)];
      const keep = [
        ...meals,
        ...parseShoppingList(listMd).items.map(i => i.displayName),
        ...(xray?.meals || []).flatMap(m => [...(m.buy_these || []), ...(m.pantry || [])]),
      ].filter(n => n && n !== newName);
      const newMd = meals.includes(oldName) ? before : renameInText(before, oldName, newName, keep);
      if (newMd !== before) {
        await pool.query(
          'UPDATE weekly_menus SET content_md = $1 WHERE week_date = $2',
          [newMd, weekDate],
        );
        updated.push('menu');
      }
    }

    res.json({ updated });
  } catch (err) {
    console.error('PATCH /api/rename-list-item:', err.message);
    res.status(500).json({ error: 'db_error', detail: err.message });
  }
});

// ── PATCH /api/set-item-store — move an item to a different store/trip section ──
// body: { weekDate, name, store }. Shared with the set_item_store MCP tool via moveItemToStore().
app.patch('/api/set-item-store', async (req, res) => {
  const { weekDate, name, store } = req.body || {};
  if (!weekDate || !name || !store) {
    return res.status(400).json({ error: 'weekDate, name, store are required' });
  }
  try {
    const result = await setItemStore(weekDate, name, store);
    if (!result) return res.status(404).json({ error: 'not_found' });
    if (!result.found) return res.status(404).json({ error: 'item_not_found' });
    if (!result.changed) {
      return res.json({ updated: false, name: result.displayName, store: result.store });
    }

    res.json({ updated: true, name: result.displayName, store: result.store });
  } catch (err) {
    console.error('PATCH /api/set-item-store:', err.message);
    res.status(500).json({ error: 'db_error', detail: err.message });
  }
});

// ── PATCH /api/xray-move — move an item between buy_these/pantry for a meal ──
// body: { mealIdx, item, direction: 'toPantry' | 'toList' }
app.patch('/api/xray-move', async (req, res) => {
  const { mealIdx, item, direction } = req.body || {};
  if (!Number.isInteger(mealIdx) || !item || !['toPantry', 'toList'].includes(direction)) {
    return res.status(400).json({ error: 'mealIdx, item, direction are required' });
  }

  try {
    const mi = await pool.query(
      "SELECT content FROM documents WHERE key = 'meals-ingredients'",
    );
    if (!mi.rows.length) return res.status(404).json({ error: 'not_found' });

    const data = JSON.parse(mi.rows[0].content);
    const meal = (data.meals || [])[mealIdx];
    if (!meal) return res.status(404).json({ error: 'meal_not_found' });

    if (direction === 'toPantry') {
      meal.buy_these = (meal.buy_these || []).filter(i => i !== item);
      if (!meal.pantry) meal.pantry = [];
      if (!meal.pantry.includes(item)) meal.pantry.push(item);
    } else {
      meal.pantry = (meal.pantry || []).filter(i => i !== item);
      if (!meal.buy_these) meal.buy_these = [];
      if (!meal.buy_these.includes(item)) meal.buy_these.unshift(item);
    }

    await pool.query(
      "UPDATE documents SET content = $1 WHERE key = 'meals-ingredients'",
      [JSON.stringify(data)],
    );
    res.json({ ok: true, meal });
  } catch (err) {
    console.error('PATCH /api/xray-move:', err.message);
    res.status(500).json({ error: 'db_error', detail: err.message });
  }
});

// ── MCP server ─────────────────────────────────────────────────────────────────
// Lets Clint and his wife talk to their own Claude (Desktop/claude.ai — not
// Claude Code) and read/manage the shopping list or generate a new week.
// Auth is a shared bearer token for now: MCP_ACCESS_TOKENS holds one or more
// "label:token" entries (comma-separated). Moving to real per-user tokens
// later is just adding another entry here — no code change needed.

function parseMcpTokens() {
  return String(process.env.MCP_ACCESS_TOKENS || '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
    .map(entry => {
      const i = entry.indexOf(':');
      return i === -1
        ? { label: 'default', token: entry }
        : { label: entry.slice(0, i), token: entry.slice(i + 1) };
    })
    .filter(t => t.token);
}

function tokenMatches(expected, presented) {
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(presented));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ── OAuth (for Claude's custom-connector UI, which only offers OAuth — not a
// plain header field) ──────────────────────────────────────────────────────
// A minimal OAuth 2.1 authorization server: dynamic client registration + an
// authorize step that's just a login form asking for the same MCP_ACCESS_TOKENS
// value, then standard code→token exchange (PKCE).
//
// All of this state lives in Postgres, NOT in memory. Claude persists the
// client_id and refresh token it receives at connect time and reuses them
// forever; if the server forgets them on redeploy it answers invalid_client /
// invalid_grant and Claude shows "This connector has a server configuration
// issue." Durability here is what keeps the connector attached across deploys.
const PUBLIC_URL = process.env.PUBLIC_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${PORT}`);

const OAUTH_CODE_TTL_MS = 5 * 60_000;
const OAUTH_ACCESS_TOKEN_TTL_S = 60 * 60; // 1 hour
// A rotated refresh token stays usable this long, so a retried/duplicated
// token request can't permanently unhook the connector.
const OAUTH_REFRESH_GRACE_MS = 2 * 60_000;

const asScopes = (v) => (Array.isArray(v) ? v : []);

async function issueTokens(clientId, label, scopes) {
  const access_token = randomBytes(32).toString('hex');
  const refresh_token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + OAUTH_ACCESS_TOKEN_TTL_S * 1000);
  const list = asScopes(scopes);
  await pool.query(
    `INSERT INTO oauth_tokens (token, kind, client_id, label, scopes, expires_at)
     VALUES ($1, 'access', $3, $4, $5::jsonb, $2), ($6, 'refresh', $3, $4, $5::jsonb, NULL)`,
    [access_token, expiresAt, clientId, label ?? null, JSON.stringify(list), refresh_token],
  );
  return { access_token, token_type: 'bearer', expires_in: OAUTH_ACCESS_TOKEN_TTL_S, refresh_token, scope: list.join(' ') || undefined };
}

// Housekeeping: drop codes and access tokens that are past their expiry.
async function pruneOAuthState() {
  try {
    await pool.query(`DELETE FROM oauth_codes  WHERE expires_at < NOW()`);
    await pool.query(`DELETE FROM oauth_tokens WHERE expires_at IS NOT NULL AND expires_at < NOW()`);
    // The smoke test registers a throwaway client on every run (it tests
    // /register), and CI runs on every push plus daily — so without this,
    // oauth_clients grows forever. The long-lived probe client used by the
    // persistence check has a different name and is deliberately not matched.
    await pool.query(
      `DELETE FROM oauth_tokens WHERE client_id IN (
         SELECT client_id FROM oauth_clients
         WHERE data->>'client_name' = 'brooklyn-kitchen-smoke-test'
           AND created_at < NOW() - INTERVAL '1 day')`,
    );
    await pool.query(
      `DELETE FROM oauth_clients
       WHERE data->>'client_name' = 'brooklyn-kitchen-smoke-test'
         AND created_at < NOW() - INTERVAL '1 day'`,
    );
    // Registrations that never completed a token exchange are dead weight —
    // an abandoned or failed Connect attempt. Keep a day's worth for debugging.
    //
    // The smoke-probe client is exempt: it intentionally holds no tokens (its
    // whole job is to be a row that should still exist after a deploy), so this
    // rule would otherwise delete it after a day and break the check it exists
    // for — silently, and only once a day had passed.
    await pool.query(
      `DELETE FROM oauth_clients c
       WHERE c.created_at < NOW() - INTERVAL '1 day'
         AND c.data->>'client_name' <> 'brooklyn-kitchen-smoke-probe'
         AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id)`,
    );
  } catch (err) {
    console.error('OAuth prune error:', err.message);
  }
}
setInterval(pruneOAuthState, 15 * 60_000).unref();

function renderLoginForm({ params, client, error }) {
  const hidden = [
    ['client_id', client.client_id],
    ['redirect_uri', params.redirectUri],
    ['response_type', 'code'],
    ['code_challenge', params.codeChallenge],
    ['code_challenge_method', 'S256'],
    ['state', params.state],
    ['scope', (params.scopes || []).join(' ')],
    ['resource', params.resource ? params.resource.href : undefined],
  ].filter(([, v]) => v).map(([k, v]) => `<input type="hidden" name="${k}" value="${String(v).replace(/"/g, '&quot;')}">`).join('\n');
  return `<!doctype html><html><head><title>Brooklyn Kitchen — Sign in</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:380px;margin:15vh auto;padding:0 20px;color:#111}
h2{margin:0 0 4px} p{color:#555;font-size:0.92rem}
input[type=password]{width:100%;padding:11px;font-size:16px;box-sizing:border-box;margin:14px 0 8px;border:1px solid #ccc;border-radius:8px}
button{width:100%;padding:11px;font-size:16px;background:#111;color:#fff;border:none;border-radius:8px;cursor:pointer}
.err{color:#b91c1c;font-size:0.85rem;margin:-4px 0 8px}</style></head>
<body>
<h2>🥬 Brooklyn Kitchen</h2>
<p>Enter your household access token to connect Claude to the shopping list.</p>
${error ? `<div class="err">${error}</div>` : ''}
<form method="POST">
${hidden}
<input type="password" name="token" placeholder="Access token" autofocus required>
<button type="submit">Connect</button>
</form>
</body></html>`;
}

class KitchenOAuthProvider {
  get clientsStore() {
    return {
      getClient: async (clientId) => {
        const { rows } = await pool.query('SELECT data FROM oauth_clients WHERE client_id = $1', [clientId]);
        return rows[0]?.data;
      },
      registerClient: async (client) => {
        await pool.query(
          `INSERT INTO oauth_clients (client_id, data) VALUES ($1, $2::jsonb)
           ON CONFLICT (client_id) DO UPDATE SET data = EXCLUDED.data`,
          [client.client_id, JSON.stringify(client)],
        );
        return client;
      },
    };
  }

  async authorize(client, params, res) {
    const req = res.req;
    if (req.method === 'POST') {
      const tokens = parseMcpTokens();
      const presented = String(req.body.token || '');
      const match = presented && tokens.find(t => tokenMatches(t.token, presented));
      if (!tokens.length) {
        return res.status(503).send(renderLoginForm({ params, client, error: 'Server has no access tokens configured (MCP_ACCESS_TOKENS).' }));
      }
      if (!match) {
        return res.status(401).send(renderLoginForm({ params, client, error: 'Incorrect token — try again.' }));
      }
      const code = randomBytes(24).toString('hex');
      await pool.query(
        `INSERT INTO oauth_codes (code, client_id, redirect_uri, code_challenge, label, scopes, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
        [
          code,
          client.client_id,
          params.redirectUri ?? null,
          params.codeChallenge ?? null,
          match.label ?? null,
          JSON.stringify(asScopes(params.scopes)),
          new Date(Date.now() + OAUTH_CODE_TTL_MS),
        ],
      );
      const redirectUrl = new URL(params.redirectUri);
      redirectUrl.searchParams.set('code', code);
      if (params.state) redirectUrl.searchParams.set('state', params.state);
      return res.redirect(302, redirectUrl.href);
    }
    res.status(200).type('html').send(renderLoginForm({ params, client }));
  }

  async #loadCode(client, code) {
    const { rows } = await pool.query('SELECT * FROM oauth_codes WHERE code = $1', [code]);
    const rec = rows[0];
    if (!rec || rec.client_id !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    if (rec.expires_at.getTime() < Date.now()) {
      await pool.query('DELETE FROM oauth_codes WHERE code = $1', [code]);
      throw new InvalidGrantError('Authorization code expired');
    }
    return rec;
  }

  async challengeForAuthorizationCode(client, authorizationCode) {
    const rec = await this.#loadCode(client, authorizationCode);
    return rec.code_challenge;
  }

  async exchangeAuthorizationCode(client, authorizationCode) {
    const rec = await this.#loadCode(client, authorizationCode);
    await pool.query('DELETE FROM oauth_codes WHERE code = $1', [authorizationCode]); // one-time use
    return issueTokens(client.client_id, rec.label, asScopes(rec.scopes));
  }

  async exchangeRefreshToken(client, refreshToken, scopes) {
    const { rows } = await pool.query(
      `SELECT * FROM oauth_tokens
       WHERE token = $1 AND kind = 'refresh'
         AND (expires_at IS NULL OR expires_at > NOW())`,
      [refreshToken],
    );
    const rec = rows[0];
    if (!rec || rec.client_id !== client.client_id) throw new InvalidGrantError('Invalid refresh token');
    // Rotate, but leave the old token briefly usable so a retried request
    // doesn't strand the connector with no way back in.
    await pool.query(
      `UPDATE oauth_tokens SET expires_at = $2 WHERE token = $1 AND expires_at IS NULL`,
      [refreshToken, new Date(Date.now() + OAUTH_REFRESH_GRACE_MS)],
    );
    return issueTokens(client.client_id, rec.label, scopes ?? asScopes(rec.scopes));
  }

  async verifyAccessToken(token) {
    const { rows } = await pool.query(
      `SELECT * FROM oauth_tokens WHERE token = $1 AND kind = 'access'`, [token],
    );
    const rec = rows[0];
    if (rec) {
      const expMs = rec.expires_at ? rec.expires_at.getTime() : Infinity;
      if (expMs < Date.now()) {
        await pool.query('DELETE FROM oauth_tokens WHERE token = $1', [token]);
        throw new InvalidTokenError('Token expired');
      }
      // Stamp activity for the Connections panel, at most once a minute so a
      // busy conversation doesn't turn every tool call into an extra write.
      pool.query(
        `UPDATE oauth_tokens SET last_used_at = NOW()
         WHERE token = $1 AND (last_used_at IS NULL OR last_used_at < NOW() - INTERVAL '1 minute')`,
        [token],
      ).catch(err => console.error('last_used_at update failed:', err.message));

      return {
        token,
        clientId: rec.client_id,
        scopes: asScopes(rec.scopes),
        expiresAt: rec.expires_at ? Math.floor(expMs / 1000) : undefined,
      };
    }
    // Fall back to the static shared token(s) — lets scripts/testing use the
    // same Authorization header without going through the OAuth dance.
    const tokens = parseMcpTokens();
    const match = tokens.find(t => tokenMatches(t.token, token));
    if (match) return { token, clientId: `static:${match.label}`, scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 365 * 100 };
    throw new InvalidTokenError('Invalid token');
  }
}

const kitchenOAuthProvider = new KitchenOAuthProvider();
const mcpResourceUrl = new URL('/mcp', PUBLIC_URL);
const mcpResourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(mcpResourceUrl);
const requireMcpToken = requireBearerAuth({ verifier: kitchenOAuthProvider, resourceMetadataUrl: mcpResourceMetadataUrl });

app.use(mcpAuthRouter({
  provider: kitchenOAuthProvider,
  issuerUrl: new URL(PUBLIC_URL),
  resourceServerUrl: mcpResourceUrl,
  resourceName: 'Brooklyn Kitchen',
}));

// ── Who is connected ────────────────────────────────────────────────────────
// Token-gated on purpose. The dashboard itself is served publicly by
// express.static, so an ungated version of this would publish the household's
// names and activity pattern to anyone with the URL.
//
// Grouped by the MCP_ACCESS_TOKENS label, which is the only thing identifying a
// person — one label can have several clients (web, desktop, a reconnect).
async function readConnections() {
  {
    const { rows: people } = await pool.query(`
      SELECT
        t.label,
        MIN(t.created_at)                                   AS connected_since,
        MAX(COALESCE(t.last_used_at, t.created_at))          AS last_seen,
        COUNT(*) FILTER (
          WHERE t.kind = 'access' AND t.expires_at > NOW()
        )                                                    AS live_access_tokens,
        COUNT(DISTINCT t.client_id)                          AS clients,
        COALESCE(
          ARRAY_AGG(DISTINCT c.data->>'client_name')
            FILTER (WHERE c.data->>'client_name' IS NOT NULL),
          '{}'
        )                                                    AS client_names
      FROM oauth_tokens t
      LEFT JOIN oauth_clients c ON c.client_id = t.client_id
      GROUP BY t.label
      ORDER BY last_seen DESC
    `);

    const { rows: [{ n: incomplete }] } = await pool.query(`
      SELECT COUNT(*)::int AS n FROM oauth_clients c
      WHERE NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id = c.client_id)
        AND c.data->>'client_name' <> 'brooklyn-kitchen-smoke-probe'
    `);

    return {
      now: new Date().toISOString(),
      // In-process, so this is sessions on THIS container only — it resets on
      // deploy even though the connections themselves survive.
      liveSessions: mcpSessions.size,
      incompleteRegistrations: incomplete,
      people: people.map(p => ({
        label: p.label || 'unlabeled',
        connectedSince: p.connected_since,
        lastSeen: p.last_seen,
        liveAccessTokens: Number(p.live_access_tokens),
        clients: Number(p.clients),
        clientNames: p.client_names,
      })),
    };
  }
}

app.get('/api/connections', requireMcpToken, async (_req, res) => {
  try {
    res.json(await readConnections());
  } catch (err) {
    console.error('GET /api/connections:', err.message);
    res.status(500).json({ error: 'failed to read connections' });
  }
});

// ── /masterchef — hidden connections page ───────────────────────────────────
// Unlisted rather than authenticated: the only thing standing between this page
// and the public is a URL nobody has been told. `?chef=` is obscurity, NOT
// security — the full URL lands in browser history and in Railway's request
// logs. It shows no tokens and no secrets, which is what makes that trade
// acceptable; keep it that way if you extend it.
//
// A wrong or missing chef gets a 404, so probing can't confirm the page exists.
const MASTERCHEF_CHEFS = (process.env.MASTERCHEF_CHEFS || 'clintbush')
  .split(',').map(s => s.trim()).filter(Boolean);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function relTime(from, now) {
  const secs = Math.round((new Date(now) - new Date(from)) / 1000);
  if (secs < 60) return 'just now';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hr${hrs === 1 ? '' : 's'} ago`;
  const days = Math.round(hrs / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function renderMasterchef(data) {
  const fmt = (d) => new Date(d).toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  // Active = used within the hour. Anything older is a valid connection that
  // simply isn't in use, which is not the same thing as broken.
  const isActive = (p) => (new Date(data.now) - new Date(p.lastSeen)) < 60 * 60 * 1000;

  const rows = data.people.length ? data.people.map(p => `
      <tr>
        <td>
          <span class="dot ${isActive(p) ? 'on' : 'off'}"></span>
          <strong>${esc(p.label)}</strong>
          ${p.clientNames.length ? `<div class="sub">${esc(p.clientNames.join(', '))}</div>` : ''}
          <div class="sub narrow-only">${p.clients} client${p.clients === 1 ? '' : 's'} · ${p.liveAccessTokens} live token${p.liveAccessTokens === 1 ? '' : 's'}</div>
        </td>
        <td>${esc(relTime(p.lastSeen, data.now))}<div class="sub">${esc(fmt(p.lastSeen))}</div></td>
        <td>${esc(fmt(p.connectedSince))}</td>
        <td class="num">${p.clients}</td>
        <td class="num">${p.liveAccessTokens}</td>
      </tr>`).join('')
    : '<tr><td colspan="5" class="empty">Nobody has connected yet.</td></tr>';

  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>👨‍🍳 Masterchef — Connections</title>
<style>
  :root { color-scheme: light dark; --bg:#fff; --fg:#111; --muted:#666; --border:#e5e7eb; --card:#fafafa; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#141414; --fg:#f3f3f3; --muted:#9a9a9a; --border:#2c2c2c; --card:#1c1c1c; }
  }
  body { font-family:system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--fg);
         margin:0; padding:28px 18px 60px; }
  .wrap { max-width:760px; margin:0 auto; }
  h1 { font-size:1.35rem; margin:0 0 2px; }
  p.lede { color:var(--muted); font-size:0.85rem; margin:0 0 22px; }
  .stats { display:flex; gap:10px; flex-wrap:wrap; margin:0 0 20px; }
  .stat { background:var(--card); border:1px solid var(--border); border-radius:10px;
          padding:10px 14px; font-size:0.8rem; color:var(--muted); }
  .stat b { display:block; font-size:1.25rem; color:var(--fg); }
  .scroll { overflow-x:auto; -webkit-overflow-scrolling:touch; }
  table { border-collapse:collapse; width:100%; font-size:0.87rem; min-width:560px; }
  th { text-align:left; font-size:0.7rem; text-transform:uppercase; letter-spacing:0.04em;
       color:var(--muted); border-bottom:1px solid var(--border); padding:0 10px 8px; font-weight:600; }
  td { padding:12px 10px; border-bottom:1px solid var(--border); vertical-align:top; }
  td.num, th.num { text-align:right; }
  .sub { color:var(--muted); font-size:0.74rem; margin-top:2px; }
  .empty { text-align:center; color:var(--muted); padding:28px 10px; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:7px;
         vertical-align:middle; }
  .dot.on { background:#16a34a; } .dot.off { background:#b9b9b9; }
  .narrow-only { display:none; }
  /* On a phone the two count columns fall off the edge, so fold them into the
     row and let the table fit instead of scrolling sideways. */
  @media (max-width:560px) {
    table { min-width:0; }
    th.num, td.num { display:none; }
    .narrow-only { display:block; }
  }
  footer { margin-top:26px; font-size:0.76rem; color:var(--muted); line-height:1.6; }
  a { color:inherit; }
</style></head><body><div class="wrap">
  <h1>👨‍🍳 Connections</h1>
  <p class="lede">Who has connected Claude to Brooklyn Kitchen. Grouped by access-token label.</p>

  <div class="stats">
    <div class="stat"><b>${data.people.length}</b>${data.people.length === 1 ? 'person' : 'people'}</div>
    <div class="stat"><b>${data.people.filter(isActive).length}</b>active this hour</div>
    <div class="stat"><b>${data.liveSessions}</b>live session${data.liveSessions === 1 ? '' : 's'}</div>
  </div>

  <div class="scroll"><table>
    <thead><tr>
      <th>Who</th><th>Last active</th><th>Connected since</th>
      <th class="num">Clients</th><th class="num">Live tokens</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table></div>

  <footer>
    <strong>Who</strong> is the label from <code>MCP_ACCESS_TOKENS</code> — the only identity the
    server records. It is not used for authorization or attribution, so it cannot tell you who
    made a given change.<br>
    <strong>Clients</strong> counts separate Claude registrations for that person (web, desktop,
    a reconnect) — more than one is normal.<br>
    <strong>Live sessions</strong> are in-memory on this container, so they reset on deploy even
    though the connections themselves survive.
    ${data.incompleteRegistrations
      ? `<br><strong>${data.incompleteRegistrations}</strong> registration${data.incompleteRegistrations === 1 ? '' : 's'} never finished signing in — an abandoned or failed Connect. Cleaned up automatically after a day.`
      : ''}
    <br><br>Generated ${esc(new Date(data.now).toLocaleString('en-US'))} · v${esc(version)}
  </footer>
</div></body></html>`;
}

app.get(['/masterchef', '/masterchef/'], async (req, res) => {
  if (!MASTERCHEF_CHEFS.includes(String(req.query.chef || ''))) {
    return res.status(404).type('txt').send('Not found');
  }
  try {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.set('Cache-Control', 'no-store');
    res.type('html').send(renderMasterchef(await readConnections()));
  } catch (err) {
    console.error('GET /masterchef:', err.message);
    res.status(500).type('txt').send('Could not read connections');
  }
});

async function getCurrentWeekKey() {
  const { rows } = await pool.query('SELECT data FROM manifest WHERE id = 1');
  return rows[0]?.data?.currentWeek || 'current';
}

async function getWeekContentMd(table, weekKey) {
  const { rows } = await pool.query(
    `SELECT content_md FROM ${table} WHERE week_date = $1`, [weekKey],
  );
  return rows[0]?.content_md ?? null;
}

function toolError(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}
function toolJson(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function buildMcpServer() {
  const server = new McpServer({ name: 'brooklyn-kitchen', version }, { capabilities: { tools: {} } });

  server.registerTool('get_this_week', {
    description: "Read-only. Returns this week's meal lineup, the full menu and shopping-list text, and any ad-hoc items already added to the cart (with checked/skipped status). Always call this before adding items, so you know what's already on the list.",
    inputSchema: {},
  }, async () => {
    const weekKey = await getCurrentWeekKey();
    const { rows: manifestRows } = await pool.query('SELECT data FROM manifest WHERE id = 1');
    const manifest = manifestRows[0]?.data || {};
    const [menuMd, shoppingListMd, cart] = await Promise.all([
      getWeekContentMd('weekly_menus', weekKey),
      getWeekContentMd('shopping_lists', weekKey),
      readCartState(weekKey),
    ]);
    return toolJson({
      weekDate: weekKey,
      weekLabel: manifest.weekLabel || null,
      meals: manifest.meals || [],
      menuMd,
      shoppingListMd,
      adHocItems: (cart?.x || []).map(it => ({
        name: it.n, qty: it.qty ?? 1, price: it.p ?? null,
        status: it.st === 'c' ? 'checked' : it.st === 's' ? 'skipped' : 'unmarked',
      })),
    });
  });

  server.registerTool('add_shopping_item', {
    description: "Add an ad-hoc item to this week's shopping cart (e.g. \"add milk and a bag of limes\"). Checks the name against what's already on the list or already added before inserting, and reports a likely duplicate instead of silently adding one. Pass force:true only if the user confirms they want it added anyway.",
    inputSchema: {
      name: z.string().min(1).describe('Item name, e.g. "Paper towels"'),
      qty: z.number().positive().optional().describe('Quantity, defaults to 1'),
      price: z.number().nonnegative().optional().describe('Estimated unit price in dollars, if known'),
      force: z.boolean().optional().describe('Add even if it looks like a duplicate'),
    },
  }, async ({ name, qty, price, force }) => {
    const weekKey = await getCurrentWeekKey();
    const listMd = await getWeekContentMd('shopping_lists', weekKey);
    if (!force) {
      const dup = await findLikelyDuplicate(weekKey, name, listMd);
      if (dup) {
        return toolJson({
          added: false,
          duplicate: true,
          where: dup.where,
          message: dup.where === 'extras'
            ? `"${name}" was already added to this week's cart.`
            : `"${name}" already appears on this week's planned shopping list.`,
        });
      }
    }
    const base = await readCartState(weekKey);
    const state = structuredClone(base) || emptyChecklist();
    state.x = state.x || [];
    state.x.push({ n: name, p: price ?? null, st: '', qty: qty || 1 });
    await mergeCart(weekKey, base, state);
    return toolJson({ added: true, name, qty: qty || 1, price: price ?? null });
  });

  server.registerTool('update_shopping_item', {
    description: 'Check off, skip, unmark, or adjust the qty/price of an ad-hoc item previously added via add_shopping_item (or the app\'s own "+ Add item" button). Matched by name. Note: this only works for ad-hoc items, not the originally-planned menu ingredients — those get checked off in the app while shopping.',
    inputSchema: {
      name: z.string().min(1).describe('Item name to update'),
      action: z.enum(['check', 'skip', 'unmark']).optional().describe('Mark the item checked, skipped, or clear its status'),
      qty: z.number().positive().optional(),
      price: z.number().nonnegative().optional(),
    },
  }, async ({ name, action, qty, price }) => {
    const weekKey = await getCurrentWeekKey();
    const base = await readCartState(weekKey);
    const state = structuredClone(base);
    const idx = state ? findExtraIndex(state, name) : -1;
    if (idx === -1) {
      return toolJson({
        updated: false,
        reason: 'not_an_ad_hoc_item',
        message: `Couldn't find "${name}" among this week's ad-hoc items — it may be an original planned ingredient (check it off in the app) or not on the list yet (use add_shopping_item).`,
      });
    }
    if (action === 'check') state.x[idx].st = 'c';
    else if (action === 'skip') state.x[idx].st = 's';
    else if (action === 'unmark') state.x[idx].st = '';
    if (qty != null) state.x[idx].qty = qty;
    if (price != null) state.x[idx].p = price;
    await mergeCart(weekKey, base, state);
    return toolJson({ updated: true, item: state.x[idx] });
  });

  server.registerTool('edit_shopping_list_item', {
    description: 'Check off, skip, unmark, or adjust the qty/price of an item on this week\'s ORIGINAL planned shopping list (matched by name, e.g. "check off the milk"). For items you added yourself mid-week via add_shopping_item, use update_shopping_item instead. Call get_this_week first to see exact item names.',
    inputSchema: {
      name: z.string().min(1).describe('Item name (or close match) as it appears on the shopping list'),
      action: z.enum(['check', 'skip', 'unmark']).optional().describe('Mark the item checked, skipped, or clear its status'),
      qty: z.number().positive().optional().describe('Override quantity for this week only'),
      price: z.number().nonnegative().optional().describe('Override unit price for this week only'),
    },
  }, async ({ name, action, qty, price }) => {
    const weekKey = await getCurrentWeekKey();
    const listMd = await getWeekContentMd('shopping_lists', weekKey);
    if (!listMd) return toolError('No shopping list found for the current week.');
    const items = parseShoppingList(listMd).items;
    const idx = findItemIndex(items, name);
    if (idx === -1) {
      return toolJson({
        updated: false,
        reason: 'not_found',
        message: `Couldn't find "${name}" on this week's planned shopping list. Call get_this_week to see exact item names, or use add_shopping_item if it's not planned yet.`,
      });
    }
    const item = items[idx];
    const base = await readCartState(weekKey);
    const state = structuredClone(base) || emptyChecklist();
    state.c = state.c || []; state.s = state.s || [];
    state.qtys = state.qtys || {}; state.prices = state.prices || {};

    if (action) {
      state.c = state.c.filter(i => i !== idx);
      state.s = state.s.filter(i => i !== idx);
      if (action === 'check') state.c.push(idx);
      else if (action === 'skip') state.s.push(idx);
    }
    if (qty != null) state.qtys[String(idx)] = qty;
    if (price != null) state.prices[String(idx)] = price;

    await mergeCart(weekKey, base, state);
    return toolJson({
      updated: true,
      name: item.displayName,
      store: item.store,
      status: action === 'unmark' ? 'unmarked' : action === 'check' ? 'checked' : action === 'skip' ? 'skipped' : undefined,
      qty: qty ?? undefined,
      price: price ?? undefined,
    });
  });

  // Saved prices whose name overlaps `name`, to point Claude at the right entry.
  const similarPrices = (all, name) => {
    const key = clNorm(name);
    return all.filter(p => p.key !== key && key && (p.key.includes(key) || key.includes(p.key)))
      .slice(0, 5).map(p => p.name);
  };

  server.registerTool('list_item_prices', {
    description: "Read-only. Returns the household's saved grocery prices: each item's permanent price per unit and its default unit (lb, bunch, bag, each...). These fill in the Live Checklist every week. A null unit means the price was saved before units existed and may be a line total; confirm it with the user and set a unit with set_item_prices. Call this before writing shopping-list price estimates.",
    inputSchema: {
      search: z.string().optional().describe('Only return items whose name contains this text'),
    },
  }, async ({ search }) => {
    const q = clNorm(search || '');
    const items = (await listItemPrices()).filter(p => p.key.includes(q));
    return toolJson({ count: items.length, items: items.map(({ key, ...p }) => p) });
  });

  server.registerTool('set_item_prices', {
    description: "PERMANENTLY set or reset saved grocery prices and/or default units for one or more items (e.g. \"ground beef is $6.99 a pound now\"). Prices are PER UNIT, never line totals; the checklist multiplies by quantity when the list uses the same unit. Applies to this week's checklist and all future weeks, except items whose price was already changed by hand this week. Existing items keep any field you omit; new items need a price, and the unit defaults to \"each\". Names must match the shopping list exactly to take effect, so check list_item_prices or get_this_week first. All items are saved together or not at all. For a one-week change use edit_shopping_list_item instead.",
    inputSchema: {
      items: z.array(z.object({
        name: z.string().min(1).max(200).describe('Item name as it appears on shopping lists, without quantity'),
        price: z.number().nonnegative().optional().describe('Price in dollars for ONE unit'),
        unit: z.string().max(30).optional().describe('Default unit the price is for, e.g. "lb", "bunch", "bag", "each"'),
      })).min(1).max(100),
    },
  }, async ({ items }) => {
    const before = await listItemPrices();
    const known = new Set(before.map(p => p.key));
    const problems = [];
    for (const it of items) {
      if (!clNorm(it.name)) problems.push(`"${it.name}" is not a usable item name.`);
      else if (it.price == null && !normUnit(it.unit)) problems.push(`"${it.name}" needs a price and/or a unit.`);
      else if (it.price == null && !known.has(clNorm(it.name))) {
        const similar = similarPrices(before, it.name);
        problems.push(`"${it.name}" has no saved price yet, so it needs a price.${similar.length ? ` Similar saved items: ${similar.join(', ')}.` : ''}`);
      }
    }
    if (problems.length) return toolError(`Nothing was saved. ${problems.join(' ')}`);

    const saved = [];
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      for (const it of items) {
        const result = await saveItemPrice(db, { ...it, defaultUnit: 'each' });
        if (!result) throw new Error(`"${it.name}" was removed while saving`);
        const { key, updatedAt, ...item } = result.item;
        const similar = result.created ? similarPrices(before, it.name) : [];
        saved.push({ ...item, created: result.created, ...(similar.length ? { similarExisting: similar } : {}) });
      }
      await db.query('COMMIT');
    } catch (err) {
      await db.query('ROLLBACK').catch(() => {});
      console.error('set_item_prices:', err.message);
      return toolError('Nothing was saved because of a database error. Try again.');
    } finally {
      db.release();
    }
    return toolJson({ updated: true, items: saved });
  });

  server.registerTool('clear_item_price', {
    description: 'Permanently delete one saved price and its default unit, so the item goes back to using each shopping list\'s own estimate. The name must match a saved item exactly (see list_item_prices). To change a price, use set_item_prices instead.',
    inputSchema: { name: z.string().min(1).describe('Exact saved item name') },
  }, async ({ name }) => {
    const removed = await deleteItemPrice(name);
    if (!removed) {
      return toolJson({
        cleared: false, reason: 'not_found',
        message: `No saved price for "${name}".`,
        similar: similarPrices(await listItemPrices(), name),
      });
    }
    return toolJson({ cleared: true, name: removed.name, previousPrice: removed.price, previousUnit: removed.unit });
  });

  server.registerTool('set_item_store', {
    description: 'Move an ingredient to a different store/trip section on this week\'s shopping list (e.g. "move avocados to Trader Joe\'s"). Creates the store section if it doesn\'t exist yet. Call get_this_week first to see current store names and exact item names.',
    inputSchema: {
      name: z.string().min(1).describe('Item name (or close match) as it appears on the shopping list'),
      store: z.string().min(1).describe('Store/trip name to move the item to, e.g. "Trader Joe\'s"'),
    },
  }, async ({ name, store }) => {
    const weekKey = await getCurrentWeekKey();
    const result = await setItemStore(weekKey, name, store);
    if (!result) return toolError('No shopping list found for the current week.');
    if (!result.found) {
      return toolJson({
        updated: false,
        reason: 'not_found',
        message: `Couldn't find "${name}" on this week's shopping list, or it isn't organized by store/trip yet. Call get_this_week to check.`,
      });
    }
    if (!result.changed) {
      return toolJson({ updated: false, reason: 'already_there', message: `"${result.displayName}" is already filed under "${result.store}".` });
    }
    return toolJson({ updated: true, name: result.displayName, store: result.store });
  });

  server.registerTool('update_this_week', {
    description: "Edit the CURRENT week in place without rolling to a new week (swap a meal, rewrite the menu, fix the shopping list, change the label or shopping date). Pass only the fields you want to change; everything else is left alone. Does not touch meal history or planning notes. Call get_this_week first and send back complete replacement text for any markdown field you change. Checks, skips, quantities, prices and notes stay with their items by name when shoppingListMd changes, so keep an item's name the same unless it really is a different item: a renamed or removed item loses them. For single-item tweaks prefer edit_shopping_list_item or set_item_store; to start a new week use import_new_week.",
    inputSchema: {
      weekLabel: z.string().min(1).optional().describe('e.g. "Mon Oct 5 - Fri Oct 9, 2026"'),
      shoppingDate: z.string().optional().describe('Shopping trip date, YYYY-MM-DD'),
      meals: z.array(z.any()).min(1).optional().describe('Full replacement meal lineup: { name, day, emoji, time, tag, tagType } objects'),
      menuMd: z.string().min(10).optional().describe('Full replacement menu markdown (Quick Glance + Deeper View)'),
      shoppingListMd: z.string().min(10).optional().describe('Full replacement categorized shopping-list markdown'),
      mealsIngredients: z.any().optional().describe('{ week, meals: [{ name, day, emoji, buy_these, pantry }] } — full replacement of the X-Ray document'),
    },
  }, async ({ weekLabel, shoppingDate, meals, menuMd, shoppingListMd, mealsIngredients }) => {
    if (shoppingDate != null && !/^\d{4}-\d{2}-\d{2}$/.test(shoppingDate)) {
      return toolError('shoppingDate must be YYYY-MM-DD');
    }
    if (mealsIngredients != null && typeof mealsIngredients !== 'object') {
      return toolError('mealsIngredients must be an object');
    }
    const changedFields = Object.entries({ weekLabel, shoppingDate, meals, menuMd, shoppingListMd, mealsIngredients })
      .filter(([, v]) => v != null).map(([k]) => k);
    if (!changedFields.length) return toolError('Nothing to update — pass at least one field.');

    const weekKey = await getCurrentWeekKey();
    const { rows: manifestRows } = await pool.query('SELECT data FROM manifest WHERE id = 1');
    const manifest = manifestRows[0]?.data;
    if (!manifest?.currentWeek) return toolError('No current week is set — use import_new_week first.');

    if (menuMd != null || weekLabel != null) {
      const { rowCount } = await pool.query(
        `UPDATE weekly_menus
            SET content_md = COALESCE($1, content_md), label = COALESCE($2, label), updated_at = NOW()
          WHERE week_date = $3`,
        [menuMd != null ? menuMd.trim() : null, weekLabel != null ? weekLabel.trim() : null, weekKey],
      );
      if (!rowCount) return toolError(`No menu row found for ${weekKey}.`);
    }
    if (shoppingListMd != null) {
      let found = false;
      await saveWeekList(weekKey, md => {
        found = md != null;
        return found ? shoppingListMd.trim() : null;
      });
      if (!found) return toolError(`No shopping list row found for ${weekKey}.`);
    }
    if (weekLabel != null || shoppingDate != null || meals != null) {
      const next = { ...manifest };
      if (weekLabel != null) next.weekLabel = weekLabel.trim();
      if (shoppingDate != null) next.shoppingDate = shoppingDate;
      if (meals != null) next.meals = meals;
      await pool.query('UPDATE manifest SET data = $1, updated_at = NOW() WHERE id = 1', [JSON.stringify(next)]);
    }
    if (mealsIngredients != null) {
      await pool.query(
        `INSERT INTO documents (key, content, updated_at)
         VALUES ('meals-ingredients', $1, NOW())
         ON CONFLICT (key) DO UPDATE SET content = EXCLUDED.content, updated_at = NOW()`,
        [JSON.stringify(mealsIngredients)],
      );
    }
    return toolJson({ updated: true, weekDate: weekKey, changedFields });
  });

  server.registerTool('get_meal_history', {
    description: "Read-only. Returns the meals from the last 6 weeks' menus, this week included (avoid repeating these), as one list and by week, plus the house rules and health goals from INSTRUCTIONS.md. Call this before generating a new week so the plan respects house rules and doesn't repeat recent meals.",
    inputSchema: {},
  }, async () => {
    const recentWeeks = await getRecentWeeks();
    let houseRules = null;
    try { houseRules = readFileSync(path.join(__dirname, 'INSTRUCTIONS.md'), 'utf8'); } catch {}
    return toolJson({ recentMeals: recentWeeks.flatMap(w => w.meals), recentWeeks, houseRulesMd: houseRules });
  });

  server.registerTool('get_planning_notes', {
    description: "Read-only. Returns freeform notes left for the next week's plan (e.g. \"use up the salmon in the freezer\", \"traveling Thu-Fri\"). Call this before generating a new week.",
    inputSchema: {},
  }, async () => {
    const { rows } = await pool.query(
      'SELECT id, content, created_at FROM planning_notes WHERE resolved_at IS NULL ORDER BY created_at',
    );
    return toolJson({ notes: rows });
  });

  server.registerTool('add_planning_note', {
    description: 'Add a freeform note for the next week\'s meal plan (e.g. "want tacos again soon", "budget is tight this week"). Shows up in get_planning_notes and the app\'s Notes tab.',
    inputSchema: { content: z.string().min(1) },
  }, async ({ content }) => {
    const { rows } = await pool.query(
      'INSERT INTO planning_notes (content) VALUES ($1) RETURNING *', [content],
    );
    return toolJson({ added: true, note: rows[0] });
  });

  server.registerTool('import_new_week', {
    description: "Write a fully-authored new week live: updates the current week, rolls the old one into \"last week\", writes the new menu and shopping-list markdown, and resolves open planning notes. Call get_meal_history and get_planning_notes first so the plan reflects house rules, recent-meal history, and open notes, and list_item_prices so estimates use the household's saved prices.",
    inputSchema: {
      weekDate: z.string().describe('Monday of the new week, YYYY-MM-DD'),
      weekLabel: z.string().optional().describe('e.g. "Mon Aug 10 - Fri Aug 14, 2026"'),
      shoppingDate: z.string().optional().describe('Shopping trip date, YYYY-MM-DD'),
      meals: z.array(z.any()).describe('5 meal objects: { name, day, emoji, time, tag, tagType }'),
      menuMd: z.string().describe('Full menu markdown (Quick Glance + Deeper View)'),
      shoppingListMd: z.string().describe('Full categorized shopping-list markdown'),
      mealsIngredients: z.any().optional().describe('{ week, meals: [{ name, day, emoji, buy_these, pantry }] } — full replacement, not an append'),
      mealHistoryEntry: z.string().optional().describe('Markdown block to prepend to meal-history.md'),
      resolvedNoteIds: z.array(z.number()).optional().describe('Planning note ids this week actually incorporated. Omit to resolve all currently-open notes (matches the old default behavior).'),
    },
  }, async (payload) => {
    try {
      const result = await importWeekToDb(payload);
      return toolJson(result);
    } catch (err) {
      if (err && err.status) return toolError(`${err.error}${err.detail ? ': ' + err.detail : ''}`);
      return toolError(err.message || 'import failed');
    }
  });

  const pantryIngredientSchema = z.object({
    name: z.string().min(1),
    amount: z.string().optional(),
  });
  const pantryFieldMap = {
    name: 'name', category: 'category', yieldDesc: 'yield_desc', keepsDesc: 'keeps_desc',
    recipeMd: 'recipe_md', ingredients: 'ingredients', notes: 'notes', sourceUrl: 'source_url',
  };

  async function findPantryRecipeId(id, name) {
    if (id) return id;
    const { rows } = await pool.query('SELECT id FROM pantry_recipes WHERE lower(name) = lower($1)', [name.trim()]);
    return rows[0]?.id ?? null;
  }

  server.registerTool('list_pantry_recipes', {
    description: "Read-only. Returns all homemade pantry recipes (condiments, sauces, spice blends made at home and kept stocked) with their ingredients, recipe markdown, and when each was last made. Call this before adding or updating one to avoid duplicates and to get exact names/ids.",
    inputSchema: {},
  }, async () => {
    const { rows } = await pool.query('SELECT * FROM pantry_recipes ORDER BY category, name');
    return toolJson({ recipes: rows });
  });

  server.registerTool('add_pantry_recipe', {
    description: 'Add a new homemade pantry recipe (e.g. "add a pantry recipe for salsa macha"). Call list_pantry_recipes first to avoid duplicates.',
    inputSchema: {
      name: z.string().min(1).describe('Recipe name, e.g. "Salsa Macha"'),
      category: z.string().optional().describe('e.g. "Condiment"'),
      yieldDesc: z.string().optional().describe('e.g. "~1 cup"'),
      keepsDesc: z.string().optional().describe('e.g. "6 weeks refrigerated"'),
      recipeMd: z.string().optional().describe('Full recipe in markdown (ingredients + instructions)'),
      ingredients: z.array(pantryIngredientSchema).optional().describe('Shopping items tied to this recipe — shown in the app as "Add to this week\'s shopping list"'),
      notes: z.string().optional(),
      sourceUrl: z.string().optional(),
    },
  }, async ({ name, category, yieldDesc, keepsDesc, recipeMd, ingredients, notes, sourceUrl }) => {
    const { rows } = await pool.query(
      `INSERT INTO pantry_recipes (name, category, yield_desc, keeps_desc, recipe_md, ingredients, notes, source_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [name.trim(), category || null, yieldDesc || null, keepsDesc || null,
       recipeMd || null, JSON.stringify(ingredients || []), notes || null, sourceUrl || null],
    );
    return toolJson({ added: true, recipe: rows[0] });
  });

  server.registerTool('update_pantry_recipe', {
    description: 'Update a homemade pantry recipe\'s fields (name, category, recipe text, ingredients, etc.) or mark it made today. Identify the recipe by id or exact name — call list_pantry_recipes first to confirm.',
    inputSchema: {
      id: z.number().optional().describe('Pantry recipe id, if known'),
      name: z.string().min(1).optional().describe('Recipe name to match, if id is not known'),
      updates: z.object({
        name: z.string().optional(),
        category: z.string().optional(),
        yieldDesc: z.string().optional(),
        keepsDesc: z.string().optional(),
        recipeMd: z.string().optional(),
        ingredients: z.array(pantryIngredientSchema).optional(),
        notes: z.string().optional(),
        sourceUrl: z.string().optional(),
      }).optional().describe('Fields to change'),
      markMade: z.boolean().optional().describe('Set true to mark this recipe as made today'),
    },
  }, async ({ id, name, updates, markMade }) => {
    if (!id && !name) return toolError('Provide either id or name to identify the pantry recipe.');
    const recipeId = await findPantryRecipeId(id, name || '');
    if (!recipeId) {
      return toolJson({ updated: false, reason: 'not_found', message: `Couldn't find a pantry recipe matching "${name}". Call list_pantry_recipes to see exact names.` });
    }
    if (markMade) {
      const today = new Date().toISOString().slice(0, 10);
      const { rows } = await pool.query('UPDATE pantry_recipes SET last_made = $1 WHERE id = $2 RETURNING *', [today, recipeId]);
      return toolJson({ updated: true, recipe: rows[0] });
    }
    const fields = [], vals = [];
    for (const [k, v] of Object.entries(updates || {})) {
      const col = pantryFieldMap[k];
      if (!col) continue;
      fields.push(`${col} = $${fields.length + 1}`);
      vals.push(col === 'ingredients' ? JSON.stringify(v) : v);
    }
    if (!fields.length) return toolError('No valid fields to update. Provide "updates" or set markMade:true.');
    vals.push(recipeId);
    const { rows } = await pool.query(
      `UPDATE pantry_recipes SET ${fields.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals,
    );
    return toolJson({ updated: true, recipe: rows[0] });
  });

  server.registerTool('delete_pantry_recipe', {
    description: 'Permanently delete a homemade pantry recipe. Identify it by id or exact name — call list_pantry_recipes first to confirm.',
    inputSchema: {
      id: z.number().optional(),
      name: z.string().min(1).optional(),
    },
  }, async ({ id, name }) => {
    if (!id && !name) return toolError('Provide either id or name to identify the pantry recipe.');
    const recipeId = await findPantryRecipeId(id, name || '');
    if (!recipeId) {
      return toolJson({ deleted: false, reason: 'not_found', message: `Couldn't find a pantry recipe matching "${name}".` });
    }
    const { rowCount } = await pool.query('DELETE FROM pantry_recipes WHERE id = $1', [recipeId]);
    return toolJson({ deleted: rowCount > 0 });
  });

  // ── Special events (Events tab) ──────────────────────────────────────────────
  const eventRefSchema = {
    eventId: z.number().optional().describe('Event id, if known'),
    eventName: z.string().min(1).optional().describe('Event name to match, if id is not known (case-insensitive; a unique partial match also works)'),
  };
  const eventFieldsSchema = {
    name: z.string().optional(),
    date: z.string().optional().describe('Event date, YYYY-MM-DD'),
    week: z.string().optional().describe('Monday of the week the event\'s shopping falls in, YYYY-MM-DD — merges its spend into that week in the Audit tab'),
    budget: z.number().nonnegative().optional().describe('Budget in dollars'),
    shoppingListMd: z.string().optional().describe('Full shopping-list markdown (powers the event\'s Live Checklist)'),
    recipesMd: z.string().optional().describe('Recipes markdown (also drives the Menu subtab)'),
    prepMd: z.string().optional().describe('Prep timeline markdown, with "- [ ]" checklist lines'),
    packingListMd: z.string().optional().describe('Packing list markdown, with "- [ ]" checklist lines'),
    notes: z.string().optional(),
    xray: z.object({
      meals: z.array(z.object({
        name: z.string().min(1).describe('Dish name, e.g. "Chicken Inasal"'),
        day: z.string().optional().describe('When it\'s served, e.g. "Saturday dinner" or "Day 2" — optional for single-day events'),
        emoji: z.string().optional(),
        buy_these: z.array(z.string()).describe('Ingredients that must be on the event shopping list'),
        pantry: z.array(z.string()).optional().describe('Ingredients assumed on hand — not checked against the list'),
      })),
    }).nullable().optional().describe('The event\'s Ingredient X-Ray: per-dish ingredients, checked against its shopping list. Full replacement; null clears it.'),
  };
  const eventFieldMap = {
    name: 'name', date: 'date', week: 'week', budget: 'budget', shoppingListMd: 'shopping_list_md',
    recipesMd: 'recipes_md', prepMd: 'prep_md', packingListMd: 'packing_list_md', notes: 'notes', xray: 'xray',
  };
  const toEventColumns = obj => Object.fromEntries(
    Object.entries(obj || {}).filter(([k, v]) => eventFieldMap[k] && v !== undefined).map(([k, v]) => [eventFieldMap[k], v]),
  );

  // Resolves { eventId | eventName } to a full row, or { error } describing why not.
  async function findSpecialEvent({ eventId, eventName }) {
    if (eventId) {
      const { rows } = await pool.query('SELECT * FROM special_events WHERE id = $1', [eventId]);
      return rows[0] ? { event: rows[0] } : { error: `No event with id ${eventId}. Call list_events to see ids.` };
    }
    if (!eventName?.trim()) return { error: 'Provide either eventId or eventName.' };
    const { rows } = await pool.query('SELECT * FROM special_events ORDER BY date DESC');
    const target = eventName.trim().toLowerCase();
    const exact = rows.filter(r => r.name.toLowerCase() === target);
    const matches = exact.length ? exact : rows.filter(r => r.name.toLowerCase().includes(target));
    if (matches.length === 1) return { event: matches[0] };
    if (!matches.length) return { error: `No event matching "${eventName}". Call list_events to see names.` };
    return { error: `"${eventName}" matches ${matches.length} events (${matches.map(m => `#${m.id} ${m.name} ${m.date}`).join(', ')}). Pass eventId instead.` };
  }

  server.registerTool('list_events', {
    description: 'Read-only. Lists all special events from the Events tab (parties, camping trips, feasts) — id, name, date, budget, spend so far, and which sections (shopping list, recipes, prep, packing, notes) are filled in. Call get_event for the full content of one.',
    inputSchema: {},
  }, async () => {
    const { rows } = await pool.query('SELECT * FROM special_events ORDER BY date DESC');
    return toolJson({
      events: rows.map(r => ({
        id: r.id, name: r.name, date: r.date, week: r.week,
        budget: Number(r.budget), totalSpent: Number(r.total_spent), byStore: r.by_store || {},
        has: {
          shoppingList: !!r.shopping_list_md, recipes: !!r.recipes_md, prep: !!r.prep_md,
          packingList: !!r.packing_list_md, notes: !!r.notes, xray: !!r.xray?.meals?.length,
        },
      })),
    });
  });

  server.registerTool('get_event', {
    description: 'Read-only. Returns one special event in full: shopping list, recipes, prep and packing markdown, notes, budget, and receipts by store.',
    inputSchema: eventRefSchema,
  }, async (ref) => {
    const { event, error } = await findSpecialEvent(ref);
    if (error) return toolError(error);
    return toolJson({ event });
  });

  server.registerTool('create_event', {
    description: 'Create a new special event in the Events tab (e.g. "plan a birthday BBQ for Oct 12"). Call list_events first to avoid duplicates. Name + date must be unique.',
    inputSchema: { ...eventFieldsSchema, name: z.string().min(1), date: z.string().min(1).describe('Event date, YYYY-MM-DD') },
  }, async (fields) => {
    try {
      return toolJson({ created: true, event: await createSpecialEvent(toEventColumns(fields)) });
    } catch (err) {
      if (err?.status) return toolError(`${err.error}${err.detail ? ': ' + err.detail : ''}`);
      return toolError(err.message || 'create failed');
    }
  });

  server.registerTool('update_event', {
    description: 'Update a special event\'s fields (name, date, budget, shopping list / recipes / prep / packing markdown, notes, Ingredient X-Ray) and/or log a store receipt toward its spend. Text fields are full replacements — call get_event first and edit from the current text. Note: rewriting shoppingListMd can shift which items are checked off in its Live Checklist; for checking off, adding, or pricing individual items use the event checklist tools instead.',
    inputSchema: {
      ...eventRefSchema,
      updates: z.object(eventFieldsSchema).optional().describe('Fields to change'),
      receipt: z.object({
        store: z.string().min(1),
        amount: z.number().nonnegative().describe('Receipt total in dollars — replaces any earlier amount logged for this store'),
      }).optional().describe('Log what was spent at one store'),
    },
  }, async ({ updates, receipt, ...ref }) => {
    const { event, error } = await findSpecialEvent(ref);
    if (error) return toolError(error);
    const cols = toEventColumns(updates);
    if (!Object.keys(cols).length && !receipt) return toolError('Nothing to update. Provide "updates" and/or "receipt".');
    try {
      let updated = event;
      if (Object.keys(cols).length) updated = await updateSpecialEventFields(event.id, cols);
      if (receipt) updated = await logSpecialEventReceipt(updated, receipt.store, receipt.amount);
      return toolJson({ updated: true, event: updated });
    } catch (err) {
      if (err?.status) return toolError(err.error);
      return toolError(err.message || 'update failed');
    }
  });

  server.registerTool('delete_event', {
    description: 'Permanently delete a special event and its checklist state. Identify it by id or name — call list_events first and confirm with the user.',
    inputSchema: eventRefSchema,
  }, async (ref) => {
    const { event, error } = await findSpecialEvent(ref);
    if (error) return toolError(error);
    const { rowCount } = await pool.query('DELETE FROM special_events WHERE id = $1', [event.id]);
    await pool.query('DELETE FROM cart_state WHERE week_key = $1 OR week_key LIKE $2', [`event:${event.id}`, `event:${event.id}:%`]);
    return toolJson({ deleted: rowCount > 0, id: event.id, name: event.name });
  });

  // ── Event Ingredient X-Ray ───────────────────────────────────────────────────
  server.registerTool('get_event_xray', {
    description: 'Read-only. Checks a special event\'s Ingredient X-Ray against its shopping list: for each dish, which ingredients are on the list, which are missing (need verifying or adding), and which are assumed pantry items. Set or replace the X-Ray itself with update_event (updates.xray).',
    inputSchema: eventRefSchema,
  }, async (ref) => {
    const { event, error } = await findSpecialEvent(ref);
    if (error) return toolError(error);
    if (!event.xray?.meals?.length) {
      return toolJson({ eventId: event.id, eventName: event.name, hasXray: false, message: `${event.name} has no Ingredient X-Ray yet. Create one with update_event (updates.xray).` });
    }
    const state = await readCartState(`event:${event.id}`);
    return toolJson({ eventId: event.id, eventName: event.name, hasXray: true, ...describeEventXray(event, state) });
  });

  server.registerTool('move_event_xray_item', {
    description: 'Move an ingredient in a special event\'s Ingredient X-Ray between a dish\'s buy list and its pantry list — same as the app\'s "↓ pantry" / "↑ to list" buttons. Moving to pantry also checks the item off the event checklist; moving back to the list unchecks it (adding it as an ad-hoc item if it isn\'t on the list). Call get_event_xray first for exact dish and ingredient names.',
    inputSchema: {
      ...eventRefSchema,
      meal: z.string().min(1).describe('Dish name as shown by get_event_xray (a unique partial match works)'),
      item: z.string().min(1).describe('Ingredient text exactly as shown by get_event_xray'),
      direction: z.enum(['toPantry', 'toList']),
    },
  }, async ({ meal, item, direction, ...ref }) => {
    const { event, error } = await findSpecialEvent(ref);
    if (error) return toolError(error);
    const mealIdx = findXrayMealIndex(event, { mealName: meal });
    if (mealIdx === -1) return toolError(`No dish matching "${meal}" in ${event.name}'s X-Ray. Call get_event_xray for names.`);
    const m = event.xray.meals[mealIdx];
    const from = direction === 'toPantry' ? (m.buy_these || []) : (m.pantry || []);
    if (!from.includes(item)) {
      return toolJson({
        moved: false, reason: 'not_found',
        message: `"${item}" isn't on ${m.name}'s ${direction === 'toPantry' ? 'buy' : 'pantry'} list. Call get_event_xray for exact ingredient text.`,
      });
    }
    const { event: updated } = await moveEventXrayItem(event, mealIdx, item, direction);
    return toolJson({ moved: true, meal: m.name, item, direction, meals: updated.xray.meals[mealIdx] });
  });

  // ── Event shopping checklist (the event's Live Checklist) ────────────────────
  // State lives in cart_state under `event:<id>` in the same shape as the weekly
  // checklist: c/s = checked/skipped planned-item indices, qtys/prices/notes keyed
  // by index, x = ad-hoc items the user added on top of the planned list.
  const eventCartKey = ev => `event:${ev.id}`;
  const statusOf = (state, i) => state.c?.includes(i) ? 'checked' : state.s?.includes(i) ? 'skipped' : 'unmarked';
  const extraStatus = st => st === 'c' ? 'checked' : st === 's' ? 'skipped' : 'unmarked';


  // Loads event + parsed planned items + checklist state, or { error }.
  async function loadEventChecklist(ref) {
    const { event, error } = await findSpecialEvent(ref);
    if (error) return { error };
    const items = event.shopping_list_md ? parseShoppingList(event.shopping_list_md).items : [];
    const state = (await readCartState(eventCartKey(event))) || emptyChecklist();
    for (const k of ['c', 's', 'x']) state[k] = state[k] || [];
    for (const k of ['qtys', 'prices', 'notes']) state[k] = state[k] || {};
    return { event, items, state, base: structuredClone(state) };
  }

  // Ad-hoc items match by exact name first (they're what the user typed), then
  // planned items by the same fuzzy match the weekly tools use.
  function locateChecklistItem(items, state, name) {
    const x = findExtraIndex(state, name);
    if (x !== -1) return { kind: 'adhoc', index: x };
    const p = findItemIndex(items, name);
    if (p !== -1) return { kind: 'planned', index: p };
    return null;
  }

  function describeChecklist(event, items, state) {
    const planned = items.map((it, i) => ({
      index: i, name: it.displayName, store: it.store, subgroup: it.subgroup || undefined,
      qty: state.qtys[String(i)] ?? (it.qtyStr || undefined),
      price: state.prices[String(i)] ?? it.price ?? undefined,
      note: state.notes[String(i)] || undefined,
      status: statusOf(state, i),
    }));
    const adHoc = state.x.map(it => ({
      name: it.n, qty: it.qty ?? 1, price: it.p ?? null, note: it.note || undefined, status: extraStatus(it.st),
    }));
    const all = [...planned.map(p => p.status), ...adHoc.map(a => a.status)];
    return {
      eventId: event.id, eventName: event.name,
      summary: {
        total: all.length,
        checked: all.filter(s => s === 'checked').length,
        skipped: all.filter(s => s === 'skipped').length,
        remaining: all.filter(s => s === 'unmarked').length,
      },
      plannedItems: planned,
      adHocItems: adHoc,
    };
  }

  server.registerTool('get_event_checklist', {
    description: 'Read-only. Returns a special event\'s shopping checklist: every planned item from its shopping list (with store, qty, price, note, and checked/skipped status) plus any ad-hoc items added on top. Call this before editing items so you have exact names.',
    inputSchema: eventRefSchema,
  }, async (ref) => {
    const { event, items, state, error } = await loadEventChecklist(ref);
    if (error) return toolError(error);
    return toolJson(describeChecklist(event, items, state));
  });

  server.registerTool('add_event_checklist_item', {
    description: 'Add an ad-hoc item to a special event\'s shopping checklist (e.g. "add ice and paper plates to the BBQ list"). Reports a likely duplicate instead of adding one if the item is already planned or added; pass force:true only if the user confirms.',
    inputSchema: {
      ...eventRefSchema,
      name: z.string().min(1).describe('Item name, e.g. "Bag of ice"'),
      qty: z.number().positive().optional().describe('Quantity, defaults to 1'),
      price: z.number().nonnegative().optional().describe('Estimated total price in dollars, if known'),
      note: z.string().optional(),
      force: z.boolean().optional().describe('Add even if it looks like a duplicate'),
    },
  }, async ({ name, qty, price, note, force, ...ref }) => {
    const { event, items, state, base, error } = await loadEventChecklist(ref);
    if (error) return toolError(error);
    if (!force) {
      if (findExtraIndex(state, name) !== -1) {
        return toolJson({ added: false, duplicate: true, where: 'adhoc', message: `"${name}" was already added to this event's checklist.` });
      }
      const target = clNorm(name);
      const planned = items.find(it => clNorm(it.displayName) === target);
      if (planned) {
        return toolJson({ added: false, duplicate: true, where: 'planned', message: `"${planned.displayName}" is already on this event's planned shopping list.` });
      }
    }
    const item = { n: name.trim(), p: price ?? null, st: '' };
    const q = qty || 1;
    if (q !== 1) {
      item.qty = q;
      if (item.p != null) item.unitP = parseFloat((item.p / q).toFixed(4));
    }
    if (note?.trim()) item.note = note.trim();
    state.x.push(item);
    await mergeCart(eventCartKey(event), base, state);
    return toolJson({ added: true, eventName: event.name, name: item.n, qty: q, price: item.p });
  });

  server.registerTool('update_event_checklist_item', {
    description: 'Check off, skip, or unmark an item on a special event\'s shopping checklist, or change its qty, price, or note. Works for both planned items and ad-hoc ones (matched by name — call get_event_checklist first for exact names).',
    inputSchema: {
      ...eventRefSchema,
      name: z.string().min(1).describe('Item name (or close match) as shown by get_event_checklist'),
      action: z.enum(['check', 'skip', 'unmark']).optional().describe('Mark the item checked, skipped, or clear its status'),
      qty: z.number().positive().optional(),
      price: z.number().nonnegative().optional().describe('Line total in dollars (not per-unit)'),
      note: z.string().optional().describe('Note shown on the item; pass an empty string to clear it'),
    },
  }, async ({ name, action, qty, price, note, ...ref }) => {
    const { event, items, state, base, error } = await loadEventChecklist(ref);
    if (error) return toolError(error);
    const loc = locateChecklistItem(items, state, name);
    if (!loc) {
      return toolJson({
        updated: false, reason: 'not_found',
        message: `Couldn't find "${name}" on ${event.name}'s checklist. Call get_event_checklist for exact names, or add_event_checklist_item to add it.`,
      });
    }
    if (action == null && qty == null && price == null && note == null) {
      return toolError('Nothing to update. Provide action, qty, price, and/or note.');
    }

    if (loc.kind === 'adhoc') {
      const it = state.x[loc.index];
      if (action) it.st = action === 'check' ? 'c' : action === 'skip' ? 's' : '';
      if (qty != null) {
        // Mirrors clUpdateCustomQty(): keep the unit price and scale the total.
        const oldQty = it.qty || 1;
        if (it.unitP == null && it.p != null && oldQty > 0) it.unitP = parseFloat((it.p / oldQty).toFixed(4));
        it.qty = qty;
        if (it.unitP != null && price == null) it.p = parseFloat((it.unitP * qty).toFixed(2));
      }
      if (price != null) {
        it.p = price;
        it.unitP = parseFloat((price / (it.qty || 1)).toFixed(4));
      }
      if (note != null) { if (note.trim()) it.note = note.trim(); else delete it.note; }
      await mergeCart(eventCartKey(event), base, state);
      return toolJson({ updated: true, kind: 'adhoc', name: it.n, qty: it.qty ?? 1, price: it.p, note: it.note, status: extraStatus(it.st) });
    }

    const i = loc.index;
    const key = String(i);
    if (action) {
      state.c = state.c.filter(n => n !== i);
      state.s = state.s.filter(n => n !== i);
      if (action === 'check') state.c.push(i);
      else if (action === 'skip') state.s.push(i);
    }
    if (qty != null) state.qtys[key] = qty;
    if (price != null) state.prices[key] = price;
    if (note != null) { if (note.trim()) state.notes[key] = note.trim(); else delete state.notes[key]; }
    await mergeCart(eventCartKey(event), base, state);
    return toolJson({
      updated: true, kind: 'planned', name: items[i].displayName, store: items[i].store,
      qty: state.qtys[key], price: state.prices[key], note: state.notes[key], status: statusOf(state, i),
    });
  });

  server.registerTool('remove_event_checklist_item', {
    description: 'Remove an ad-hoc item from a special event\'s shopping checklist. Planned items (from the event\'s shopping list) can\'t be removed this way — skip them with update_event_checklist_item, or edit the list itself with update_event.',
    inputSchema: {
      ...eventRefSchema,
      name: z.string().min(1).describe('Exact name of the ad-hoc item'),
    },
  }, async ({ name, ...ref }) => {
    const { event, items, state, base, error } = await loadEventChecklist(ref);
    if (error) return toolError(error);
    const idx = findExtraIndex(state, name);
    if (idx === -1) {
      const planned = findItemIndex(items, name) !== -1;
      return toolJson({
        removed: false,
        reason: planned ? 'planned_item' : 'not_found',
        message: planned
          ? `"${name}" is a planned item on ${event.name}'s shopping list. Skip it with update_event_checklist_item, or edit shoppingListMd with update_event.`
          : `Couldn't find an ad-hoc item named "${name}" on ${event.name}'s checklist.`,
      });
    }
    const [removed] = state.x.splice(idx, 1);
    await mergeCart(eventCartKey(event), base, state);
    return toolJson({ removed: true, eventName: event.name, name: removed.n });
  });

  return server;
}

// Stateful sessions: sessionId -> { transport, server }. In-memory, per
// process — fine for a two-person household app; a redeploy just means
// existing chats reconnect (a new initialize request) next time they call a tool.
const mcpSessions = new Map();

app.post('/mcp', requireMcpToken, async (req, res) => {
  // Log failures only, and without the request body — bodies carry tool
  // arguments, and the shape of a request was never the problem here.
  res.on('finish', () => {
    if (res.statusCode >= 400) {
      console.error(`POST /mcp ${res.statusCode} method=${req.body?.method || '(unknown)'} session=${req.headers['mcp-session-id'] || '(none)'}`);
    }
  });
  try {
    const sessionId = req.headers['mcp-session-id'];
    let transport;
    // Check for initialize FIRST, regardless of whether a session-id header
    // is attached — some clients send one proactively even on the very first
    // call. The server always assigns its own session ID either way.
    if (isInitializeRequest(req.body)) {
      const mcpServer = buildMcpServer();
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => mcpSessions.set(sid, { transport, server: mcpServer }),
        onsessionclosed: (sid) => mcpSessions.delete(sid),
      });
      transport.onclose = () => { if (transport.sessionId) mcpSessions.delete(transport.sessionId); };
      await mcpServer.connect(transport);
    } else if (sessionId && mcpSessions.has(sessionId)) {
      transport = mcpSessions.get(sessionId).transport;
    } else {
      return res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: No valid session ID provided' }, id: null });
    }
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('POST /mcp:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
});

async function handleMcpSessionRequest(req, res) {
  const sessionId = req.headers['mcp-session-id'];
  if (!sessionId || !mcpSessions.has(sessionId)) {
    return res.status(400).send('Invalid or missing session ID');
  }
  const { transport } = mcpSessions.get(sessionId);
  await transport.handleRequest(req, res);
}
app.get('/mcp', requireMcpToken, handleMcpSessionRequest);
app.delete('/mcp', requireMcpToken, handleMcpSessionRequest);

app.listen(PORT, () =>
  console.log(`🥬 Brooklyn Kitchen running on http://localhost:${PORT}`),
);
