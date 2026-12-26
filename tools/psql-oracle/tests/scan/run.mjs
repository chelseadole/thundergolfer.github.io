// Oracle test for js/psql/scan.js.
//
// usage: node tools/psql-oracle/tests/scan/run.mjs [port] [--only NAME]
//
// Starts tools/psql-oracle/server.mjs on <port> (default 55432) unless one is already
// listening, then for every case drives the REAL psql 19 interactively through a pty
// (pty_psql.py: -n, PROMPT1/PROMPT2 encode %R and %l, -L logs every query sent) and
// compares, line by line, with a miniature main loop built on PsqlScanner:
//   - the exact text of every query sent to the server (psql -L log),
//   - the prompt shown after each line (PROMPT1 vs PROMPT2, %R, %l),
//   - stdout printed by \echo / \p, and lexer/command messages on stderr.
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PsqlScanner } from '../../../../js/psql/scan.js';
import { CASES } from './cases.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const port = Number(args.find((a) => /^\d+$/.test(a)) || 55432);
const onlyIdx = args.indexOf('--only');
const only = onlyIdx >= 0 ? args[onlyIdx + 1] : null;
const verbose = args.includes('-v');

function portOpen(p) {
  return new Promise((resolve) => {
    const s = net.connect(p, '127.0.0.1');
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
  });
}

