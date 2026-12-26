/**
 * psql.js — psql 19's main loop for the browser terminal.
 *
 * Ports the parts of src/bin/psql/{mainloop.c, common.c, command.c, prompt.c,
 * variables.c, startup.c} and libpq's pqBuildErrorMessage3/reportErrorPosition
 * that decide what an interactive psql session prints. Lexing is scan.js, output
 * formatting print.js, \d* describe.js, help text help.js. No DOM access.
 *
 *   const psql = new Psql({ conn, write(text, stream) })   // stream: 'out' | 'err'
 *   psql.banner(); psql.prompt(); await psql.feedLine(line); await psql.interrupt()
 *
 * conn is a PsqlWorkerClient (or anything with exec/describe/cancel/params).
 */

import { PsqlScanner } from './scan.js';
import { printQuery, printTable, defaultPrintOptions, ucsWcwidth } from './print.js';
import { execCommandD, execCommandList, execCommandZ, execSf, execSv } from './describe.js';
import * as help from './help.js';

// Virtual connection parameters. There is no network: the server runs in the tab.
const CONN = { dbname: 'chelsea_dole', user: 'visitor', host: 'pglite', port: '5432' };

const IF_NONE = 0, IF_TRUE = 1, IF_FALSE = 2, IF_IGNORED = 3, IF_ELSE_TRUE = 4, IF_ELSE_FALSE = 5;

// ---------------------------------------------------------------------------
// libpq error formatting (fe-protocol3.c)
// ---------------------------------------------------------------------------

function dsplen(ch) {
  const w = ucsWcwidth(ch.codePointAt(0));
  return w <= 0 ? 1 : w;
}

function reportErrorPosition(query, loc) {
  const DISPLAY_SIZE = 60, MIN_RIGHT_CUT = 10;
  loc--;
  if (loc < 0) return '';
  const chars = Array.from(query).map((c) => (c === '\t' ? ' ' : c));
  const scr = [];
  let scroffset = 0, locLine = 1, ibeg = 0, iend = -1, cno;
  for (cno = 0; cno < chars.length; cno++) {
    const ch = chars[cno];
    scr[cno] = scroffset;
    if (ch === '\r' || ch === '\n') {
      if (cno < loc) {
        if (ch === '\r' || cno === 0 || chars[cno - 1] !== '\r') locLine++;
        ibeg = cno + 1;
      } else { iend = cno; break; }
    }
    scroffset += dsplen(ch);
  }
  if (iend < 0) { iend = cno; scr[iend] = scroffset; }
  if (loc > cno) return '';
  let begTrunc = false, endTrunc = false;
  if (scr[iend] - scr[ibeg] > DISPLAY_SIZE) {
    if (scr[ibeg] + DISPLAY_SIZE >= scr[loc] + MIN_RIGHT_CUT) {
      while (scr[iend] - scr[ibeg] > DISPLAY_SIZE) iend--;
      endTrunc = true;
    } else {
      while (scr[loc] + MIN_RIGHT_CUT < scr[iend]) { iend--; endTrunc = true; }
      while (scr[iend] - scr[ibeg] > DISPLAY_SIZE) { ibeg++; begTrunc = true; }
    }
  }
  let prefix = `LINE ${locLine}: `;
  if (begTrunc) prefix += '...';
  let width = 0;
  for (const c of prefix) width += dsplen(c);
  let msg = prefix + chars.slice(ibeg, iend).join('') + (endTrunc ? '...' : '') + '\n';
  msg += ' '.repeat(width + scr[loc] - scr[ibeg]) + '^\n';
  return msg;
}

/** pqBuildErrorMessage3: e = ErrorResponse/NoticeResponse fields, query = text sent. */
export function buildErrorMessage(e, query, verbosity = 'default', showContext = 'errors', isError = true) {
  let msg = e.severity ? `${e.severity}:  ` : '';
  if (verbosity === 'sqlstate' && e.code) return msg + e.code + '\n';
  if (verbosity === 'sqlstate') verbosity = 'terse';
  if (verbosity === 'verbose' && e.code) msg += `${e.code}: `;
  if (e.message) msg += e.message;
  let qtext = null, qpos = 0;
  if (e.position) {
    if (verbosity !== 'terse' && query != null) { qtext = query; qpos = parseInt(e.position, 10); }
    else msg += ` at character ${e.position}`;
  } else if (e.internalPosition) {
    if (verbosity !== 'terse' && e.internalQuery) { qtext = e.internalQuery; qpos = parseInt(e.internalPosition, 10); }
    else msg += ` at character ${e.internalPosition}`;
  }
  msg += '\n';
  if (verbosity !== 'terse') {
    if (qtext && qpos > 0) msg += reportErrorPosition(qtext, qpos);
    if (e.detail) msg += `DETAIL:  ${e.detail}\n`;
    if (e.hint) msg += `HINT:  ${e.hint}\n`;
    if (e.internalQuery) msg += `QUERY:  ${e.internalQuery}\n`;
    if (showContext === 'always' || (showContext === 'errors' && isError)) {
      if (e.where) msg += `CONTEXT:  ${e.where}\n`;
    }
  }
  if (verbosity === 'verbose') {
    if (e.schema) msg += `SCHEMA NAME:  ${e.schema}\n`;
    if (e.table) msg += `TABLE NAME:  ${e.table}\n`;
    if (e.column) msg += `COLUMN NAME:  ${e.column}\n`;
    if (e.dataType) msg += `DATATYPE NAME:  ${e.dataType}\n`;
    if (e.constraint) msg += `CONSTRAINT NAME:  ${e.constraint}\n`;
    if (e.routine || e.file || e.line) {
      msg += 'LOCATION:  ';
      if (e.routine) msg += `${e.routine}, `;
      if (e.file && e.line) msg += `${e.file}:${e.line}`;
      msg += '\n';
    }
  }
  return msg;
}

// ---------------------------------------------------------------------------
// variables.c helpers
// ---------------------------------------------------------------------------

function parseBool(value, name, log) {
  const v = (value ?? '').toLowerCase();
  const n = v.length;
  if (n > 0 && 'true'.startsWith(v)) return true;
  if (n > 0 && 'false'.startsWith(v)) return false;
  if (n > 0 && 'yes'.startsWith(v)) return true;
  if (n > 0 && 'no'.startsWith(v)) return false;
  if (n >= 2 && 'on'.startsWith(v)) return true;
  if (n >= 2 && 'off'.startsWith(v)) return false;
  if (v === '1') return true;
  if (v === '0') return false;
  if (name) log(`unrecognized value "${value}" for "${name}": Boolean expected`);
  return null;
}

