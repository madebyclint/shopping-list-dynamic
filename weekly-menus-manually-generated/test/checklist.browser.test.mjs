// The Live Checklist in a real browser (Playwright): marks survive a reload and
// reach other phones. Runs against a throwaway Postgres (see test-helpers/app.mjs).
// Tests marked `todo` describe bugs that still exist; delete the `todo` when fixed.
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { startApp, seedWeek, requester, connectMcp, skipReason, stubCdn } from '../test-helpers/app.mjs';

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
  const cart = async () => {
    const { names, ...state } = (await req('GET', `/api/cart?week=${WEEK}`)).body || {};
    return state;
  };
  const claude = async (tool, args) => {
    const mcp = await connectMcp(app);
    try { assert.ok(!(await mcp.call(tool, args)).isError); } finally { await mcp.close(); }
  };
  const LONGER = LIST.replace('- Grapes', '- Apples — Ragu — $1.00\n- Grapes');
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
    const added = saved(page);
    await page.click('#cl-add-btn');
    await toggle(page, 'Paper towels');
    await becomes(page, 'Paper towels', 'checked');
    await added;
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

  test('an uncheck made while saving fails is still there after a reload', async () => {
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

  // Holds a phone's saves until the returned function is called.
  const holdSaves = async page => {
    const held = [];
    let open = false;
    await page.route('**/api/cart', r => (open ? r.continue() : held.push(r)));
    return () => { open = true; held.splice(0).forEach(r => r.continue()); };
  };
  const settled = page => page.waitForFunction(() => !_clSaveTimer && !_clSending && window.ChecklistMerge.sameChecklist(_clBase, _clState));

  test('two phones changing different items at once keep both', async () => {
    const a = await phone(), b = await phone();
    const go = [await holdSaves(a), await holdSaves(b)];
    const sent = [a, b].map(p => p.waitForRequest(r => r.url().endsWith('/api/cart')));
    await toggle(a, 'Grapes');
    await toggle(b, 'Limes');
    await b.fill('#cl-custom-name', 'Paper towels');
    await b.click('#cl-add-btn');
    await Promise.all(sent); // both are on their way, and neither knows of the other
    go.forEach(f => f());
    for (const p of [a, b]) {
      await becomes(p, 'Grapes', 'checked');
      await becomes(p, 'Limes', 'checked');
      await item(p, 'Paper towels').waitFor();
      await settled(p);
    }
    const s = await cart();
    assert.deepEqual([s.c.sort(), s.x.map(x => x.n)], [[0, 2], ['Paper towels']]);
  });

  test('a change from another phone arriving before this one has saved keeps both', async () => {
    const a = await phone(), b = await phone();
    await toggle(a, 'Grapes');
    await settled(a);
    await becomes(b, 'Grapes', 'checked');
    const go = await holdSaves(a);
    await toggle(a, 'Limes');
    await toggle(b, 'Grapes');
    await becomes(a, 'Grapes', 'unchecked');
    assert.equal(await state(a, 'Limes'), 'checked');
    go();
    await becomes(b, 'Limes', 'checked');
    await settled(a);
    assert.deepEqual((await cart()).c, [2]);
  });

  test('undoing a tap while it is being saved stays undone', async () => {
    const page = await phone();
    const go = await holdSaves(page);
    const sent = page.waitForRequest(r => r.url().endsWith('/api/cart'));
    await toggle(page, 'Grapes');
    await sent;
    await toggle(page, 'Grapes');
    go();
    await settled(page);
    assert.equal(await state(page, 'Grapes'), 'unchecked');
    assert.deepEqual((await cart()).c, []);
  });

  test('changes made offline are saved on reconnecting, beside the other phone’s', async () => {
    const a = await phone(), b = await phone();
    await toggle(a, 'Grapes');
    await settled(a);
    await becomes(b, 'Grapes', 'checked');
    await a.route('**/api/cart**', r => r.abort());
    await a.evaluate(() => _sseSource.close());
    const failed = a.waitForEvent('requestfailed', r => r.url().endsWith('/api/cart'));
    await toggle(a, 'Grapes');
    await failed;
    await toggle(b, 'Limes');
    await settled(b);
    await a.unroute('**/api/cart**');
    await a.evaluate(() => clConnectSSE(_clWeekKey));
    await becomes(a, 'Limes', 'checked');
    await becomes(b, 'Grapes', 'unchecked');
    await settled(a);
    assert.deepEqual((await cart()).c, [2]);
  });

  test('a phone that could not load the checklist does not wipe it', async () => {
    await req('POST', '/api/cart', { week: WEEK, state: { v: 1, c: [1], s: [], x: [{ n: 'Ice', p: 2, st: '' }], prices: {}, qtys: {}, notes: { 1: 'big' } } });
    const page = await phone('#list');
    await page.route('**/api/cart**', r => r.abort());
    await page.evaluate(() => openChecklist());
    await item(page, 'Grapes').waitFor();
    await page.unroute('**/api/cart**');
    await toggle(page, 'Grapes');
    await settled(page);
    const s = await cart();
    assert.deepEqual([s.c.sort(), s.x.map(x => x.n), s.notes], [[0, 1], ['Ice'], { 1: 'big' }]);
  });

  test('two phones ticking off event prep at once keep both', async () => {
    const ev = { id: 77, prep_md: '## Friday\n- [ ] Chill the wine\n- [ ] Bake the bread\n- [ ] Set the table' };
    const key = `event:${ev.id}:prep`;
    const prep = async () => (await req('GET', `/api/cart?week=${encodeURIComponent(key)}`)).body;
    const pages = [await phone('#list'), await phone('#list')];
    for (const p of pages) {
      await p.evaluate(async ev => { _evCurrentId = ev.id; await renderEvPrep(ev); }, ev);
    }
    const tap = async (p, i) => {
      const save = saved(p);
      await p.evaluate(n => document.querySelector(`#ev-prep-${n}`).click(), i);
      await save;
    };
    await Promise.all([tap(pages[0], 0), tap(pages[1], 2)]);
    assert.deepEqual((await prep()).c.sort(), ['0', '2']);
    await tap(pages[0], 0);
    assert.deepEqual((await prep()).c, ['2']);
  });

  test('checks an older version never managed to save are kept after updating', async () => {
    await req('POST', '/api/cart', { week: WEEK, state: { v: 1, c: [1], s: [], x: [], prices: {}, qtys: {}, notes: { 1: 'big' } } });
    const page = await phone('#list');
    await page.evaluate(week => localStorage.setItem('bk-cart-' + week, JSON.stringify({ v: 1, c: [0, 2], s: [], x: [], prices: {}, qtys: {}, notes: {} })), WEEK);
    await page.evaluate(() => openChecklist());
    await ready(page);
    await settled(page);
    const s = await cart();
    assert.deepEqual([s.c.sort(), s.notes], [[0, 1, 2], { 1: 'big' }]);
  });

  describe('when the list is rewritten', () => {
    afterEach(() => app.pool.query('UPDATE shopping_lists SET content_md = $1 WHERE week_date = $2', [LIST, WEEK]));

    test('open phones show the new list with checks on the same items', async () => {
      const a = await phone(), b = await phone();
      await toggle(a, 'Grapes');
      await settled(a);
      await claude('update_this_week', { shoppingListMd: LONGER });
      for (const p of [a, b]) {
        await item(p, 'Apples').waitFor();
        assert.deepEqual([await state(p, 'Apples'), await state(p, 'Grapes'), await state(p, 'Eggplant')], ['unchecked', 'checked', 'unchecked']);
      }
      await toggle(b, 'Limes');
      await becomes(a, 'Limes', 'checked');
      assert.deepEqual((await cart()).c.sort(), [1, 3]);
    });

    test('items checked offline on the old list stay checked', async () => {
      const page = await phone();
      await page.route('**/api/cart**', r => r.abort());
      await page.evaluate(() => _sseSource.close());
      const failed = page.waitForEvent('requestfailed', r => r.url().endsWith('/api/cart'));
      await toggle(page, 'Limes');
      await failed;
      await claude('update_this_week', { shoppingListMd: LONGER });
      await page.unroute('**/api/cart**');
      await reopen(page);
      await item(page, 'Apples').waitFor();
      await settled(page);
      assert.equal(await state(page, 'Limes'), 'checked');
      assert.deepEqual((await cart()).c, [3]);
    });

    test('a page left open since before the change gets the new list', async () => {
      await req('POST', '/api/cart', { week: WEEK, state: { v: 1, c: [0], s: [], x: [] } });
      const page = await phone('#list');
      await page.waitForFunction(() => _weeklyListText);
      await claude('update_this_week', { shoppingListMd: LONGER });
      await page.evaluate(() => openChecklist());
      await item(page, 'Apples').waitFor();
      assert.equal(await state(page, 'Grapes'), 'checked');
      assert.equal(await state(page, 'Apples'), 'unchecked');
    });

    test('moving an item to another store in the app keeps the checks', async () => {
      await app.pool.query('UPDATE shopping_lists SET content_md = $1 WHERE week_date = $2', ['# List\n\n## Shopping List by Trip\n\n### Aldi\n- Grapes\n- Eggplant\n\n### Target\n- Foil', WEEK]);
      const page = await phone();
      await toggle(page, 'Grapes');
      await page.evaluate(() => clMoveItemStore(0, 'Target'));
      await settled(page);
      assert.deepEqual([await state(page, 'Grapes'), await state(page, 'Eggplant'), await state(page, 'Foil')], ['checked', 'unchecked', 'unchecked']);
      const order = await page.locator('#cl-body .cl-item').allTextContents();
      assert.match(order.join('|'), /Eggplant.*(Foil.*Grapes|Grapes.*Foil)/s);
    });

    test('an open event checklist follows its list too', async () => {
      await claude('create_event', { name: 'Feast', date: '2027-02-06', shoppingListMd: LIST });
      const { id } = (await req('GET', '/api/special-events')).body.events.find(e => e.name === 'Feast');
      const page = await phone('#list');
      await page.evaluate(({ id, listText }) => openChecklist({ weekKey: `event:${id}`, listText }), { id, listText: LIST });
      await ready(page);
      await toggle(page, 'Grapes');
      await settled(page);
      await claude('update_event', { eventId: id, updates: { shoppingListMd: LONGER } });
      await item(page, 'Apples').waitFor();
      assert.deepEqual([await state(page, 'Apples'), await state(page, 'Grapes')], ['unchecked', 'checked']);
      assert.ok(!(await page.evaluate(() => _weeklyListText)).includes('Apples'), 'the weekly list must not change');
    });

    test('renaming a checked item keeps its check on both phones', async () => {
      const a = await phone(), b = await phone();
      await toggle(a, 'Grapes');
      await a.evaluate(() => clRenameItem(0, 'Grapes', 'Red grapes'));
      await becomes(b, 'Red grapes', 'checked');
      await settled(a);
      assert.equal(await state(a, 'Red grapes'), 'checked');
      assert.deepEqual((await cart()).c, [0]);
    });
  });

  test('renaming with the pencil: Enter saves, Escape does not, and a failure says so', async () => {
    const page = await phone();
    const edit = async (name, text, key) => {
      await item(page, name).locator('.cl-edit-btn').click();
      await page.fill('.cl-name-edit-input', text);
      await page.press('.cl-name-edit-input', key);
    };
    const sent = [];
    page.on('request', r => { if (r.url().endsWith('/api/rename-list-item')) sent.push(r.postDataJSON().newName); });
    await edit('Limes', 'Lemons', 'Escape');
    await page.waitForTimeout(300); // longer than the delay before saving
    assert.deepEqual([sent, await item(page, 'Limes').count()], [[], 1]);
    await page.route('**/api/rename-list-item', r => r.abort());
    const dialog = page.waitForEvent('dialog');
    await edit('Limes', 'Lemons', 'Enter');
    const d = await dialog;
    assert.match(d.message(), /Could not rename Limes/);
    await d.accept();
    await item(page, 'Limes').waitFor();
    await page.unroute('**/api/rename-list-item');
    const done = page.waitForResponse('**/api/rename-list-item');
    await edit('Limes', 'Lemons', 'Enter');
    await done;
    await reopen(page);
    assert.equal(await item(page, 'Lemons').count(), 1);
    await app.pool.query('UPDATE shopping_lists SET content_md = $1 WHERE week_date = $2', [LIST, WEEK]);
  });

  test('opens on a slow connection, before the rest of the code has loaded', async () => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    phones.push(page);
    page.on('pageerror', e => errors.push(e.message));
    await stubCdn(page);
    await page.route('**/lib/checklist-merge.mjs', async r => { await new Promise(f => setTimeout(f, 1_500)); await r.continue(); });
    await page.goto(`${app.base}/#checklist`);
    await item(page, 'Grapes').waitFor({ timeout: 5_000 });
  });

  test('typing a note is not interrupted by this phone’s own save', async () => {
    const page = await phone();
    await toggle(page, 'Grapes');
    await item(page, 'Limes').locator('.cl-note-btn').click();
    await page.fill('.cl-note-edit-input', 'the small');
    await settled(page);
    assert.equal(await page.inputValue('.cl-note-edit-input'), 'the small');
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
});
