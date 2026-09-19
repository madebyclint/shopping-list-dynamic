// Integration test against the REAL Postgres data, not a fixture. The app
// stores each week's shopping-list markdown in the `shopping_lists` table
// (server.mjs writes it there via import_new_week / finalize_week); the
// files in shopping-lists/*.md are a stale historical archive that stopped
// being written to once the app moved to the DB, so
// shopping-list-data-integrity.test.mjs alone can't catch a format the AI
// generation prompt starts producing for *new* weeks — which is exactly
// what happened in September 2026 (see CHANGELOG.md 1.0.93 / 1.0.94). This
// test re-parses the most recent weeks straight out of the DB so a format
// drift fails CI instead of showing up as "the checklist is blank".
//
// Needs DATABASE_URL / POSTGRES_URL (falls back to ../.env.local for local
// runs, same as server.mjs). Skips itself with a clear reason when neither
// is available, e.g. in a contributor sandbox with no DB credentials.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseShoppingList } from '../lib/shopping-list-parser.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL) {
  const envFile = path.join(__dirname, '..', '..', '.env.local');
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const DB_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;

if (!DB_URL) {
  test('shopping_lists rows parse cleanly (skipped — no DATABASE_URL/POSTGRES_URL)', { skip: true }, () => {});
} else {
  const { Pool } = pg;
  const pool = new Pool({ connectionString: DB_URL, ssl: { rejectUnauthorized: false } });

  test('the N most recent shopping_lists rows each parse to a non-empty checklist', async (t) => {
    let rows;
    try {
      ({ rows } = await pool.query(
        'SELECT week_date, content_md FROM shopping_lists ORDER BY week_date DESC LIMIT 5',
      ));
    } finally {
      await pool.end();
    }

    assert.ok(rows.length > 0, 'shopping_lists table is empty — nothing to check');

    for (const row of rows) {
      await t.test(`week ${row.week_date}`, () => {
        const { items } = parseShoppingList(row.content_md);
        assert.ok(items.length > 0,
          `week ${row.week_date} parsed to 0 items — this is the "blank checklist" bug`);
      });
    }
  });
}
