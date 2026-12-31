// What the server gives out: every file the app needs, and nothing else.
// Checked on a real build, as on Railway, and on the source files used in
// development (or in production if the build is missing).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { startApp, seedWeek, skipReason, stubCdn } from '../test-helpers/app.mjs';
import { APP_FILES } from '../scripts/app-files.mjs';

const noBrowser = existsSync(chromium.executablePath()) || process.env.CI
  ? false : 'Chromium is not installed (npx playwright install chromium)';
const WEEK = '2027-01-25';
const ROOT = path.join(import.meta.dirname, '..');

for (const mode of ['build', 'source']) {
  describe(`public files (${mode})`, { skip: skipReason }, () => {
    let app, dist;
    before(async () => {
      const env = {};
      if (mode === 'build') {
        dist = mkdtempSync(path.join(os.tmpdir(), 'bk-dist-'));
        execFileSync(process.execPath, ['scripts/build.mjs', dist], { cwd: ROOT, stdio: 'ignore' });
        env.APP_DIST_DIR = dist;
      }
      app = await startApp({ env });
      await seedWeek(app.pool, WEEK, 'PRODUCE\n- Grapes — $1.00');
    });
    after(async () => { await app?.stop(); if (dist) rmSync(dist, { recursive: true, force: true }); });
    // Sent as written: fetch() would tidy "/lib/../x" into "/x" first.
    const status = url => new Promise((resolve, reject) => {
      const { hostname, port } = new URL(app.base);
      http.get({ hostname, port, path: url }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });

    test('everything the app needs is served', async () => {
      const urls = ['/', '/index.html', '/styles.css', '/manifest.json', '/icons/favicon.ico',
        ...readdirSync(path.join(ROOT, 'lib')).map(f => `/lib/${f}`),
        '/data.json', '/menus/index.json', `/menus/${WEEK}-menu.md`, `/shopping-lists/${WEEK}-shopping-list.md`];
      if (mode === 'build') {
        const sw = await (await fetch(`${app.base}/service-worker.js`)).text();
        urls.push('/version.json', ...JSON.parse(sw.match(/const SHELL_FILES = (.*);/)[1]));
      }
      for (const url of urls) assert.equal(await status(url), 200, url);
    });

    test('nothing else in the folder is', async () => {
      const build = mode === 'build' ? ['service-worker.js'] : [];
      const data = ['data.json']; // same address, but answered from the database
      const urls = readdirSync(ROOT, { withFileTypes: true })
        .filter(f => ![...APP_FILES, ...build, ...data].includes(f.name))
        .flatMap(f => (f.isDirectory() ? readdirSync(path.join(ROOT, f.name)).slice(0, 5).map(c => `/${f.name}/${c}`) : [`/${f.name}`]));
      assert.ok(urls.includes('/server.mjs') && urls.includes('/INSTRUCTIONS.md'));
      urls.push('/.env.local', '/node_modules/pg/package.json', '/shopping-audits/price-trends.html',
        '/lib/../server.mjs', '/lib/%2e%2e/server.mjs', '/lib/..%2fserver.mjs', '/icons/..%5cserver.mjs', '//server.mjs');
      const open = [];
      for (const url of urls) if (await status(url) === 200) open.push(url);
      assert.deepEqual(open, []);
    });

    test('data that is not in the database is missing, not read from old files', async () => {
      for (const url of ['/meal-history.md', '/price-list.md', '/menus/2026-03-28-menu.md']) assert.equal(await status(url), 404, url);
    });

    test('every screen opens without a missing file', { skip: noBrowser }, async () => {
      await app.pool.query(`INSERT INTO documents (key, content) VALUES ('meal-history', '# History'), ('price-list', '# Prices'), ('meals-ingredients', '{"meals":[]}')`);
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ serviceWorkers: 'block' });
        const problems = [];
        page.on('pageerror', e => problems.push(e.message));
        page.on('response', r => { if (r.url().startsWith(app.base) && r.status() >= 400) problems.push(`${r.status()} ${r.url()}`); });
        await stubCdn(page);
        await page.goto(app.base, { waitUntil: 'networkidle' });
        const tabs = await page.locator('#tabNav .tab-btn:not([hidden])').evaluateAll(bs => bs.map(b => b.dataset.tab));
        assert.ok(tabs.length >= 10, `only found ${tabs}`);
        for (const tab of tabs) {
          await page.locator(`#tabNav .tab-btn[data-tab="${tab}"]`).click();
          await page.waitForTimeout(150); // let it start loading
        }
        assert.deepEqual(problems, []);
      } finally { await browser.close(); }
    });
  });
}

describe('when the database has an error', { skip: skipReason || noBrowser }, () => {
  test('a phone shows its last saved week', async () => {
    const dist = mkdtempSync(path.join(os.tmpdir(), 'bk-dist-'));
    let app, browser;
    try {
      execFileSync(process.execPath, ['scripts/build.mjs', dist], { cwd: ROOT, stdio: 'ignore' });
      app = await startApp({ env: { APP_DIST_DIR: dist } });
      await seedWeek(app.pool, WEEK, 'PRODUCE\n- Grapes — $1.00');
      browser = await chromium.launch();
      const page = await (await browser.newContext()).newPage();
      await stubCdn(page);
      await page.goto(app.base);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.reload({ waitUntil: 'networkidle' }); // now through the service worker, which saves the week
      await app.pool.query('ALTER TABLE manifest RENAME TO manifest_gone');
      assert.equal((await fetch(`${app.base}/data.json`)).status, 503);
      assert.equal(await page.evaluate(async () => (await (await fetch('data.json')).json()).currentWeek), WEEK);
    } finally {
      await browser?.close(); await app?.stop();
      rmSync(dist, { recursive: true, force: true });
    }
  });
});
