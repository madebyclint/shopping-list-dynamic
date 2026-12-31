// Boots server.mjs against a throwaway Postgres cluster created in a temp
// folder, so tests can write freely. It never reads DATABASE_URL or
// ../.env.local, both of which can point at production.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MCP_TOKEN = 'throwaway-test-token';

function findPgBin() {
  const debian = '/usr/lib/postgresql';
  const dirs = [
    ...(process.env.PATH || '').split(path.delimiter),
    ...(existsSync(debian) ? readdirSync(debian).map(v => path.join(debian, v, 'bin')) : []),
  ];
  return dirs.find(d => existsSync(path.join(d, 'initdb')) && existsSync(path.join(d, 'pg_ctl')));
}

const pgBin = findPgBin();
// Skip on a machine without Postgres, but never silently in CI.
export const skipReason = pgBin || process.env.CI ? false : 'Postgres is not installed (needs initdb and pg_ctl)';

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

export async function startApp({ env = {} } = {}) {
  if (!pgBin) throw new Error('Postgres is not installed (needs initdb and pg_ctl)');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bk-test-'));
  const data = path.join(dir, 'data');
  const run = (cmd, args) => execFileSync(path.join(pgBin, cmd), args, { stdio: 'ignore', env: { ...process.env, LC_ALL: 'C' } });
  let child, pool, pgStarted = false;

  const stop = async () => {
    if (child && child.exitCode === null) {
      const exited = new Promise(r => child.once('exit', r));
      child.kill();
      await exited;
    }
    await pool?.end();
    if (pgStarted) run('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']);
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    const pgPort = await freePort();
    run('initdb', ['-D', data, '-U', 'test', '-A', 'trust', '-E', 'UTF8']);
    run('pg_ctl', ['-D', data, '-w', '-l', path.join(dir, 'pg.log'),
      '-o', `-p ${pgPort} -c listen_addresses=127.0.0.1 -c unix_socket_directories=''`, 'start']);
    pgStarted = true;
    const url = `postgres://test@127.0.0.1:${pgPort}/postgres`;
    pool = new pg.Pool({ connectionString: url });
    pool.on('error', () => {});

    // The table as it was before units existed, so startup exercises the migration.
    await pool.query(`CREATE TABLE item_prices (name TEXT PRIMARY KEY, price NUMERIC NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      INSERT INTO item_prices (name, price) VALUES ('ground beef', 30)`);

    const port = await freePort();
    const base = `http://localhost:${port}`;
    let out = '';
    child = spawn(process.execPath, ['server.mjs'], {
      cwd: APP_DIR,
      env: { ...process.env, PORT: String(port), PUBLIC_URL: base, DATABASE_URL: url, POSTGRES_URL: url,
        DATABASE_SSL: 'off', MCP_ACCESS_TOKENS: `test:${MCP_TOKEN}`, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });

    const deadline = Date.now() + 15_000;
    for (;;) {
      // The server listens before its tables exist, so also wait for initDb()'s last step.
      const listening = await fetch(`${base}/health`).then(r => r.ok, () => false);
      const { rows } = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'item_prices' AND column_name = 'unit'");
      if (listening && rows.length) break;
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`server.mjs did not start:\n${out}`);
      await new Promise(r => setTimeout(r, 100));
    }
    return { base, pool, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

export async function seedWeek(pool, weekDate, listMd) {
  const manifest = {
    currentWeek: weekDate, weekLabel: 'Test week', meals: [],
    files: { menu: `menus/${weekDate}-menu.md`, shoppingList: `shopping-lists/${weekDate}-shopping-list.md` },
  };
  await pool.query('INSERT INTO manifest (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data', [manifest]);
  await pool.query('INSERT INTO weekly_menus (week_date, content_md) VALUES ($1, $2)', [weekDate, '# Test menu']);
  await pool.query('INSERT INTO shopping_lists (week_date, content_md) VALUES ($1, $2)', [weekDate, listMd]);
}

// The page's CDN scripts, stubbed: these tests need neither markdown nor charts.
export const stubCdn = target => target.route('https://cdn.jsdelivr.net/**', r => r.fulfill({
  contentType: 'text/javascript', body: r.request().url().includes('marked') ? 'window.marked = { parse: t => t };' : '',
}));

// Claude's side of the connector, signed in with the test token.
export async function connectMcp(app) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${app.base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${MCP_TOKEN}` } },
  }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    return r.isError ? { isError: true, text } : JSON.parse(text);
  };
  return { client, call, close: () => client.close() };
}

// JSON request → { status, body }.
export const requester = app => async (method, url, body) => {
  const r = await fetch(app.base + url, {
    method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  });
  const text = await r.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch {}
  return { status: r.status, body: parsed };
};