function parseNum(value, name, log) {
  const s = value ?? '';
  if (/^[+-]?(0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)$/i.test(s)) {
    const n = Number.parseInt(s, /^[+-]?0x/i.test(s) ? 16 : /^[+-]?0[0-7]/.test(s) ? 8 : 10);
    if (Number.isFinite(n) && Math.abs(n) <= 2147483647) return n;
  }
  if (name) log(`invalid value "${value}" for "${name}": integer expected`);
  return null;
}

function enumError(log, name, value, choices) {
  log(`unrecognized value "${value}" for "${name}"\nAvailable values are: ${choices}.`);
}

function cmdTuples(tag) {
  const m = /^(?:INSERT \d+|SELECT|UPDATE|DELETE|MERGE|MOVE|FETCH|COPY) (\d+)$/.exec(tag || '');
  return m ? m[1] : '';
}

// ---------------------------------------------------------------------------
// Psql
// ---------------------------------------------------------------------------

export class Psql {
  constructor({ conn, write }) {
    this.conn = conn;
    this.write = write;
    this.popt = defaultPrintOptions();
    this.timing = false;
    this.txStatus = 'I';
    this.lastError = null;
    this.cond = [];
    this.history = [];
    this.historyBuf = '';
    this.gsetPrefix = null;
    this.gexec = false;
    this.gdesc = false;
    this.gsavepopt = null;
    this.vars = new Map();
    this.terminated = false;
    this._initVars();
    this.sc = new PsqlScanner({
      getVariable: (name) => this.vars.get(name),
      isActive: () => this._active(),
      log: (level, m) => this.err(m + '\n'),
    });
  }

  out(s) { this.write(s, 'out'); }
  err(s) { this.write(s, 'err'); }
  log(s) { this.err(s + '\n'); }

  get params() { return this.conn.params || {}; }

  // ---- variables (startup.c hooks) --------------------------------------

  _initVars() {
    const sv = this.conn.serverVersion || '19.0';
    const svn = String(this.params.server_version_num || '190000');
    const defaults = {
      AUTOCOMMIT: 'on', COMP_KEYWORD_CASE: 'preserve-upper', DBNAME: CONN.dbname, ECHO: 'none',
      ECHO_HIDDEN: 'off', ENCODING: 'UTF8', FETCH_COUNT: '0', HIDE_TABLEAM: 'off',
      HIDE_TOAST_COMPRESSION: 'off', HISTCONTROL: 'none', HISTSIZE: '500', HOST: CONN.host,
      IGNOREEOF: '0', LAST_ERROR_MESSAGE: '', LAST_ERROR_SQLSTATE: '00000', ON_ERROR_ROLLBACK: 'off',
      ON_ERROR_STOP: 'off', PIPELINE_COMMAND_COUNT: '0', PIPELINE_RESULT_COUNT: '0',
      PIPELINE_SYNC_COUNT: '0', PORT: CONN.port, PROMPT1: '%/%R%x%# ', PROMPT2: '%/%R%x%# ',
      PROMPT3: '>> ', QUIET: 'off', SERVER_VERSION_NAME: sv, SERVER_VERSION_NUM: svn,
      SHOW_ALL_RESULTS: 'on', SHOW_CONTEXT: 'errors', SINGLELINE: 'off', SINGLESTEP: 'off',
      USER: CONN.user, VERBOSITY: 'default',
      VERSION: `PostgreSQL ${sv} (psql port in JavaScript, running in your browser)`,
      VERSION_NAME: sv, VERSION_NUM: svn, WATCH_INTERVAL: '2',
    };
    for (const [k, v] of Object.entries(defaults)) this.vars.set(k, v);
  }

  _hook(name, value) {
    const L = (m) => this.log(m);
    const bools = ['AUTOCOMMIT', 'ON_ERROR_STOP', 'QUIET', 'SINGLELINE', 'SINGLESTEP',
      'SHOW_ALL_RESULTS', 'HIDE_TOAST_COMPRESSION', 'HIDE_TABLEAM'];
    const enums = {
      ECHO: ['none, errors, queries, all', ['none', 'errors', 'queries', 'all'], 'none'],
      ECHO_HIDDEN: ['on, off, noexec', null, 'off'],
      ON_ERROR_ROLLBACK: ['on, off, interactive', null, 'off'],
      COMP_KEYWORD_CASE: ['lower, upper, preserve-lower, preserve-upper',
        ['lower', 'upper', 'preserve-lower', 'preserve-upper'], 'preserve-upper'],
      HISTCONTROL: ['none, ignorespace, ignoredups, ignoreboth',
        ['none', 'ignorespace', 'ignoredups', 'ignoreboth'], 'none'],
      VERBOSITY: ['default, verbose, terse, sqlstate', ['default', 'verbose', 'terse', 'sqlstate'], 'default'],
      SHOW_CONTEXT: ['never, errors, always', ['never', 'errors', 'always'], 'errors'],
    };
    const nums = { FETCH_COUNT: '0', HISTSIZE: '500', IGNOREEOF: '0' };
    if (bools.includes(name)) {
      if (value === null) value = 'off'; else if (value === '') value = 'on';
      return parseBool(value, name, L) === null ? undefined : value;
    }
    if (name in nums) {
      if (value === null) value = nums[name];
      return parseNum(value, name, L) === null ? undefined : value;
    }
    if (name in enums) {
      const [list, choices, dflt] = enums[name];
      if (value === null) value = dflt;
      if (choices) {
        if (!choices.includes(value.toLowerCase())) { enumError(L, name, value, list); return undefined; }
      } else {
        const special = name === 'ECHO_HIDDEN' ? 'noexec' : 'interactive';
        if (value.toLowerCase() !== special && parseBool(value, null, L) === null) {
          enumError(L, name, value, list); return undefined;
        }
      }
      return value;
    }
    if (name === 'WATCH_INTERVAL') return value === null ? '2' : value;
    return value;
  }

  setVariable(name, value) {
    if (!/^[A-Za-z0-9_\u0080-\uffff]+$/.test(name)) {
      if (value === null) return true;
      this.log(`invalid variable name: "${name}"`);
      return false;
    }
    const v = this._hook(name, value);
    if (v === undefined) return false;
    if (v === null) this.vars.delete(name); else this.vars.set(name, v);
    return true;
  }

  v(name) { return this.vars.get(name); }
  get quiet() { return parseBool(this.v('QUIET'), null) === true; }

  // ---- prompts (prompt.c) -----------------------------------------------

  _active() {
    if (!this.cond.length) return true;
    const s = this.cond[this.cond.length - 1].state;
    return s === IF_TRUE || s === IF_ELSE_TRUE;
  }

  banner() {
    const sv = this.conn.serverVersion || '19.0';
    return `psql (${sv})\nType "help" for help.\n\n`;
  }

