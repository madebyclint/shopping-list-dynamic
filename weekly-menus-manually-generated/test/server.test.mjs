// Integration test: actually boots server.mjs as a child process (no DB
// credentials — same as a fresh clone with no .env.local) and hits it over
// HTTP, the way a real client does. Catches startup crashes (a bad import,
// a syntax error, a route that throws before the first request) that a
// unit test importing individual functions would never see.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3999; // fixed, unlikely-used port; avoids a port-discovery race
const BASE = `http://localhost:${PORT}`;

let child;

before(async () => {
  // No DB env overrides here: server.mjs's DB routes are lazy (pg.Pool only
  // connects on first query), and none of the routes this test hits touch
  // the DB, so it doesn't matter whether DATABASE_URL resolves to a real
  // value (via ../.env.local, same fallback server.mjs uses) or nothing.
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    if (child.exitCode !== null) {
      throw new Error(`server.mjs exited early (code ${child.exitCode}):\n${out}`);
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`server.mjs did not respond on ${BASE}/health within 10s:\n${out}`);
});

after(() => {
  child?.kill();
});

test('GET /health returns ok', async () => {
  const res = await fetch(`${BASE}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
});

test('GET /api/meta returns a version string', async () => {
  const res = await fetch(`${BASE}/api/meta`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(typeof body.version, 'string');
  assert.ok(body.version.length > 0);
});

test('GET / serves the app shell', async () => {
  const res = await fetch(`${BASE}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Brooklyn Kitchen/);
});

test('a nonexistent API route returns 404, not a crash', async () => {
  const res = await fetch(`${BASE}/api/does-not-exist`);
  assert.equal(res.status, 404);
});
