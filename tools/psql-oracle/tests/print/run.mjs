// Byte-for-byte comparison of js/psql/print.js against the real psql 19 client.
//
// Usage:
//   node tools/psql-oracle/server.mjs 55431 &        # oracle server (PGlite)
//   node tools/psql-oracle/tests/print/run.mjs [port] [--verbose] [--filter=substr]
//
// For every query in QUERIES the raw result (field names, type OIDs, text values)
// is fetched over the wire protocol, then every CONFIG is run through the real
// psql (one process per config, all queries in it) and through printQuery(), and
// the two outputs are compared byte for byte.  Every config is also run with
// FETCH_COUNT=3 (chunked printing via startTable/stopTable/priorRecords/isPager),
// and printTable() with explicit footers is checked against \d output.

import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { printQuery, printTable, defaultPrintOptions } from '../../../../js/psql/print.js';

const args = process.argv.slice(2);
const port = Number(args.find((a) => /^\d+$/.test(a)) || 55431);
const verbose = args.includes('--verbose');
const filterArg = args.find((a) => a.startsWith('--filter='));
const filter = filterArg ? filterArg.slice(9) : null;
const PSQL = process.env.PSQL || path.join(os.homedir(), 'Library/Caches/psql-oracle/pg19/bin/psql');

/* ---------------------------------------------------------------- corpus */

