// Saves the whole database as one SQL file in ../backups/ (gitignored). Only reads.
//   npm run backup              one copy, kept until you delete it
//   npm run backup -- --daily   today's copy, if there isn't one; old daily copies are cleaned up
//   npm run backup:schedule     run the daily one every day on this Mac (-- --off to stop)
// Restore into an EMPTY database: psql "$NEW_URL" -v ON_ERROR_STOP=1 -1 -f <file>
// Written in plain SQL through `pg`, so it works whatever version pg_dump is.
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const id = pg.escapeIdentifier;
const lit = v => (v === null ? 'NULL' : pg.escapeLiteral(v));

export async function dumpSql(client) {
  const q = async (sql, args) => (await client.query(sql, args)).rows;
  // One snapshot, so tables agree with each other even if someone saves meanwhile.
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query("SET LOCAL timezone = 'UTC'; SET LOCAL datestyle = 'ISO'; SET LOCAL search_path = pg_catalog, public");

    // Refuse anything this script would silently leave out.
    const extras = await q(`
      SELECT 'relation ' || c.relname AS what FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind NOT IN ('r','i','S','c')
      UNION ALL SELECT 'type ' || t.typname FROM pg_type t WHERE t.typnamespace = 'public'::regnamespace AND t.typtype IN ('e','d','r')
      UNION ALL SELECT 'type ' || c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'c'
      UNION ALL SELECT 'trigger ' || tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT tgisinternal AND c.relnamespace = 'public'::regnamespace
      UNION ALL SELECT 'function ' || proname FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      UNION ALL SELECT 'generated column ' || attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND (attgenerated <> '' OR attidentity <> '')
      UNION ALL SELECT 'schema ' || nspname FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname NOT LIKE 'pg\\_%'`);
    if (extras.length) throw new Error(`backup.mjs can't save: ${extras.map(e => e.what).join(', ')}`);

    const out = ["SET client_encoding = 'UTF8';", "SET timezone = 'UTC';", 'SET standard_conforming_strings = on;'];
    for (const e of await q("SELECT extname FROM pg_extension WHERE extname <> 'plpgsql'")) out.push(`CREATE EXTENSION IF NOT EXISTS ${id(e.extname)};`);

    const sequences = await q(`SELECT s.sequencename AS name, s.data_type::text AS type, s.start_value, s.increment_by, s.min_value, s.max_value, s.cycle, s.last_value,
        t.relname AS "table", a.attname AS "column"
      FROM pg_sequences s JOIN pg_class c ON c.relname = s.sequencename AND c.relkind = 'S' AND c.relnamespace = 'public'::regnamespace
      LEFT JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a'
      LEFT JOIN pg_class t ON t.oid = d.refobjid LEFT JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
      WHERE s.schemaname = 'public' ORDER BY 1`);
    for (const s of sequences) out.push(`CREATE SEQUENCE public.${id(s.name)} AS ${s.type} START ${s.start_value} INCREMENT ${s.increment_by} MINVALUE ${s.min_value} MAXVALUE ${s.max_value}${s.cycle ? ' CYCLE' : ''};`);

    const tables = await q("SELECT oid, relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY relname");
    const counts = {};
    for (const t of tables) {
      const cols = await q(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required, pg_get_expr(d.adbin, d.adrelid) AS "default"
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [t.oid]);
      const name = `public.${id(t.name)}`;
      out.push(`CREATE TABLE ${name} (\n  ${cols.map(c => `${id(c.name)} ${c.type}${c.default ? ` DEFAULT ${c.default}` : ''}${c.required ? ' NOT NULL' : ''}`).join(',\n  ')}\n);`);
      const { rows } = await client.query({ text: `SELECT ${cols.map(c => `${id(c.name)}::text`).join(', ')} FROM ${name}`, rowMode: 'array' });
      for (const r of rows) out.push(`INSERT INTO ${name} (${cols.map(c => id(c.name)).join(', ')}) VALUES (${r.map(lit).join(', ')});`);
      counts[t.name] = rows.length;
    }

    // Keys and links go on after the rows; links last, since they need the keys.
    for (const c of await q(`SELECT conname, conrelid::regclass::text AS "table", pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace AND contype IN ('p','u','c','x','f') ORDER BY contype = 'f', conname`)) {
      out.push(`ALTER TABLE ${c.table} ADD CONSTRAINT ${id(c.conname)} ${c.def};`);
    }
    for (const i of await q(`SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relnamespace = 'public'::regnamespace AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p','u','x')) ORDER BY c.relname`)) out.push(`${i.def};`);
    for (const s of sequences) {
      if (s.table) out.push(`ALTER SEQUENCE public.${id(s.name)} OWNED BY public.${id(s.table)}.${id(s.column)};`);
      if (s.last_value !== null) out.push(`SELECT setval(${lit(`public.${id(s.name)}`)}, ${s.last_value});`);
    }
    out.push('-- Backup complete');
    return { sql: `${out.join('\n')}\n`, counts };
  } finally {
    await client.query('ROLLBACK');
  }
}

// Daily copies to delete: all but the newest 14 and the last one of each of the latest 12 months.
// Copies made by hand have other names, so they're never listed.
export function oldDailies(files) {
  const daily = files.filter(f => /^kitchen-daily-\d{4}-\d\d-\d\d\.sql$/.test(f)).sort().reverse();
  const months = new Map();
  for (const f of daily) if (!months.has(f.slice(14, 21))) months.set(f.slice(14, 21), f);
  const keep = new Set([...daily.slice(0, 14), ...[...months.values()].slice(0, 12)]);
  return daily.filter(f => !keep.has(f));
}

async function backup(url, file) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15000 });
  client.on('error', () => {});
  try {
    await client.connect();
    const { sql, counts } = await dumpSql(client);
    // An emptied database must not push out the good copies.
    if (!counts.weekly_menus) throw new Error('the database has no weekly menus');
    // It holds sign-in tokens, so only this user can read it. Renamed once whole.
    writeFileSync(`${file}.part`, sql, { mode: 0o600 });
    renameSync(`${file}.part`, file);
    const rows = Object.values(counts).reduce((a, b) => a + b, 0);
    console.log(`✓ ${path.basename(file)}: ${Object.keys(counts).length} tables, ${rows} rows, ${counts.weekly_menus} weekly menus, ${(Buffer.byteLength(sql) / 1e6).toFixed(1)} MB`);
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) { console.error('No DATABASE_URL or POSTGRES_URL. Use: npm run backup'); process.exit(1); }
  const daily = process.argv.includes('--daily');
  const dir = process.env.BACKUP_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '../../backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = new Date();
  const file = path.join(dir, daily
    ? `kitchen-daily-${now.toLocaleDateString('en-CA')}.sql`
    : `kitchen-${now.toISOString().slice(0, 19).replace(/:/g, '')}Z.sql`);
  if (daily && existsSync(file)) { console.log('✓ Already backed up today'); process.exit(0); }

  // Right after the Mac wakes there may be no network yet, so the daily run tries for a few minutes.
  for (let left = daily ? 4 : 0; ; left--) {
    try { await backup(url, file); break; } catch (err) {
      console.error(`✗ No backup made: ${err.message || err.code}`);
      if (!left) process.exit(1);
      await new Promise(r => setTimeout(r, Number(process.env.BACKUP_RETRY_MS) || 60_000));
    }
  }
  if (daily) for (const f of oldDailies(readdirSync(dir))) rmSync(path.join(dir, f));
}
