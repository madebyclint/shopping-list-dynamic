// What the production server gives out: every file the app needs, and nothing
// else. Served from a real build, as on Railway.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startApp, seedWeek, skipReason } from '../test-helpers/app.mjs';

describe('public files', { skip: skipReason }, () => {
  let app, dist;
  before(async () => {
    dist = mkdtempSync(path.join(os.tmpdir(), 'bk-dist-'));
    execFileSync(process.execPath, ['scripts/build.mjs', dist], { stdio: 'ignore' });
    app = await startApp({ env: { APP_DIST_DIR: dist } });
    await seedWeek(app.pool, '2027-01-25', 'PRODUCE\n- Grapes — $1.00');
  });
  after(async () => { await app?.stop(); if (dist) rmSync(dist, { recursive: true, force: true }); });
  const status = async url => (await fetch(app.base + url)).status;

  test('everything the app needs is served', async () => {
    const sw = await (await fetch(`${app.base}/service-worker.js`)).text();
    const files = JSON.parse(sw.match(/const SHELL_FILES = (.*);/)[1]);
    for (const url of [...files, '/version.json', '/data.json', '/menus/index.json', '/menus/2027-01-25-menu.md', '/shopping-lists/2027-01-25-shopping-list.md']) {
      assert.equal(await status(url), 200, url);
    }
  });

  test('source code and private notes are not', { todo: 'the whole folder is still served' }, async () => {
    const open = [];
    for (const url of ['/server.mjs', '/package.json', '/INSTRUCTIONS.md', '/README.md', '/scripts/deploy.mjs', '/test/server.test.mjs', '/node_modules/pg/package.json']) {
      if (await status(url) !== 404) open.push(url);
    }
    assert.deepEqual(open, []);
  });
});
