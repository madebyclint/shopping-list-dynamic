// A backup has to restore into an empty database with nothing lost or changed.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { dumpSql, oldDailies } from '../scripts/backup.mjs';
import { seedWeek, skipReason, startApp } from '../test-helpers/app.mjs';

describe('backup', { skip: skipReason }, () => {
  let app, restored;
  const dump = async pool => { const c = await pool.connect(); try { return await dumpSql(c); } finally { c.release(); } };

  before(async () => {
    app = await startApp();
    await seedWeek(app.pool, '2027-01-04', "## Tricky\n- Jalapeño 🌶️ — it's \\n 100% \"fresh\" $1 \\ — $2.50\n");
    await app.pool.query("INSERT INTO planning_notes (content) VALUES ('first'), ('second')");
    await app.pool.query('DELETE FROM planning_notes WHERE content = $1', ['second']);
  });
  after(async () => { await restored?.end(); await app?.stop(); });

  test('restores every table, key and row exactly', async () => {
    const { sql, counts } = await dump(app.pool);
    await app.pool.query('CREATE DATABASE restored');
    const url = new URL(app.pool.options.connectionString);
    url.pathname = '/restored';
    restored = new pg.Pool({ connectionString: url.href });
    await restored.query(sql);
    assert.equal(counts.weekly_menus, 1);
    assert.deepEqual(await dump(restored), { sql, counts });
    const list = p => p.query('SELECT content_md FROM shopping_lists').then(r => r.rows);
    assert.deepEqual(await list(restored), await list(app.pool));
    // New rows carry on from the old numbering instead of colliding.
    const { rows } = await restored.query("INSERT INTO planning_notes (content) VALUES ('third') RETURNING id");
    assert.equal(rows[0].id, 3);
  });

  test('refuses to make a backup that would leave something out', async () => {
    await app.pool.query('CREATE VIEW menu_dates AS SELECT week_date FROM weekly_menus');
    await assert.rejects(dump(app.pool), /can't save: relation menu_dates/);
    await app.pool.query('DROP VIEW menu_dates');
  });

  test('the daily run saves once a day, cleans up, and fails loudly', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bk-backup-'));
    const run = url => new Promise(resolve => execFile(process.execPath, ['scripts/backup.mjs', '--daily'],
      { env: { ...process.env, DATABASE_URL: url, BACKUP_DIR: dir, BACKUP_RETRY_MS: '10' } },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, out: stdout + stderr })));
    try {
      const good = app.pool.options.connectionString;
      const bad = await run('postgres://test@127.0.0.1:1/none');
      assert.equal(bad.code, 1);
      assert.match(bad.out, /No backup made/);
      assert.deepEqual(readdirSync(dir), []);

      for (let d = 10; d < 30; d++) writeFileSync(path.join(dir, `kitchen-daily-2020-01-${d}.sql`), '');
      writeFileSync(path.join(dir, 'kitchen-2020-01-01T000000Z.sql'), 'made by hand');
      assert.equal((await run(good)).code, 0);
      const files = readdirSync(dir);
      const today = files.find(f => !f.includes('2020'));
      assert.equal(statSync(path.join(dir, today)).mode & 0o777, 0o600);
      assert.ok(files.includes('kitchen-2020-01-01T000000Z.sql'));
      assert.equal(files.length, 15);
      assert.match((await run(good)).out, /Already backed up today/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('keeps 14 daily copies and one a month for a year', () => {
    const files = [];
    for (let t = Date.UTC(2026, 0, 1); t <= Date.UTC(2027, 5, 20); t += 86400000) files.push(`kitchen-daily-${new Date(t).toISOString().slice(0, 10)}.sql`);
    const gone = new Set(oldDailies([...files, 'kitchen-2026-01-01T000000Z.sql', 'notes.txt']));
    const kept = files.filter(f => !gone.has(f));
    assert.equal(kept.length, 25);
    assert.deepEqual(kept.slice(-14), files.slice(-14));
    assert.equal(kept[0], 'kitchen-daily-2026-07-31.sql');
    assert.ok([...gone].every(f => files.includes(f)));
  });
});