const QUERIES = [
  ['profile', 'SELECT * FROM profile'],
  ['employers', 'SELECT * FROM employers'],
  ['positions', 'SELECT * FROM positions'],
  ['highlights', 'SELECT * FROM highlights ORDER BY 1 LIMIT 6'],
  ['skills', 'SELECT * FROM skills'],
  ['technologies', 'SELECT * FROM technologies'],
  ['education', 'SELECT * FROM education'],
  ['talks', 'SELECT * FROM talks'],
  ['community_roles', 'SELECT * FROM community_roles'],
  ['current_position', 'SELECT * FROM current_position'],
  ['types', `SELECT 1 AS int, 2.50::numeric AS num, 'text' AS t, true AS b, false AS f, NULL AS n, ''::text AS empty,
     date '2024-01-02' AS d, daterange('2020-01-01','2021-01-01') AS dr, ARRAY[1,2,3] AS arr,
     '{"a":1,"b":[1,2]}'::jsonb AS j, '\\xdeadbeef'::bytea AS by, 3.5::float8 AS f8, 7::oid AS o`],
  ['multiline', `SELECT E'a\\nb' AS multi, E'x\\ty' AS tab, 'plain' AS p
     UNION ALL SELECT E'line1\\nline2\\nline3', E'\\t\\tindented', E'multi\\nline'
     UNION ALL SELECT '', E'trailing\\n', E'\\n'`],
  ['multiline_r', `SELECT 1 AS n, E'a\\nbb\\nccc' AS t UNION ALL SELECT 22, E'x' UNION ALL SELECT 333, E'p\\nq'`],
  ['unicode', `SELECT 'é' AS e, '漢字' AS cjk, '😀' AS emoji, E'combining e\\u0301' AS comb, 'ｆｕｌｌ' AS fw`],
  ['long', `SELECT repeat('long text ', 20) AS long, 1 AS n, 'short' AS s
     UNION ALL SELECT 'tiny', 2, repeat('medium ', 6)`],
  ['series', `SELECT g AS n, md5(g::text) AS hash, repeat('*', g) AS bar FROM generate_series(1,12) g`],
  ['zero_rows', 'SELECT * FROM profile WHERE false'],
  ['zero_cols', 'SELECT FROM profile'],
  ['zero_cols3', 'SELECT FROM generate_series(1,3)'],
  ['zero_zero', 'SELECT FROM profile WHERE false'],
  ['csvish', `SELECT 'has,comma' AS a, 'has"quote' AS b, E'new\\nline' AS c, '\\.' AS d, ' lead' AS e,
     'semi;colon' AS f, 'pipe|bar' AS g, 'back\\slash' AS h, '<b>&amp;</b>' AS i, '   ' AS j`],
  ['mlheader', 'SELECT 1 AS "multi\nline header", \'v\' AS "x", E\'d1\\nd2\\nd3\' AS "h1\nh2"'],
  ['numbers', `SELECT -1234567.891 AS neg, 1234567 AS big, 0.5::float8 AS f, 12345678901234::bigint AS i8,
     '1e10'::float8 AS e, 'NaN'::numeric AS nan, 42::int2 AS small, 999::numeric(10,2) AS dec`],
  ['pretty', `SELECT jsonb_pretty('{"a":1,"b":{"c":[1,2,3]}}') AS pretty, 'x' AS y`],
  ['wide', `SELECT repeat('x', 100) AS wide1, repeat('y', 50) AS wide2, 3 AS n`],
  ['wide_cjk', `SELECT repeat('漢', 30) AS cjk, repeat('ab', 10) AS ab UNION ALL SELECT '字', 'c'`],
  ['controls', `SELECT E'a\\rb' AS cr, E'\\x01ctrl\\x7f' AS ctrl, chr(133) || 'c1' AS c1, E'tab\\there' AS t`],
  ['single', `SELECT 'only' AS one`],
  ['single_wide', `SELECT repeat('word ', 30) AS only_col`],
  ['nulls', 'SELECT NULL::text AS n1, NULL::int AS n2 UNION ALL SELECT \'x\', 1'],
  ['longheader', `SELECT 'x' AS "very long column header name here", 1 AS "short"`],
  ['emoji_header', `SELECT 1 AS "😀 emoji", '漢字' AS "漢字ヘッダー"`],
  ['manyrows', 'SELECT g, g*g AS sq FROM generate_series(1,105) g'],
  ['wrapword', `SELECT 1 AS id, 'The quick brown fox jumps over the lazy dog, again and again and again.' AS sentence,
     'Pack my box with five dozen liquor jugs.' AS other UNION ALL SELECT 2, 'short', repeat('z', 45)`],
  ['spaces', `SELECT '  lead' AS a, 'trail  ' AS b, '   ' AS c, E' \t ' AS d`],
  ['manycols', `SELECT 1 AS c1, 2 AS c2, 3 AS c3, 4 AS c4, 5 AS c5, 6 AS c6, 7 AS c7, 8 AS c8, 9 AS c9, 10 AS c10,
     'eleven' AS c11, 'twelve' AS c12, 'thirteen' AS c13, 'fourteen' AS c14, 'fifteen' AS c15, 'sixteen' AS c16`],
  ['cjk_narrow', `SELECT '漢字漢字漢字漢字漢字漢字漢字漢字' AS k, 'x' AS y UNION ALL SELECT E'漢\n字', 'longer value here'`],
  ['comb_header', `SELECT 1 AS "cafe\u0301", 'x' AS "ﾊﾝｶｸ"`],
  ['bigtext', `SELECT string_agg(md5(g::text), ' ') AS blob, count(*) AS cnt FROM generate_series(1,8) g`],
  ['ten_rows', 'SELECT g AS n FROM generate_series(1,10) g'],
  ['onerow_multi', `SELECT E'first\nsecond\nthird' AS only`],
  // describe.c-style: printQuery with an explicit title and nullPrint = NULL.
  ['describe_dt', `SELECT n.nspname as "Schema",
  c.relname as "Name",
  CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'i' THEN 'index' WHEN 'S' THEN 'sequence' WHEN 't' THEN 'TOAST table' WHEN 'f' THEN 'foreign table' WHEN 'p' THEN 'partitioned table' WHEN 'I' THEN 'partitioned index' END as "Type",
  pg_catalog.pg_get_userbyid(c.relowner) as "Owner"
FROM pg_catalog.pg_class c
     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam
WHERE c.relkind IN ('r','p','')
      AND n.nspname <> 'pg_catalog'
      AND n.nspname !~ '^pg_toast'
      AND n.nspname <> 'information_schema'
  AND pg_catalog.pg_table_is_visible(c.oid)
ORDER BY 1,2`, { psql: '\\dt', title: 'List of tables' }],
  ['describe_dT', `SELECT n.nspname as "Schema",
  pg_catalog.format_type(t.oid, NULL) AS "Name",
  pg_catalog.obj_description(t.oid, 'pg_type') as "Description"
FROM pg_catalog.pg_type t
     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
WHERE (t.typrelid = 0 OR (SELECT c.relkind = 'c' FROM pg_catalog.pg_class c WHERE c.oid = t.typrelid))
  AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_type el WHERE el.oid = t.typelem AND el.typarray = t.oid)
      AND n.nspname <> 'pg_catalog'
      AND n.nspname <> 'information_schema'
  AND pg_catalog.pg_type_is_visible(t.oid)
ORDER BY 1, 2`, { psql: '\\dT', title: 'List of data types' }],
];

