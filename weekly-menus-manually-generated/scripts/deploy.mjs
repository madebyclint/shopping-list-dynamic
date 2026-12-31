#!/usr/bin/env node
// Ship what is committed on main: push it (Railway deploys on push) and wait
// until it is live. Refuses uncommitted app changes, so the commit shown in
// Settings is always what shipped.
import { execFileSync } from 'node:child_process';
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
  execFileSync('git', ['push', 'origin', 'main'], { cwd: APP, stdio: 'inherit' });
  execFileSync(process.execPath, ['scripts/wait-for-deploy.mjs'], { cwd: APP, stdio: 'inherit' });
}
