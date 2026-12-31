#!/usr/bin/env node
// Ship what is committed on main: run the tests, push (Railway deploys on push)
// and wait until it is live. Refuses if a test fails, or if there are
// uncommitted app changes, so the commit shown in Settings is always what shipped.
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => execFileSync('git', args, { cwd: APP }).toString().trim();
const refuse = msg => { console.error(`✗ Not deployed. ${msg}`); process.exit(1); };

const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
if (branch !== 'main') refuse(`You are on "${branch}"; deploys ship from main.`);
const dirty = git('status', '--porcelain', '--', '.');
if (dirty) refuse(`Commit or discard these changes first:\n${dirty}`);

if (process.argv.includes('--check')) {
  console.log('✓ Ready to deploy.');
} else {
  // CI=1: missing Postgres or Chromium must fail here, not quietly skip tests.
  const tests = spawnSync('npm', ['test'], { cwd: APP, stdio: 'inherit', env: { ...process.env, CI: '1' } });
  if (tests.status !== 0) refuse('The tests did not pass (see above). Nothing was pushed.');
  execFileSync('git', ['push', 'origin', 'main'], { cwd: APP, stdio: 'inherit' });
  execFileSync(process.execPath, ['scripts/wait-for-deploy.mjs'], { cwd: APP, stdio: 'inherit' });
}
