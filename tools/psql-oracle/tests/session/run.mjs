// Tests for js/psql/session.js in Node, checked against a real psql 19 client.
//
//   node tools/psql-oracle/tests/session/run.mjs            # spawns server.mjs on port 55475
//   ORACLE_PORT=55434 node .../run.mjs                      # use an already running server.mjs
//   NO_ORACLE=1 node .../run.mjs                            # assertions only
//
// The oracle server is one PGlite backend shared by every psql connection, so only
// state-neutral statements are compared against psql; stateful ones are asserted.
import * as pglite from '@electric-sql/pglite';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { buildSnapshot } from '../../../../js/psql/boot.js';
import { Session } from '../../../../js/psql/session.js';

const PSQL = path.join(os.homedir(), 'Library/Caches/psql-oracle/pg19/bin/psql');
const FS = '\x1f', RS = '\x1e', NUL = '<<NULL>>';

let failures = 0, passes = 0;
function check(name, cond, extra) {
  if (cond) { passes++; return; }
  failures++;
  console.log(`FAIL ${name}${extra !== undefined ? `\n  ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` : ''}`);
}
function eq(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  check(name, g === w, `got:  ${g}\n  want: ${w}`);
}

// ---------------------------------------------------------------- oracle server
let server = null, port = Number(process.env.ORACLE_PORT || 0);
const useOracle = !process.env.NO_ORACLE && fs.existsSync(PSQL);
if (useOracle && !port) {
  port = 55475;
  server = spawn(process.execPath, [new URL('../../server.mjs', import.meta.url).pathname, String(port)],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    let buf = '';
    server.stdout.on('data', (d) => { buf += d; if (buf.includes('ready on')) resolve(); });
    server.on('exit', (c) => reject(new Error(`server.mjs exited ${c}`)));
  });
}
function psql(sql) {
  const r = spawnSync(PSQL, ['-X', '-h', '127.0.0.1', '-p', String(port), '-U', 'visitor', '-d', 'chelsea_dole',
    '-A', '-t', '-F', FS, '-R', RS, '-P', `null=${NUL}`,
    '-v', 'VERBOSITY=verbose', '-v', 'SHOW_CONTEXT=always', '-c', sql],
  { env: { ...process.env, PGSSLMODE: 'disable', PGGSSENCMODE: 'disable' }, encoding: 'utf8' });
  return { stdout: r.stdout, stderr: r.stderr };
}

// ----------------------------------------------- render a session result like psql would
// (same settings as psql() above; LINE/caret lines are checked separately)
function fmtNotice(e) {
  let s = `${e.severity}:  ${e.code}: ${e.message}\n`;
  if (e.detail) s += `DETAIL:  ${e.detail}\n`;
  if (e.hint) s += `HINT:  ${e.hint}\n`;
  if (e.internalQuery) s += `QUERY:  ${e.internalQuery}\n`;
  if (e.where) s += `CONTEXT:  ${e.where}\n`;
  if (e.schema) s += `SCHEMA NAME:  ${e.schema}\n`;
  if (e.table) s += `TABLE NAME:  ${e.table}\n`;
  if (e.column) s += `COLUMN NAME:  ${e.column}\n`;
  if (e.dataType) s += `DATATYPE NAME:  ${e.dataType}\n`;
  if (e.constraint) s += `CONSTRAINT NAME:  ${e.constraint}\n`;
  if (e.routine || e.file) s += `LOCATION:  ${e.routine ? `${e.routine}, ` : ''}${e.file && e.line ? `${e.file}:${e.line}` : ''}\n`;
  return s;
}
function render(r) {
  let stdout = '';
  for (const res of r.results) {
    if (res.kind === 'tuples') {
      if (res.rows.length) stdout += res.rows.map((row) => row.map((v) => (v === null ? NUL : v)).join(FS)).join(RS) + '\n';
    } else if (res.kind === 'command') stdout += `${res.commandTag}\n`;
    else if (res.kind === 'copyout') stdout += res.data;
  }
  // psql prints notices as they arrive, the error last (nothing runs after it).
  const stderr = r.notices.map(fmtNotice).join('') + (r.error ? fmtNotice(r.error) : '');
  return { stdout, stderr };
}
function stripLine(stderr) {
  // Drop "LINE n: ..." and its caret line; return them for position checks.
  const lines = stderr.split('\n'), keep = [], carets = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^LINE \d+: /.test(lines[i])) { carets.push({ line: lines[i], caret: lines[i + 1] }); i++; continue; }
    keep.push(lines[i]);
  }
  return { text: keep.join('\n'), carets };
}

