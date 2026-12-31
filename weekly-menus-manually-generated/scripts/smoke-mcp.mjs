#!/usr/bin/env node
// Post-deploy verification for the MCP connector.
//
// Run this against the DEPLOYED url, not localhost. The failure this exists to
// catch was environmental — correct code on a too-old runtime — so a check that
// only ever runs locally cannot see it.
//
//   npm run smoke:mcp                          # production
//   npm run smoke:mcp -- http://localhost:8080  # somewhere else
//
// Token: SMOKE_TOKEN, or the first entry of MCP_ACCESS_TOKENS (label:token).
// Optional: SMOKE_CLIENT_ID, a client registered by `npm run smoke:token`, used
// by step 7 to prove OAuth state survived the redeploy. Step 7 reports SKIP —
// never PASS — when it is absent.

import { createHash, randomBytes } from 'crypto';

const BASE = (process.argv[2] || process.env.SMOKE_BASE_URL
  || 'https://weekly-menus-manually-generated-production.up.railway.app').replace(/\/$/, '');

// Accept either bare form or the `label:token` form that MCP_ACCESS_TOKENS
// uses, from either variable. Pasting the label in by accident is the obvious
// mistake to make when copying the value out of Railway, and it would otherwise
// surface as an unexplained "token rejected" at step 3.
function stripLabel(value) {
  const match = /^([A-Za-z0-9_.-]+):(.+)$/.exec((value || '').trim());
  return match ? match[2] : (value || '').trim();
}

const TOKEN = stripLabel(process.env.SMOKE_TOKEN
  || (process.env.MCP_ACCESS_TOKENS || '').split(',')[0]);

const REDIRECT_URI = 'http://localhost:9999/smoke-callback';
const PROTOCOL_VERSION = '2025-11-25';

let step = 0;
const results = [];

function pass(name, detail) {
  results.push({ name, ok: true });
  console.log(`  ✓ ${++step}. ${name}${detail ? ` — ${detail}` : ''}`);
}
function skip(name, why) {
  results.push({ name, skipped: true });
  console.log(`  ⊘ ${++step}. ${name} — SKIPPED: ${why}`);
}
function fail(name, detail) {
  results.push({ name, ok: false });
  console.error(`  ✗ ${++step}. ${name}`);
  console.error(`\n${detail}\n`);
  console.error(`FAILED against ${BASE}`);
  process.exit(1);
}

// The transport answers with SSE framing (`event: message\ndata: {...}`) unless
// json-only responses are enabled, so accept either shape.
function parseRpc(text) {
  const line = text.split('\n').find(l => l.startsWith('data:'));
  try { return JSON.parse(line ? line.slice(5).trim() : text); } catch { return null; }
}

async function rpc(body, { token, sessionId } = {}) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${token}`,
  };
  if (sessionId) {
    headers['mcp-session-id'] = sessionId;
    headers['mcp-protocol-version'] = PROTOCOL_VERSION;
  }
  const res = await fetch(`${BASE}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { res, text: await res.text() };
}

// Completes register → authorize → token and returns the token payload.
async function oauthDance() {
  const verifier = randomBytes(32).toString('hex');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  const regRes = await fetch(`${BASE}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'brooklyn-kitchen-smoke-test',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const client = await regRes.json().catch(() => ({}));
  if (!regRes.ok || !client.client_id) {
    fail('register', `HTTP ${regRes.status}\n${JSON.stringify(client)}`);
  }

  const authRes = await fetch(`${BASE}/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'smoke',
      token: TOKEN,
    }),
  });
  const location = authRes.headers.get('location');
  if (authRes.status !== 302 || !location) {
    const why = authRes.status === 401
      ? 'the access token was rejected — check SMOKE_TOKEN / MCP_ACCESS_TOKENS'
      : `expected a 302 redirect, got ${authRes.status}`;
    fail('authorize', why);
  }
  const code = new URL(location).searchParams.get('code');
  if (!code) fail('authorize', `no code in redirect: ${location}`);

  const tokRes = await fetch(`${BASE}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
    }),
  });
  const tokens = await tokRes.json().catch(() => ({}));
  if (!tokRes.ok || !tokens.access_token) {
    fail('token exchange', `HTTP ${tokRes.status}\n${JSON.stringify(tokens)}`);
  }
  return { client, tokens };
}

console.log(`\nSmoke-testing ${BASE}\n`);

if (!TOKEN) {
  console.error('No token available. Set SMOKE_TOKEN or MCP_ACCESS_TOKENS.');
  console.error('Locally:  node --env-file=../.env.local scripts/smoke-mcp.mjs\n');
  process.exit(2);
}

// ── 1. Runtime ──────────────────────────────────────────────────────────────
// First because it is the cheapest signal and the likeliest silent breakage.
const metaRes = await fetch(`${BASE}/api/meta`);
if (!metaRes.ok) fail('runtime (/api/meta)', `HTTP ${metaRes.status}`);
const meta = await metaRes.json();
const nodeMajor = Number(String(meta.node || '').replace(/^v/, '').split('.')[0]);
if (!nodeMajor) {
  fail('runtime (/api/meta)', `no node version reported: ${JSON.stringify(meta)}`);
}
if (nodeMajor < 20) {
  fail('runtime (/api/meta)',
    `Node ${meta.node} is too old — the MCP transport needs the global \`crypto\` (Node >= 19).\n`
    + 'OAuth will still work and every initialize will 400. Fix the runtime, not the code.');
}
pass('runtime', `node ${meta.node}, v${meta.version}, deployed ${meta.deployedAt}`);