// Each config: list of [\pset name, value].
const CONFIGS = [];
const add = (...pairs) => CONFIGS.push(pairs);

for (const format of ['aligned', 'wrapped']) {
  for (const border of [0, 1, 2]) {
    for (const ls of ['ascii', 'old-ascii', 'unicode']) {
      for (const x of ['off', 'on']) {
        const base = [['format', format], ['border', String(border)], ['linestyle', ls], ['expanded', x]];
        if (format === 'wrapped') {
          add(...base, ['columns', '40']);
          if (ls !== 'old-ascii') add(...base, ['columns', '80']);
        } else {
          add(...base);
        }
      }
    }
  }
}
for (const format of ['aligned', 'wrapped']) {
  for (const border of [0, 1, 2]) {
    for (const cols of ['30', '60', '100']) {
      add(['format', format], ['border', String(border)], ['expanded', 'auto'], ['columns', cols]);
    }
  }
}
add(['expanded', 'auto'], ['columns', '80'], ['linestyle', 'unicode']);
add(['expanded', 'auto'], ['columns', '40'], ['linestyle', 'old-ascii'], ['format', 'wrapped']);
add(['format', 'wrapped'], ['columns', '20'], ['expanded', 'on']);
add(['format', 'wrapped'], ['columns', '10'], ['expanded', 'on'], ['border', '2']);
add(['format', 'wrapped'], ['columns', '15']);
add(['format', 'wrapped'], ['columns', '25'], ['linestyle', 'unicode'], ['border', '2']);
add(['tuples_only', 'on']);
add(['tuples_only', 'on'], ['border', '2']);
add(['tuples_only', 'on'], ['expanded', 'on']);
add(['tuples_only', 'on'], ['expanded', 'on'], ['border', '2']);
add(['tuples_only', 'on'], ['expanded', 'on'], ['border', '0']);
add(['tuples_only', 'on'], ['format', 'unaligned']);
add(['tuples_only', 'on'], ['format', 'unaligned'], ['expanded', 'on']);
add(['tuples_only', 'on'], ['format', 'csv']);
add(['title', 'My Title']);
add(['title', 'A much longer title than most tables are wide, really']);
add(['title', 'Title'], ['border', '2'], ['linestyle', 'unicode']);
add(['title', 'Title'], ['expanded', 'on']);
add(['title', 'Title'], ['format', 'unaligned']);
add(['title', 'Title'], ['format', 'unaligned'], ['expanded', 'on']);
add(['footer', 'off']);
add(['footer', 'off'], ['expanded', 'on']);
add(['footer', 'off'], ['format', 'unaligned']);
add(['null', '(null)']);
add(['null', '¤'], ['expanded', 'on']);
add(['format', 'unaligned']);
add(['format', 'unaligned'], ['fieldsep', ',']);
add(['format', 'unaligned'], ['fieldsep', '\t'], ['recordsep', '|']);
add(['format', 'unaligned'], ['fieldsep_zero', 'on']);
add(['format', 'unaligned'], ['recordsep_zero', 'on']);
add(['format', 'unaligned'], ['expanded', 'on']);
add(['format', 'unaligned'], ['expanded', 'auto'], ['columns', '20']);
add(['format', 'csv']);
add(['format', 'csv'], ['expanded', 'on']);
add(['format', 'csv'], ['csv_fieldsep', ';']);
add(['format', 'csv'], ['csv_fieldsep', '.']);
add(['format', 'html']);
add(['format', 'html'], ['expanded', 'on']);
add(['format', 'html'], ['border', '2'], ['tableattr', 'class="t"'], ['title', 'T <1>']);
add(['format', 'html'], ['tuples_only', 'on'], ['expanded', 'on']);
add(['format', 'asciidoc']);
add(['format', 'asciidoc'], ['border', '2'], ['title', 'T']);
add(['format', 'asciidoc'], ['border', '0'], ['tuples_only', 'on']);
add(['format', 'asciidoc'], ['expanded', 'on']);
add(['format', 'latex']);
add(['format', 'latex'], ['border', '2'], ['title', 'T_x']);
add(['format', 'latex'], ['border', '3']);
add(['format', 'latex'], ['expanded', 'on']);
add(['format', 'latex'], ['expanded', 'on'], ['border', '2']);
add(['format', 'latex-longtable']);
add(['format', 'latex-longtable'], ['border', '2'], ['title', 'T']);
add(['format', 'latex-longtable'], ['border', '3'], ['tableattr', '0.2 0.5']);
add(['format', 'troff-ms']);
add(['format', 'troff-ms'], ['border', '2'], ['title', 'T']);
add(['format', 'troff-ms'], ['expanded', 'on']);
add(['format', 'troff-ms'], ['expanded', 'on'], ['border', '1']);
add(['numericlocale', 'on']);
add(['numericlocale', 'on'], ['expanded', 'on']);
add(['linestyle', 'unicode'], ['unicode_border_linestyle', 'double']);
add(['linestyle', 'unicode'], ['unicode_header_linestyle', 'double'], ['border', '2']);
add(['linestyle', 'unicode'], ['unicode_column_linestyle', 'double'], ['border', '2']);
add(['linestyle', 'unicode'], ['unicode_border_linestyle', 'double'], ['unicode_column_linestyle', 'double'],
  ['unicode_header_linestyle', 'double'], ['border', '2'], ['expanded', 'on']);