// ------------------------------------------------------------------------ setup
const seed = fs.readFileSync(new URL('../../../../psql/seed.sql', import.meta.url), 'utf8');
let t0 = performance.now();
const snapshot = await buildSnapshot(pglite.PGlite, seed);
const tBuild = performance.now() - t0;
t0 = performance.now();
let s = await Session.open(pglite, snapshot);
const tOpen = performance.now() - t0;
console.log(`buildSnapshot ${tBuild.toFixed(0)} ms (${(snapshot.size / 1e6).toFixed(1)} MB), Session.open ${tOpen.toFixed(0)} ms`);

eq('startup server_version', s.serverVersion, '19.0');
eq('startup is_superuser', s.params.is_superuser, 'off');
check('startup backendPid', typeof s.backendPid === 'number');

// ------------------------------------------------------ oracle-compared corpus
const corpus = [
  `SELECT ARRAY[1,2] AS a, '{"a":1}'::jsonb AS j, '\\xdeadbeef'::bytea AS b, 1.50::numeric AS n,
     1e100::float8 AS f, 0.1::float4 AS f4, timestamptz '2024-01-02 03:04:05.678+02' AS ts,
     date '2024-02-29' AS d, interval '1 day 2 hours' AS iv, NULL::text AS nul, ''::text AS empty,
     E'a\\tb' AS tab, E'line1\\nline2' AS nl, 'über ✓' AS uni, point(1,2) AS p, true AS bool,
     ARRAY[NULL, 'x y', ''] AS ta, '{"b": [1, {"c": null}]}'::json AS js, 123456789012::bigint AS big`,
  `SELECT 1; SELECT 2`,
  `SELECT 1; SELECT 1/0; SELECT 3`,
  `SELECT * FORM x`,
  `SELECT 'abc'::int`,
  `SELECT jsonb '{bad'`,
  `SELECT 'ftp://x'::url`,
  `SELECT nosuchcol FROM profile`,
  `INSERT INTO profile DEFAULT VALUES`,
  `DO $$BEGIN PERFORM 1/0; END$$`,
  `DO $$BEGIN EXECUTE 'SELECT * FORM x'; END$$`,
  `DO $$BEGIN RAISE NOTICE 'hello %', 42; RAISE WARNING 'w' USING DETAIL = 'd', HINT = 'h'; END$$`,
  `DO $$BEGIN RAISE EXCEPTION 'boom' USING ERRCODE = 'P0001', DETAIL = 'det', HINT = 'hin',
     SCHEMA = 's', TABLE = 't', COLUMN = 'c', DATATYPE = 'dt', CONSTRAINT = 'con'; END$$`,
  `COPY (SELECT 1, 'a b', NULL, E'tab\\there') TO STDOUT`,
  `COPY (SELECT generate_series(1,3)) TO STDOUT WITH (FORMAT csv, HEADER)`,
  `SELECT count(*) FROM profile; SELECT * FROM current_position`,
  `SHOW server_version`,
  `SELECT 1 WHERE false`,
  `SELECT 1 AS "x"; DO $$BEGIN RAISE NOTICE 'between'; END$$; SELECT 2`,
];
if (useOracle) {
  for (const sql of corpus) {
    const r = await s.exec(sql);
    const mine = render(r), real = psql(sql);
    const realErr = stripLine(real.stderr);
    eq(`stdout: ${sql.slice(0, 60)}`, mine.stdout, real.stdout);
    eq(`stderr: ${sql.slice(0, 60)}`, mine.stderr, realErr.text);
    // position present iff psql printed a LINE/caret; caret column matches for one-line queries
    const e = r.error;
    const hasPos = !!(e && (e.position || (e.internalPosition && e.internalQuery)));
    eq(`position shown: ${sql.slice(0, 40)}`, hasPos, realErr.carets.length > 0);
    if (hasPos && realErr.carets.length) {
      const text = e.position ? sql : e.internalQuery;
      const pos = Number(e.position || e.internalPosition);
      if (!text.includes('\n') && text.length < 60) {
        eq(`caret column: ${sql.slice(0, 40)}`, realErr.carets[0].caret.indexOf('^'), 'LINE 1: '.length + pos - 1);
      }
    }
  }
} else {
  console.log('(oracle comparison skipped)');
}

