// Saved prices end to end: the REST routes and the MCP connector tools, against
// a throwaway Postgres (see test-helpers/app.mjs).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startApp, skipReason, MCP_TOKEN } from '../test-helpers/app.mjs';

describe('item prices', { skip: skipReason }, () => {
  let app, mcp;

  before(async () => {
    app = await startApp();
    mcp = new Client({ name: 'test', version: '1.0.0' });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${app.base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${MCP_TOKEN}` } },
    }));
  });
  after(async () => {
    await mcp?.close();
    await app?.stop();
  });

  const put = body => fetch(`${app.base}/api/item-prices`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const saved = async key => (await (await fetch(`${app.base}/api/item-prices/details`)).json()).find(p => p.key === key);
  const call = async (name, args) => {
    const r = await mcp.callTool({ name, arguments: args });
    const text = r.content[0].text;
    return r.isError ? { isError: true, text } : JSON.parse(text);
  };

  test('prices saved before units existed survive the migration with no unit', async () => {
    const row = await saved('ground beef');
    assert.equal(row.price, 30);
    assert.equal(row.unit, null);
  });

  test('PUT saves a price and unit under the normalized name', async () => {
    assert.equal((await put({ name: 'Red Grapes (2 lb)', price: 3.5, unit: 'lbs' })).status, 200);
    const row = await saved('red grapes');
    assert.deepEqual([row.name, row.price, row.unit], ['Red Grapes', 3.5, 'lb']);
  });

  test('PUT without a unit keeps the existing one', async () => {
    await put({ name: 'red grapes', price: 4 });
    const row = await saved('red grapes');
    assert.deepEqual([row.price, row.unit], [4, 'lb']);
  });

  test('PUT rejects bad input', async () => {
    for (const body of [{ name: '', price: 1 }, { name: '!!!', price: 1 }, { name: 'x' }, { name: 'x', price: '' }, { name: 'x', price: -1 }, { name: 'x', price: 'abc' }]) {
      assert.equal((await put(body)).status, 400, JSON.stringify(body));
    }
  });

  test('GET /api/item-prices keeps its name → number shape for cached clients', async () => {
    const map = await (await fetch(`${app.base}/api/item-prices`)).json();
    assert.equal(map['red grapes'], 4);
  });

  test('DELETE clears a price, then 404s', async () => {
    await put({ name: 'half & half', price: 5, unit: 'each' });
    const url = `${app.base}/api/item-prices/${encodeURIComponent('half half')}`;
    assert.equal((await fetch(url, { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(url, { method: 'DELETE' })).status, 404);
  });

  test('the connector requires a token', async () => {
    const r = await fetch(`${app.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401);
  });

  test('set_item_prices creates, resets and changes units in one call', async () => {
    const r = await call('set_item_prices', { items: [
      { name: 'Ground beef', price: 6.99, unit: 'lb' },
      { name: 'Eggplant', price: 2.5 },
      { name: 'Red grapes', unit: 'bags' },
    ] });
    assert.equal(r.updated, true);
    assert.deepEqual(r.items.map(i => [i.price, i.unit, i.created]),
      [[6.99, 'lb', false], [2.5, 'each', true], [4, 'bag', false]]);
    assert.equal((await saved('ground beef')).price, 6.99);
  });

  test('set_item_prices saves nothing if any item is invalid', async () => {
    const r = await call('set_item_prices', { items: [{ name: 'Eggplant', price: 99 }, { name: 'Beef', unit: 'lb' }] });
    assert.equal(r.isError, true);
    assert.match(r.text, /needs a price/);
    assert.match(r.text, /ground beef/i);
    assert.equal((await saved('eggplant')).price, 2.5);
  });

  test('list_item_prices searches by name', async () => {
    const r = await call('list_item_prices', { search: 'beef' });
    assert.deepEqual(r.items.map(i => i.price), [6.99]);
  });

  test('clear_item_price needs an exact name and suggests near matches', async () => {
    const miss = await call('clear_item_price', { name: 'beef' });
    assert.equal(miss.cleared, false);
    assert.equal(miss.similar.length, 1);
    assert.equal((await call('clear_item_price', { name: 'Ground Beef' })).cleared, true);
    assert.equal(await saved('ground beef'), undefined);
  });
});
