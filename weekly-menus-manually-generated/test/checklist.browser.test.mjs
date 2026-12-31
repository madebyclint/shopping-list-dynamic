// The Live Checklist in a real browser (Playwright): marks survive a reload and
// reach other phones. Runs against a throwaway Postgres (see test-helpers/app.mjs).
// Tests marked `todo` describe bugs that still exist; delete the `todo` when fixed.
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { startApp, seedWeek, requester, skipReason, stubCdn } from '../test-helpers/app.mjs';

const noBrowser = existsSync(chromium.executablePath()) || process.env.CI
  ? false : 'Chromium is not installed (npx playwright install chromium)';

const WEEK = '2027-01-25';
const LIST = 'PRODUCE\n- Grapes — Ragu — $7.00\n- Eggplant — Satay — $6.00\n- Limes — Tacos — $2.00';

describe('Live Checklist in the browser', { skip: skipReason || noBrowser }, () => {
  let app, browser, req, phones, errors;

  before(async () => {
    app = await startApp();
    req = requester(app);
    await seedWeek(app.pool, WEEK, LIST);
    await app.pool.query("INSERT INTO documents (key, content) VALUES ('meals-ingredients', $1)",
      [JSON.stringify({ meals: [{ name: 'Tacos', buy_these: ['Limes', 'Cotija cheese'], pantry: [] }] })]);
    browser = await chromium.launch();
  });
  after(async () => { await browser?.close(); await app?.stop(); });
  beforeEach(async () => { phones = []; errors = []; await app.pool.query('TRUNCATE cart_state'); });
  afterEach(async () => {
    for (const p of phones) await p.context().close();
    assert.deepEqual(errors, [], 'page threw errors');
  });

  // Each phone has its own storage, like a separate device.
  const phone = async (hash = '#checklist', options = {}) => {
    const context = await browser.newContext({ serviceWorkers: 'block', ...options });
    const page = await context.newPage();
    phones.push(page);
    page.setDefaultTimeout(5_000);
    page.on('pageerror', e => errors.push(e.message));
    await stubCdn(page);
    await page.goto(`${app.base}/${hash}`);
    if (hash === '#checklist') await ready(page);
    return page;
  };
  const ready = page => page.locator('#cl-live-badge:not(.offline)').waitFor();
  const item = (page, name) => page.locator('#cl-body .cl-item', { hasText: name });
  const toggle = (page, name) => item(page, name).locator('.cl-item-toggle').click();
  const state = (page, name) => item(page, name).getAttribute('data-state');
  const becomes = (page, name, want) => page.locator(`#cl-body .cl-item[data-state="${want}"]`, { hasText: name }).waitFor();
  const saved = page => page.waitForResponse(r => r.url().endsWith('/api/cart') && r.request().method() === 'POST');
  const cart = async () => (await req('GET', `/api/cart?week=${WEEK}`)).body;
  const reopen = async page => { await page.reload(); await ready(page); };

  test('checked, skipped, added and noted items survive a reload', async () => {
    const page = await phone();
    await toggle(page, 'Grapes');
    await item(page, 'Eggplant').locator('.cl-skip-btn').click();
    await item(page, 'Limes').locator('.cl-note-btn').click();
    await page.fill('.cl-note-edit-input', 'the small ones');
    await page.click('.cl-note-save-btn');
    await page.fill('#cl-custom-name', 'Paper towels');
    await page.fill('#cl-custom-price', '4');
    const save = saved(page);
    await page.click('#cl-add-btn');
    await save;
    await reopen(page);
    assert.deepEqual([await state(page, 'Grapes'), await state(page, 'Eggplant'), await state(page, 'Limes')], ['checked', 'skipped', 'unchecked']);
    assert.equal(await item(page, 'Limes').locator('.cl-item-note').textContent(), 'the small ones');
    assert.equal(await item(page, 'Paper towels').count(), 1);
    const totals = await page.locator('#cl-totals .ct-val').allTextContents();
    assert.deepEqual(totals, ['$7.00', '$6.00', '$13.00', '1/4']);
  });

  test('another phone opening the list sees the same marks', async () => {
    const a = await phone();
    const save = saved(a);
    await toggle(a, 'Grapes');
    await save;
    assert.equal(await state(await phone(), 'Grapes'), 'checked');
  });

  test('a check shows up live on a phone that is already open', async () => {
    const a = await phone(), b = await phone();
    await toggle(a, 'Grapes');
    await becomes(b, 'Grapes', 'checked');
    await toggle(b, 'Grapes');
    await becomes(a, 'Grapes', 'unchecked');
  });

  test('an added item can be checked off and removed', async () => {
    const page = await phone();
    await page.fill('#cl-custom-name', 'Paper towels');
    await page.click('#cl-add-btn');
    await toggle(page, 'Paper towels');
    await becomes(page, 'Paper towels', 'checked');
    const save = saved(page);
    await item(page, 'Paper towels').locator('[data-del]').click();
    await save;
    assert.deepEqual((await cart()).x, []);
  });

  test('works at phone size', async () => {
    const page = await phone('#checklist', { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
    const save = saved(page);
    await item(page, 'Grapes').locator('.cl-item-toggle').tap();
    await save;
    assert.deepEqual((await cart()).c, [0]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'page scrolls sideways');
  });

  test('a check made while saving fails is still there after a reload', async () => {
    const page = await phone();
    await page.route('**/api/cart', r => r.abort());
    const failed = page.waitForEvent('requestfailed', r => r.url().endsWith('/api/cart'));
    await toggle(page, 'Grapes');
    await failed;
    await page.unroute('**/api/cart');
    await reopen(page);
    assert.equal(await state(page, 'Grapes'), 'checked');
  });

  test('an uncheck made while saving fails is still there after a reload', { todo: 'the copy with more marks wins, not the newest' }, async () => {
    const page = await phone();
    const save = saved(page);
    await toggle(page, 'Grapes');
    await save;
    await page.route('**/api/cart', r => r.abort());
    const failed = page.waitForEvent('requestfailed', r => r.url().endsWith('/api/cart'));
    await toggle(page, 'Grapes');
    await failed;
    await page.unroute('**/api/cart');
    await reopen(page);
    assert.equal(await state(page, 'Grapes'), 'unchecked');
  });

  test('two phones checking different items at once keep both', { todo: 'each save replaces the whole checklist' }, async () => {
    const page = await phone();
    // The other phone's save lands before this phone's tap has been sent.
    await page.evaluate(async week => {
      document.querySelector('.cl-item-toggle[data-idx="0"]').click();
      await fetch('/api/cart', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ week, state: { v: 1, c: [1], s: [], x: [] }, reqId: 'other-phone' }) });
    }, WEEK);
    await page.waitForTimeout(1_000); // longer than the save delay
    assert.deepEqual((await cart()).c.sort(), [0, 1]);
  });

  describe('changing the checklist from the X-Ray and Pantry', () => {
    const STATE = () => ({ v: 1, c: [0, 1], s: [], x: [{ n: 'Paper towels', p: 4, st: '' }], prices: {}, qtys: {}, notes: { 0: 'red' } });
    const xray = (page, name, action) => page.locator('#xray-drawer .xray-item', { hasText: name }).locator(`[data-xray-action="${action}"]`);
    const openXray = async page => { await page.click('#xrayBtn'); await page.locator('#xray-drawer .xray-item').first().waitFor(); };
    const names = s => s.x.map(x => x.n);
    const setXray = meal => app.pool.query("UPDATE documents SET content = $1 WHERE key = 'meals-ingredients'", [JSON.stringify({ meals: [{ name: 'Tacos', ...meal }] })]);
    beforeEach(async () => {
      await req('POST', '/api/cart', { week: WEEK, state: STATE() });
      await setXray({ buy_these: ['Limes', 'Cotija cheese', 'Radishes'], pantry: ['Cumin'] });
    });

    test('"+ list" keeps what is already checked', async () => {
      const page = await phone('#list');
      await openXray(page);
      const save = saved(page);
      await xray(page, 'Cotija', 'add').click();
      await save;
      const s = await cart();
      assert.deepEqual([s.c, names(s), s.notes], [[0, 1], ['Paper towels', 'Cotija cheese'], { 0: 'red' }]);
      await page.goto(`${app.base}/#checklist`);
      await page.reload();
      await ready(page);
      assert.equal(await state(page, 'Grapes'), 'checked');
      assert.equal(await item(page, 'Cotija').count(), 1);
    });

    test('two quick "+ list" taps add both', async () => {
      const page = await phone('#list');
      await openXray(page);
      await page.evaluate(() => document.querySelectorAll('#xray-drawer [data-xray-action="add"]').forEach(b => b.click()));
      await xray(page, 'Radishes', 'add').waitFor({ state: 'detached' });
      assert.deepEqual(names(await cart()), ['Paper towels', 'Cotija cheese', 'Radishes']);
    });

    test('"+ list" keeps checks another phone made after this one closed the checklist', async () => {
      const page = await phone();
      await page.click('#cl-close-btn');
      await req('POST', '/api/cart', { week: WEEK, state: { ...STATE(), c: [0, 1, 2] } });
      await openXray(page);
      const save = saved(page);
      await xray(page, 'Cotija', 'add').click();
      await save;
      assert.deepEqual((await cart()).c, [0, 1, 2]);
    });

    test('after viewing an event checklist, X-Ray changes still go to this week', async () => {
      const page = await phone('#list');
      const eventState = { v: 1, c: [], s: [], x: [], prices: {}, qtys: {}, notes: {} };
      await req('POST', '/api/cart', { week: 'event:9', state: eventState });
      await page.evaluate(() => openChecklist({ weekKey: 'event:9', listText: 'PRODUCE\n- Limes — $1.00' }));
      await ready(page);
      await page.click('#cl-close-btn');
      await openXray(page);
      let save = saved(page);
      await xray(page, 'Cotija', 'add').click();
      await save;
      save = saved(page);
      await xray(page, 'Limes', 'pantry').click();
      await save;
      const s = await cart();
      assert.deepEqual([s.c, names(s)], [[0, 1, 2], ['Paper towels', 'Cotija cheese']]);
      assert.deepEqual((await req('GET', '/api/cart?week=event:9')).body, eventState);
    });

    test('moving an item to the pantry checks it, and back unchecks it', async () => {
      const page = await phone('#list');
      await openXray(page);
      let save = saved(page);
      await xray(page, 'Limes', 'pantry').click();
      await save;
      assert.deepEqual((await cart()).c, [0, 1, 2]);
      save = saved(page);
      await xray(page, 'Limes', 'list').click();
      await save;
      save = saved(page);
      await xray(page, 'Cumin', 'list').click(); // not on the list, so it is added
      await save;
      const s = await cart();
      assert.deepEqual([s.c, names(s)], [[0, 1], ['Paper towels', 'Cumin']]);
    });

    test('if the checklist cannot be read, nothing is saved and it says so', async () => {
      const page = await phone('#list');
      await openXray(page);
      await page.route('**/api/cart?*', r => r.fulfill({ status: 500, body: '{}' }));
      const dialog = page.waitForEvent('dialog');
      const click = xray(page, 'Cotija', 'add').click();
      const d = await dialog;
      assert.match(d.message(), /Could not add Cotija cheese/);
      await d.accept();
      await click;
      assert.deepEqual(await cart(), STATE());
      await page.unroute('**/api/cart?*');
      const save = saved(page);
      await xray(page, 'Cotija', 'add').click(); // and trying again works
      await save;
      assert.deepEqual(names(await cart()), ['Paper towels', 'Cotija cheese']);
    });

    test('"+ list" on a pantry recipe adds the ingredient and keeps the checks', async () => {
      const { body } = await req('POST', '/api/pantry-recipes', { name: 'Chili oil', ingredients: [{ name: 'chilies', amount: '1 cup' }] });
      const page = await phone('#pantry');
      await page.getByText('Chili oil').first().click();
      await page.click('[data-pantry-add]');
      await page.locator('[data-pantry-add]', { hasText: '✓ added' }).waitFor();
      const s = await cart();
      assert.deepEqual([s.c, names(s)], [[0, 1], ['Paper towels', '1 cup chilies']]);
      await req('DELETE', `/api/pantry-recipes/${body.recipe.id}`);
    });
  });

  test('an added item is shown as text, never run as HTML', { todo: 'added item names are not escaped' }, async () => {
    await req('POST', '/api/cart', { week: WEEK, state: { v: 1, c: [], s: [], x: [{ n: '<img src=x onerror="window.pwned=1">', p: 1, st: '' }] } });
    const page = await phone();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.pwned), undefined);
    assert.equal(await item(page, '<img').count(), 1);
  });
});
