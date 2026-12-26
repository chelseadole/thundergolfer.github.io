// Byte-for-byte comparison of js/psql/describe.js + js/psql/help.js against the
// real psql 19 client.
//
//   node tools/psql-oracle/tests/describe/run.mjs [--verbose] [--filter=substr] [--port=N]
//
// One snapshot is built from psql/seed.sql; it backs both an in-process
// PGLiteSocketServer (which the real psql connects to) and the Session that
// describe.js runs against, so OIDs and catalog contents are identical.
// Every case runs `psql -X -E -c CMD` (hidden queries are echoed, so the SQL is
// compared too) and the same command through describe.js with echoHidden on;
// stdout and stderr are compared separately.
import * as pglite from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { buildSnapshot, openVisitorSession } from '../../../../js/psql/boot.js';
import { Session } from '../../../../js/psql/session.js';
import { printQuery, printTable, defaultPrintOptions } from '../../../../js/psql/print.js';
import * as D from '../../../../js/psql/describe.js';
import * as H from '../../../../js/psql/help.js';

const args = process.argv.slice(2);
const verbose = args.includes('--verbose');
const show = args.includes('--show');
const filterArg = args.find((a) => a.startsWith('--filter='));
const filter = filterArg ? filterArg.slice(9) : null;
const portArg = args.find((a) => a.startsWith('--port='));
const port = portArg ? Number(portArg.slice(7)) : 55491;
const DIFF_DIR = process.env.DIFF_DIR || path.join(os.tmpdir(), 'describe-diff');
const PSQL = process.env.PSQL || path.join(os.homedir(), 'Library/Caches/psql-oracle/pg19/bin/psql');