// ── 2. OAuth discovery ──────────────────────────────────────────────────────
const prmRes = await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
if (!prmRes.ok) fail('oauth discovery', `HTTP ${prmRes.status} — is PUBLIC_URL correct?`);
const prm = await prmRes.json();
if (!prm.authorization_servers?.length) {
  fail('oauth discovery', `no authorization_servers: ${JSON.stringify(prm)}`);
}
pass('oauth discovery', prm.resource);

// ── 3. Full PKCE handshake ──────────────────────────────────────────────────
const { tokens } = await oauthDance();
pass('register → authorize → token', 'access + refresh token issued');

// ── 4. initialize — the step that silently 400'd ────────────────────────────
const init = await rpc({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'smoke', version: '1' } },
}, { token: tokens.access_token });

if (!init.res.ok) {
  fail('initialize', `HTTP ${init.res.status}\n${init.text}`);
}
const sessionId = init.res.headers.get('mcp-session-id');
if (!sessionId) fail('initialize', `200 but no mcp-session-id header\n${init.text}`);
const initRpc = parseRpc(init.text);
if (!initRpc?.result?.protocolVersion) {
  fail('initialize', `unexpected body\n${init.text}`);
}
pass('initialize', `protocol ${initRpc.result.protocolVersion}, session ${sessionId.slice(0, 8)}…`);

await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' },
  { token: tokens.access_token, sessionId });

// ── 5. tools/list ───────────────────────────────────────────────────────────
const EXPECTED_TOOLS = [
  'get_this_week', 'add_shopping_item', 'update_shopping_item', 'get_meal_history',
  'get_planning_notes', 'add_planning_note', 'import_new_week', 'update_this_week',
  'list_events', 'get_event', 'create_event', 'update_event', 'delete_event',
  'get_event_checklist', 'add_event_checklist_item', 'update_event_checklist_item',
  'remove_event_checklist_item', 'get_event_xray', 'move_event_xray_item',
  'list_item_prices', 'set_item_prices', 'clear_item_price',
];
const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' },
  { token: tokens.access_token, sessionId });
const names = (parseRpc(list.text)?.result?.tools || []).map(t => t.name);
const missing = EXPECTED_TOOLS.filter(t => !names.includes(t));
if (missing.length) {
  fail('tools/list', `missing: ${missing.join(', ')}\ngot: ${names.join(', ') || '(none)'}`);
}
pass('tools/list', `${names.length} tools`);

// ── 6. A real read, end to end ──────────────────────────────────────────────
const call = await rpc({
  jsonrpc: '2.0', id: 3, method: 'tools/call',
  params: { name: 'get_this_week', arguments: {} },
}, { token: tokens.access_token, sessionId });
const callRpc = parseRpc(call.text);
if (callRpc?.result?.isError || !callRpc?.result?.content?.[0]?.text) {
  fail('tools/call get_this_week', call.text.slice(0, 600));
}
let weekLabel = '(unparsed)';
try { weekLabel = JSON.parse(callRpc.result.content[0].text).weekLabel || weekLabel; } catch {}
pass('tools/call get_this_week', weekLabel);

// Second read-only call: the events tools share none of get_this_week's code path.
const evCall = await rpc({
  jsonrpc: '2.0', id: 4, method: 'tools/call',
  params: { name: 'list_events', arguments: {} },
}, { token: tokens.access_token, sessionId });
const evRpc = parseRpc(evCall.text);
if (evRpc?.result?.isError || !evRpc?.result?.content?.[0]?.text) {
  fail('tools/call list_events', evCall.text.slice(0, 600));
}
let evCount = '?';
try { evCount = JSON.parse(evRpc.result.content[0].text).events.length; } catch {}
pass('tools/call list_events', `${evCount} events`);

// ── 7. Did OAuth state survive the last redeploy? ───────────────────────────
// The original bug was in-memory OAuth state: a redeploy wiped the registered
// client, so the client_id Claude had stored came back invalid_client and the
// connector broke. Asserting that a client registered before this deploy still
// resolves is the direct test for that.
//
// This deliberately checks the CLIENT, not a refresh token. Refresh tokens
// rotate on use (the old one gets a 2-minute grace expiry), so a stored one
// would pass once and then fail on every later run — a check that breaks itself
// is worse than no check. Create the id with: npm run smoke:token
if (!process.env.SMOKE_CLIENT_ID) {
  skip('cross-deploy client persistence', 'run `npm run smoke:token` and set SMOKE_CLIENT_ID');
} else {
  const probe = new URLSearchParams({
    client_id: process.env.SMOKE_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: createHash('sha256').update('smoke-probe').digest('base64url'),
    code_challenge_method: 'S256',
    state: 'smoke',
  });
  // GET only renders the sign-in form — no code is issued and nothing is spent.
  const res = await fetch(`${BASE}/authorize?${probe}`, { redirect: 'manual' });
  if (res.status === 400) {
    fail('cross-deploy client persistence',
      `invalid_client for ${process.env.SMOKE_CLIENT_ID}\n`
      + 'The registered client did not survive the deploy, so OAuth state is not persisting.\n'
      + 'Claude will show "This connector has a server configuration issue."');
  }
  if (res.status !== 200) {
    fail('cross-deploy client persistence', `expected 200 sign-in form, got ${res.status}`);
  }
  pass('cross-deploy client persistence', 'pre-deploy client_id still resolves');
}

const skipped = results.filter(r => r.skipped).length;
console.log(`\n✅ ${results.length - skipped} passed${skipped ? `, ${skipped} skipped` : ''} — ${BASE}\n`);
