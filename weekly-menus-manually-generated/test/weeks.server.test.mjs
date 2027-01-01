// Importing, moving and editing a week, plus the spend totals saved with it,
// over the REST API and against a throwaway Postgres (see test-helpers/app.mjs).
//
// Tests marked `todo` describe bugs that still exist: they run and are reported,
// but don't fail the suite. When you fix one, delete its `todo`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, skipReason, requester } from '../test-helpers/app.mjs';

const DAYS = ['Monday', 'Tuesday', 'Wednesday'];
const NAMES = ['Tacos', 'Ragu', 'Satay'];

// A three-meal week; `dates` are the "Month D" labels for Monday to Wednesday.
function week(weekDate, weekLabel, dates, extra = {}) {
  const meals = NAMES.map((name, i) => ({ name, day: `${DAYS[i]}, ${dates[i]}`, emoji: '🍽️' }));
  return {
    weekDate, weekLabel, meals, shoppingDate: weekDate,
    menuMd: meals.map(m => `**${m.name}** *(${m.day.slice(0, 3).toUpperCase()}, ${m.day.split(', ')[1]})*`).join('\n')
      + '\n\n' + meals.map(m => `**${m.name}** *(${m.day})*\n\nCook with Rice and Rice vinegar.`).join('\n\n'),
    shoppingListMd: `# Shopping List — ${dates[0]}\n\nPRODUCE\n- Rice — Tacos — $2.00\n- Rice vinegar — Satay — $3.00\n- Eggplant — Satay — $4.00`,
    mealsIngredients: { meals: [{ name: 'Tacos', buy_these: ['Rice'], pantry: ['Rice vinegar'] }] },
    ...extra,
  };
}
const FEB = () => week('2027-02-01', 'Mon Feb 1 - Fri Feb 5, 2027', ['February 1', 'February 2', 'February 3']);
const JAN = () => week('2027-01-25', 'Mon Jan 25 - Fri Jan 29, 2027', ['January 25', 'January 26', 'January 27']);