  prompt() {
    const status = this.sc.promptStatus;
    const src = status === '' ? this.v('PROMPT1') : this.v('PROMPT2');
    let out = '';
    for (let i = 0; i < (src || '').length; i++) {
      const ch = src[i];
      if (ch !== '%') { out += ch; continue; }
      const c = src[++i];
      switch (c) {
        case '/': out += CONN.dbname; break;
        case '~': out += CONN.dbname === CONN.user ? '~' : CONN.dbname; break;
        case 'n': out += this.params.session_authorization || CONN.user; break;
        case 'M': case 'm': out += CONN.host; break;
        case '>': out += CONN.port; break;
        case 'p': out += this.conn.backendPid ?? ''; break;
        case 'S': out += this.params.search_path ?? '?'; break;
        case 'l': out += String(this.sc.stmtLineno ?? 1); break;
        case 'R':
          if (status === '') out += !this._active() ? '@' : parseBool(this.v('SINGLELINE'), null) ? '^' : '=';
          else out += status;
          break;
        case 'x': out += this.txStatus === 'T' ? '*' : this.txStatus === 'E' ? '!' : ''; break;
        case '#': out += this.params.is_superuser === 'on' ? '#' : '>'; break;
        case '%': out += '%'; break;
        case ':': {
          const end = src.indexOf(':', i + 1);
          if (end > i) { out += this.v(src.slice(i + 1, end)) ?? ''; i = end; }
          break;
        }
        case '[': case ']': break;
        default: if (c !== undefined) out += c;
      }
    }
    return out;
  }

  // ---- main loop (mainloop.c) -------------------------------------------

  async feedLine(line) {
    const word = PsqlScanner.assistanceWord(line);
    const buffered = this.sc.queryBuffer.length > 0;
    if (word === 'help') {
      if (buffered) this.out(help.printHelpText(false));
      else { this.out(help.printHelpText(true)); this._history(line, true); return; }
    } else if (word === 'exit' || word === 'quit') {
      const st = this.sc.promptStatus;
      if (!buffered) { this.terminated = true; return; }
      this.out(st === '' || st === '-' || st === '(' ? 'Use \\q to quit.\n' : 'Use control-D to quit.\n');
    } else if (word === 'q' && buffered && !['', '-', '('].includes(this.sc.promptStatus)) {
      this.out('Use control-D to quit.\n');
    }

    this.sc.feed(line);
    let saved = false;
    for (;;) {
      const ev = this.sc.next();
      if (ev.type === 'need_more') break;
      if (ev.type === 'send') {
        if (!saved) { this._history(line, true); saved = true; }
        await this.sendQuery(ev.sql);
      } else if (ev.type === 'ignored') {
        this.log('query ignored; use \\endif or Ctrl-C to exit current \\if block');
      } else if (ev.type === 'backslash') {
        if (!saved) { this._history(line, true); saved = true; }
        const status = await this._slash(ev.command);
        if (status === 'terminate') { this.terminated = true; return; }
      }
    }
    if (!saved) this._history(line, this.sc.queryBuffer.length === 0);
  }

  _history(line, flush) {
    this.historyBuf = this.historyBuf ? this.historyBuf + '\n' + line : line;
    if (flush && this.historyBuf.trim()) {
      if (this.history[this.history.length - 1] !== this.historyBuf) this.history.push(this.historyBuf);
      this.historyBuf = '';
    } else if (flush) this.historyBuf = '';
  }

  /** Ctrl+C. Returns true if a running query was cancelled. */
  async interrupt() {
    if (this.busy) {
      this.err('Cancel request sent\n');
      await this.conn.cancel();
      return true;
    }
    this.sc.resetBuffer();
    this.historyBuf = '';
    this.out('\n');
    if (this.cond.length) { this.log('\\if: escaped'); this.cond.pop(); }
    return false;
  }

  // ---- query execution (common.c) ---------------------------------------

  async sendQuery(sql) {
    let ok = false;
    const echo = this.v('ECHO');
    if (echo === 'queries') this.out(sql + '\n');
    this.busy = true;
    try {
      if (this.txStatus === 'I' && parseBool(this.v('AUTOCOMMIT'), null) === false && !/^\s*(begin|start|commit|end|rollback|abort|vacuum|savepoint|release|prepare|set|show|\\)/i.test(sql)) {
        const r = await this.conn.exec('BEGIN');
        this.txStatus = r.txStatus;
        if (r.error) { this.err(this._fmt(r.error, 'BEGIN')); return false; }
      }
      let svpt = false;
      const oer = (this.v('ON_ERROR_ROLLBACK') || 'off').toLowerCase();
      if (this.txStatus === 'T' && parseBool(oer, null) !== false) {
        const r = await this.conn.exec('SAVEPOINT pg_psql_temporary_savepoint');
        if (r.error) { this.err(this._fmt(r.error, null)); return false; }
        svpt = true;
      }
      const t0 = performance.now();
      const res = this.gdesc ? await this._describeQuery(sql) : await this._execAndPrint(sql);
      ok = res.ok;
      const elapsed = performance.now() - t0;
      if (!ok && echo === 'errors') this.err(`STATEMENT:  ${sql}\n`);
      if (svpt) {
        let cmd = null;
        if (this.txStatus === 'E') cmd = 'ROLLBACK TO pg_psql_temporary_savepoint';
        else if (this.txStatus === 'T' && !res.svptGone) cmd = 'RELEASE pg_psql_temporary_savepoint';
        if (cmd) { const r = await this.conn.exec(cmd); this.txStatus = r.txStatus; }
      }
      if (this.timing) this.out(formatTiming(elapsed));
    } finally {
      this.busy = false;
      if (this.gsavepopt) { this.popt = this.gsavepopt; this.gsavepopt = null; }
      this.gsetPrefix = null;
      this.gdesc = false;
      this.gexec = false;
    }
    return ok;
  }

  _fmt(e, query, isError = true) {
    return buildErrorMessage(e, query, (this.v('VERBOSITY') || 'default').toLowerCase(),
      (this.v('SHOW_CONTEXT') || 'errors').toLowerCase(), isError);
  }

  _printNotice(n) {
    this.err(this._fmt(n, null, false));
  }

  _setResultVars(ok, tagOrError) {
    if (ok) {
      this.vars.set('ERROR', 'false');
      this.vars.set('SQLSTATE', '00000');
      this.vars.set('ROW_COUNT', cmdTuples(tagOrError) || '0');
    } else {
      this.vars.set('ERROR', 'true');
      this.vars.set('SQLSTATE', tagOrError.code || '');
      this.vars.set('ROW_COUNT', '0');
      this.vars.set('LAST_ERROR_SQLSTATE', tagOrError.code || '');
      this.vars.set('LAST_ERROR_MESSAGE', tagOrError.message || '');
    }
  }