add(['expanded', 'on'], ['xheader_width', 'column']);
add(['expanded', 'on'], ['xheader_width', 'page'], ['columns', '30']);
add(['expanded', 'on'], ['xheader_width', '25']);
add(['expanded', 'on'], ['xheader_width', '25'], ['border', '2']);
add(['expanded', 'on'], ['xheader_width', 'column'], ['border', '0']);
add(['display_true', 'yes'], ['display_false', 'no']);
add(['border', '3']);
add(['null', 'NU\nLL']);
add(['title', 'Two\nLines']);
add(['title', 'Two\nLines'], ['expanded', 'on'], ['border', '2']);
add(['format', 'wrapped'], ['columns', '8']);
add(['format', 'wrapped'], ['columns', '8'], ['expanded', 'on'], ['linestyle', 'unicode']);
add(['format', 'wrapped'], ['columns', '12'], ['expanded', 'on'], ['border', '0']);
add(['format', 'wrapped'], ['columns', '12'], ['expanded', 'on'], ['linestyle', 'old-ascii']);
add(['format', 'wrapped'], ['columns', '50'], ['expanded', 'auto'], ['linestyle', 'unicode'], ['border', '2']);
add(['format', 'wrapped'], ['columns', '50'], ['expanded', 'auto'], ['tuples_only', 'on']);
add(['expanded', 'auto'], ['columns', '50'], ['tuples_only', 'on'], ['border', '0']);
add(['expanded', 'on'], ['xheader_width', 'page'], ['columns', '30'], ['format', 'wrapped'], ['border', '2']);
add(['expanded', 'on'], ['xheader_width', 'page'], ['columns', '30'], ['border', '0']);
add(['expanded', 'on'], ['xheader_width', '5'], ['border', '1']);
add(['format', 'latex'], ['expanded', 'on'], ['border', '0'], ['tuples_only', 'on']);
add(['format', 'latex-longtable'], ['tuples_only', 'on'], ['border', '0']);
add(['format', 'troff-ms'], ['tuples_only', 'on'], ['expanded', 'on'], ['border', '2']);
add(['format', 'asciidoc'], ['expanded', 'on'], ['tuples_only', 'on'], ['border', '0']);
add(['format', 'html'], ['border', '0'], ['tuples_only', 'on']);
add(['format', 'unaligned'], ['title', 'T'], ['footer', 'off'], ['recordsep_zero', 'on'], ['expanded', 'on']);
add(['format', 'csv'], ['csv_fieldsep', '\\'], ['expanded', 'on']);
add(['numericlocale', 'on'], ['format', 'unaligned']);
add(['border', '3'], ['expanded', 'on']);

