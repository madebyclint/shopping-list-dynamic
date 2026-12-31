// Runs `npm run backup -- --daily` every day at noon on this Mac, and at login.
// If the Mac is asleep at noon, macOS runs it on waking. --off stops it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') { console.error('This only works on a Mac.'); process.exit(1); }
const label = 'com.brooklynkitchen.backup';
const app = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const plist = path.join(os.homedir(), 'Library/LaunchAgents', `${label}.plist`);
const log = path.join(os.homedir(), 'Library/Logs/brooklyn-kitchen-backup.log');
const domain = `gui/${process.getuid()}`;
const sh = s => `'${s.replace(/'/g, `'\\''`)}'`;
const xml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

try { execFileSync('launchctl', ['bootout', `${domain}/${label}`], { stdio: 'ignore' }); } catch { /* wasn't on */ }
if (process.argv.includes('--off')) {
  rmSync(plist, { force: true });
  console.log('✓ Daily backups are off. Existing copies are kept.');
  process.exit(0);
}

// The newest installed Node is looked up each time, so upgrading Node doesn't break it.
const command = `date
export PATH="$(ls -d ~/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1):/opt/homebrew/bin:/usr/local/bin:$PATH"
cd ${sh(app)} && npm run -s backup -- --daily && exit 0
osascript -e 'display notification "Today'"'"'s database backup failed. Ask Claude to check it." with title "Brooklyn Kitchen"'
exit 1`;
mkdirSync(path.dirname(plist), { recursive: true });
writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>/bin/zsh</string><string>-c</string><string>${xml(command)}</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>12</integer><key>Minute</key><integer>0</integer></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`);
execFileSync('launchctl', ['bootstrap', domain, plist], { stdio: 'inherit' });
console.log(`✓ Backing up every day at noon. Log: ${log}`);