  _printStatus(tag) {
    if (!this.quiet) this.out((this.popt.format === 'html' ? `<p>${tag}</p>` : tag) + '\n');
  }

  _printTuples(r) {
    const fetch = parseInt(this.v('FETCH_COUNT') || '0', 10);
    if (fetch > 0 && r.rows.length > 0) {
      let s = '';
      for (let i = 0; i < r.rows.length; i += fetch) {
        s += printQuery({ ...r, rows: r.rows.slice(i, i + fetch) }, this.popt,
          { startTable: i === 0, stopTable: false, priorRecords: i, isPager: true });
      }
      s += printQuery({ ...r, rows: [] }, this.popt,
        { startTable: false, stopTable: true, priorRecords: r.rows.length, isPager: true });
      this.out(s);
    } else {
      this.out(printQuery(r, this.popt));
    }
    if (r.truncated) {
      this.err(`(browser terminal: showing the first ${r.rows.length} of ${r.totalRows} rows)\n`);
    }
  }

  async _execAndPrint(sql) {
    const r = await this.conn.exec(sql);
    this.txStatus = r.txStatus;
    const showAll = parseBool(this.v('SHOW_ALL_RESULTS'), null) !== false;
    const notices = [...(r.notices || [])];
    const flushNotices = (upTo) => {
      while (notices.length && (notices[0].afterResults ?? 0) <= upTo) this._printNotice(notices.shift());
    };
    let ok = true;
    let svptGone = false;
    const results = r.results || [];
    for (let i = 0; i < results.length; i++) {
      flushNotices(i);
      const res = results[i];
      const last = i === results.length - 1 && !r.error;
      if (res.kind === 'tuples') {
        if (last && this.gsetPrefix !== null) ok = this._storeTuple(res) && ok;
        else if (last && this.gexec) ok = (await this._execTuples(res)) && ok;
        else if (last || showAll) this._printTuples(res);
        if ((last || showAll) && /^(INSERT|UPDATE|DELETE|MERGE)/.test(res.commandTag || '')) this._printStatus(res.commandTag);
      } else if (res.kind === 'command') {
        if (last || showAll) this._printStatus(res.commandTag);
        if (/^(COMMIT|SAVEPOINT|RELEASE|ROLLBACK|PREPARE TRANSACTION)/.test(res.commandTag)) svptGone = true;
      } else if (res.kind === 'copyout') {
        this.out(res.data);
      }
      if (last) this._setResultVars(true, res.commandTag);
    }
    flushNotices(Infinity);
    if (r.error) {
      ok = false;
      this.lastError = { error: r.error, query: sql };
      this.err(this._fmt(r.error, sql));
      this._setResultVars(false, r.error);
    }
    if (r.connectionLost) {
      this.err('server closed the connection unexpectedly\n\tThis probably means the server terminated abnormally\n\tbefore or while processing the request.\n');
      if (r.reset === 'succeeded') this.err('The connection to the server was lost. Attempting reset: Succeeded.\n');
      ok = false;
    }
    for (const n of r.notifications || []) {
      this.out(n.payload
        ? `Asynchronous notification "${n.channel}" with payload "${n.payload}" received from server process with PID ${n.processId}.\n`
        : `Asynchronous notification "${n.channel}" received from server process with PID ${n.processId}.\n`);
    }
    return { ok, svptGone };
  }

  _storeTuple(res) {
    if (res.rows.length < 1) { this.log('no rows returned for \\gset'); return false; }
    if (res.rows.length > 1) { this.log('more than one row returned for \\gset'); return false; }
    const special = ['AUTOCOMMIT', 'COMP_KEYWORD_CASE', 'ECHO', 'ECHO_HIDDEN', 'FETCH_COUNT', 'HISTCONTROL',
      'HISTFILE', 'HISTSIZE', 'HIDE_TABLEAM', 'HIDE_TOAST_COMPRESSION', 'IGNOREEOF', 'ON_ERROR_ROLLBACK',
      'ON_ERROR_STOP', 'PROMPT1', 'PROMPT2', 'PROMPT3', 'QUIET', 'SHOW_ALL_RESULTS', 'SHOW_CONTEXT',
      'SINGLELINE', 'SINGLESTEP', 'VERBOSITY', 'WATCH_INTERVAL'];
    for (let i = 0; i < res.fields.length; i++) {
      const name = this.gsetPrefix + res.fields[i].name;
      if (special.includes(name)) {
        this.log(`attempt to \\gset into specially treated variable "${name}" ignored`);
        continue;
      }
      if (!this.setVariable(name, res.rows[0][i])) return false;
    }
    return true;
  }

  async _execTuples(res) {
    this.gexec = false;
    let ok = true;
    for (const row of res.rows) {
      for (const v of row) {
        if (v === null) continue;
        if (this.v('ECHO') === 'all') this.out(v + '\n');
        if (!(await this.sendQuery(v))) {
          ok = false;
          if (parseBool(this.v('ON_ERROR_STOP'), null)) return false;
        }
      }
    }
    return ok;
  }