/* --------------------------------------------- pset -> popt / psql script */

function toPopt(pairs) {
  const p = { ...defaultPrintOptions(), termColumns: 0 };
  for (const [k, v] of pairs) {
    const on = v === 'on';
    switch (k) {
      case 'format': p.format = v; break;
      case 'border': p.border = Number(v); break;
      case 'linestyle': p.linestyle = v; break;
      case 'expanded': p.expanded = v; break;
      case 'columns': p.columns = Number(v); break;
      case 'tuples_only': p.tuplesOnly = on; break;
      case 'title': p.title = v; break;
      case 'footer': p.footer = on; break;
      case 'null': p.nullPrint = v; break;
      case 'fieldsep': p.fieldSep = v; p.fieldSepZero = false; break;
      case 'fieldsep_zero': p.fieldSepZero = on; break;
      case 'recordsep': p.recordSep = v; p.recordSepZero = false; break;
      case 'recordsep_zero': p.recordSepZero = on; break;
      case 'csv_fieldsep': p.csvFieldSep = v; break;
      case 'tableattr': p.tableAttr = v; break;
      case 'numericlocale': p.numericLocale = on; break;
      case 'unicode_border_linestyle': p.unicodeBorderLinestyle = v; break;
      case 'unicode_header_linestyle': p.unicodeHeaderLinestyle = v; break;
      case 'unicode_column_linestyle': p.unicodeColumnLinestyle = v; break;
      case 'xheader_width': p.xheaderWidth = /^\d+$/.test(v) ? Number(v) : v; break;
      case 'display_true': p.truePrint = v; break;
      case 'display_false': p.falsePrint = v; break;
      default: throw new Error('unknown pset ' + k);
    }
  }
  return p;
}

function psqlQuote(v) {
  return "'" + v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\t/g, '\\t') + "'";
}

const MARK = '@@@CASE@@@';

function runPsql(pairs, fetchCount) {
  for (let attempt = 0; ; attempt++) {
    try {
      return runPsqlOnce(pairs, fetchCount);
    } catch (err) {
      if (attempt >= 5 || !/server closed the connection|Connection refused/.test(err.message)) throw err;
      spawnSync('sleep', ['0.3']);
    }
  }
}

function runPsqlOnce(pairs, fetchCount) {
  const lines = pairs.map(([k, v]) => `\\pset ${k} ${psqlQuote(v)}`);
  if (fetchCount) lines.push(`\\set FETCH_COUNT ${fetchCount}`);
  for (const [, sql, meta] of QUERIES) lines.push(`\\echo ${MARK}`, meta?.psql ?? sql + ';');
  lines.push(`\\echo ${MARK}`);
  const res = spawnSync(PSQL, ['-X', '-q', '-h', '127.0.0.1', '-p', String(port), '-U', 'visitor', '-d', 'chelsea_dole'], {
    input: lines.join('\n') + '\n',
    env: { ...process.env, PGSSLMODE: 'disable', PGGSSENCMODE: 'disable', COLUMNS: '', PAGER: '', PSQL_PAGER: '' },
    maxBuffer: 64 << 20,
  });
  if (res.status !== 0 || res.stderr.length) {
    throw new Error(`psql failed (${res.status}): ${res.stderr.toString()}`);
  }
  const parts = res.stdout.toString('utf8').split(MARK + '\n');
  // parts[0] is anything before the first marker (should be empty); last is after the final marker
  return parts.slice(1, 1 + QUERIES.length);
}

/* ------------------------------------------------- raw wire-protocol fetch */

