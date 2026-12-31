// Text people type is shown as text, on every screen. Each field below holds
// HTML that would run code if a template forgot esc(). When you add a field that
// people can type into, add it here.
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { startApp, seedWeek, requester, skipReason, stubCdn } from '../test-helpers/app.mjs';

const noBrowser = existsSync(chromium.executablePath()) || process.env.CI
  ? false : 'Chromium is not installed (npx playwright install chromium)';

const WEEK = '2027-01-25';
// Breaks out of text, and of attributes in either kind of quote. No parentheses:
// the list parser reads those as amounts.
const bad = where => `${where} "'><img src=x onerror="window.ran='${where}'">`;
// The same inside Markdown, plus the other ways HTML can run code or pose as the app.
const badMd = where => `${bad(where)}

<a href="javascript:window.ran=['${where} link']">${where} link</a>
<svg onload="window.ran='${where} svg'"></svg>
<iframe srcdoc="<script>parent.ran=['${where} frame']</script>"></iframe>
<div id="cl-body" class="nav-drawer-overlay open" style="position:fixed;inset:0" data-xray-action="add">${where} cover</div>
<form action="https://example.com"><button>${where} button</button></form>
<strong>${where} bold</strong>`;
const meal = where => ({ name: bad(`${where} meal`), day: 'Monday, Jan 25', emoji: bad(`${where} emoji`), time: bad(`${where} time`), tag: bad(`${where} tag`), tagType: 'fast' });
const xray = where => ({ meals: [{ name: bad(`${where} xray meal`), emoji: bad(`${where} xray emoji`), day: bad(`${where} xray day`), buy_these: ['Grapes', bad(`${where} zucchini`)], pantry: [bad(`${where} cumin`)] }] });

