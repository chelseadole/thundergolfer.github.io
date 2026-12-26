// Diff js/psql/psql.js against real interactive psql 19 (driven with expect).
// Usage: node tests/psql/run.mjs <port> <inputfile>   (server: node server.mjs <port>)
import * as pglite from '@electric-sql/pglite';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { buildSnapshot } from '../../../../js/psql/boot.js';
import { Session } from '../../../../js/psql/session.js';
import { Psql } from '../../../../js/psql/psql.js';

const [port, file] = process.argv.slice(2);
const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
const seed = fs.readFileSync(new URL('../../../../psql/seed.sql', import.meta.url), 'utf8');
const s = await Session.open(pglite, await buildSnapshot(pglite.PGlite, seed));
const conn = { exec: (q) => s.exec(q), describe: (q) => s.describe(q), cancel: async () => false,
  get params() { return s.params; }, serverVersion: s.serverVersion, backendPid: s.backendPid };
let mine = '';
const psql = new Psql({ conn, write: (t) => { mine += t; } });
psql.popt.termColumns = 100;
mine += psql.banner();
for (const l of lines) { mine += psql.prompt() + l + '\n'; await psql.feedLine(l); }
mine += psql.prompt() + '\\q\n';
const real = execFileSync(new URL('./drive.exp', import.meta.url).pathname, [port, file]).toString()
  .replace(/\r\n/g, '\n').replace(/\r/g, '');
const norm = (t) => t.replace(/Time: [0-9.]+ ms/g, 'Time: X ms').replace(/^(Host|Server Port)( +\| ).*$/gm, '$1$2X')
  .replace(/\n$/, '');
const a = norm(real).split('\n'), b = norm(mine).split('\n');
let bad = 0;
for (let i = 0; i < Math.max(a.length, b.length); i++) {
  if (a[i] !== b[i]) { if (bad++ < 15) console.log(`line ${i + 1}\n  psql: ${JSON.stringify(a[i])}\n  ours: ${JSON.stringify(b[i])}`); }
}
console.log(bad ? `${bad} differing lines` : `identical (${a.length} lines)`);
process.exit(bad ? 1 : 0);