function rawQueries(sqls) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    const results = [];
    let cur = null;
    let idx = -1;
    const send = (type, body) => {
      const len = Buffer.alloc(4);
      len.writeInt32BE(body.length + 4);
      sock.write(Buffer.concat([type ? Buffer.from(type) : Buffer.alloc(0), len, body]));
    };
    const next = () => {
      idx++;
      if (idx >= sqls.length) {
        send('X', Buffer.alloc(0));
        sock.end();
        sock.on('close', () => setTimeout(() => resolve(results), 200));
        return;
      }
      cur = { fields: [], rows: [] };
      send('Q', Buffer.from(sqls[idx] + '\0', 'utf8'));
    };
    sock.on('connect', () => {
      const params = Buffer.from('user\0visitor\0database\0chelsea_dole\0\0', 'utf8');
      const proto = Buffer.alloc(4);
      proto.writeInt32BE(196608);
      send(null, Buffer.concat([proto, params]));
    });
    sock.on('error', reject);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 5) {
        const type = String.fromCharCode(buf[0]);
        const len = buf.readInt32BE(1);
        if (buf.length < 1 + len) break;
        const body = buf.subarray(5, 1 + len);
        buf = buf.subarray(1 + len);
        if (type === 'T') {
          const n = body.readInt16BE(0);
          let o = 2;
          for (let i = 0; i < n; i++) {
            const end = body.indexOf(0, o);
            const name = body.subarray(o, end).toString('utf8');
            o = end + 1;
            const tableOid = body.readInt32BE(o);
            const columnAttr = body.readInt16BE(o + 4);
            const typeOid = body.readInt32BE(o + 6);
            const typmod = body.readInt32BE(o + 12);
            o += 18;
            cur.fields.push({ name, typeOid, typmod, tableOid, columnAttr });
          }
        } else if (type === 'D') {
          const n = body.readInt16BE(0);
          let o = 2;
          const row = [];
          for (let i = 0; i < n; i++) {
            const l = body.readInt32BE(o);
            o += 4;
            if (l < 0) row.push(null);
            else {
              row.push(body.subarray(o, o + l).toString('utf8'));
              o += l;
            }
          }
          cur.rows.push(row);
        } else if (type === 'E') {
          const fields = {};
          let o = 0;
          while (body[o]) {
            const code = String.fromCharCode(body[o]);
            const end = body.indexOf(0, o + 1);
            fields[code] = body.subarray(o + 1, end).toString('utf8');
            o = end + 1;
          }
          reject(new Error(`query ${idx} failed: ${fields.M}`));
          sock.destroy();
          return;
        } else if (type === 'Z') {
          if (idx >= 0) results.push({ kind: 'tuples', ...cur });
          next();
        } else if (type === 'R' && body.readInt32BE(0) !== 0) {
          reject(new Error('authentication required'));
          sock.destroy();
          return;
        }
      }
    });
  });
}

/* ----------------------------------------------------------------- driver */

function showDiff(exp, got) {
  const e = exp.split('\n');
  const g = got.split('\n');
  const n = Math.max(e.length, g.length);
  const out = [];
  for (let i = 0; i < n; i++) {
    if (e[i] !== g[i]) {
      out.push(`  line ${i + 1}:`);
      out.push(`    psql: ${JSON.stringify(e[i])}`);
      out.push(`    ours: ${JSON.stringify(g[i])}`);
      if (out.length > 12) break;
    }
  }
  return out.join('\n');
}

// common.c ExecQueryAndProcessResults() with FETCH_COUNT: chunked rows mode.
function printChunked(result, popt, n) {
  if (result.rows.length === 0) return printQuery(result, popt);
  let out = '';
  let prior = 0;
  for (let i = 0; i < result.rows.length; i += n) {
    const chunk = { ...result, rows: result.rows.slice(i, i + n) };
    out += printQuery(chunk, popt, { startTable: i === 0, stopTable: false, priorRecords: prior, isPager: true });
    prior += chunk.rows.length;
  }
  out += printQuery({ ...result, rows: [] }, popt, { startTable: false, stopTable: true, priorRecords: prior, isPager: true });
  return out;
}