describe('typed text on every screen', { skip: skipReason || noBrowser }, () => {
  let app, browser, page, errors;

  before(async () => {
    app = await startApp();
    const req = requester(app);
    const post = async (url, body) => { const r = await req('POST', url, body); assert.ok(r.status < 300, `${url}: ${r.status}`); return r.body; };
    await seedWeek(app.pool, WEEK, `## Shopping List by Trip\n\n### ${bad('store')}\n**${bad('section')}**\n- ${bad('list item')} (2 bags) — ${bad('list meal')}\n- Grapes — Ragu`);
    const manifest = {
      currentWeek: WEEK, weekLabel: bad('week label'), shoppingDate: bad('shopping date'), meals: [meal('home')],
      files: { menu: `menus/${WEEK}-menu.md`, shoppingList: `shopping-lists/${WEEK}-shopping-list.md` },
      lastWeek: { weekLabel: bad('last label'), shoppingDate: bad('last date'), meals: [meal('last')], files: { menu: `menus/${WEEK}-menu.md` } },
    };
    await app.pool.query('UPDATE manifest SET data = $1', [manifest]);
    await app.pool.query('UPDATE weekly_menus SET content_md = $1, label = $2', [badMd('menu'), bad('archive label')]);
    await app.pool.query(`INSERT INTO documents (key, content) VALUES ('meals-ingredients', $1), ('meal-history', $2), ('price-list', $3)`,
      [JSON.stringify(xray('week')), badMd('history'), badMd('price list')]);
    await post('/api/cart', { week: WEEK, state: { v: 1, c: [], s: [], x: [{ n: bad('added item'), p: 1, st: '', note: bad('added note') }], prices: {}, qtys: {}, notes: { 0: bad('note') } } });
    await post('/api/planning-notes', { content: `${bad('planning note')} https://example.com/"onmouseover="window.ran=['note link']` });
    await post('/api/pantry-recipes', { name: bad('recipe'), category: bad('category'), yield_desc: bad('yield'), keeps_desc: bad('keeps'), source_url: "javascript:window.ran=['source']", recipe_md: badMd('recipe text'), ingredients: [{ name: bad('ingredient'), amount: bad('amount') }] });
    await req('PUT', '/api/item-prices', { name: bad('price item'), price: 2, unit: bad('unit') });
    await post('/api/special-events', { name: bad('event'), date: `2027-02-01${bad('event date')}`, week: `2027-01-25${bad('event week')}`, budget: 50, shopping_list_md: badMd('event list'), recipes_md: `## ${bad('course')}\n### ${bad('dish')}\n${badMd('event recipes')}`, prep_md: `## ${bad('prep group')}\n- [ ] ${bad('prep task')}`, packing_list_md: badMd('packing'), notes: `</textarea>${bad('event notes')}`, xray: xray('event') });
    await app.pool.query("UPDATE special_events SET total_spent = 5, by_store = $1", [{ [bad('event store')]: 5 }]);
    browser = await chromium.launch();
  });
  after(async () => { await browser?.close(); await app?.stop(); });
  beforeEach(async () => {
    errors = [];
    page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(5_000);
    page.on('pageerror', e => errors.push(e.message));
    await stubCdn(page);
  });
  afterEach(async () => { await page.close(); assert.deepEqual(errors, [], 'page threw errors'); });

  const open = async hash => { await page.goto(`${app.base}/#${hash}`, { waitUntil: 'networkidle' }); };
  const tab = name => page.locator(`#tabNav .tab-btn[data-tab="${name}"]`).click();
  // Every name in `shown` is on the page as text, and none of the HTML around it took effect.
  const check = async (area, shown) => {
    const box = page.locator(area);
    for (const where of shown) await box.getByText(`${where} "'><img src=x`).first().waitFor({ state: 'attached' });
    await safe(area);
  };
  const checkMd = async (area, where) => {
    await page.locator(area).getByText(`${where} bold`).first().waitFor({ state: 'attached' });
    await safe(area);
    const found = await page.locator(area).first().evaluate(el => [...el.querySelectorAll('.md-content *, [id$="-content"] *')]
      .filter(n => /^(svg|iframe|form|button|style|script)$/i.test(n.tagName) && !n.classList.contains('recipe-link-btn')
        || n.id === 'cl-body' || n.style.position || n.dataset.xrayAction || /^javascript:/i.test(n.getAttribute('href') || ''))
      .map(n => n.outerHTML.slice(0, 80)));
    assert.deepEqual(found, []);
  };
  const safe = async area => {
    await page.waitForTimeout(100); // image errors arrive a moment later
    assert.equal(await page.evaluate(() => window.ran), undefined, `code ran on ${area}`);
    const made = await page.locator('[onerror], [onload], [onmouseover], a[href^="javascript:" i]').evaluateAll(els => els.map(e => e.outerHTML.slice(0, 120)));
    assert.deepEqual(made, [], `HTML got through on ${area}`);
  };

  test('This Week and Last Week', async () => {
    await open('home');
    await check('#tab-home', ['week label', 'shopping date', 'home meal', 'home emoji', 'home time', 'home tag']);
    await page.click('#swapDaysBtn');
    await page.locator('#home-meals .meal-card[data-meal-name]').first().click();
    await check('#swap-banner', ['home meal']);
    await tab('last');
    await check('#last-week-content', ['last label', 'last date', 'last meal', 'last emoji', 'last time', 'last tag']);
    await checkMd('#last-menu-content', 'menu');
  });

  test('menu, history and archive', async () => {
    await open('menu');
    await checkMd('#tab-menu', 'menu');
    await tab('history');
    await checkMd('#tab-history', 'history');
    await tab('archive');
    await check('#archive-list', ['archive label']);
    await checkMd('#tab-archive', 'menu');
  });

  test('Live Checklist, by store and by meal', async () => {
    await open('checklist');
    await check('#cl-body', ['store', 'section', 'list item', 'list meal', 'note', 'added item', 'added note']);
    await check('#cl-section-filter-row', ['section']);
    await page.locator('[data-store-idx]').first().click();
    await safe('store editor');
    await page.evaluate(() => { _clSort = 'meal'; clRender(); });
    await check('#cl-body', ['list item', 'list meal', 'added item']);
  });

  test('shopping list and X-Ray', async () => {
    await open('list');
    await page.click('#xrayBtn');
    await check('#xray-body', ['week xray meal', 'week xray emoji', 'week xray day', 'week zucchini', 'week cumin']);
    // The buttons still carry the exact name.
    const names = await page.locator('#xray-body [data-item]').evaluateAll(bs => bs.map(b => b.dataset.item));
    assert.ok(names.includes(bad('week zucchini')) && names.includes(bad('week cumin')));
  });

  test('prices', async () => {
    await open('item-prices');
    await safe('#tab-item-prices');
  });

  test('events', async () => {
    await open('events');
    await check('#ev-cards', ['event']);
    await page.locator('.ev-card').first().click();
    await check('#ev-detail-header', ['event']);
    await checkMd('#ev-subtab-shopping', 'event list');
    for (const [name, shown] of [['menu', ['course', 'dish']], ['prep', ['prep group', 'prep task']], ['budget', ['event store']]]) {
      await page.click(`.ev-subtab-btn[data-subtab="${name}"]`);
      await check(`#ev-subtab-${name}`, shown);
    }
    await page.click('.ev-subtab-btn[data-subtab="recipes"]');
    await checkMd('#ev-subtab-recipes', 'event recipes');
    await page.click('.ev-subtab-btn[data-subtab="packing"]');
    await checkMd('#ev-subtab-packing', 'packing');
    await page.click('.ev-subtab-btn[data-subtab="notes"]');
    assert.equal(await page.inputValue('#ev-notes-area'), `</textarea>${bad('event notes')}`);
    await page.click('.ev-subtab-btn[data-subtab="shopping"]');
    await page.click('#ev-subtab-shopping .list-btn-xray');
    await check('#xray-drawer', ['event', 'event xray meal', 'event zucchini', 'event cumin']);
  });

  test('pantry recipes', async () => {
    await open('pantry');
    await check('#pantry-cards', ['recipe', 'category', 'yield', 'keeps']);
    await page.locator('#pantry-cards .ev-card').first().click();
    await check('#pantry-detail-view', ['recipe', 'category', 'yield', 'keeps', 'amount', 'ingredient']);
    await checkMd('#pantry-detail-body .md-content', 'recipe text');
    assert.equal(await page.getByText('Recipe source').count(), 0, 'a source that is not a web address gets no link');
    await page.locator('#pantry-detail-header').getByRole('button', { name: /Edit/ }).click();
    assert.equal(await page.inputValue('.pantry-f-ing-name'), bad('ingredient'));
    assert.equal(await page.inputValue('.pantry-f-ing-amount'), bad('amount'));
    await safe('recipe form');
  });

  test('planning: notes, prompt, past meals, paste import and new week', async () => {
    await page.route('**/api/search-past-meals?*', r => r.fulfill({ json: { results: r.request().url().includes('none') ? [] : [{ title: bad('past meal'), weekDate: bad('past date'), cookingSteps: bad('past steps') }] } }));
    await open('planning');
    await check('#plan-notes-list', ['planning note']);
    await page.locator('#plan-notes-list').getByRole('button', { name: /Edit/ }).click();
    assert.match(await page.locator('#plan-notes-list textarea').inputValue(), /^planning note "'><img/);
    await page.click('#plan-tab-prompt');
    await check('#plan-prompt-included-list', ['planning note']);
    await page.fill('#plan-meal-search-input', 'x');
    await check('#plan-meal-search-results', ['past meal', 'past date', 'past steps']);
    await page.fill('#plan-meal-search-input', bad('none'));
    await check('#plan-meal-search-results', ['none']);
    await page.click('#plan-tab-import');
    await page.fill('#plan-import-text', `${bad('import header')}\n- [ ] ${bad('import item')}\n- [ ] Good https://www.google.com/url?q=javascript:alert(1)\n- [ ] Fine https://example.com/a`);
    await check('#plan-import-preview', ['import header', 'import item']);
    assert.deepEqual(await page.locator('#plan-import-preview a').evaluateAll(as => as.map(a => a.href)), ['https://example.com/a']);
    await page.click('#plan-tab-newweek');
    const week = { weekDate: WEEK, weekLabel: bad('new label'), shoppingDate: bad('new date'), menuMd: '# A new menu', shoppingListMd: 'PRODUCE\n- Limes', mealHistoryEntry: bad('new history'), meals: [meal('new')] };
    await page.fill('#nw-paste-text', `<!--WEEK_IMPORT_START-->${JSON.stringify(week)}<!--WEEK_IMPORT_END-->`);
    await page.getByRole('button', { name: /Parse Response/ }).click();
    await check('#nw-preview-content', ['new label', 'new date', 'new history', 'new meal', 'new emoji', 'new tag']);
  });

  test('the hidden spend report and price list', async () => {
    await page.route(u => u.pathname === '/', async r => {
      const res = await r.fetch();
      await r.fulfill({ response: res, body: (await res.text()).replace('SHOW_LEGACY_AUDIT = false', 'SHOW_LEGACY_AUDIT = true') });
    });
    await page.addInitScript(() => { window.Chart = class { destroy() {} }; });
    const trip = (week, amt) => ({ week, budget: 100, actual: amt, checklist_total: 80, receipt_line_items: bad('line items'), by_store: { [bad('trip store')]: amt } });
    await page.route('**/api/audits', r => r.fulfill({ json: [trip('2026-12-28', 90), trip(`2026-12-21${bad('trip date')}`, 95)] }));
    await page.route('**/api/audit-stores', r => r.fulfill({ json: [bad('store option')] }));
    await open('home');
    await tab('audit');
    await check('#audit-report', ['trip store', 'trip date', 'line items', 'event']);
    await tab('prices');
    await checkMd('#tab-prices', 'price list');
  });

  test('ordinary punctuation looks normal', async () => {
    const name = `Mom's "best" mac & cheese <3`;
    await page.route('**/data.json', async r => {
      const res = await r.fetch(); const data = await res.json();
      await r.fulfill({ json: { ...data, meals: [{ ...meal('home'), name }] } });
    });
    await open('home');
    assert.equal(await page.locator('#home-meals .meal-name').first().textContent(), name);
    assert.equal(await page.locator('#home-meals [data-meal-name]').first().getAttribute('data-meal-name'), name);
  });
});
