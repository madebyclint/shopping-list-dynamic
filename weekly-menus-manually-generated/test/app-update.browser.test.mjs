// Browser tests (Playwright) for the Settings tab and for updating the
// installed app, run against real builds from scripts/build.mjs.
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { describeBuild } from '../lib/app-version.mjs';
import { CHANGELOG } from '../lib/changelog.mjs';
import { startApp, seedWeek, skipReason, stubCdn } from '../test-helpers/app.mjs';

const noBrowser = existsSync(chromium.executablePath()) || process.env.CI
  ? false : 'Chromium is not installed (npx playwright install chromium)';

describe('Settings and app updates', { skip: skipReason || noBrowser }, () => {
  let app, browser, context, page, dist, errors;

  // Building into the folder the server is serving is what a deploy amounts to.
  const deploy = () => {
    execFileSync(process.execPath, ['scripts/build.mjs', dist], { stdio: 'ignore' });
    return JSON.parse(readFileSync(path.join(dist, 'version.json'), 'utf8'));
  };
  const open = async (options = {}) => {
    context = await browser.newContext(options);
    await stubCdn(context);
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on('pageerror', e => errors.push(e.message));
  };
  const openSettings = async () => {
    await page.goto(`${app.base}/#settings`);
    await page.locator('#version-text').waitFor();
  };
  const updateButton = () => page.getByRole('button', { name: /Update now/ });

  before(async () => {
    dist = mkdtempSync(path.join(os.tmpdir(), 'bk-dist-'));
    deploy();
    app = await startApp({ env: { APP_DIST_DIR: dist } });
    await seedWeek(app.pool, '2026-12-28', '## List\n\n🥬 PRODUCE\n- Grapes — Ragu — 2 lb — $3.50/lb — $7.00');
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    await app?.stop();
    rmSync(dist, { recursive: true, force: true });
  });
  beforeEach(() => { errors = []; });
  afterEach(async () => {
    await context?.close();
    assert.deepEqual(errors, [], 'page threw errors');
  });

  test('update-critical files are always revalidated', async () => {
    for (const url of ['/', '/service-worker.js', '/version.json', '/api/version']) {
      const r = await fetch(app.base + url);
      assert.equal(r.status, 200, url);
      assert.equal(r.headers.get('cache-control'), 'no-cache', url);
    }
    const sw = await (await fetch(`${app.base}/service-worker.js`)).text();
    const files = JSON.parse(sw.match(/const SHELL_FILES = (.*);/)[1]);
    assert.ok(files.includes('/') && files.includes('/lib/settings.mjs'));
    assert.ok(!files.some(f => /version\.json|service-worker/.test(f)));
  });

  test('shows the running version and no button when current', async () => {
    await open({ serviceWorkers: 'block' });
    const checked = page.waitForResponse('**/api/version');
    await openSettings();
    await checked;
    const live = await (await fetch(`${app.base}/api/version`)).json();
    // describeBuild runs in this process and in the page; both use local time.
    assert.equal(await page.locator('#version-text').textContent(), describeBuild(live));
    assert.equal(await updateButton().count(), 0);
  });

  test('a newer live build shows the button, also when returning to the app', async () => {
    await open({ serviceWorkers: 'block' });
    let builtAt = '2020-01-01T00:00:00Z';
    await page.route('**/api/version', r => r.fulfill({ json: { version: '1.0.0', commit: '', builtAt } }));
    const checked = page.waitForResponse('**/api/version');
    await openSettings();
    await checked;
    assert.equal(await updateButton().count(), 0);
    builtAt = '2099-01-01T00:00:00Z';
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await updateButton().waitFor();
  });

  test('Settings still works when the version check fails', async () => {
    await open({ serviceWorkers: 'block' });
    await page.route('**/api/version', r => r.abort());
    const failed = page.waitForEvent('requestfailed', r => r.url().endsWith('/api/version'));
    await openSettings();
    await failed;
    assert.match(await page.locator('#version-text').textContent(), /^Version /);
    assert.equal(await updateButton().count(), 0);
  });

  describe('a required update', () => {
    const popup = () => page.getByRole('dialog', { name: 'Time to update' });
    const update = () => popup().getByRole('button', { name: 'Update now' });
    const carryOn = () => popup().getByRole('button', { name: 'Carry on for now' });
    const requireVersion = v => page.route('**/api/version', r => r.fulfill({ json: { version: v, requiredVersion: v, commit: '', builtAt: '2099-01-01T00:00:00Z' } }));
    const comeBack = async () => {
      const checked = page.waitForResponse('**/api/version');
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await checked;
    };

    test('blocks the app, and Escape does not close it', async () => {
      await open({ serviceWorkers: 'block' });
      await requireVersion('99.0.0');
      await page.goto(app.base);
      await popup().waitFor();
      for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
      await page.waitForTimeout(100);
      assert.equal(await popup().isVisible(), true);
      assert.equal(await carryOn().count(), 0);
      const box = await popup().boundingBox(), { width, height } = page.viewportSize();
      assert.ok(Math.abs(box.x * 2 + box.width - width) < 2 && Math.abs(box.y * 2 + box.height - height) < 2, 'centred');
      await assert.rejects(page.locator('#tabNav [data-tab="list"]').click({ timeout: 500 }));
    });

    test('appears on returning to an app left open, over the checklist', async () => {
      await open({ serviceWorkers: 'block' });
      await page.goto(`${app.base}/#checklist`);
      await page.locator('#cl-body .cl-item').first().waitFor();
      assert.equal(await popup().count(), 0);
      await requireVersion('99.0.0');
      await comeBack();
      await popup().waitFor();
      await update().click({ trial: true });
    });

    test('an ordinary update, or being offline, never shows it', async () => {
      await open({ serviceWorkers: 'block' });
      await page.route('**/api/version', r => r.fulfill({ json: { version: '99.0.0', requiredVersion: '1.0.0', commit: '', builtAt: '2099-01-01T00:00:00Z' } }));
      await page.goto(app.base, { waitUntil: 'networkidle' });
      assert.equal(await popup().count(), 0);
      await page.unroute('**/api/version');
      await page.route('**/api/version', r => r.abort());
      await page.reload({ waitUntil: 'networkidle' });
      assert.equal(await popup().count(), 0);
    });

    test('waits for half-typed text', async () => {
      await open({ serviceWorkers: 'block' });
      await page.goto(`${app.base}/#planning`, { waitUntil: 'networkidle' });
      await page.fill('#plan-note-content', 'Try the new noodle place');
      await requireVersion('99.0.0');
      await comeBack();
      await page.waitForTimeout(1300);
      assert.equal(await popup().count(), 0);
      await page.locator('#plan-note-submit').click(); // saving clears the box
      await popup().waitFor();
    });

    test('if updating fails, it says so and lets people carry on', async () => {
      await open({ serviceWorkers: 'block' });
      await requireVersion('99.0.0'); // the reload still gets this build
      await page.goto(app.base);
      const reloaded = page.waitForEvent('load');
      await update().click();
      await reloaded;
      await popup().getByText('The last try didn’t work').waitFor();
      await carryOn().click();
      assert.equal(await popup().count(), 0);
      await comeBack();
      await page.waitForTimeout(100);
      assert.equal(await popup().count(), 0, 'does not nag again until the app is reopened');
      await page.locator('#tabNav [data-tab="list"]').click();
    });

    test('updating from an old build runs the new one and the popup is gone', async () => {
      // A page from before requiredVersion, as a phone would have it cached.
      deploy();
      const file = path.join(dist, 'index.html');
      const html = readFileSync(file, 'utf8');
      const old = html.replace(/(window\.APP_BUILD = \{"version":")[^"]+/, '$10.9.0');
      assert.notEqual(old, html);
      writeFileSync(file, old);
      await open();
      await page.goto(app.base);
      await popup().waitFor();
      await page.evaluate(async () => {
        localStorage.setItem('bk-cart-2026-12-28', '{"v":1,"c":[0],"s":[],"x":[]}');
        await navigator.serviceWorker.ready;
      });
      const b = deploy();
      await update().click();
      await page.waitForFunction(want => window.APP_BUILD?.builtAt === want, b.builtAt);
      await page.waitForLoadState('networkidle');
      assert.equal(await popup().count(), 0);
      assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('bk-cart-2026-12-28')).c), [0]);
    });
  });

  test("What's new opens, lists every entry newest first, and closes", async () => {
    await open({ serviceWorkers: 'block' });
    await openSettings();
    assert.equal(await page.locator('#whats-new-title').textContent(), CHANGELOG[0].title);
    await page.getByRole('button', { name: 'See all changes' }).click();
    const dialog = page.getByRole('dialog', { name: 'What’s new' });
    await dialog.waitFor();
    assert.deepEqual(await dialog.locator('h3').allTextContents(), CHANGELOG.map(e => e.title));
    await dialog.getByRole('button', { name: 'Close' }).click();
    assert.equal(await dialog.count(), 0);
    await page.getByRole('button', { name: 'See all changes' }).click();
    await page.keyboard.press('Escape');
    assert.equal(await dialog.count(), 0);
  });

  test('build A → deploy B → Update now runs B with saved data intact, and works offline', async () => {
    const a = deploy();
    await open();
    const running = () => page.evaluate(() => window.APP_BUILD.builtAt);

    await page.goto(app.base);
    // What a phone with the previous app has: its old cache, another app's, and saved data.
    await page.evaluate(async () => {
      await caches.open('brooklyn-kitchen-v1');
      await caches.open('someone-elses-cache');
      localStorage.setItem('bk-cart-2026-12-28', '{"v":1,"c":[0],"s":[],"x":[]}');
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise(r => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
      }
    });
    await page.reload(); // now served by A's service worker
    assert.equal(await running(), a.builtAt);
    await page.evaluate(() => { window.notReloaded = true; });

    const b = deploy();
    assert.notEqual(b.builtAt, a.builtAt);
    await page.locator('#tabNav [data-tab="settings"]').click();
    await updateButton().waitFor();
    assert.equal(await running(), a.builtAt);
    assert.equal(await page.evaluate(() => window.notReloaded), true, 'must not reload without a tap');

    await updateButton().click();
    await page.waitForFunction(want => window.APP_BUILD?.builtAt === want, b.builtAt);
    await page.locator('#version-text').waitFor();
    assert.equal(await updateButton().count(), 0);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('bk-cart-2026-12-28')).c[0]), 0);
    const names = await page.evaluate(() => caches.keys());
    assert.equal(names.filter(n => /^brooklyn-kitchen-[0-9a-f]{12}$/.test(n)).length, 1, names.join());
    assert.ok(!names.includes('brooklyn-kitchen-v1'));
    assert.ok(names.includes('someone-elses-cache'));

    // Server-owned pages (the connector's sign-in) must never get the app shell.
    const auth = await page.evaluate(() => fetch('/authorize').then(r => r.text()));
    assert.doesNotMatch(auth, /APP_BUILD/);

    await context.setOffline(true);
    await page.reload();
    assert.equal(await running(), b.builtAt);
    await page.waitForFunction(() => document.getElementById('list-md-content').textContent.includes('Grapes'));
  });
});