  async _describeQuery(sql) {
    const d = await this.conn.describe(sql);
    this.txStatus = d.txStatus || this.txStatus;
    if (d.error) {
      this.lastError = { error: d.error, query: sql };
      this.err(this._fmt(d.error, sql));
      this._setResultVars(false, d.error);
      return { ok: false };
    }
    if (!d.fields || !d.fields.length) {
      this.out('The command has no result, or the result has no columns.\n');
      return { ok: true };
    }
    const lit = (s) => "'" + s.replace(/'/g, "''") + "'";
    const q = 'SELECT name AS "Column", pg_catalog.format_type(tp, tpm) AS "Type"\nFROM (VALUES ' +
      d.fields.map((f) => `(${lit(f.name)}, '${f.typeOid}'::pg_catalog.oid, ${f.typmod})`).join(',') +
      ') s(name, tp, tpm)';
    return this._execAndPrint(q);
  }

  // ---- backslash commands (command.c) -----------------------------------

  _ctx() {
    return {
      exec: (q) => this.conn.exec(q),
      popt: this.popt,
      printTable, printQuery,
      out: (s) => this.out(s),
      err: (s) => this.err(s),
      printError: (e, q) => this.err(this._fmt(e, q)),
      printNotice: (n) => this._printNotice(n),
      serverVersionNum: parseInt(this.v('SERVER_VERSION_NUM') || '190000', 10),
      echoHidden: (this.v('ECHO_HIDDEN') || 'off').toLowerCase(),
      dbname: CONN.dbname,
      quiet: this.quiet,
      hideTableam: parseBool(this.v('HIDE_TABLEAM'), null) === true,
      hideCompression: parseBool(this.v('HIDE_TOAST_COMPRESSION'), null) === true,
    };
  }

  async _slash(cmd) {
    const sc = this.sc;
    const active = this._active();
    const branching = ['if', 'elif', 'else', 'endif'].includes(cmd);
    if (!active && !branching) {
      this.log(`\\${cmd} command ignored; use \\endif or Ctrl-C to exit current \\if block`);
    }
    let status;
    try {
      status = await this._exec(cmd, active);
    } catch (e) {
      this.log(String(e && e.message ? e.message : e));
      status = 'error';
    }
    if (status === 'unknown') {
      this.log(`invalid command \\${cmd}`);
      this.log('Try \\? for help.');
      status = 'error';
    }
    if (status !== 'error') {
      for (const a of sc.slashEnd()) if (active) this.log(`\\${cmd}: extra argument "${a}" ignored`);
    } else {
      sc.slashEnd({ error: true });
    }
    if (status === 'send') await this.sendQuery(sc.sendBuffer());
    return status;
  }

  _arg(mode = 'normal', semicolon = false) { return this.sc.slashArg(mode, { semicolon }); }
  _ignoreArgs() { while (this._arg() !== null); }

  _pset(param, value, quiet = this.quiet) {
    const ok = doPset(this, param, value);
    if (ok && !quiet) return printPsetInfo(this, param);
    return ok;
  }

  async _exec(cmd, active) {
    const sc = this.sc;
    const skip = (fn) => { if (active) return fn(); this._ignoreArgs(); return 'skip'; };
    const pset1 = (param, mode = 'normal', semicolon = false) => skip(() => {
      const v = this._arg(mode, semicolon);
      return this._pset(param, v) ? 'skip' : 'error';
    });
    const unsupported = (what) => {
      if (active) {
        while (this._arg('whole_line') !== null);
        this.log(`\\${cmd}: ${what} is not available in this browser terminal`);
        return 'error';
      }
      while (this._arg('whole_line') !== null);
      return 'skip';
    };

    switch (cmd) {
      case 'a': return skip(() => (this._pset('format', this.popt.format !== 'aligned' ? 'aligned' : 'unaligned') ? 'skip' : 'error'));
      case 'C': return pset1('title', 'normal', true);
      case 'f': return pset1('fieldsep');
      case 'H': case 'html': return skip(() => (this._pset('format', this.popt.format !== 'html' ? 'html' : 'aligned') ? 'skip' : 'error'));
      case 'T': return pset1('tableattr');
      case 't': return pset1('tuples_only', 'normal', true);
      case 'x': return pset1('expanded', 'normal', true);
      case 'pset': return skip(() => {
        const p = this._arg(), v = this._arg();
        if (p === null) { this.out(psetList(this)); return 'skip'; }
        return this._pset(p, v) ? 'skip' : 'error';
      });
      case 'timing': return skip(() => {
        const v = this._arg();
        if (v !== null) {
          const b = parseBool(v, '\\timing', (m) => this.log(m));
          if (b === null) return 'error';
          this.timing = b;
        } else this.timing = !this.timing;
        if (!this.quiet) this.out(this.timing ? 'Timing is on.\n' : 'Timing is off.\n');
        return 'skip';
      });
      case 'echo': case 'qecho': case 'warn': return skip(() => {
        let first = true, noNl = false, s = '';
        for (let v; (v = this._arg()) !== null;) {
          if (first && !noNl && !sc.lastQuote && v === '-n') { noNl = true; continue; }
          if (!first) s += ' ';
          first = false;
          s += v;
        }
        if (!noNl) s += '\n';
        if (cmd === 'warn') this.err(s); else this.out(s);
        return 'skip';
      });
      case 'set': return skip(() => {
        const name = this._arg();
        if (name === null) {
          let s = '';
          for (const k of [...this.vars.keys()].sort()) s += `${k} = '${this.vars.get(k)}'\n`;
          this.out(s);
          return 'skip';
        }
        let val = '';
        for (let v; (v = this._arg()) !== null;) val += v;
        return this.setVariable(name, val) ? 'skip' : 'error';
      });
      case 'unset': return skip(() => {
        const name = this._arg();
        if (name === null) { this.log('\\unset: missing required argument'); return 'error'; }
        return this.setVariable(name, null) ? 'skip' : 'error';
      });
      case 'g': case 'gx': {
        let fname = this._arg('filepipe');
        let status = 'skip';
        if (fname && fname.startsWith('(')) {
          status = this._gOptions(fname.slice(1), active, cmd);
          fname = this._arg('filepipe');
        }
        if (status === 'skip' && active) {
          if (fname) { this.log(`\\${cmd}: writing output to a file or pipe is not available in this browser terminal`); return 'error'; }
          if (cmd === 'gx') {
            if (!this.gsavepopt) this.gsavepopt = { ...this.popt };
            this.popt = { ...this.popt, expanded: 'on' };
          }
          return 'send';
        }
        return status;
      }
      case 'gdesc': if (active) { this.gdesc = true; return 'send'; } return 'skip';
      case 'gexec': if (active) { this.gexec = true; return 'send'; } return 'skip';
      case 'gset': {
        const prefix = this._arg();
        if (!active) return 'skip';
        this.gsetPrefix = prefix ?? '';
        return 'send';
      }
      case 'p': case 'print':
        if (active) {
          if (sc.queryBuffer.length) this.out(sc.queryBuffer + '\n');
          else if (sc.previousBuffer.length) this.out(sc.previousBuffer + '\n');
          else if (!this.quiet) this.out('Query buffer is empty.\n');
        }
        return 'skip';
      case 'r': case 'reset':
        if (active) { sc.resetBuffer(); if (!this.quiet) this.out('Query buffer reset (cleared).\n'); }
        return 'skip';
      case 's': return skip(() => {
        const fname = this._arg('normal', true);
        if (fname) { this.log('\\s: writing history to a file is not available in this browser terminal'); return 'error'; }
        this.out(this.history.map((h) => h + '\n').join('') + '\n');
        return 'skip';
      });
      case 'errverbose':
        if (active) {
          if (this.lastError) this.err(buildErrorMessage(this.lastError.error, this.lastError.query, 'verbose', 'always', true));
          else this.out('There is no previous error.\n');
        }
        return 'skip';
      case 'encoding': return skip(() => {
        const e = this._arg();
        if (e === null) { this.out('UTF8\n'); return 'skip'; }
        if (!/^(utf-?8|unicode)$/i.test(e)) { this.log(`${e}: invalid encoding name or conversion procedure not found`); return 'error'; }
        return 'skip';
      });
      case 'conninfo':
        if (active) this.out(this._conninfo());
        return 'skip';
      case 'c': case 'connect': return skip(() => {
        const args = [];
        for (let i = 0; i < 4; i++) {
          let a = this._arg('sqlidhack', true);
          if (a !== null && !sc.lastQuote && (a === '' || a === '-')) a = null;
          args.push(a);
        }
        const [db, user] = args;
        if ((db && db !== CONN.dbname) || (user && user !== CONN.user)) {
          this.log(`\\connect: only database "${CONN.dbname}" as user "${CONN.user}" exists in this browser session\nPrevious connection kept`);
          return 'error';
        }
        this.out(`You are now connected to database "${CONN.dbname}" as user "${CONN.user}" on host "${CONN.host}" at port "${CONN.port}".\n`);
        return 'skip';
      });
      case 'copyright': if (active) this.out(help.printCopyright()); return 'skip';
      case '?': return skip(() => {
        const t = this._arg();
        if (t === 'options') this.out(help.usage());
        else if (t === 'variables') this.out(help.helpVariables());
        else this.out(help.slashUsage(this.popt, { currdb: CONN.dbname, timing: this.timing, readline: true }));
        return 'skip';
      });
      case 'h': case 'help': {
        const topic = this._arg('whole_line', true);
        if (active) {
          const cols = this.popt.columns || this.popt.termColumns || 80;
          this.out(help.helpSQL(topic, cols));
        }
        return 'skip';
      }
      case 'l': case 'list': case 'lx': case 'listx': case 'l+': case 'list+': case 'lx+': case 'listx+': case 'l+x': case 'list+x': {
        const pattern = this._arg('normal', true);
        if (!active) return 'skip';
        const r = await execCommandList(this._ctx(), cmd, pattern);
        return r === 'ok' ? 'skip' : 'error';
      }
      case 'z': case 'zS': case 'zx': case 'zSx': case 'zxS': {
        const pattern = this._arg('normal', true);
        if (!active) return 'skip';
        const r = await execCommandZ(this._ctx(), cmd, pattern);
        return r === 'ok' ? 'skip' : 'error';
      }
      case 'sf': case 'sf+': case 'sv': case 'sv+': {
        const desc = this._arg('whole_line', true);
        if (!active) return 'skip';
        const ok = cmd.startsWith('sf') ? await execSf(this._ctx(), cmd, desc) : await execSv(this._ctx(), cmd, desc);
        return ok ? 'skip' : 'error';
      }
      case 'if': {
        if (this._active()) {
          this.cond.push({ state: IF_TRUE, len: sc.queryBuffer.length, lex: sc.getLexState() });
          if (!this._boolExpr('\\if expression')) this.cond[this.cond.length - 1].state = IF_FALSE;
        } else {
          this.cond.push({ state: IF_IGNORED, len: sc.queryBuffer.length, lex: sc.getLexState() });
          this._gatherExpr();
        }
        return 'skip';
      }
      case 'elif': case 'else': case 'endif': return this._branch(cmd);
      case 'q': case 'quit': return active ? 'terminate' : 'skip';
      case 'getenv': return skip(() => {
        const a = this._arg(), b = this._arg();
        if (a === null || b === null) { this.log('\\getenv: missing required argument'); return 'error'; }
        return 'skip';   // the browser has no environment variables
      });
      case 'cd': return unsupported('changing directory');
      case '!': return unsupported('running shell commands');
      case 'e': case 'edit': case 'ef': case 'ev': return unsupported('the external editor');
      case 'i': case 'include': case 'ir': case 'include_relative': return unsupported('reading files');
      case 'o': case 'out': case 'w': case 'write': return unsupported('writing files');
      case 'copy': return unsupported('\\copy (client-side files)');
      case 'password': return unsupported('changing passwords');
      case 'setenv': return unsupported('setting environment variables');
      case 'prompt': return unsupported('\\prompt');
      case 'watch': return unsupported('\\watch');
      case 'crosstabview': return unsupported('\\crosstabview');
      case 'restrict': case 'unrestrict': return unsupported('restricted mode');
      case 'bind': case 'bind_named': case 'parse': case 'close_prepared': case 'startpipeline':
      case 'syncpipeline': case 'endpipeline': case 'sendpipeline': case 'flush': case 'flushrequest':
      case 'getresults':
        return unsupported('the extended query protocol');
      default:
        if (cmd.startsWith('lo_')) return unsupported('large object import/export');
        if (cmd.startsWith('d')) {
          if (!active) { this._ignoreArgs(); return 'skip'; }
          const r = await execCommandD(this._ctx(), cmd, () => this._arg('normal', true));
          return r === 'ok' ? 'skip' : r;
        }
        return 'unknown';
    }
  }

  _gOptions(first, active, cmd) {
    let ok = true;
    let option = first;
    for (;;) {
      if (option === null) {
        option = this._arg();
        if (option === null) {
          if (active) { this.log(`\\${cmd}: missing right parenthesis`); ok = false; }
          break;
        }
      }
      let done = false;
      if (option.endsWith(')')) { option = option.slice(0, -1); done = true; }
      if (option.length) {
        const eq = option.indexOf('=');
        const name = eq >= 0 ? option.slice(0, eq) : option;
        const val = eq >= 0 ? option.slice(eq + 1) : null;
        if (active) {
          if (!this.gsavepopt) this.gsavepopt = { ...this.popt };
          ok = doPset(this, name, val) && ok;
        }
      }
      option = null;
      if (done) break;
    }
    if (!ok && active && this.gsavepopt) { this.popt = this.gsavepopt; this.gsavepopt = null; }
    return ok ? 'skip' : 'error';
  }

  _gatherExpr() {
    const parts = [];
    for (let v; (v = this._arg()) !== null;) parts.push(v);
    return parts.join(' ');
  }

  _boolExpr(name) {
    const b = parseBool(this._gatherExpr(), name, (m) => this.log(m));
    return b === true;
  }

  _branch(cmd) {
    const sc = this.sc;
    const top = this.cond[this.cond.length - 1];
    const state = top ? top.state : IF_NONE;
    const save = () => { top.len = sc.queryBuffer.length; top.lex = sc.getLexState(); };
    const discard = () => { sc.queryBuffer = sc.queryBuffer.slice(0, top.len); sc.setLexState(top.lex); };
    if (cmd === 'elif') {
      switch (state) {
        case IF_TRUE: save(); top.state = IF_IGNORED; this._gatherExpr(); return 'skip';
        case IF_FALSE: discard(); top.state = this._boolExpr('\\elif expression') ? IF_TRUE : IF_FALSE; return 'skip';
        case IF_IGNORED: discard(); this._gatherExpr(); return 'skip';
        case IF_ELSE_TRUE: case IF_ELSE_FALSE: this.log('\\elif: cannot occur after \\else'); return 'error';
        default: this.log('\\elif: no matching \\if'); return 'error';
      }
    }
    if (cmd === 'else') {
      switch (state) {
        case IF_TRUE: save(); top.state = IF_ELSE_FALSE; return 'skip';
        case IF_FALSE: discard(); top.state = IF_ELSE_TRUE; return 'skip';
        case IF_IGNORED: discard(); top.state = IF_ELSE_FALSE; return 'skip';
        case IF_ELSE_TRUE: case IF_ELSE_FALSE: this.log('\\else: cannot occur after \\else'); return 'error';
        default: this.log('\\else: no matching \\if'); return 'error';
      }
    }
    switch (state) {
      case IF_TRUE: case IF_ELSE_TRUE: this.cond.pop(); return 'skip';
      case IF_FALSE: case IF_IGNORED: case IF_ELSE_FALSE: discard(); this.cond.pop(); return 'skip';
      default: this.log('\\endif: no matching \\if'); return 'error';
    }
  }

  _conninfo() {
    const rows = [
      ['Database', CONN.dbname], ['Client User', CONN.user], ['Host', CONN.host],
      ['Server Port', CONN.port], ['Options', ''], ['Protocol Version', '3.0'],
      ['Password Used', 'false'], ['GSSAPI Authenticated', 'false'],
      ['Backend PID', String(this.conn.backendPid ?? '')], ['SSL Connection', 'false'],
      ['Superuser', this.params.is_superuser ?? 'unknown'], ['Hot Standby', this.params.in_hot_standby ?? 'unknown'],
    ];
    return printTable({
      title: 'Connection Information', headers: ['Parameter', 'Value'], aligns: ['l', 'l'],
      cells: rows, footers: [], defaultFooter: true,
    }, this.popt);
  }
}

// ---------------------------------------------------------------------------
// \pset (command.c do_pset / printPsetInfo / pset_value_string)
// ---------------------------------------------------------------------------

const FORMATS = ['aligned', 'asciidoc', 'csv', 'html', 'latex', 'troff-ms', 'unaligned', 'wrapped'];
const PSET_LIST = ['border', 'columns', 'csv_fieldsep', 'display_false', 'display_true', 'expanded',
  'fieldsep', 'fieldsep_zero', 'footer', 'format', 'linestyle', 'null', 'numericlocale', 'pager',
  'pager_min_lines', 'recordsep', 'recordsep_zero', 'tableattr', 'title', 'tuples_only',
  'unicode_border_linestyle', 'unicode_column_linestyle', 'unicode_header_linestyle', 'xheader_width'];

function prefixOf(full, v) { return v.length <= full.length && full.slice(0, v.length).toLowerCase() === v.toLowerCase(); }

function doPset(psql, param, value) {
  const p = psql.popt;
  const L = (m) => psql.log(m);
  const boolOpt = (key, name) => {
    if (value !== null) {
      const b = parseBool(value, name, L);
      if (b === null) return false;
      p[key] = b;
    } else p[key] = !p[key];
    return true;
  };
  switch (param) {
    case 'format': {
      if (value === null) return true;
      const m = FORMATS.filter((f) => prefixOf(f, value));
      if (m.length > 1) { L(`\\pset: ambiguous abbreviation "${value}" matches both "${m[0]}" and "${m[1]}"`); return false; }
      if (m.length === 1) p.format = m[0];
      else if (prefixOf('latex-longtable', value)) p.format = 'latex-longtable';
      else { L('\\pset: allowed formats are aligned, asciidoc, csv, html, latex, latex-longtable, troff-ms, unaligned, wrapped'); return false; }
      return true;
    }
    case 'linestyle':
      if (value === null) return true;
      if (prefixOf('ascii', value)) p.linestyle = 'ascii';
      else if (prefixOf('old-ascii', value)) p.linestyle = 'old-ascii';
      else if (prefixOf('unicode', value)) p.linestyle = 'unicode';
      else { L('\\pset: allowed line styles are ascii, old-ascii, unicode'); return false; }
      return true;
    case 'unicode_border_linestyle': case 'unicode_column_linestyle': case 'unicode_header_linestyle': {
      if (value === null) return true;
      const key = { unicode_border_linestyle: 'unicodeBorderLinestyle', unicode_column_linestyle: 'unicodeColumnLinestyle', unicode_header_linestyle: 'unicodeHeaderLinestyle' }[param];
      const what = param.split('_')[1];
      if (prefixOf('single', value)) p[key] = 'single';
      else if (prefixOf('double', value)) p[key] = 'double';
      else { L(`\\pset: allowed Unicode ${what} line styles are single, double`); return false; }
      return true;
    }
    case 'border': if (value !== null) p.border = parseInt(value, 10) || 0; return true;
    case 'x': case 'expanded': case 'vertical':
      if (value !== null && value.toLowerCase() === 'auto') p.expanded = 'auto';
      else if (value !== null) {
        const b = parseBool(value, null, L);
        if (b === null) { enumError(L, param, value, 'on, off, auto'); return false; }
        p.expanded = b ? 'on' : 'off';
      } else p.expanded = p.expanded === 'off' ? 'on' : 'off';
      return true;
    case 'xheader_width':
      if (value === null) return true;
      if (['full', 'column', 'page'].includes(value.toLowerCase())) p.xheaderWidth = value.toLowerCase();
      else {
        const n = parseInt(value, 10);
        if (!n) { L('\\pset: allowed xheader_width values are "full" (default), "column", "page", or a number specifying the exact width'); return false; }
        p.xheaderWidth = n;
      }
      return true;
    case 'csv_fieldsep':
      if (value !== null) {
        if (value.length !== 1) { L('\\pset: csv_fieldsep must be a single one-byte character'); return false; }
        if ('"\n\r'.includes(value)) { L('\\pset: csv_fieldsep cannot be a double quote, a newline, or a carriage return'); return false; }
        p.csvFieldSep = value;
      }
      return true;
    case 'numericlocale': return boolOpt('numericLocale', param);
    case 'null': if (value !== null) p.nullPrint = value; return true;
    case 'display_false': if (value !== null) p.falsePrint = value; return true;
    case 'display_true': if (value !== null) p.truePrint = value; return true;
    case 'fieldsep': if (value !== null) { p.fieldSep = value; p.fieldSepZero = false; } return true;
    case 'fieldsep_zero': p.fieldSep = null; p.fieldSepZero = true; return true;
    case 'recordsep': if (value !== null) { p.recordSep = value; p.recordSepZero = false; } return true;
    case 'recordsep_zero': p.recordSep = null; p.recordSepZero = true; return true;
    case 't': case 'tuples_only': return boolOpt('tuplesOnly', param);
    case 'C': case 'title': p.title = value; return true;
    case 'T': case 'tableattr': p.tableAttr = value; return true;
    case 'pager':
      if (value !== null && value.toLowerCase() === 'always') p.pager = 2;
      else if (value !== null) {
        const b = parseBool(value, null, L);
        if (b === null) { enumError(L, param, value, 'on, off, always'); return false; }
        p.pager = b ? 1 : 0;
      } else p.pager = p.pager === 1 ? 0 : 1;
      return true;
    case 'pager_min_lines':
      if (value !== null) { const n = parseNum(value, 'pager_min_lines', L); if (n === null) return false; p.pagerMinLines = n; }
      return true;
    case 'footer': return boolOpt('footer', param);
    case 'columns': if (value !== null) p.columns = parseInt(value, 10) || 0; return true;
    default: L(`\\pset: unknown option: ${param}`); return false;
  }
}

function printPsetInfo(psql, param) {
  const p = psql.popt;
  const o = (s) => psql.out(s + '\n');
  switch (param) {
    case 'border': o(`Border style is ${p.border}.`); break;
    case 'columns': o(p.columns ? `Target width is ${p.columns}.` : 'Target width is unset.'); break;
    case 'x': case 'expanded': case 'vertical':
      o(p.expanded === 'on' ? 'Expanded display is on.' : p.expanded === 'auto' ? 'Expanded display is used automatically.' : 'Expanded display is off.'); break;
    case 'xheader_width': o(typeof p.xheaderWidth === 'number' ? `Expanded header width is ${p.xheaderWidth}.` : `Expanded header width is "${p.xheaderWidth}".`); break;
    case 'csv_fieldsep': o(`Field separator for CSV is "${p.csvFieldSep}".`); break;
    case 'display_false': o(`Boolean false display is "${p.falsePrint ?? 'f'}".`); break;
    case 'display_true': o(`Boolean true display is "${p.truePrint ?? 't'}".`); break;
    case 'fieldsep': o(p.fieldSepZero ? 'Field separator is zero byte.' : `Field separator is "${p.fieldSep}".`); break;
    case 'fieldsep_zero': o('Field separator is zero byte.'); break;
    case 'footer': o(p.footer ? 'Default footer is on.' : 'Default footer is off.'); break;
    case 'format': o(`Output format is ${p.format}.`); break;
    case 'linestyle': o(`Line style is ${p.linestyle}.`); break;
    case 'null': o(`Null display is "${p.nullPrint ?? ''}".`); break;
    case 'numericlocale': o(p.numericLocale ? 'Locale-adjusted numeric output is on.' : 'Locale-adjusted numeric output is off.'); break;
    case 'pager': o(p.pager === 1 ? 'Pager is used for long output.' : p.pager === 2 ? 'Pager is always used.' : 'Pager usage is off.'); break;
    case 'pager_min_lines': o(`Pager won't be used for less than ${p.pagerMinLines} line${p.pagerMinLines === 1 ? '' : 's'}.`); break;
    case 'recordsep': o(p.recordSepZero ? 'Record separator is zero byte.' : p.recordSep === '\n' ? 'Record separator is <newline>.' : `Record separator is "${p.recordSep}".`); break;
    case 'recordsep_zero': o('Record separator is zero byte.'); break;
    case 'T': case 'tableattr': o(p.tableAttr ? `Table attributes are "${p.tableAttr}".` : 'Table attributes unset.'); break;
    case 'C': case 'title': o(p.title ? `Title is "${p.title}".` : 'Title is unset.'); break;
    case 't': case 'tuples_only': o(p.tuplesOnly ? 'Tuples only is on.' : 'Tuples only is off.'); break;
    case 'unicode_border_linestyle': o(`Unicode border line style is "${p.unicodeBorderLinestyle}".`); break;
    case 'unicode_column_linestyle': o(`Unicode column line style is "${p.unicodeColumnLinestyle}".`); break;
    case 'unicode_header_linestyle': o(`Unicode header line style is "${p.unicodeHeaderLinestyle}".`); break;
    default: psql.log(`\\pset: unknown option: ${param}`); return false;
  }
  return true;
}

function psetList(psql) {
  const p = psql.popt;
  const q = (s) => "'" + String(s ?? '').replace(/\n/g, '\\n').replace(/'/g, "\\'") + "'";
  const on = (b) => (b ? 'on' : 'off');
  const val = {
    border: String(p.border), columns: String(p.columns), csv_fieldsep: q(p.csvFieldSep),
    display_false: q(p.falsePrint ?? 'f'), display_true: q(p.truePrint ?? 't'),
    expanded: p.expanded, fieldsep: q(p.fieldSep ?? ''), fieldsep_zero: on(p.fieldSepZero),
    footer: on(p.footer), format: p.format, linestyle: p.linestyle, null: q(p.nullPrint ?? ''),
    numericlocale: on(p.numericLocale), pager: String(p.pager), pager_min_lines: String(p.pagerMinLines),
    recordsep: q(p.recordSep ?? ''), recordsep_zero: on(p.recordSepZero),
    tableattr: p.tableAttr ? q(p.tableAttr) : '', title: p.title ? q(p.title) : '',
    tuples_only: on(p.tuplesOnly), unicode_border_linestyle: p.unicodeBorderLinestyle,
    unicode_column_linestyle: p.unicodeColumnLinestyle, unicode_header_linestyle: p.unicodeHeaderLinestyle,
    xheader_width: String(p.xheaderWidth),
  };
  return PSET_LIST.map((k) => `${k.padEnd(24)} ${val[k]}\n`).join('');
}

function formatTiming(ms) {
  if (ms < 1000) return `Time: ${ms.toFixed(3)} ms\n`;
  let seconds = ms / 1000;
  let minutes = Math.floor(seconds / 60);
  seconds -= 60 * minutes;
  const s6 = seconds.toFixed(3).padStart(6, '0');
  const p2 = (n) => String(n).padStart(2, '0');
  if (minutes < 60) return `Time: ${ms.toFixed(3)} ms (${p2(minutes)}:${s6})\n`;
  let hours = Math.floor(minutes / 60);
  minutes -= 60 * hours;
  if (hours < 24) return `Time: ${ms.toFixed(3)} ms (${p2(hours)}:${p2(minutes)}:${s6})\n`;
  const days = Math.floor(hours / 24);
  hours -= 24 * days;
  return `Time: ${ms.toFixed(3)} ms (${days} d ${p2(hours)}:${p2(minutes)}:${s6})\n`;
}