// ------------------------------------------------------------------ cases
const CASES = [
  // \d family
  '\\d', '\\d+', '\\dS', '\\dS+',
  '\\d positions', '\\d+ positions', '\\d current_position', '\\d+ current_position',
  '\\d positions_pkey', '\\d+ positions_pkey', '\\d positions_position_id_seq', '\\d+ positions_position_id_seq',
  '\\d employers', '\\d+ employers', '\\d employer_technologies', '\\d+ employer_technologies',
  '\\d profile', '\\d+ profile', '\\d talks', '\\d+ talks', '\\d presentations', '\\d+ presentations',
  '\\d events', '\\d highlights', '\\d skills', '\\d technologies', '\\d education', '\\d community_roles',
  '\\d podcast_episodes', '\\d example_queries', '\\d recorded_talks', '\\d+ recorded_talks',
  '\\d nosuch', '\\d+ nosuch', '\\d "Positions"', '\\d "positions"', '\\d POSITIONS', '\\d public.positions',
  '\\d public.*', '\\d chelsea_dole.public.positions', '\\d otherdb.public.positions', '\\d a.b.c.d',
  '\\d pos*', '\\d *_pkey', '\\d posi?ions', '\\d pg_catalog.pg_class', '\\dS pg_class', '\\d+ pg_catalog.pg_am',
  '\\d pg_toast.*', '\\d information_schema.tables', '\\d pg_catalog.pg_class_oid_index', '\\d pg_stat_activity',
  '\\d positions_employer_id_idx', '\\d+ employers_pkey', '\\d "positions_pkey"', '\\d public."positions"',
  '\\d (positions|employers)', '\\d pos.*ions',
  '\\dt', '\\dt+', '\\dtS', '\\dt positions', '\\dt nosuch', '\\dt+ pos*', '\\dt public.*', '\\dt *.pg_class',
  '\\dv', '\\dv+', '\\dvS', '\\dv nosuch', '\\di', '\\di+', '\\di nosuch', '\\diS pg_class*',
  '\\ds', '\\ds+', '\\ds nosuch', '\\dm', '\\dm+', '\\dE', '\\dE+', '\\dti', '\\dtv', '\\dts+ pos*',
  '\\dx', '\\dx+', '\\dx plpgsql', '\\dx nosuch', '\\dx+ plpgsql', '\\dx+ nosuch',
  // functions/types/etc
  '\\df', '\\df+', '\\df lower', '\\df+ lower', '\\dfS lower', '\\dfa', '\\dfn', '\\dfp', '\\dft', '\\dfw',
  '\\dfa avg', '\\dfn lower', '\\dfw row*', '\\df nosuch', '\\df lower text', '\\df lower -', '\\df pg_catalog.lower',
  '\\df length bytea', '\\df substr text int*',
  '\\dT', '\\dT+', '\\dTS', '\\dT work_arrangement', '\\dT+ work_arrangement', '\\dT int', '\\dT int[]',
  '\\dT+ community', '\\dT pg_catalog.int4', '\\dT url', '\\dT nosuch', '\\dTS+ bool',
  '\\dD', '\\dD+', '\\dD url', '\\dDS', '\\dD nosuch',
  '\\dn', '\\dn+', '\\dnS', '\\dn public', '\\dn+ public', '\\dn pg_*', '\\dn a.b', '\\dn nosuch',
  '\\du', '\\du+', '\\dg', '\\duS', '\\du visitor', '\\du+ chelsea', '\\du nosuch', '\\dg+',
  '\\dp', '\\z', '\\dp positions', '\\dpS pg_class', '\\z current_position', '\\dp nosuch', '\\dp public.*',
  '\\dd', '\\ddS', '\\dd positions_pkey', '\\dd nosuch',
  '\\dconfig', '\\dconfig work*', '\\dconfig+ work*', '\\dconfig search_path', '\\dconfig+', '\\dconfig *mem*',
  '\\l', '\\l+', '\\l chelsea_dole', '\\l nosuch', '\\list', '\\l+ chel*',
  '\\dC', '\\dC+ text', '\\dC int4', '\\da', '\\daS avg', '\\da+ count',
  '\\do', '\\doS +', '\\doS+ ||', '\\do nosuch', '\\doS = int4 int4', '\\doS - - int4',
  '\\drg', '\\drgS', '\\dO', '\\dOS C', '\\dO+', '\\dy', '\\dy+',
  '\\dF', '\\dF+ english', '\\dFd', '\\dFd+', '\\dFp', '\\dFp+', '\\dFt', '\\dFt+', '\\dF nosuch', '\\dF+ nosuch',
  '\\dL', '\\dL+', '\\dLS', '\\dc', '\\dcS+ ascii*', '\\dA', '\\dA+', '\\dAc btree int4', '\\dAf hash',
  '\\dAo btree integer_ops', '\\dAp+ btree integer_ops', '\\db', '\\db+', '\\ddp', '\\dX', '\\dX+',
  '\\dRp', '\\dRp+', '\\dRs', '\\dRs+', '\\des', '\\deu', '\\dew', '\\det', '\\det+', '\\dl', '\\dl+',
  '\\dP', '\\dP+', '\\dPt', '\\dPi', '\\dPn', '\\drds', '\\drds visitor', '\\drds visitor chelsea_dole',
  '\\dtx', '\\dux', '\\lx', '\\dT+x community',
  // \sf \sv
  '\\sf lower', '\\sf+ lower', '\\sf nosuch', '\\sf pg_catalog.lower(text)', '\\sf array_to_string',
  '\\sv current_position', '\\sv+ current_position', '\\sv recorded_talks', '\\sv positions', '\\sv nosuch',
  '\\sf+ pg_get_viewdef(oid)', '\\sv pg_catalog.pg_stats', '\\sv+ pg_roles',
  // help
  '\\?', '\\? commands', '\\? variables', '\\? options', '\\? nosuch', '\\copyright',
  '\\h', '\\h select', '\\h SELECT', '\\h CREATE TABLE', '\\h create table', '\\h nosuch', '\\h *',
  '\\h alter', '\\h create', '\\h alter table foo', '\\h drop index x y', '\\h ABORT', '\\h with', '\\help insert',
  '\\h select;', '\\h CREATE TABLE AS', '\\h ro',
];

// ------------------------------------------------------------------ arg parsing (minimal OT_NORMAL)
function splitArgs(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let cur = '';
    while (i < s.length && !/\s/.test(s[i])) {
      if (s[i] === '"') {
        cur += s[i++];
        while (i < s.length) {
          if (s[i] === '"' && s[i + 1] === '"') { cur += '""'; i += 2; continue; }
          if (s[i] === '"') { cur += s[i++]; break; }
          cur += s[i++];
        }
      } else if (s[i] === "'") {
        i++;
        while (i < s.length) {
          if (s[i] === "'" && s[i + 1] === "'") { cur += "'"; i += 2; continue; }
          if (s[i] === "'") { i++; break; }
          cur += s[i++];
        }
      } else cur += s[i++];
    }
    out.push(cur);
  }
  return out;
}