async function ensureServer() {
  if (await portOpen(port)) return null;
  const srv = spawn(process.execPath, [path.join(here, '../../server.mjs'), String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    srv.stdout.on('data', (d) => { if (String(d).includes('ready')) resolve(); });
    srv.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
  return srv;
}

// ---------------------------------------------------------------------------
// Miniature psql main loop (enough of command.c to exercise the scanner)

const BOOL_TRUE = /^(t|tr|tru|true|y|ye|yes|on|1)$/i;
const BOOL_FALSE = /^(f|fa|fal|fals|false|n|no|of|off|0)$/i;

function simulate(lines, opts = {}) {
  const vars = new Map();
  const cond = []; // 'true' | 'false' | 'ignored' | 'else-true' | 'else-false', each {state, qlen, lex}
  const active = () => cond.every((c) => c.state === 'true' || c.state === 'else-true');
  const steps = [];
  const queries = [];
  let out = '';
  let err = '';
  const sc = new PsqlScanner({
    getVariable: (n) => vars.get(n),
    isActive: active,
    singleLine: !!opts.singleLine,
    onBacktick: (cmd) => {
      const r = spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8' });
      return r.stdout;
    },
    log: (level, msg) => { err += msg + '\n'; },
  });

  function handle(cmd) {
    const act = active();
    const ignoreNormal = () => { while (sc.slashArg('normal') !== null); };
    if (!act && !['if', 'elif', 'else', 'endif'].includes(cmd))
      err += `\\${cmd} command ignored; use \\endif or Ctrl-C to exit current \\if block\n`;
    switch (cmd) {
      case 'echo':
      case 'qecho':
      case 'warn': {
        if (!act) { ignoreNormal(); return 'skip'; }
        let s = '';
        let first = true;
        let noNl = false;
        let v;
        while ((v = sc.slashArg('normal')) !== null) {
          if (first && !noNl && !sc.lastQuote && v === '-n') noNl = true;
          else { if (first) first = false; else s += ' '; s += v; }
        }
        if (!noNl) s += '\n';
        if (cmd === 'echo') out += s;
        else if (cmd === 'warn') err += s;
        return 'skip';
      }
      case 'set': {
        if (!act) { ignoreNormal(); return 'skip'; }
        const name = sc.slashArg('normal');
        if (name === null) return 'skip';
        let val = sc.slashArg('normal') ?? '';
        let o;
        while ((o = sc.slashArg('normal')) !== null) val += o;
        vars.set(name, val);
        return 'skip';
      }
      case 'unset': {
        if (!act) { ignoreNormal(); return 'skip'; }
        const name = sc.slashArg('normal');
        if (name === null) { err += '\\unset: missing required argument\n'; return 'error'; }
        vars.delete(name);
        return 'skip';
      }
      case 'x': {
        if (!act) { ignoreNormal(); return 'skip'; }
        const v = sc.slashArg('normal', { semicolon: true });
        if (v !== null && !BOOL_TRUE.test(v) && !BOOL_FALSE.test(v) && v.toLowerCase() !== 'auto') {
          err += `unrecognized value "${v}" for "expanded"\nAvailable values are: on, off, auto.\n`;
          return 'error';
        }
        return 'skip';
      }
      case 'dt':
      case 'dt+':
      case 'd': {
        if (!act) { ignoreNormal(); return 'skip'; }
        sc.slashArg('normal', { semicolon: true });
        return 'skip';
      }
      case 'g':
      case 'gx': {
        let f = sc.slashArg('filepipe');
        if (!act) return 'skip';
        if (f !== null) throw new Error('test corpus must not use \\g FILE');
        return 'send';
      }
      case 'h': {
        if (!act) { sc.slashArg('whole_line'); return 'skip'; }
        const t = sc.slashArg('whole_line', { semicolon: true });
        if (t === null || t === '') throw new Error('test corpus must not use bare \\h');
        out += `No help available for "${t}".\nTry \\h with no arguments to see available help.\n`;
        return 'skip';
      }
      case 'p':
        if (act) {
          if (sc.queryBuffer.length) out += sc.queryBuffer + '\n';
          else if (sc.previousBuffer.length) out += sc.previousBuffer + '\n';
        }
        return 'skip';
      case 'r':
        if (act) sc.resetBuffer();
        return 'skip';
      case 'if': {
        if (act) {
          const top = { state: 'true', qlen: 0, lex: null };
          cond.push(top);
          top.qlen = sc.queryBuffer.length; top.lex = sc.getLexState();
          const parts = [];
          let v;
          while ((v = sc.slashArg('normal')) !== null) parts.push(v);
          const e = parts.join(' ');
          if (!BOOL_TRUE.test(e)) top.state = 'false';
        } else {
          const top = { state: 'ignored', qlen: sc.queryBuffer.length, lex: sc.getLexState() };
          cond.push(top);
          ignoreNormal();
        }
        return 'skip';
      }
      case 'else': {
        const top = cond[cond.length - 1];
        if (!top) { err += '\\else: no matching \\if\n'; return 'error'; }
        if (top.state === 'true') {
          top.qlen = sc.queryBuffer.length; top.lex = sc.getLexState();
          top.state = 'else-false';
        } else if (top.state === 'false') {
          sc.queryBuffer = sc.queryBuffer.slice(0, top.qlen); sc.setLexState(top.lex);
          top.state = 'else-true';
        } else if (top.state === 'ignored') {
          sc.queryBuffer = sc.queryBuffer.slice(0, top.qlen); sc.setLexState(top.lex);
        } else { err += '\\else: cannot occur after \\else\n'; return 'error'; }
        return 'skip';
      }
      case 'endif': {
        const top = cond[cond.length - 1];
        if (!top) { err += '\\endif: no matching \\if\n'; return 'error'; }
        if (!(top.state === 'true' || top.state === 'else-true')) {
          sc.queryBuffer = sc.queryBuffer.slice(0, top.qlen); sc.setLexState(top.lex);
        }
        cond.pop();
        return 'skip';
      }
      default:
        if (!act) {
          // inactive branch: psql still validates the command name
          err += `invalid command \\${cmd}\nTry \\? for help.\n`;
          return 'error';
        }
        err += `invalid command \\${cmd}\nTry \\? for help.\n`;
        return 'error';
    }
  }

  for (const line of lines) {
    out = '';
    err = '';
    sc.feed(line);
    for (;;) {
      const ev = sc.next();
      if (ev.type === 'need_more') break;
      if (ev.type === 'send') {
        queries.push(ev.sql);
      } else if (ev.type === 'ignored') {
        err += 'query ignored; use \\endif or Ctrl-C to exit current \\if block\n';
      } else if (ev.type === 'backslash') {
        const status = handle(ev.command);
        const extra = sc.slashEnd({ error: status === 'error' });
        if (status !== 'error' && active()) {
          for (const a of extra) err += `\\${ev.command}: extra argument "${a}" ignored\n`;
        }
        if (status === 'send') queries.push(sc.sendBuffer());
      }
    }
    const ps = sc.promptStatus;
    steps.push({
      out,
      err,
      prompt: { n: ps === '' ? 1 : 2, R: ps === '' ? (active() ? (opts.singleLine ? '^' : '=') : '@') : ps, l: String(sc.stmtLineno) },
    });
  }
  return { steps, queries };
}

// ---------------------------------------------------------------------------

function filterServerErr(s) {
  // drop server ErrorResponse/notice blocks, which the scanner does not produce
  const outLines = [];
  let inBlock = false;
  for (const l of s.split('\n')) {
    if (/^(ERROR|WARNING|NOTICE|INFO|DETAIL|HINT|CONTEXT|QUERY|LINE \d+):/.test(l)) {
      // a message containing a newline continues on the next line (odd number of '"')
      inBlock = (l.split('"').length - 1) % 2 === 1 ? 'cont' : true;
      continue;
    }
    if (inBlock === 'cont') { inBlock = true; continue; }
    if (inBlock && /^\s*\^\s*$/.test(l)) continue;
    inBlock = false;
    outLines.push(l);
  }
  return outLines.join('\n');
}

const cases = only ? CASES.filter((c) => c.name === only) : CASES;
const srv = await ensureServer();
let failed = 0;
try {
  const r = spawnSync('python3', [path.join(here, 'pty_psql.py'), String(port)], {
    input: JSON.stringify(cases),
    maxBuffer: 1 << 28,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error('pty_psql.py failed: ' + r.stderr);
  const oracle = JSON.parse(r.stdout);
  cases.forEach((c, i) => {
    const want = oracle[i];
    const got = simulate(c.lines, { singleLine: (c.args || []).includes('-S') });
    const problems = [];
    if (JSON.stringify(want.queries) !== JSON.stringify(got.queries)) {
      problems.push(`queries:\n    psql: ${JSON.stringify(want.queries)}\n    scan: ${JSON.stringify(got.queries)}`);
    }
    c.lines.forEach((line, j) => {
      const w = want.steps[j];
      const g = got.steps[j];
      if (!w) { problems.push(`line ${j + 1}: psql produced no step`); return; }
      const wout = w.out.replace(/\r\n/g, '\n');
      if (JSON.stringify(w.prompt) !== JSON.stringify(g.prompt))
        problems.push(`line ${j + 1} ${JSON.stringify(line)} prompt: psql ${JSON.stringify(w.prompt)} scan ${JSON.stringify(g.prompt)}`);
      if (wout !== g.out)
        problems.push(`line ${j + 1} ${JSON.stringify(line)} stdout: psql ${JSON.stringify(wout)} scan ${JSON.stringify(g.out)}`);
      const werr = filterServerErr(w.err);
      if (werr !== g.err)
        problems.push(`line ${j + 1} ${JSON.stringify(line)} stderr: psql ${JSON.stringify(werr)} scan ${JSON.stringify(g.err)}`);
    });
    if (problems.length) {
      failed++;
      console.log(`FAIL ${c.name}\n  ${problems.join('\n  ')}`);
    } else {
      console.log(`ok   ${c.name}`);
      if (verbose) console.log('     ' + JSON.stringify(want.queries));
    }
  });
} finally {
  if (srv) srv.kill();
}
console.log(`\n${cases.length - failed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
