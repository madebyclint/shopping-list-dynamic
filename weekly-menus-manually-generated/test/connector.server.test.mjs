// The Claude connector: signing in, the weekly shopping tools, events and
// pantry, against a throwaway Postgres (see test-helpers/app.mjs).
// Tests marked `todo` describe bugs that still exist; delete the `todo` when fixed.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { startApp, seedWeek, connectMcp, requester, skipReason, MCP_TOKEN } from '../test-helpers/app.mjs';

const WEEK = '2027-01-25';
const LIST = 'PRODUCE\n- Grapes — Ragu — $7.00\n- Eggplant — Satay — $6.00\n- Limes — Tacos — $2.00';

describe('connector', { skip: skipReason }, () => {
  let app, mcp, call, req;
  before(async () => {
    app = await startApp();
    await seedWeek(app.pool, WEEK, LIST);
    mcp = await connectMcp(app);
    // A tool error always fails the test, so a mistyped argument can't pass unnoticed.
    call = async (name, args) => {
      const r = await mcp.call(name, args);
      assert.ok(!r.isError, `${name}: ${r.text}`);
      return r;
    };
    req = requester(app);
  });
  after(async () => { await mcp?.close(); await app?.stop(); });
  // Without `names`, which the server adds to say which items the positions mean.
  const cart = async key => {
    const { names, ...state } = (await req('GET', `/api/cart?week=${encodeURIComponent(key)}`)).body || {};
    return names || Object.keys(state).length ? state : null;
  };

  describe('signing in', () => {
    const redirect = 'https://claude.ai/api/mcp/auth_callback';
    const form = (url, body) => fetch(app.base + url, { method: 'POST', redirect: 'manual', body: new URLSearchParams(body) });
    const initialize = token => fetch(`${app.base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    });
    const register = async () => (await req('POST', '/register', {
      client_name: 'test', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], token_endpoint_auth_method: 'none',
    })).body.client_id;
    const authorize = (client_id, verifier, token) => form('/authorize', {
      client_id, redirect_uri: redirect, response_type: 'code', state: 'xyz', token,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    const signIn = async () => {
      const client_id = await register();
      const verifier = randomBytes(32).toString('hex');
      const to = new URL((await authorize(client_id, verifier, MCP_TOKEN)).headers.get('location'));
      assert.equal(to.searchParams.get('state'), 'xyz');
      return { client_id, verifier, code: to.searchParams.get('code') };
    };
    const exchange = ({ client_id, code }, code_verifier) => form('/token', { grant_type: 'authorization_code', client_id, code, code_verifier, redirect_uri: redirect });

    test('a wrong access token gets the form back and no code', async () => {
      const r = await authorize(await register(), 'v', 'wrong');
      assert.equal(r.status, 401);
      assert.equal(r.headers.get('location'), null);
      assert.match(await r.text(), /Incorrect token/);
    });

    test('a code works once, and only with its verifier', async () => {
      const s = await signIn();
      assert.equal((await exchange(s, 'not-the-verifier')).status, 400);
      const r = await exchange(s, s.verifier);
      assert.equal(r.status, 200);
      assert.equal((await initialize((await r.json()).access_token)).status, 200);
      assert.equal((await exchange(s, s.verifier)).status, 400);
    });

    test('refreshing gives a working token; an expired or made-up one is refused', async () => {
      const s = await signIn();
      const first = await (await exchange(s, s.verifier)).json();
      const refresh = t => form('/token', { grant_type: 'refresh_token', client_id: s.client_id, refresh_token: t });
      const second = await (await refresh(first.refresh_token)).json();
      assert.equal((await initialize(second.access_token)).status, 200);
      assert.equal((await refresh(first.refresh_token)).status, 200, 'a retry within the grace period must work');
      await app.pool.query("UPDATE oauth_tokens SET expires_at = NOW() - INTERVAL '1 minute' WHERE token = ANY($1)", [[first.refresh_token, first.access_token]]);
      assert.equal((await refresh(first.refresh_token)).status, 400);
      assert.equal((await initialize(first.access_token)).status, 401);
      assert.equal((await initialize('made-up')).status, 401);
    });
  });

  describe('this week', () => {
    test('add_shopping_item adds once and keeps what is already checked', async () => {
      await req('POST', '/api/cart', { week: WEEK, state: { v: 1, c: [0], s: [1], x: [] } });
      assert.equal((await call('add_shopping_item', { name: 'Paper towels', qty: 2, price: 3 })).added, true);
      assert.equal((await call('add_shopping_item', { name: 'paper towels' })).where, 'extras');
      assert.equal((await call('add_shopping_item', { name: 'Grapes' })).where, 'shopping_list');
      const s = await cart(WEEK);
      assert.deepEqual([s.c, s.s, s.x], [[0], [1], [{ n: 'Paper towels', p: 3, st: '', qty: 2 }]]);
      assert.deepEqual((await call('get_this_week')).adHocItems, [{ name: 'Paper towels', qty: 2, price: 3, status: 'unmarked' }]);
    });

    test('update_shopping_item checks off an added item', async () => {
      assert.equal((await call('update_shopping_item', { name: 'paper towels', action: 'check' })).updated, true);
      assert.equal((await cart(WEEK)).x[0].st, 'c');
      assert.equal((await call('update_shopping_item', { name: 'Grapes', action: 'check' })).updated, false);
    });

    test('edit_shopping_list_item changes only the named planned item', async () => {
      await call('edit_shopping_list_item', { name: 'eggplant', action: 'check', price: 5 });
      let s = await cart(WEEK);
      assert.deepEqual([s.c, s.s, s.prices], [[0, 1], [], { 1: 5 }]);
      await call('edit_shopping_list_item', { name: 'Eggplant', action: 'unmark' });
      s = await cart(WEEK);
      assert.deepEqual([s.c, s.s], [[0], []]);
      assert.equal((await call('edit_shopping_list_item', { name: 'Unicorn', action: 'check' })).updated, false);
    });

    test('changes made at the same moment are all kept', async () => {
      const empty = { v: 1, c: [], s: [], x: [] };
      await req('POST', '/api/cart', { week: WEEK, state: empty });
      const names = ['Ice', 'Tea', 'Soap', 'Foil', 'Salt'];
      await Promise.all([
        ...names.map(name => call('add_shopping_item', { name })),
        call('edit_shopping_list_item', { name: 'Eggplant', action: 'check' }),
        req('POST', '/api/cart', { week: WEEK, base: empty, state: { ...empty, c: [0] } }),
      ]);
      const s = await cart(WEEK);
      assert.deepEqual([[...s.c].sort(), s.x.map(x => x.n).sort()], [[0, 1], [...names].sort()]);
    });

    test('each save has a higher revision, and a page without `base` (before 1.0.111) still saves', async () => {
      const rev = async () => Number((await fetch(`${app.base}/api/cart?week=${WEEK}`)).headers.get('x-checklist-rev'));
      const first = await rev();
      const { body } = await req('POST', '/api/cart', { week: WEEK, state: { v: 1, c: [1], s: [], x: [] } });
      assert.ok(body.rev > first && body.rev === await rev());
      assert.deepEqual([(await cart(WEEK)).c, body.state.c], [[1], [1]]);
      assert.equal((await fetch(`${app.base}/api/cart?week=nothing-here`)).headers.get('x-checklist-rev'), '0');
    });

    test('update_this_week changes only the fields it is given', async () => {
      const before = await call('get_this_week');
      assert.deepEqual((await call('update_this_week', { weekLabel: 'New label' })).changedFields, ['weekLabel']);
      const { weekLabel, ...rest } = await call('get_this_week');
      const { weekLabel: _old, ...restBefore } = before;
      assert.equal(weekLabel, 'New label');
      assert.deepEqual(rest, restBefore);
    });

    describe('when the list is rewritten', () => {
      const before = { v: 1, c: [0], s: [1], x: [{ n: 'Ice', p: 1, st: 'c' }], qtys: { 0: 2 }, prices: { 0: 7 }, notes: { 0: 'red' } };
      const store = LIST_MD => app.pool.query('UPDATE shopping_lists SET content_md = $1 WHERE week_date = $2', [LIST_MD, WEEK]);
      const marked = async () => {
        const { names, ...s } = (await req('GET', `/api/cart?week=${WEEK}`)).body;
        const by = o => Object.fromEntries(Object.entries(o || {}).map(([i, v]) => [names[i], v]));
        return { c: s.c.map(i => names[i]), s: s.s.map(i => names[i]), qtys: by(s.qtys), prices: by(s.prices), notes: by(s.notes), x: s.x };
      };
      const same = { c: ['grapes'], s: ['eggplant'], qtys: { grapes: 2 }, prices: { grapes: 7 }, notes: { grapes: 'red' }, x: before.x };
      const TRIP = '# List\n\n## Shopping List by Trip\n\n### Aldi\n- Grapes (1 lb)\n- Eggplant\n- Limes\n\n### Target\n- Foil';
      beforeEach(async () => { await store(LIST); await req('POST', '/api/cart', { week: WEEK, state: before }); });
      after(() => store(LIST));

      test('Claude adding an item above moves the marks with their items', async () => {
        await call('update_this_week', { shoppingListMd: LIST.replace('- Grapes', '- Apples — Ragu — $1.00\n- Grapes') });
        assert.deepEqual(await marked(), same);
        assert.deepEqual((await cart(WEEK)).c, [1]);
      });

      test('a removed item loses its mark, and nothing else takes it', async () => {
        await call('update_this_week', { shoppingListMd: LIST.replace(/- Grapes.*\n/, '') });
        assert.deepEqual(await marked(), { c: [], s: ['eggplant'], qtys: {}, prices: {}, notes: {}, x: before.x });
      });

      test('moving an item to another store, from Claude or the app', async () => {
        await store(TRIP);
        await call('set_item_store', { name: 'Grapes', store: 'Target' });
        assert.deepEqual(await marked(), same);
        assert.notDeepEqual((await cart(WEEK)).c, [0], 'Grapes should have moved');
        assert.equal((await req('PATCH', '/api/set-item-store', { weekDate: WEEK, name: 'Eggplant', store: 'Costco' })).status, 200);
        assert.deepEqual(await marked(), same);
      });

      test('two items moved at once both move', async () => {
        await store(TRIP);
        await Promise.all([call('set_item_store', { name: 'Grapes', store: 'Target' }), call('set_item_store', { name: 'Limes', store: 'Costco' })]);
        const { shoppingListMd } = await call('get_this_week');
        assert.match(shoppingListMd, /### Target[^#]*Grapes/);
        assert.match(shoppingListMd, /### Costco[^#]*Limes/);
        assert.deepEqual(await marked(), same);
      });

      test('a renamed item keeps its marks', async () => {
        await req('PATCH', '/api/rename-list-item', { weekDate: WEEK, oldName: 'Grapes', newName: 'Red grapes' });
        const m = await marked();
        assert.deepEqual([m.c, m.notes], [['red grapes'], { 'red grapes': 'red' }]);
      });

      test('a save from a phone still showing the old list goes to the right items', async () => {
        const old = (await req('GET', `/api/cart?week=${WEEK}`)).body;
        await call('update_this_week', { shoppingListMd: LIST.replace('- Grapes', '- Apples — Ragu — $1.00\n- Grapes') });
        await req('POST', '/api/cart', { week: WEEK, base: old, state: { ...old, c: [0, 2] } }); // Limes, on the old list
        assert.deepEqual((await marked()).c, ['grapes', 'limes']);
      });

      test('the names are not stored', async () => {
        const { rows } = await app.pool.query('SELECT state FROM cart_state WHERE week_key = $1', [WEEK]);
        assert.equal(rows[0].state.names, undefined);
      });
    });

    test('get_meal_history lists the latest six weeks from the saved menus', async () => {
      const saved = (await app.pool.query('SELECT week_date, content_md FROM weekly_menus')).rows;
      const add = (d, md) => app.pool.query('INSERT INTO weekly_menus (week_date, content_md) VALUES ($1, $2) ON CONFLICT (week_date) DO UPDATE SET content_md = EXCLUDED.content_md', [d, md]);
      for (let i = 1; i <= 7; i++) await add(`2027-04-0${i}`, `## Deeper View\n\n**🍲 Stew ${i}** *(Monday)*\n\n**Ingredients Used**\n\n- Salt *(a pinch)*\n\n**Cooking Overview**\n\n1. Simmer.\n\n**Pie ${i}** *(Tuesday, FAST)*\nBake.`);
      const { recentMeals, recentWeeks, houseRulesMd } = await call('get_meal_history');
      assert.deepEqual(recentWeeks.map(w => w.weekDate), [7, 6, 5, 4, 3, 2].map(i => `2027-04-0${i}`));
      assert.deepEqual(recentWeeks[0].meals, ['🍲 Stew 7', 'Pie 7']);
      assert.equal(recentMeals.length, 12);
      assert.ok(houseRulesMd);
      // The app's Generate Prompt avoids the same meals.
      assert.deepEqual((await req('GET', '/api/generate-prompt')).body.recentMeals, recentMeals);
      await app.pool.query('DELETE FROM weekly_menus WHERE NOT week_date = ANY($1)', [saved.map(r => r.week_date)]);
    });
  });

  describe('events', () => {
    let id;
    test('create, list and check items off', async () => {
      const r = await call('create_event', { name: 'Test feast', date: '2027-02-06', shoppingListMd: LIST });
      id = (await req('GET', '/api/special-events')).body.events.find(e => e.name === 'Test feast')?.id;
      assert.ok(id, JSON.stringify(r));
      await call('update_event_checklist_item', { eventId: id, name: 'Grapes', action: 'check', note: 'red' });
      await call('add_event_checklist_item', { eventId: id, name: 'Ice' });
      const s = await cart(`event:${id}`);
      assert.deepEqual([s.c, s.notes, s.x.map(x => x.n)], [[0], { 0: 'red' }, ['Ice']]);
    });

    test('checks and notes follow their items when the list is rewritten', async () => {
      await call('update_event', { eventId: id, updates: { shoppingListMd: LIST.replace('- Grapes', '- Apples — Ragu — $1.00\n- Grapes') } });
      const s = await cart(`event:${id}`);
      assert.deepEqual([s.c, s.notes, s.x.map(x => x.n)], [[1], { 1: 'red' }, ['Ice']]);
    });

    test('renaming an event item changes the event, not this week', async () => {
      const week = async () => (await app.pool.query('SELECT content_md FROM shopping_lists WHERE week_date = $1', [WEEK])).rows[0].content_md;
      const before = [await week(), (await req('GET', '/meals-ingredients.json')).body];
      await call('update_event', { eventId: id, updates: { xray: { meals: [{ name: 'Ragu', buy_these: ['Grapes'], pantry: [] }] } } });
      const rename = (oldName, newName) => req('PATCH', '/api/rename-list-item', { weekDate: `event:${id}`, oldName, newName });
      assert.deepEqual((await rename('Grapes', 'Red grapes')).body.updated, ['shopping_list', 'xray']);
      const ev = (await req('GET', `/api/special-events/${id}`)).body;
      assert.match(JSON.stringify(ev), /- Red grapes —.*"Red grapes"/);
      const s = await cart(`event:${id}`);
      assert.deepEqual([s.c, s.notes], [[1], { 1: 'red' }]);
      assert.deepEqual([await week(), (await req('GET', '/meals-ingredients.json')).body], before);
      assert.equal((await req('PATCH', '/api/rename-list-item', { weekDate: 'event:99999', oldName: 'a', newName: 'b' })).status, 404);
    });

    test('an event never touches the weekly checklist', async () => {
      const before = await cart(WEEK);
      await call('update_event_checklist_item', { eventId: id, name: 'Limes', action: 'skip' });
      assert.deepEqual((await cart(`event:${id}`)).s, [3]);
      assert.deepEqual(await cart(WEEK), before);
    });

    test('delete removes it', async () => {
      await call('delete_event', { eventId: id });
      assert.equal((await req('GET', `/api/special-events/${id}`)).status, 404);
      assert.equal(await cart(`event:${id}`), null);
    });
  });

  describe('pantry recipes', () => {
    test('create, update and delete from Claude and from the app', async () => {
      const all = async () => (await req('GET', '/api/pantry-recipes')).body.recipes;
      await call('add_pantry_recipe', { name: 'Chili oil', category: 'Condiment', ingredients: [{ name: 'chilies', amount: '1 cup' }], notes: 'hot' });
      let [r] = await all();
      assert.deepEqual([r.name, r.notes, r.ingredients], ['Chili oil', 'hot', [{ name: 'chilies', amount: '1 cup' }]]);
      await call('update_pantry_recipe', { name: 'chili oil', updates: { notes: 'very hot' } });
      [r] = await all();
      assert.deepEqual([r.notes, r.category], ['very hot', 'Condiment']);
      await call('delete_pantry_recipe', { name: 'Chili oil' });
      assert.deepEqual(await all(), []);

      const { status, body } = await req('POST', '/api/pantry-recipes', { name: 'Yogurt' });
      assert.equal(status, 201);
      await req('PATCH', `/api/pantry-recipes/${body.recipe.id}`, { mark_made: true });
      assert.ok((await all())[0].last_made);
      await req('DELETE', `/api/pantry-recipes/${body.recipe.id}`);
      assert.deepEqual(await all(), []);
      assert.equal((await req('POST', '/api/pantry-recipes', { name: ' ' })).status, 400);
    });
  });

  // Last: it replaces the week the tests above use.
  test('import_new_week starts the new week and moves the old one to Last Week', async () => {
    const before = await call('get_this_week');
    const r = await call('import_new_week', {
      weekDate: '2027-03-01', weekLabel: 'March week', menuMd: '# A March menu', shoppingListMd: LIST,
      meals: [{ name: 'Soup', day: 'Monday, March 1', emoji: '🍲' }],
    });
    assert.equal(r.weekDate, '2027-03-01');
    const { body } = await req('GET', '/data.json');
    assert.deepEqual([body.currentWeek, body.lastWeek.currentWeek, body.lastWeek.weekLabel], ['2027-03-01', WEEK, before.weekLabel]);
  });
});
