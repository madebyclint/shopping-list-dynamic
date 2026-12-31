// Browser regression test (Playwright) for the Prices tab, its effect on the
// Live Checklist, and the old audit UI staying hidden. Runs against a
// throwaway Postgres (see test-helpers/app.mjs).
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { startApp, seedWeek, skipReason } from '../test-helpers/app.mjs';

const noBrowser = existsSync(chromium.executablePath()) || process.env.CI
  ? false : 'Chromium is not installed (npx playwright install chromium)';

const LIST = `## Shopping List — Week of Dec 28, 2026 — $13.00

🥬 PRODUCE
- Grapes — Ragu — 2 lb — $3.50/lb — $7.00
- Eggplant — Satay — 2 — $3.00 — $6.00

## Shopping List by Trip

### Brooklyn market

- Grapes (2 lb) — Ragu
- Eggplant (2) — Satay
`;

describe('Prices tab in the browser', { skip: skipReason || noBrowser }, () => {
  let app, browser, page, errors;

  before(async () => {
    app = await startApp();
    await seedWeek(app.pool, '2026-12-28', LIST);
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    await app?.stop();
  });
  beforeEach(async () => {
    page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(10_000);
    errors = [];
    page.on('pageerror', e => errors.push(e.message));
    // Don't depend on the CDN: these tests need neither markdown nor charts.
    await page.route('https://cdn.jsdelivr.net/**', r => r.fulfill({
      contentType: 'text/javascript', body: r.request().url().includes('marked') ? 'window.marked = { parse: t => t };' : '',
    }));
  });
  afterEach(async () => {
    await page.close();
    assert.deepEqual(errors, [], 'page threw errors');
  });

  const tab = name => page.locator(`#tabNav [data-tab="${name}"]`);
  const row = name => page.locator('.ip-row', { hasText: name });
  const status = text => page.locator('#ip-status', { hasText: text }).waitFor();
  const checklistPrice = async name => {
    await page.goto(`${app.base}/#checklist`);
    await page.reload();
    return page.locator('.cl-item', { hasText: name }).locator('.cl-item-price').textContent();
  };

  test('the old audit UI is hidden and its links open Prices', async () => {
    await page.goto(app.base);
    await tab('item-prices').waitFor();
    assert.equal(await page.locator('[data-legacy-audit]').count(), 4);
    assert.equal(await page.locator('[data-legacy-audit]:visible').count(), 0);
    assert.equal((await page.locator('#home-spend').textContent()).trim(), '');
    for (const old of ['audit', 'prices']) {
      await page.goto(`${app.base}/#${old}`);
      await page.reload();
      await row('ground beef').waitFor();
      assert.equal(await page.locator('#log-trip-card').isVisible(), false);
    }
  });

  test('without a saved price the checklist uses the list estimate', async () => {
    assert.equal(await checklistPrice('Grapes'), '$7.00');
  });

  test('add, edit, and clear a price; the checklist follows', async () => {
    await page.goto(app.base);
    await tab('item-prices').click();
    await page.fill('#ip-add-name', 'Grapes');
    await page.fill('#ip-add-price', '4');
    await page.fill('#ip-add-unit', 'lb');
    await page.click('#ip-add-form button');
    await status('Saved Grapes: $4.00 / lb');
    assert.equal(await checklistPrice('Grapes'), '$8.00');

    await page.goto(`${app.base}/#item-prices`);
    await page.reload();
    await row('Grapes').locator('.ip-price').fill('5');
    await row('Grapes').locator('.ip-price').blur();
    await status('Saved Grapes: $5.00 / lb');
    assert.equal(await checklistPrice('Grapes'), '$10.00');

    await page.goto(`${app.base}/#item-prices`);
    await page.reload();
    page.once('dialog', d => d.accept());
    await row('Grapes').locator('.ip-clear').click();
    await status('Cleared Grapes');
    assert.equal(await checklistPrice('Grapes'), '$7.00');
  });

  test('setting a unit on an older price keeps the price', async () => {
    await page.goto(`${app.base}/#item-prices`);
    await row('ground beef').locator('.ip-unit').fill('lbs');
    await row('ground beef').locator('.ip-unit').blur();
    await status('Saved ground beef: $30.00 / lb');
    assert.equal(await row('ground beef').locator('.ip-unit').inputValue(), 'lb');
  });

  test('a failed save restores the old price and says so', async () => {
    await page.goto(`${app.base}/#item-prices`);
    await row('ground beef').waitFor();
    await page.route('**/api/item-prices', r => r.fulfill({ status: 500, body: '{}' }));
    await row('ground beef').locator('.ip-price').fill('1');
    await row('ground beef').locator('.ip-price').blur();
    await status('Could not save ground beef');
    assert.equal(await row('ground beef').locator('.ip-price').inputValue(), '30.00');
  });

  test('editing a price in the checklist saves it with its unit', async () => {
    assert.equal(await checklistPrice('Eggplant'), '$6.00');
    const item = page.locator('.cl-item', { hasText: 'Eggplant' });
    const response = page.waitForResponse(r => r.url().endsWith('/api/item-prices') && r.request().method() === 'PUT');
    await item.locator('.cl-item-price').click();
    await item.locator('.cl-price-edit-input').fill('2.25');
    await item.locator('.cl-price-edit-input').press('Enter');
    const { item: saved } = await (await response).json();
    assert.deepEqual([saved.name, saved.price, saved.unit], ['Eggplant', 2.25, 'each']);
    assert.equal(await item.locator('.cl-item-price').textContent(), '$4.50');
  });

  test('item names are shown as text, never run as HTML', async () => {
    await app.pool.query(`INSERT INTO item_prices (name, display_name, price, unit) VALUES ('zz', '<img src=x onerror="window.pwned=1">', 1, 'each')`);
    await page.goto(`${app.base}/#item-prices`);
    await row('<img').waitFor();
    assert.equal(await page.evaluate(() => window.pwned), undefined);
  });
});
