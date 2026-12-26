// Converts the GENERATED psql 19 sources src/bin/psql/sql_help.c + sql_help.h into
// js/psql/sql_help.json (consumed by js/psql/help.js helpSQL()).
// Usage: node tools/psql-oracle/tests/describe/gen_sql_help.mjs [srcdir] [outfile]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const srcdir = process.argv[2] ||
  path.join(os.homedir(), 'Library/Caches/psql-oracle/postgresql-19.0/src/bin/psql');
const outfile = process.argv[3] ||
  new URL('../../../../js/psql/sql_help.json', import.meta.url).pathname;

const c = fs.readFileSync(path.join(srcdir, 'sql_help.c'), 'utf8');
const h = fs.readFileSync(path.join(srcdir, 'sql_help.h'), 'utf8');

const count = Number(/#define QL_HELP_COUNT\s+(\d+)/.exec(h)[1]);
const maxCmdLen = Number(/#define QL_MAX_CMD_LEN\s+(\d+)/.exec(h)[1]);

// Decode a run of adjacent C string literals.
function cstr(text) {
  let out = '';
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(text))) {
    out += m[1].replace(/\\(.)/g, (_, ch) => ({ n: '\n', t: '\t', '"': '"', '\\': '\\' }[ch] ?? ch));
  }
  return out;
}

// Tokenize the argument list of appendPQExpBuffer(buf, <fmt>, args...)
function splitArgs(s) {
  const args = [];
  let depth = 0, cur = '', inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\') { cur += s[++i]; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; cur += ch; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { args.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

const syntax = {};
const fnRe = /static void\nsql_help_(\w+)\(PQExpBuffer buf\)\n\{\n([\s\S]*?)\n\}\n/g;
let m;
while ((m = fnRe.exec(c))) {
  const body = m[2];
  const call = /appendPQExpBuffer\(buf,([\s\S]*)\);\s*$/.exec(body);
  if (!call) throw new Error('no call in ' + m[1]);
  const args = splitArgs(call[1]);
  const fmt = cstr(args[0]);
  const vals = args.slice(1).map((a) => {
    const mm = /^_\(([\s\S]*)\)$/.exec(a);
    if (!mm) throw new Error('unexpected arg ' + a);
    return cstr(mm[1]);
  });
  let k = 0;
  const text = fmt.replace(/%([s%])/g, (_, t) => (t === '%' ? '%' : vals[k++]));
  if (k !== vals.length) throw new Error('arg count mismatch in ' + m[1]);
  syntax[m[1]] = text;
}

const tbl = c.slice(c.indexOf('const struct _helpStruct QL_HELP[] = {'));
const entRe = /\{"((?:[^"\\]|\\.)*)",\s*N_\(((?:"(?:[^"\\]|\\.)*"\s*)+)\),\s*"([^"]*)",\s*sql_help_(\w+),\s*(\d+)\}/g;
const items = [];
while ((m = entRe.exec(tbl))) {
  if (!(m[4] in syntax)) throw new Error('missing syntax fn ' + m[4]);
  items.push({ cmd: cstr(`"${m[1]}"`), help: cstr(m[2]), docbookId: m[3], syntax: syntax[m[4]], nlCount: Number(m[5]) });
}
if (items.length !== count) throw new Error(`expected ${count} items, got ${items.length}`);

fs.writeFileSync(outfile, JSON.stringify({ majorVersion: '19', maxCmdLen, items }) + '\n');
console.log(`wrote ${items.length} help items to ${outfile}`);