// -------------------------------------------------------- assertions (stateful)
let r;
r = await s.exec(`SELECT ARRAY[1,2], '{"a":1}'::jsonb, '\\x0102'::bytea, 1.50::numeric, timestamp '2024-01-02 03:04:05', NULL::text, ''::text`);
eq('text values', r.results[0].rows[0], ['{1,2}', '{"a": 1}', '\\x0102', '1.50', '2024-01-02 03:04:05', null, '']);
eq('field oids', r.results[0].fields.map((f) => f.typeOid), [1007, 3802, 17, 1700, 1114, 25, 25]);
r = await s.exec(`SELECT * FROM profile LIMIT 1`);
check('tableOid/columnAttr', r.results[0].fields[0].tableOid > 0 && r.results[0].fields[0].columnAttr === 1, r.results[0].fields[0]);
check('typmod', typeof r.results[0].fields[0].typmod === 'number');

r = await s.exec('SELECT 1; SELECT 2');
eq('multi results', r.results.map((x) => [x.kind, x.commandTag, x.rows]), [['tuples', 'SELECT 1', [['1']]], ['tuples', 'SELECT 1', [['2']]]]);
r = await s.exec('SELECT generate_series(1,3)');
eq('SELECT 3 tag', r.results[0].commandTag, 'SELECT 3');
r = await s.exec('');
eq('empty query', r.results, [{ kind: 'empty' }]);
r = await s.exec('SELECT 1; ; SELECT 2');
eq('empty statement between', r.results.map((x) => x.kind), ['tuples', 'tuples']);

r = await s.exec('INSERT INTO profile DEFAULT VALUES');
eq('insert denied code', r.error && r.error.code, '42501');
eq('insert denied message', r.error && r.error.message, 'permission denied for table profile');
r = await s.exec('SELECT * FORM x');
eq('syntax error position', [r.error.code, r.error.position, r.error.routine], ['42601', '10', 'scanner_yyerror']);
r = await s.exec(`DO $$BEGIN EXECUTE 'SELECT * FORM x'; END$$`);
eq('internal query/position', [r.error.internalQuery, r.error.internalPosition, r.error.position], ['SELECT * FORM x', '10', undefined]);
check('where', /inline_code_block line 1 at EXECUTE/.test(r.error.where || ''), r.error);
r = await s.exec(`DO $$BEGIN PERFORM 1/0; END$$`);
eq('where in DO', r.error.where, 'SQL statement "SELECT 1/0"\nPL/pgSQL function inline_code_block line 1 at PERFORM');

r = await s.exec(`DO $$BEGIN RAISE NOTICE 'n1'; RAISE INFO 'i1'; RAISE WARNING 'w1'; END$$`);
eq('notices', r.notices.map((n) => [n.severity, n.code, n.message]), [['NOTICE', '00000', 'n1'], ['INFO', '00000', 'i1'], ['WARNING', '01000', 'w1']]);
eq('notice result', r.results, [{ kind: 'command', commandTag: 'DO' }]);

r = await s.exec('BEGIN');
eq('BEGIN', [r.results[0].commandTag, r.txStatus], ['BEGIN', 'T']);
r = await s.exec('SELECT 1');
eq('in txn', r.txStatus, 'T');
r = await s.exec('SELECT 1/0');
eq('error in txn', [r.error.code, r.txStatus], ['22012', 'E']);
r = await s.exec('SELECT 1');
eq('aborted txn', [r.error.code, r.txStatus, r.results.length], ['25P02', 'E', 0]);
r = await s.exec('ROLLBACK');
eq('ROLLBACK', [r.results[0].commandTag, r.txStatus], ['ROLLBACK', 'I']);
r = await s.exec('BEGIN; SELECT 1; COMMIT');
eq('BEGIN;...;COMMIT', [r.results.map((x) => x.commandTag), r.txStatus], [['BEGIN', 'SELECT 1', 'COMMIT'], 'I']);

r = await s.exec(`SET application_name = 'psql'`);
eq('SET tag', r.results[0].commandTag, 'SET');
eq('ParameterStatus application_name', r.params, { application_name: 'psql' });
eq('session.params updated', s.params.application_name, 'psql');
r = await s.exec(`SET search_path = public, pg_catalog`);
eq('ParameterStatus search_path', r.params.search_path, 'public, pg_catalog');
r = await s.exec('SET datestyle = German');
eq('ParameterStatus DateStyle', r.params.DateStyle, 'German, DMY');
r = await s.exec(`SELECT date '2024-02-29'`);
eq('date in German style', r.results[0].rows[0][0], '29.02.2024');
await s.exec('RESET datestyle');

r = await s.exec(`LISTEN ch; NOTIFY ch, 'payload'`);
eq('notification', r.notifications.map((n) => [n.channel, n.payload, n.processId]), [['ch', 'payload', s.backendPid]]);