const raw = await rawQueries(QUERIES.map(([, sql]) => sql));
let pass = 0;
let fail = 0;
const failures = [];
const RUNS = [];
for (const pairs of CONFIGS) RUNS.push([pairs, 0]);
for (const pairs of CONFIGS) RUNS.push([pairs, 3]);
for (const [pairs, fetchCount] of RUNS) {
  const cfgName = (fetchCount ? `FETCH_COUNT=${fetchCount} ` : '') +
    (pairs.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ') || '(defaults)');
  const outputs = runPsql(pairs, fetchCount);
  const popt = toPopt(pairs);
  QUERIES.forEach(([qname, , meta], qi) => {
    const name = `${cfgName} :: ${qname}`;
    if (filter && !name.includes(filter)) return;
    const expected = outputs[qi];
    let got;
    try {
      if (meta) got = printQuery(raw[qi], { ...popt, nullPrint: '' }, { title: meta.title });
      else got = fetchCount ? printChunked(raw[qi], popt, fetchCount) : printQuery(raw[qi], popt);
    } catch (err) {
      got = `<<exception: ${err.stack}>>`;
    }
    if (got === expected) pass++;
    else {
      fail++;
      failures.push(name);
      if (verbose || failures.length <= 15) {
        console.log(`FAIL ${name}`);
        console.log(showDiff(expected, got));
      }
    }
  });
}
// printTable() with explicit footers (describe.c's \d): derive the content from psql's
// own unaligned output, then compare the other formats.
const TABLE_CMDS = ['\\d employers', '\\d positions', '\\d current_position'];
const TABLE_CONFIGS = [[], [['border', '2']], [['border', '0']], [['expanded', 'on']], [['expanded', 'on'], ['border', '2']],
  [['expanded', 'on'], ['border', '0']], [['linestyle', 'unicode']], [['format', 'wrapped'], ['columns', '40']],
  [['expanded', 'auto'], ['columns', '40']], [['tuples_only', 'on']], [['format', 'unaligned'], ['expanded', 'on']],
  [['format', 'csv']], [['format', 'html']], [['format', 'html'], ['expanded', 'on']], [['format', 'asciidoc']],
  [['format', 'asciidoc'], ['expanded', 'on']], [['format', 'latex']], [['format', 'latex'], ['expanded', 'on']],
  [['format', 'latex-longtable']], [['format', 'troff-ms']], [['format', 'troff-ms'], ['expanded', 'on']],
  [['footer', 'off']], [['title', 'ignored']]];
function psqlCmd(script) {
  const res = spawnSync(PSQL, ['-X', '-q', '-h', '127.0.0.1', '-p', String(port), '-U', 'visitor', '-d', 'chelsea_dole'], {
    input: script, env: { ...process.env, PGSSLMODE: 'disable', PGGSSENCMODE: 'disable', COLUMNS: '', PAGER: '' },
  });
  return res.stdout.toString('utf8');
}
for (const cmd of TABLE_CMDS) {
  const unal = psqlCmd(`\\pset format unaligned\n${cmd}\n`).replace(/\n$/, '').split('\n');
  const title = unal[0];
  const headers = unal[1].split('|');
  let k = 2;
  const cells = [];
  while (k < unal.length && unal[k].split('|').length === headers.length) cells.push(unal[k++].split('|'));
  // describeOneTableDetails(): myopt.default_footer = false; myopt.expanded = false
  const content = { title, headers, aligns: headers.map(() => 'l'), cells, footers: unal.slice(k), defaultFooter: false };
  for (const pairs of TABLE_CONFIGS) {
    const name = `printTable ${cmd} ` + pairs.map(([kk, v]) => `${kk}=${JSON.stringify(v)}`).join(' ');
    if (filter && !name.includes(filter)) continue;
    const expected = psqlCmd(pairs.map(([kk, v]) => `\\pset ${kk} ${psqlQuote(v)}\n`).join('') + cmd + '\n');
    const got = printTable(content, { ...toPopt(pairs.filter(([kk]) => kk !== 'title')), expanded: 'off' });
    if (got === expected) pass++;
    else {
      fail++;
      failures.push(name);
      console.log(`FAIL ${name}`);
      console.log(showDiff(expected, got));
    }
  }
}

console.log(`\n${pass} passed, ${fail} failed (${CONFIGS.length} configs x ${QUERIES.length} queries, with and without FETCH_COUNT; plus ${TABLE_CMDS.length * TABLE_CONFIGS.length} printTable cases)`);
if (fail) {
  fs.writeFileSync(new URL('./failures.txt', import.meta.url), failures.join('\n') + '\n');
  console.log('failing case names written to tools/psql-oracle/tests/print/failures.txt');
}
process.exit(fail ? 1 : 0);