describe('weeks', { skip: skipReason }, () => {
  let app, req;
  before(async () => { app = await startApp(); req = requester(app); });
  after(() => app?.stop());

  const reset = () => app.pool.query('TRUNCATE manifest, weekly_menus, shopping_lists, cart_state, shopping_audits, planning_notes, documents');
  const load = async (w = JAN()) => {
    await reset();
    assert.equal((await req('POST', '/api/import-week', w)).status, 200);
    return w;
  };
  const manifest = async () => (await req('GET', '/data.json')).body;
  const menu = async d => (await app.pool.query('SELECT content_md FROM weekly_menus WHERE week_date = $1', [d])).rows[0]?.content_md;
  const list = async d => (await app.pool.query('SELECT content_md FROM shopping_lists WHERE week_date = $1', [d])).rows[0]?.content_md;
  const byDay = async () => Object.fromEntries((await manifest()).meals.map(m => [m.day, m.name]));

  describe('import', () => {
    test('the imported week becomes the current one, with its menu and list', async () => {
      const w = await load();
      const m = await manifest();
      assert.deepEqual([m.currentWeek, m.weekLabel, m.shoppingDate], [w.weekDate, w.weekLabel, w.shoppingDate]);
      assert.deepEqual(m.meals, w.meals);
      assert.equal((await req('GET', `/${m.files.menu}`)).body, w.menuMd);
      assert.equal((await req('GET', `/${m.files.shoppingList}`)).body, w.shoppingListMd);
    });

    test('bad input is refused and changes nothing', async () => {
      const w = await load();
      for (const bad of [{ weekDate: 'soon' }, { menuMd: '' }, { shoppingListMd: 'x' }, { meals: [] }]) {
        const r = await req('POST', '/api/import-week', { ...week('2027-02-01', 'x', ['a', 'b', 'c']), ...bad });
        assert.equal(r.status, 400, JSON.stringify(bad));
      }
      assert.equal((await manifest()).currentWeek, w.weekDate);
      assert.equal(await menu('2027-02-01'), undefined);
    });

    test('closes only the planning notes it was told to, or all of them', async () => {
      await reset();
      const ids = [];
      for (const content of ['one', 'two']) ids.push((await app.pool.query('INSERT INTO planning_notes (content) VALUES ($1) RETURNING id', [content])).rows[0].id);
      const open = async () => (await app.pool.query('SELECT content FROM planning_notes WHERE resolved_at IS NULL')).rows.map(r => r.content);
      await req('POST', '/api/import-week', { ...JAN(), resolvedNoteIds: [ids[0]] });
      assert.deepEqual(await open(), ['two']);
      await req('POST', '/api/import-week', JAN());
      assert.deepEqual(await open(), []);
    });

    test('a failed import changes nothing, and trying again works', async () => {
      const w = await load();
      await app.pool.query("INSERT INTO planning_notes (content) VALUES ('soup')");
      const all = async () => JSON.stringify(await Promise.all(['manifest', 'weekly_menus', 'shopping_lists', 'documents', 'planning_notes']
        .map(async t => (await app.pool.query(`SELECT * FROM ${t} ORDER BY 1`)).rows)));
      const before = await all();
      const next = { ...FEB(), mealHistoryEntry: '## February' };
      // Fails at the very last step, after everything else is written.
      assert.equal((await req('POST', '/api/import-week', { ...next, resolvedNoteIds: ['bad'] })).status, 500);
      assert.equal(await all(), before);
      assert.equal((await manifest()).currentWeek, w.weekDate);

      assert.equal((await req('POST', '/api/import-week', next)).status, 200);
      assert.equal((await manifest()).currentWeek, '2027-02-01');
      const history = (await req('GET', '/meal-history.md')).body;
      assert.equal(history.split('## February').length, 2, 'the history entry is there once');
    });

    test('the previous week becomes Last Week, with its menu', async () => {
      const w = await load();
      await req('POST', '/api/import-week', FEB());
      const { lastWeek } = await manifest();
      assert.deepEqual([lastWeek.currentWeek, lastWeek.weekLabel, lastWeek.shoppingDate, lastWeek.meals], [w.weekDate, w.weekLabel, w.shoppingDate, w.meals]);
      assert.equal((await req('GET', `/${lastWeek.files.menu}`)).body, w.menuMd);
      assert.equal(lastWeek.lastWeek, undefined, 'older weeks do not pile up inside');
      await req('POST', '/api/import-week', week('2027-02-08', 'Feb 8', ['February 8', 'February 9', 'February 10']));
      assert.equal((await manifest()).lastWeek.currentWeek, '2027-02-01');
    });

    test('importing the same week again, or correcting its date, keeps Last Week', async () => {
      const w = await load();
      await req('POST', '/api/import-week', { ...FEB(), weekDate: '2027-02-08' }); // wrong date
      await req('POST', '/api/import-week', { ...FEB(), weekDate: '2027-02-08' });
      assert.equal((await manifest()).lastWeek.currentWeek, w.weekDate);
      await req('POST', '/api/import-week', FEB());
      const m = await manifest();
      assert.deepEqual([m.currentWeek, m.lastWeek.currentWeek], ['2027-02-01', w.weekDate]);
    });

    test('the first import ever has no Last Week', async () => {
      await load();
      assert.equal((await manifest()).lastWeek, undefined);
    });

    test('Last Week can be moved without touching the current week', async () => {
      await load();
      await req('POST', '/api/import-week', FEB());
      assert.equal((await req('POST', '/api/move-menu-week', { fromDate: '2027-01-25', toDate: '2027-01-18' })).status, 200);
      const m = await manifest();
      assert.deepEqual([m.currentWeek, m.lastWeek.currentWeek, m.lastWeek.meals[0].day], ['2027-02-01', '2027-01-18', 'Monday, January 18']);
      assert.equal((await req('GET', `/${m.lastWeek.files.menu}`)).status, 200);
    });
  });

  describe('moving a week', () => {
    const move = (fromDate, toDate) => req('POST', '/api/move-menu-week', { fromDate, toDate });

    test('moves everything across a month boundary', async () => {
      const w = await load();
      const cart = { v: 1, c: [2], s: [], x: [{ n: 'Limes', p: 1, st: '' }] };
      await req('POST', '/api/cart', { week: w.weekDate, state: cart });
      await req('POST', '/api/audits', { week: w.weekDate, budget: 9, checklist_total: 4, item_count: 1 });

      assert.equal((await move(w.weekDate, '2027-02-01')).status, 200);
      const m = await manifest();
      assert.deepEqual([m.currentWeek, m.shoppingDate, m.weekLabel], ['2027-02-01', '2027-02-01', 'Mon Feb 1 - Fri Feb 5, 2027']);
      assert.deepEqual(await byDay(), { 'Monday, February 1': 'Tacos', 'Tuesday, February 2': 'Ragu', 'Wednesday, February 3': 'Satay' });
      assert.equal(m.files.menu, 'menus/2027-02-01-menu.md');
      assert.equal(await menu(w.weekDate), undefined);
      assert.match(await list('2027-02-01'), /^# Shopping List — February 1\n/);
      const { names, ...moved } = (await req('GET', '/api/cart?week=2027-02-01')).body;
      assert.deepEqual(moved, cart);
      assert.equal((await req('GET', `/api/cart?week=${w.weekDate}`)).body, null);
      assert.equal((await app.pool.query('SELECT week_date FROM shopping_audits')).rows[0].week_date, '2027-02-01');
    });

    test('moves into a new year', async () => {
      await load(week('2026-12-21', 'Mon Dec 21 - Fri Dec 25, 2026', ['December 21', 'December 22', 'December 23']));
      assert.equal((await move('2026-12-21', '2027-01-04')).status, 200);
      assert.deepEqual(Object.keys(await byDay()), ['Monday, January 4', 'Tuesday, January 5', 'Wednesday, January 6']);
      assert.equal((await manifest()).weekLabel, 'Mon Jan 4 - Fri Jan 8, 2027');
    });

    test('a label that spans New Year keeps the right weekdays', { todo: 'the start date is read with the end date’s year' }, async () => {
      await load(week('2026-12-28', 'Mon Dec 28 - Fri Jan 1, 2027', ['December 28', 'December 29', 'December 30']));
      await move('2026-12-28', '2027-01-04');
      assert.equal((await manifest()).weekLabel, 'Mon Jan 4 - Fri Jan 8, 2027');
    });

    test('the menu text shows the new dates', { todo: 'only the meal cards and list are re-dated' }, async () => {
      const w = await load();
      await move(w.weekDate, '2027-02-01');
      const md = await menu('2027-02-01');
      assert.match(md, /\*\(Monday, February 1\)\*/);
      assert.doesNotMatch(md, /January/);
    });

    test('refuses to overwrite another week or move one that is missing', async () => {
      const w = await load();
      await req('POST', '/api/import-week', week('2027-02-01', 'x', ['February 1', 'February 2', 'February 3']));
      assert.equal((await move(w.weekDate, '2027-02-01')).status, 409);
      assert.equal((await move('2020-01-06', '2020-01-13')).status, 404);
      assert.equal(await menu(w.weekDate), w.menuMd);
    });

    test('"Fix dates" shifts the labels and leaves the week where it is', async () => {
      const w = await load();
      const r = await req('POST', '/api/recompute-dates', { weekDate: w.weekDate, fromDate: '2027-01-18' });
      assert.equal(r.status, 200);
      const m = await manifest();
      assert.deepEqual([m.currentWeek, m.weekLabel, m.meals[0].day], [w.weekDate, 'Mon Feb 1 - Fri Feb 5, 2027', 'Monday, February 1']);
    });
  });

  describe('changing which day a meal is on', () => {
    test('swapping two days swaps the cards and the menu text', async () => {
      const w = await load();
      assert.equal((await req('POST', '/api/swap-meal-days', { weekDate: w.weekDate, dayA: 'Monday', dayB: 'Wednesday' })).status, 200);
      assert.deepEqual(await byDay(), { 'Monday, January 25': 'Satay', 'Tuesday, January 26': 'Ragu', 'Wednesday, January 27': 'Tacos' });
      const md = await menu(w.weekDate);
      for (const s of ['**Satay** *(Monday, January 25)*', '**Satay** *(MON, January 25)*', '**Tacos** *(Wednesday, January 27)*', '**Tacos** *(WED, January 27)*', '**Ragu** *(Tuesday, January 26)*']) {
        assert.ok(md.includes(s), `${s} missing from:\n${md}`);
      }
    });

    test('moving a meal to an empty day keeps the week in order', async () => {
      const w = await load();
      const r = await req('POST', '/api/swap-meal-days', { weekDate: w.weekDate, dayA: 'Monday', dayB: 'Friday', dayBFull: 'Friday, January 29' });
      assert.equal(r.status, 200);
      assert.deepEqual((await manifest()).meals.map(m => [m.name, m.day]),
        [['Ragu', 'Tuesday, January 26'], ['Satay', 'Wednesday, January 27'], ['Tacos', 'Friday, January 29']]);
      assert.ok((await menu(w.weekDate)).includes('**Tacos** *(Friday, January 29)*'));
    });

    test('rotating three meals lands each on its own day', async () => {
      const w = await load();
      const days = w.meals.map(m => m.day);
      const meals = w.meals.map((m, i) => ({ ...m, day: days[(i + 1) % 3] }));
      assert.equal((await req('POST', '/api/reorder-meals', { weekDate: w.weekDate, meals })).status, 200);
      assert.deepEqual((await manifest()).meals, meals);
      const md = await menu(w.weekDate);
      for (const m of meals) assert.ok(md.includes(`**${m.name}** *(${m.day})*`), `${m.name} missing from:\n${md}`);
    });
  });

  describe('editing the list', () => {
    test('renaming an item updates the list, X-Ray and menu', async () => {
      const w = await load();
      const r = await req('PATCH', '/api/rename-list-item', { weekDate: w.weekDate, oldName: 'Eggplant', newName: 'Zucchini' });
      assert.deepEqual(r.body.updated, ['shopping_list']);
      assert.match(await list(w.weekDate), /- Zucchini — Satay — \$4\.00/);
      await req('PATCH', '/api/rename-list-item', { weekDate: w.weekDate, oldName: 'Rice vinegar', newName: 'Mirin' });
      assert.match(await menu(w.weekDate), /Rice and Mirin/);
      assert.deepEqual((await req('GET', '/meals-ingredients.json')).body.meals[0].pantry, ['Mirin']);
    });

    test('renaming "Rice" leaves "Rice vinegar" alone', async () => {
      const w = await load();
      await req('PATCH', '/api/rename-list-item', { weekDate: w.weekDate, oldName: 'Rice', newName: 'Quinoa' });
      const md = await list(w.weekDate);
      assert.match(md, /- Quinoa — Tacos/);
      assert.match(md, /- Rice vinegar — Satay/);
      assert.match(await menu(w.weekDate), /Quinoa and Rice vinegar/);
      const [meal] = (await req('GET', '/meals-ingredients.json')).body.meals;
      assert.deepEqual([meal.buy_these, meal.pantry], [['Quinoa'], ['Rice vinegar']]);
    });

    test('renaming an item that is also in a meal name leaves the meal alone', async () => {
      const w = JAN();
      w.shoppingListMd += '\n- Tacos — Tacos — $1.00';
      await load(w);
      await req('PATCH', '/api/rename-list-item', { weekDate: w.weekDate, oldName: 'Tacos', newName: 'Taco shells' });
      assert.match(await list(w.weekDate), /- Taco shells — Tacos/);
      assert.ok((await menu(w.weekDate)).includes('**Tacos** *('));
    });

    test('an item can be moved to another store, new or existing', async () => {
      const w = await load({ ...JAN(), shoppingListMd: '## Shopping List by Trip\n\n### Corner shop\n- Rice (1 bag)\n- Eggplant (2)\n\n### Market\n- Limes (4)' });
      const move = (name, store) => req('PATCH', '/api/set-item-store', { weekDate: w.weekDate, name, store });
      assert.equal((await move('Eggplant', 'market')).body.updated, true);
      assert.match(await list(w.weekDate), /### Market\n- Eggplant \(2\)\n- Limes/);
      assert.equal((await move('Rice', 'New place')).body.updated, true);
      assert.match(await list(w.weekDate), /### New place\n- Rice \(1 bag\)$/);
      assert.equal((await move('Unicorn', 'Market')).status, 404);
    });

    test('an X-Ray item moves to the pantry and back', async () => {
      await load();
      const move = async direction => (await req('PATCH', '/api/xray-move', { mealIdx: 0, item: 'Rice', direction })).body.meal;
      assert.deepEqual((await move('toPantry')).pantry, ['Rice vinegar', 'Rice']);
      assert.deepEqual((await move('toList')).buy_these, ['Rice']);
    });
  });

  describe('spend totals', () => {
    test('receipts add up by store, and the checklist never overwrites them', async () => {
      await reset();
      const post = body => req('POST', '/api/audits', { week: '2027-01-25', ...body });
      const saved = async () => (await app.pool.query('SELECT data FROM shopping_audits')).rows[0].data;
      await post({ budget: 50, budget_item_count: 5, checklist_total: 20, item_count: 2 });
      assert.equal((await saved()).variance, -30);
      await post({ store: 'Market', receipt_amount: 30.5 });
      await post({ store: 'Corner shop', receipt_amount: 25 });
      await post({ store: 'Market', receipt_amount: 30.25 }); // corrects the first entry
      let d = await saved();
      assert.deepEqual([d.actual, d.variance, d.by_store], [55.25, 5.25, { Market: 30.25, 'Corner shop': 25 }]);
      await post({ budget: 60, budget_item_count: 6, checklist_total: 40, item_count: 4 });
      d = await saved();
      assert.deepEqual([d.actual, d.variance, d.checklist_total], [55.25, -4.75, 40]);
    });
  });

  describe('finding past meals', () => {
    test('search finds meals from imported weeks, newest first, with their steps', async () => {
      const stew = (day, steps) => `**Zebra Stew** *(${day})*\n\n**Cooking Overview**\n\n${steps}\n\n**Tacos** *(Tuesday)*\n\nFold.`;
      await load({ ...JAN(), menuMd: stew('Monday, January 25', '1. Simmer.') });
      await req('POST', '/api/import-week', { ...FEB(), menuMd: stew('Monday, February 1', '1. Simmer longer.') });
      const search = async q => (await req('GET', `/api/search-past-meals?q=${q}`)).body.results;
      assert.deepEqual(await search('ZEBRA'), [
        { title: 'Zebra Stew', weekDate: '2027-02-01', cookingSteps: '1. Simmer longer.' },
        { title: 'Zebra Stew', weekDate: '2027-01-25', cookingSteps: '1. Simmer.' },
      ]);
      assert.equal((await search('tacos'))[0].cookingSteps, null);
      assert.deepEqual(await search('unicorn'), []);
      assert.deepEqual(await search('z'), []);
    });
  });

  // Last: if this breaks, it leaves the server in a state that breaks later tests.
  test('a rejected "Fix dates" does not lose the next save', async () => {
    await load();
    assert.equal((await req('POST', '/api/recompute-dates', { weekDate: '2020-01-06', fromDate: '2020-01-13' })).status, 404);
    assert.equal((await req('PUT', '/api/item-prices', { name: 'Canary', price: 1, unit: 'each' })).status, 200);
    const { rows } = await app.pool.query("SELECT 1 FROM item_prices WHERE name = 'canary'");
    assert.equal(rows.length, 1, 'the server said it saved, but nothing was written');
  });
});