r = await s.exec('COPY (SELECT 1) TO STDOUT');
eq('COPY TO STDOUT', [r.results[0].kind, r.results[0].data, r.results[0].commandTag], ['copyout', '1\n', 'COPY 1']);
r = await s.exec(`COPY (SELECT 'ü', NULL) TO STDOUT`);
eq('COPY TO STDOUT utf8/null', r.results[0].data, 'ü\t\\N\n');
r = await s.exec('COPY profile FROM STDIN');
eq('COPY FROM STDIN as visitor', r.error && r.error.code, '42501');

r = await s.exec('RESET ROLE');
eq('RESET ROLE is_superuser', r.params.is_superuser, 'on');
r = await s.exec('CREATE TEMP TABLE tt(a int, b text)');
eq('temp table as superuser', r.error, null);
r = await s.exec('COPY tt FROM STDIN; SELECT 2');
eq('COPY FROM STDIN fails cleanly', [r.results.map((x) => x.kind), r.error && r.error.code, r.error && r.error.message, r.txStatus],
  [['copyin'], '57014', 'COPY from stdin failed: no stdin in the browser', 'I']);
r = await s.exec('SELECT 3');
eq('protocol not wedged after COPY FROM STDIN', r.results[0].rows, [['3']]);
r = await s.exec('COPY tt FROM STDIN; SELECT count(*) FROM tt', { copyData: '1\tone\n2\t\\N\n' });
eq('COPY FROM STDIN with copyData', [r.results.map((x) => x.commandTag || x.kind), r.results[2] && r.results[2].rows, r.error],
  [['copyin', 'COPY 2', 'SELECT 1'], [['2']], null]);
r = await s.exec('COPY tt FROM STDIN; COPY tt FROM STDIN', { copyData: '3\tthree\n' });
eq('second COPY FROM STDIN fails, no crash', [r.results.map((x) => x.commandTag || x.kind), r.error && r.error.code], [['copyin', 'COPY 1', 'copyin'], '57014']);
r = await s.exec('SELECT count(*) FROM tt');
// the failed COPY aborts the implicit transaction, so the first COPY is rolled back too
eq('still alive, implicit txn rolled back', r.results[0].rows, [['2']]);
r = await s.exec('SET ROLE visitor');
eq('SET ROLE visitor is_superuser', r.params.is_superuser, 'off');

r = await s.exec('SELECT generate_series(1,20000)');
eq('truncation', [r.results[0].rows.length, r.results[0].truncated, r.results[0].totalRows, r.results[0].commandTag, r.results[0].rows[9999]],
  [10000, true, 20000, 'SELECT 20000', ['10000']]);
r = await s.exec('SELECT generate_series(1,50)', { rowLimit: 5 });
eq('per-exec rowLimit', [r.results[0].rows.length, r.results[0].totalRows], [5, 50]);
r = await s.exec('SELECT generate_series(1,10000)');
eq('exactly at limit is not truncated', [r.results[0].rows.length, r.results[0].truncated], [10000, undefined]);
r = await s.exec('SELECT x, 1/(x-3) FROM generate_series(1,5) x');
eq('error mid-rows discards partial result', [r.results.length, r.error.code], [0, '22012']);
r = await s.exec(`DO $$BEGIN FOR i IN 1..1500 LOOP RAISE NOTICE 'n%', i; END LOOP; END$$`);
eq('notice cap', [r.notices.length, r.noticesDropped], [1000, 500]);

t0 = performance.now();
r = await s.exec('SELECT generate_series(1,1000000)');
const tMillion = performance.now() - t0;
eq('1M rows truncated', [r.results[0].rows.length, r.results[0].totalRows], [10000, 1000000]);
console.log(`SELECT generate_series(1,1e6): ${tMillion.toFixed(0)} ms`);

// FATAL: the backend exits; the session reports connectionLost and stays dead.
r = await s.exec('RESET ROLE; SELECT pg_terminate_backend(pg_backend_pid())');
// PGlite cannot signal itself (single process); it returns false with a WARNING.
check('terminate_backend survives', !r.connectionLost, r);
await s.close();

// A fresh session from the same snapshot has none of the previous state.
t0 = performance.now();
s = await Session.open(pglite, snapshot);
console.log(`Session.open again: ${(performance.now() - t0).toFixed(0)} ms`);
r = await s.exec('SELECT current_user, current_setting(\'application_name\')');
eq('fresh session', r.results[0].rows, [['visitor', '']]);
await s.close();

if (server) server.kill();
console.log(`${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