// ------------------------------------------------------------------ our implementation
async function runOurs(session, line) {
  let out = '', err = '';
  const popt = { ...defaultPrintOptions(), termColumns: 0 };
  const ctx = {
    exec: (sql) => session.exec(sql),
    popt,
    printTable,
    printQuery,
    out: (s) => { out += s; },
    err: (s) => { err += s; },
    serverVersionNum: 190000,
    echoHidden: 'on',
    dbname: 'chelsea_dole',
  };
  const m = /^\\(\S+)\s*([\s\S]*)$/.exec(line);
  const cmd = m[1];
  const rest = m[2];
  const whole = rest.replace(/\s+$/, '');
  if (cmd === '?') {
    const a = splitArgs(rest)[0];
    if (!a || a === 'commands') out += H.slashUsage(popt, { currdb: 'chelsea_dole', timing: false });
    else if (a === 'options') out += H.usage();
    else if (a === 'variables') out += H.helpVariables();
    else out += H.slashUsage(popt, { currdb: 'chelsea_dole', timing: false });
  } else if (cmd === 'copyright') {
    out += H.printCopyright();
  } else if (cmd === 'h' || cmd === 'help') {
    out += H.helpSQL(whole.replace(/;+$/, '').replace(/\s+$/, '') || null, 80);
  } else if (/^s[fv]\+?$/.test(cmd)) {
    await D.showFunctionOrView(ctx, cmd, whole === '' ? null : whole, cmd[1] === 'f');
  } else if (/^l(ist)?\+?x?$/.test(cmd) || /^lx?\+?$/.test(cmd)) {
    const a = splitArgs(rest);
    await D.execCommandList(ctx, cmd, a[0] ?? null);
  } else if (cmd.startsWith('z')) {
    const a = splitArgs(rest);
    await D.execCommandZ(ctx, cmd, a[0] ?? null);
  } else if (cmd.startsWith('d')) {
    const a = splitArgs(rest);
    let k = 0;
    const st = await D.execCommandD(ctx, cmd, () => (k < a.length ? a[k++] : null));
    if (st === 'unknown') err += `invalid command \\${cmd}\nTry \\? for help.\n`;
  } else {
    err += `(harness) unsupported ${cmd}\n`;
  }
  return { out, err };
}

// ------------------------------------------------------------------ real psql
function runPsql(line) {
  return new Promise((resolve) => {
    execFile(PSQL, ['-X', '-E', '-h', '127.0.0.1', '-p', String(port), '-U', 'visitor', '-d', 'chelsea_dole', '-c', line],
      { env: { ...process.env, PGSSLMODE: 'disable', PGGSSENCMODE: 'disable', PAGER: '', PSQL_PAGER: '', LC_ALL: 'C', LANG: 'C', COLUMNS: '' }, maxBuffer: 64 << 20 },
      (e, stdout, stderr) => resolve({ out: stdout, err: stderr }));
  });
}

// ------------------------------------------------------------------ main
const seed = fs.readFileSync(new URL('../../../../psql/seed.sql', import.meta.url), 'utf8');
const snapshot = await buildSnapshot(pglite.PGlite, seed);
const db = await openVisitorSession(pglite.PGlite, snapshot);
const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1' });
await server.start();
const session = await Session.open(pglite, snapshot);

function firstDiff(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const lineNo = a.slice(0, i).split('\n').length;
  const ctxA = a.slice(Math.max(0, i - 80), i + 80);
  const ctxB = b.slice(Math.max(0, i - 80), i + 80);
  return `at char ${i} (line ${lineNo})\n    psql: ${JSON.stringify(ctxA)}\n    ours: ${JSON.stringify(ctxB)}`;
}

let pass = 0, fail = 0;
const failed = [];
for (const c of CASES) {
  if (filter && !c.includes(filter)) continue;
  const want = await runPsql(c);
  const got = await runOurs(session, c);
  const okOut = want.out === got.out;
  const okErr = want.err === got.err;
  if (okOut && okErr && want.out + want.err === '') console.log(`WARN ${c}: psql produced no output`);
  if (okOut && okErr) {
    pass++;
    if (verbose) console.log(`ok   ${c}`);
    if (show) process.stdout.write(want.out + (want.err ? '[stderr] ' + want.err : ''));
  } else {
    fail++;
    failed.push(c);
    console.log(`FAIL ${c}`);
    if (!okOut) console.log('  stdout differs ' + firstDiff(want.out, got.out));
    if (!okErr) console.log(`  stderr differs\n    psql: ${JSON.stringify(want.err)}\n    ours: ${JSON.stringify(got.err)}`);
    if (verbose) {
      fs.mkdirSync(DIFF_DIR, { recursive: true });
      const n = c.replace(/[^A-Za-z0-9]+/g, '_');
      fs.writeFileSync(`${DIFF_DIR}/${n}.psql`, want.out + '\n---stderr---\n' + want.err);
      fs.writeFileSync(`${DIFF_DIR}/${n}.ours`, got.out + '\n---stderr---\n' + got.err);
    }
  }
}
console.log(`\n${pass} passed, ${fail} failed`);
if (failed.length) console.log('failed: ' + failed.join('  '));
await server.stop();
process.exit(fail ? 1 : 0);
