// scan.js: port of psql 19's input lexers and line handling.
//
//   src/fe_utils/psqlscan.l        SQL lexer (statement boundaries, quotes, comments,
//                                  dollar quotes, parens, BEGIN..END in CREATE FUNCTION,
//                                  COPY FROM STDIN counting, :variable interpolation)
//   src/bin/psql/psqlscanslash.l   backslash command name / argument lexer
//   src/bin/psql/mainloop.c        how input lines accumulate into query_buf, when a
//                                  statement is sent, prompt status (prompt.c %R), %l
//
// The lexers are hand-written equivalents of the flex rules: at every position all rules
// of the current start condition are tried, the longest match wins and ties go to the
// rule listed first in the .l file (flex semantics), and yyless() put-backs are honored.
// Variable values are scanned through a buffer stack exactly as psqlscan_push_new_buffer()
// does, so a value may contain ';', quotes or even backslash commands.
//
// Contract (js/psql/README.md) plus the additions marked [+]:
//
//   const sc = new PsqlScanner({
//     getVariable(name) -> string | undefined   raw value of a psql variable (unquoted);
//                                               the scanner applies PQescapeLiteral /
//                                               PQescapeIdentifier / shell quoting itself.
//     [+] isActive() -> bool                    false inside an inactive \if branch: then
//                                               no variable is expanded (psql_get_variable)
//                                               and a ';' does not send (event 'ignored').
//     [+] stdStrings: true                      standard_conforming_strings (also settable
//                                               later via sc.stdStrings; read per line).
//     [+] singleLine: false                     psql -S / SINGLELINE: end of line sends.
//     [+] onBacktick(cmd) -> string | null      evaluate `cmd` in a slash argument. A string
//                                               replaces it (one trailing newline stripped,
//                                               as evaluate_backtick does); null = failure
//                                               (psql drops the text). If omitted, nothing
//                                               is executed: the literal text `cmd`
//                                               (with backticks) stays in the argument and
//                                               the command is listed in sc.lastBackticks.
//     [+] log(level, message)                   'warning' | 'error' messages psql would
//                                               emit from the lexer (pg_log_*), unprefixed.
//   });
//   sc.feed(line)            one input line, no trailing newline (mainloop.c: empty lines
//                            outside quotes/comments are dropped; '\n' joins lines).
//   sc.next() ->
//     { type: 'send', sql, copyStdinCount }   ';' found at top level: send sql. The scanner
//                                             already moved it to previousBuffer and reset
//                                             queryBuffer + lexer state (as MainLoop).
//     [+] { type: 'ignored', sql }            ';' in an inactive \if branch: nothing is sent
//                                             and queryBuffer is kept (mainloop.c).
//     { type: 'backslash', command }          read args with slashArg(), then slashEnd().
//     { type: 'need_more' }                   line consumed.
//   sc.slashArg(mode, [+]{ semicolon=false }) -> string | null
//                            mode: 'normal' | 'sqlid' | 'sqlidhack' | 'filepipe' | 'whole_line'
//                            (psql_scan_slash_option). [+] sc.lastQuote is set to the quote
//                            char psql reports via *quote: '' | "'" | '"' | '`' | ':'.
//   sc.slashEnd([+]{ error=false }) -> string[]
//                            HandleSlashCmds' tail: with error=false, eats remaining args
//                            (OT_NORMAL, no variable/backtick evaluation) and returns them so
//                            the caller can warn '\%s: extra argument "%s" ignored'; with
//                            error=true silently discards the rest of the line (OT_WHOLE_LINE).
//                            Then swallows a trailing '\\' and resets %l to 1.
//   sc.queryBuffer           current query text ([+] settable, e.g. \if discard_query_text)
//   [+] sc.previousBuffer    last sent query (previous_buf; settable)
//   sc.promptStatus          '' | '-' | "'" | '"' | '$' | '(' | '*'   (%R in PROMPT2; '' means
//                            PROMPT_READY, i.e. use PROMPT1 and its own %R)
//   [+] sc.stmtLineno        pset.stmt_lineno (%l)
//   [+] sc.inQuote           psql_scan_in_quote()
//   sc.resetBuffer()         \r: resetPQExpBuffer(query_buf) + psql_scan_reset()
//   [+] sc.sendBuffer() -> sql   for a backslash command returning PSQL_CMD_SEND (\g, \gx,
//                            \gset, \gdesc, \gexec, \crosstabview, \bind...): copies
//                            previous_buf if query_buf is empty, swaps it into previousBuffer,
//                            resets the buffer and lexer; caller sends the returned sql.
//   [+] sc.copyPreviousQuery() -> bool   command.c copy_previous_query() (\watch, \w ...)
//   [+] sc.getLexState() / sc.setLexState(s)   psql_scan_get/set_lex_state (\if/\elif/\else)
//   [+] PsqlScanner.assistanceWord(line) -> 'help' | 'exit' | 'quit' | 'q' | null
//                            mainloop.c's interactive help/exit/quit/\q detection (the
//                            rest-of-line test is applied to help/exit/quit, not to \q).

const SPACE = ' \t\n\r\f\v';
const isSpace = (c) => c !== undefined && SPACE.includes(c);

// Character classes. Any non-ASCII UTF-16 code unit stands in for flex's \200-\377.
const HI = '\\u0080-\\uffff';
const IDSTART = `A-Za-z${HI}_`;
const IDCONT = `A-Za-z${HI}_0-9\\$`;
const VARCHAR = `[A-Za-z${HI}_0-9]`;
const OPCHARS = '~!@#^&|`?+\\-*/%<>=';
const DECINT = '[0-9](?:_?[0-9])*';
const NUMERIC = `(?:${DECINT}\\.(?:${DECINT})?|\\.${DECINT})`;
const IDENT = `[${IDSTART}][${IDCONT}]*`;
const re = (s) => new RegExp(s, 'y');

// Start conditions
const INITIAL = 'INITIAL';

// psqlscan.l rules in file order: [name, regex]
const SQL_RULES = {
  INITIAL: [
    ['whitespace', re('(?:[ \\t\\n\\r\\f\\v]+|--[^\\n\\r]*)')],
    ['xcstart', re(`/\\*[${OPCHARS}]*`)],
    ['xbstart', re("[bB]'")],
    ['xhstart', re("[xX]'")],
    ['xnstart', re("[nN]'")],
    ['xqstart', re("'")],
    ['xestart', re("[eE]'")],
    ['xusstart', re("[uU]&'")],
    ['dolqdelim', re(`\\$(?:[${IDSTART}][A-Za-z${HI}_0-9]*)?\\$`)],
    ['dolqfailed', re(`\\$[${IDSTART}][A-Za-z${HI}_0-9]*`)],
    ['xdstart', re('"')],
    ['xuistart', re('[uU]&"')],
    ['xufailed', re('[uU]&')],
    ['echo', re('::')],
    ['echo', re('\\.\\.')],
    ['echo', re(':=')],
    ['echo', re('=>')],
    ['echo', re('<=')],
    ['echo', re('>=')],
    ['echo', re('<>')],
    ['echo', re('!=')],
    ['lparen', re('\\(')],
    ['rparen', re('\\)')],
    ['semi', re(';')],
    ['bsforce', re('\\\\[;:]')],
    ['backslash', re('\\\\')],
    ['var', re(`:${VARCHAR}+`)],
    ['varliteral', re(`:'${VARCHAR}+'`)],
    ['varident', re(`:"${VARCHAR}+"`)],
    ['vartest', re(`:\\{\\?${VARCHAR}+\\}`)],
    ['colon1', re(`:'${VARCHAR}*`)],
    ['colon1', re(`:"${VARCHAR}*`)],
    ['colon1', re(`:\\{\\?${VARCHAR}*`)],
    ['colon1', re(':\\{')],
    ['echo', re('[,()\\[\\].;:+\\-*/%^<>=]')], // self
    ['operator', re(`[${OPCHARS}]+`)],
    ['echo', re('\\$[0-9]+')], // param
    ['echo', re(`\\$[0-9]+${IDENT}`)], // param_junk
    ['echo', re(DECINT)],
    ['echo', re('0[xX](?:_?[0-9A-Fa-f])+')],
    ['echo', re('0[oO](?:_?[0-7])+')],
    ['echo', re('0[bB](?:_?[01])+')],
    ['echo', re('0[xX]_?')],
    ['echo', re('0[oO]_?')],
    ['echo', re('0[bB]_?')],
    ['echo', re(NUMERIC)],
    ['numericfail', re(`${DECINT}\\.\\.`)],
    ['echo', re(`(?:${NUMERIC}|${DECINT})[Ee][-+]?${DECINT}`)], // real
    ['echo', re(`(?:${NUMERIC}|${DECINT})[Ee][-+]`)], // realfail
    ['echo', re(`${DECINT}${IDENT}`)], // integer_junk
    ['echo', re(`${NUMERIC}${IDENT}`)], // numeric_junk
    ['echo', re(`(?:${NUMERIC}|${DECINT})[Ee][-+]?${DECINT}${IDENT}`)], // real_junk
    ['identifier', re(IDENT)],
    ['echo', re('[^\\n]')], // other
  ],
  xc: [
    ['xc_start', re(`/\\*[${OPCHARS}]*`)],
    ['xc_stop', re('\\*+/')],
    ['echo', re('[^*/]+')],
    ['echo', re(`[${OPCHARS}]`)],
    ['echo', re('\\*+')],
  ],
  xb: [
    ['strquote', re("'")],
    ['echo', re("[^']+")],
  ],
  xq: [
    ['strquote', re("'")],
    ['echo', re("''")],
    ['echo', re("[^']+")],
  ],
  xe: [
    ['strquote', re("'")],
    ['echo', re("''")],
    ['echo', re("[^\\\\']+")],
    ['echo', re('\\\\(?:u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8})')],
    ['echo', re('\\\\(?:u[0-9A-Fa-f]{0,3}|U[0-9A-Fa-f]{0,7})')],
    ['echo', re('\\\\[^0-7]')],
    ['echo', re('\\\\[0-7]{1,3}')],
    ['echo', re('\\\\x[0-9A-Fa-f]{1,2}')],
    ['echo', re('[^\\n]')],
  ],
  xdolq: [
    ['dolq_delim', re(`\\$(?:[${IDSTART}][A-Za-z${HI}_0-9]*)?\\$`)],
    ['echo', re('[^$]+')],
    ['echo', re(`\\$[${IDSTART}][A-Za-z${HI}_0-9]*`)],
    ['echo', re('[^\\n]')],
  ],
  xd: [
    ['dq_stop', re('"')],
    ['echo', re('""')],
    ['echo', re('[^"]+')],
  ],
};
SQL_RULES.xh = SQL_RULES.xb;
SQL_RULES.xus = SQL_RULES.xq;
SQL_RULES.xui = SQL_RULES.xd;

const QUOTECONTINUE = re("(?:[ \\t\\f\\v]|--[^\\n\\r]*)*[\\n\\r](?:[ \\t\\n\\r\\f\\v]+|--[^\\n\\r]*[\\n\\r])*'");

// Slash-argument ':' rules (psqlscanslash.l <xslasharg>), in file order
const SLASH_COLON_RULES = [
  ['var', re(`:${VARCHAR}+`)],
  ['varliteral', re(`:'${VARCHAR}+'`)],
  ['varident', re(`:"${VARCHAR}+"`)],
  ['vartest', re(`:\\{\\?${VARCHAR}+\\}`)],
  ['colon1', re(`:'${VARCHAR}*`)],
  ['colon1', re(`:"${VARCHAR}*`)],
  ['colon1', re(`:\\{\\?${VARCHAR}*`)],
  ['colon1', re(':\\{')],
];
const BACKQUOTE_COLON_RULES = [
  ['var', re(`:${VARCHAR}+`)],
  ['varshell', re(`:'${VARCHAR}+'`)],
  ['colon1', re(`:'${VARCHAR}*`)],
];

function longest(rules, s, p) {
  let best = null;
  let bestLen = 0;
  for (const [name, rx] of rules) {
    rx.lastIndex = p;
    const m = rx.exec(s);
    if (m && m[0].length > bestLen) {
      best = name;
      bestLen = m[0].length;
    }
  }
  return best ? { name: best, len: bestLen } : null;
}

// Prompt status (promptStatus_t) -> prompt.c %R character for PROMPT2
const PROMPT_READY = '';
const PROMPT_CONTINUE = '-';
const PROMPT_SINGLEQUOTE = "'";
const PROMPT_DOUBLEQUOTE = '"';
const PROMPT_DOLLARQUOTE = '$';
const PROMPT_COMMENT = '*';
const PROMPT_PAREN = '(';

// PsqlScanResult
const PSCAN_SEMICOLON = 'semicolon';
const PSCAN_BACKSLASH = 'backslash';
const PSCAN_INCOMPLETE = 'incomplete';
const PSCAN_EOL = 'eol';

// libpq PQescapeLiteral / PQescapeIdentifier
export function escapeLiteral(value) {
  let out = '';
  let backslashes = false;
  for (const c of value) {
    if (c === "'" || c === '\\') out += c;
    if (c === '\\') backslashes = true;
    out += c;
  }
  return (backslashes ? ' E' : '') + "'" + out + "'";
}
export function escapeIdentifier(value) {
  return '"' + value.replace(/"/g, '""') + '"';
}
// fe_utils/string_utils.c appendShellStringNoError (Unix); null when it would fail
function shellQuote(value) {
  if (value !== '' && /^[A-Za-z0-9\-_./:]*$/.test(value)) return value;
  let ok = true;
  let out = "'";
  for (const c of value) {
    if (c === '\n' || c === '\r') { ok = false; continue; }
    out += c === "'" ? "'\"'\"'" : c;
  }
  out += "'";
  return ok ? out : null;
}

// psqlscanslash.l dequote_downcase_identifier()
function dequoteDowncase(str, downcase) {
  let out = '';
  let inquotes = false;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === '"') {
      if (inquotes && str[i + 1] === '"') {
        out += '"';
        i++;
      } else {
        inquotes = !inquotes;
      }
    } else if (downcase && !inquotes && c >= 'A' && c <= 'Z') {
      out += c.toLowerCase();
    } else {
      out += c;
    }
  }
  return out;
}

const OPT_TYPES = {
  normal: 'OT_NORMAL',
  sqlid: 'OT_SQLID',
  sqlidhack: 'OT_SQLIDHACK',
  filepipe: 'OT_FILEPIPE',
  whole_line: 'OT_WHOLE_LINE',
};

export class PsqlScanner {
  constructor(opts = {}) {
    this._getVariable = opts.getVariable || (() => undefined);
    this._isActive = opts.isActive || (() => true);
    this._onBacktick = opts.onBacktick || null;
    this._log = opts.log || ((level, msg) => console.warn(`${level}: ${msg}`));
    this.stdStrings = opts.stdStrings !== undefined ? !!opts.stdStrings : true;
    this.singleLine = !!opts.singleLine;

    this._qbuf = '';
    this._prev = '';
    this._promptStatus = PROMPT_READY;
    this._stmtLineno = 1;
    this._lineno = 0;
    this._line = null; // outer buffer {text, pos} while a line is being scanned
    this._stack = []; // variable expansion buffers {text, pos, varname}
    this._lineDone = true;
    this._addedNlPos = -1;
    this._inSlash = false;
    this._suppressVars = false;
    this.lastQuote = '';
    this.lastBackticks = [];
    this._std = this.stdStrings;
    this._reset();
  }

  // ---------- psqlscan.l state management ----------

  // psql_scan_reset()
  _reset() {
    this._state = INITIAL;
    this._parenDepth = 0;
    this._xcdepth = 0;
    this._dolqstart = null;
    this._beginDepth = 0;
    this._copyStdinCount = 0;
    this._initIdentsCount = 0;
    if (!this._initIdents) this._initIdents = new Array(8).fill('');
    this._stateBeforeStrStop = INITIAL;
  }

  getLexState() {
    return {
      parenDepth: this._parenDepth,
      beginDepth: this._beginDepth,
      copyStdinCount: this._copyStdinCount,
      initIdentsCount: this._initIdentsCount,
      initIdents: this._initIdents.slice(),
    };
  }

  setLexState(s) {
    this._parenDepth = s.parenDepth;
    this._beginDepth = s.beginDepth;
    this._copyStdinCount = s.copyStdinCount;
    this._initIdentsCount = s.initIdentsCount;
    this._initIdents = s.initIdents.slice();
  }

  get inQuote() {
    return this._state !== INITIAL && this._state !== 'xqs';
  }

  get queryBuffer() {
    return this._qbuf;
  }
  set queryBuffer(v) {
    this._qbuf = String(v);
  }
  get previousBuffer() {
    return this._prev;
  }
  set previousBuffer(v) {
    this._prev = String(v);
  }

  // mainloop.c: "if (query_buf->len == 0) prompt_status = PROMPT_READY" before each
  // interactive read.
  get promptStatus() {
    return this._qbuf.length === 0 ? PROMPT_READY : this._promptStatus;
  }

  get stmtLineno() {
    return this._stmtLineno;
  }

  resetBuffer() {
    this._qbuf = '';
    this._reset();
  }

  copyPreviousQuery() {
    if (this._qbuf.length === 0) {
      this._qbuf += this._prev;
      return true;
    }
    return false;
  }

  sendBuffer() {
    this.copyPreviousQuery();
    const sql = this._qbuf;
    this._prev = sql;
    this._qbuf = '';
    this._reset();
    return sql;
  }

  // ---------- buffer stack ----------

  _cur() {
    return this._stack.length ? this._stack[this._stack.length - 1] : this._line;
  }

  // Returns the active buffer with input left, popping exhausted variable buffers
  // (the <<EOF>> rule); null at end of the outer line.
  _avail() {
    for (;;) {
      const b = this._cur();
      if (!b) return null;
      if (b.pos < b.text.length) return b;
      if (this._stack.length === 0) return null;
      this._stack.pop();
    }
  }

  _varIsCurrentSource(name) {
    return this._stack.some((e) => e.varname === name);
  }

  _getVar(name) {
    if (this._suppressVars || !this._isActive()) return null;
    const v = this._getVariable(name);
    return v === undefined || v === null ? null : String(v);
  }

  _escapeVariable(token, kind) {
    const name = token.slice(2, -1);
    const value = this._getVar(name);
    if (value === null) return token;
    if (kind === 'literal') return escapeLiteral(value);
    if (kind === 'ident') return escapeIdentifier(value);
    const q = shellQuote(value);
    if (q === null) {
      this._log('error', `shell command argument contains a newline or carriage return: "${value}"`);
      return token;
    }
    return q;
  }

  _testVariable(token) {
    return this._getVar(token.slice(3, -1)) !== null ? 'TRUE' : 'FALSE';
  }

  // ---------- psqlscan.l: identifier tracking ----------

  _isCopyFromStdin() {
    const idents = this._initIdents;
    if (idents[0] !== 'C') return false;
    for (let i = 1; i < idents.length - 1; i++) {
      if (idents[i] !== 'F') continue;
      return idents[i + 1] === 'S';
    }
    return false;
  }

  _trackIdentifier(ident) {
    if (this._parenDepth !== 0) return;
    if (this._initIdentsCount === 0) this._initIdents = new Array(8).fill('');
    if (this._initIdentsCount < this._initIdents.length) {
      const lw = ident.toLowerCase();
      // pg_strcasecmp folds ASCII only; non-ASCII identifiers never match these words
      const ascii = /^[\x00-\x7f]*$/.test(ident);
      if (ascii && ['create', 'function', 'procedure', 'or', 'replace'].includes(lw)) {
        this._initIdents[this._initIdentsCount] = lw[0];
      } else if (ascii && ['copy', 'from', 'stdin', 'stdout'].includes(lw)) {
        this._initIdents[this._initIdentsCount] = lw[0].toUpperCase();
      }
      this._initIdentsCount++;
    }
    const id = this._initIdents;
    const isCreateRoutine =
      id[0] === 'c' &&
      (id[1] === 'f' || id[1] === 'p' || (id[1] === 'o' && id[2] === 'r' && (id[3] === 'f' || id[3] === 'p')));
    if (isCreateRoutine) {
      const lw = /^[\x00-\x7f]*$/.test(ident) ? ident.toLowerCase() : '';
      if (lw === 'begin') this._beginDepth++;
      else if (lw === 'case') {
        if (this._beginDepth >= 1) this._beginDepth++;
      } else if (lw === 'end') {
        if (this._beginDepth > 0) this._beginDepth--;
      }
    }
  }

  _countCopyFromStdin() {
    if (this._initIdentsCount > 0) {
      if (this._isCopyFromStdin()) this._copyStdinCount++;
      this._initIdentsCount = 0;
    }
    return this._copyStdinCount;
  }

  // ---------- psqlscan.l: yylex() + psql_scan() ----------

  _emit(t) {
    this._qbuf += t;
  }

  _lexSQL() {
    for (;;) {
      const b = this._avail();
      if (!b) return 'EOL';
      const s = b.text;
      const p = b.pos;
      const st = this._state;

      if (st === 'xqs') {
        QUOTECONTINUE.lastIndex = p;
        const m = QUOTECONTINUE.exec(s);
        if (m) {
          this._state = this._stateBeforeStrStop;
          b.pos += m[0].length;
          this._emit(m[0]);
        } else {
          // quotecontinuefail / other: yyless(0), BEGIN(INITIAL), nothing echoed
          this._state = INITIAL;
        }
        continue;
      }

      const m = longest(SQL_RULES[st], s, p);
      // Every state has a one-char fallback rule except xb/xh/xq/xus/xd/xui/xc, whose
      // rules cover all characters; m is never null.
      let len = m.len;
      const text = () => s.slice(p, p + len);
      switch (m.name) {
        case 'echo':
          this._emit(text());
          break;
        case 'whitespace':
          if (this._qbuf.length > 0) this._emit(text());
          break;
        case 'xcstart':
          this._xcdepth = 0;
          this._state = 'xc';
          len = 2;
          this._emit(text());
          break;
        case 'xc_start':
          this._xcdepth++;
          len = 2;
          this._emit(text());
          break;
        case 'xc_stop':
          if (this._xcdepth <= 0) this._state = INITIAL;
          else this._xcdepth--;
          this._emit(text());
          break;
        case 'xbstart':
          this._state = 'xb';
          this._emit(text());
          break;
        case 'xhstart':
          this._state = 'xh';
          this._emit(text());
          break;
        case 'xnstart':
          len = 1;
          this._emit(text());
          break;
        case 'xqstart':
          this._state = this._std ? 'xq' : 'xe';
          this._emit(text());
          break;
        case 'xestart':
          this._state = 'xe';
          this._emit(text());
          break;
        case 'xusstart':
          this._state = 'xus';
          this._emit(text());
          break;
        case 'strquote':
          this._stateBeforeStrStop = st;
          this._state = 'xqs';
          this._emit(text());
          break;
        case 'dolqdelim':
          this._dolqstart = text();
          this._state = 'xdolq';
          this._emit(text());
          break;
        case 'dolqfailed':
          len = 1;
          this._emit(text());
          break;
        case 'dolq_delim':
          if (text() === this._dolqstart) {
            this._dolqstart = null;
            this._state = INITIAL;
          } else {
            len -= 1;
          }
          this._emit(text());
          break;
        case 'xdstart':
          this._state = 'xd';
          this._emit(text());
          break;
        case 'xuistart':
          this._state = 'xui';
          this._emit(text());
          break;
        case 'dq_stop':
          this._state = INITIAL;
          this._emit(text());
          break;
        case 'xufailed':
          len = 1;
          this._emit(text());
          break;
        case 'lparen':
          this._parenDepth++;
          this._emit(text());
          break;
        case 'rparen':
          if (this._parenDepth > 0) this._parenDepth--;
          this._emit(text());
          break;
        case 'semi':
          this._emit(text());
          if (this._parenDepth === 0 && this._beginDepth === 0) {
            if (this._isCopyFromStdin()) this._copyStdinCount++;
            this._initIdentsCount = 0;
            b.pos += len;
            return 'SEMI';
          }
          break;
        case 'bsforce':
          this._emit(s[p + 1]);
          if (s[p + 1] === ';' && this._parenDepth === 0 && this._beginDepth === 0) {
            if (this._isCopyFromStdin()) this._copyStdinCount++;
            this._initIdentsCount = 0;
          }
          break;
        case 'backslash':
          b.pos += len;
          return 'BACKSLASH';
        case 'var': {
          const name = text().slice(1);
          const value = this._getVar(name);
          if (value !== null) {
            if (this._varIsCurrentSource(name)) {
              this._log('warning', `skipping recursive expansion of variable "${name}"`);
              this._emit(text());
            } else {
              b.pos += len;
              this._stack.push({ text: value, pos: 0, varname: name });
              continue;
            }
          } else {
            this._emit(text());
          }
          break;
        }
        case 'varliteral':
          this._emit(this._escapeVariable(text(), 'literal'));
          break;
        case 'varident':
          this._emit(this._escapeVariable(text(), 'ident'));
          break;
        case 'vartest':
          this._emit(this._testVariable(text()));
          break;
        case 'colon1':
          len = 1;
          this._emit(':');
          break;
        case 'operator': {
          const t = text();
          let nchars = t.length;
          let ss = t.indexOf('/*');
          const dd = t.indexOf('--');
          if (ss >= 0 && dd >= 0) {
            if (ss > dd) ss = dd;
          } else if (ss < 0) ss = dd;
          if (ss >= 0) nchars = ss;
          if (nchars > 1 && (t[nchars - 1] === '+' || t[nchars - 1] === '-')) {
            let ic;
            for (ic = nchars - 2; ic >= 0; ic--) {
              if ('~!@#^&|`?%'.includes(t[ic])) break;
            }
            if (ic < 0) {
              do {
                nchars--;
              } while (nchars > 1 && (t[nchars - 1] === '+' || t[nchars - 1] === '-'));
            }
          }
          len = nchars;
          this._emit(text());
          break;
        }
        case 'numericfail':
          len -= 2;
          this._emit(text());
          break;
        case 'identifier':
          this._trackIdentifier(text());
          this._emit(text());
          break;
        default:
          throw new Error('scan.js: unhandled rule ' + m.name);
      }
      b.pos += len;
    }
  }

  // psql_scan(): returns [result, prompt]
  _psqlScan() {
    const lex = this._lexSQL();
    if (lex === 'SEMI') return [PSCAN_SEMICOLON, PROMPT_READY];
    if (lex === 'BACKSLASH') return [PSCAN_BACKSLASH, PROMPT_READY];
    switch (this._state) {
      case INITIAL:
      case 'xqs':
        if (this._parenDepth > 0) return [PSCAN_INCOMPLETE, PROMPT_PAREN];
        if (this._beginDepth > 0) return [PSCAN_INCOMPLETE, PROMPT_CONTINUE];
        if (this._qbuf.length > 0) return [PSCAN_EOL, PROMPT_CONTINUE];
        return [PSCAN_INCOMPLETE, PROMPT_READY];
      case 'xc':
        return [PSCAN_INCOMPLETE, PROMPT_COMMENT];
      case 'xd':
      case 'xui':
        return [PSCAN_INCOMPLETE, PROMPT_DOUBLEQUOTE];
      case 'xdolq':
        return [PSCAN_INCOMPLETE, PROMPT_DOLLARQUOTE];
      default: // xb xh xe xq xus
        return [PSCAN_INCOMPLETE, PROMPT_SINGLEQUOTE];
    }
  }

  // ---------- mainloop.c ----------

  static assistanceWord(line) {
    let word = null;
    let rest = null;
    const lower = line.slice(0, 4).toLowerCase();
    if (lower === 'help') { word = 'help'; rest = 4; }
    else if (lower === 'exit' || lower === 'quit') { word = lower; rest = 4; }
    else if (line.startsWith('\\q')) { word = 'q'; rest = 2; }
    if (word === null) return null;
    let i = rest;
    const sp = (c) => c !== undefined && ' \t\n\v\f\r'.includes(c);
    while (sp(line[i])) i++;
    if (line[i] === ';') i++;
    while (sp(line[i])) i++;
    if (i < line.length && word !== 'q') return null;
    return word;
  }

  feed(line) {
    line = String(line);
    // psql_scan_finish(): drop any unread input of the previous line
    if (this._inSlash) this._inSlash = false;
    this._stack = [];
    this._line = null;
    this._lineDone = true;

    this._lineno++;
    if (this._lineno === 1 && line.startsWith('\uFEFF')) line = line.slice(1);

    if (line === '' && !this.inQuote) return;

    if (this._qbuf.length > 0) {
      this._qbuf += '\n';
      this._addedNlPos = this._qbuf.length;
    } else {
      this._addedNlPos = -1;
    }
    this._std = this.stdStrings;
    this._line = { text: line, pos: 0, varname: null };
    this._lineDone = false;
  }

  next() {
    if (this._inSlash) this.slashEnd();
    if (this._lineDone) return { type: 'need_more' };

    const pos = this._qbuf.length;
    const [result, prompt] = this._psqlScan();
    this._promptStatus = prompt;
    for (let i = pos; i < this._qbuf.length; i++) if (this._qbuf[i] === '\n') this._stmtLineno++;
    if (result === PSCAN_EOL) this._stmtLineno++;
    if (result === PSCAN_INCOMPLETE || result === PSCAN_EOL) this._lineDone = true;

    if (result === PSCAN_SEMICOLON || (result === PSCAN_EOL && this.singleLine)) {
      if (this._isActive()) {
        const copyStdinCount = this._countCopyFromStdin();
        const sql = this._qbuf;
        this._stmtLineno = 1;
        this._prev = sql;
        this._qbuf = '';
        this._reset();
        this._addedNlPos = -1;
        return { type: 'send', sql, copyStdinCount };
      }
      this._stmtLineno = 1;
      return { type: 'ignored', sql: this._qbuf };
    }
    if (result === PSCAN_BACKSLASH) {
      if (this._qbuf.length === this._addedNlPos) this._qbuf = this._qbuf.slice(0, -1);
      this._addedNlPos = -1;
      const command = this._slashCommand();
      this._inSlash = true;
      return { type: 'backslash', command };
    }
    return { type: 'need_more' };
  }

  // ---------- psqlscanslash.l ----------

  // psql_scan_slash_command()
  _slashCommand() {
    let out = '';
    for (;;) {
      const b = this._avail();
      if (!b) break;
      const c = b.text[b.pos];
      if (isSpace(c) || c === '\\') break;
      out += c;
      b.pos++;
    }
    this._state = INITIAL; // psql_scan_reselect_sql_lexer
    return out;
  }

  slashArg(mode = 'normal', { semicolon = false } = {}) {
    if (!OPT_TYPES[mode]) throw new Error(`scan.js: unknown slash option mode ${mode}`);
    this.lastBackticks = [];
    const r = this._slashOption(mode, semicolon);
    this.lastQuote = r.quote;
    return r.value;
  }

  // psql_scan_slash_option()
  _slashOption(mode, semicolon) {
    let buf = '';
    let quote = '';
    let unquoted = 0;
    let btStart = 0;
    let st = mode === 'whole_line' ? 'xslashwholeline' : 'xslashargstart';

    lex: for (;;) {
      const b = this._avail();
      if (!b) break;
      const s = b.text;
      const p = b.pos;
      const c = s[p];
      switch (st) {
        case 'xslashargstart':
          if (isSpace(c)) {
            b.pos++;
          } else if (c === '|' && mode === 'filepipe') {
            buf += c;
            b.pos++;
            st = 'xslashwholeline';
          } else {
            st = 'xslasharg';
          }
          break;
        case 'xslasharg':
          if (isSpace(c) || c === '\\') break lex;
          if (c === "'") {
            quote = "'";
            unquoted = 0;
            st = 'xslashquote';
            b.pos++;
          } else if (c === '`') {
            btStart = buf.length;
            quote = '`';
            unquoted = 0;
            st = 'xslashbackquote';
            b.pos++;
          } else if (c === '"') {
            buf += c;
            quote = '"';
            unquoted = 0;
            st = 'xslashdquote';
            b.pos++;
          } else if (c === ':') {
            const m = longest(SLASH_COLON_RULES, s, p);
            const tok = m ? s.slice(p, p + m.len) : ':';
            switch (m ? m.name : 'other') {
              case 'var': {
                const v = this._getVar(tok.slice(1));
                buf += v !== null ? v : tok;
                quote = ':';
                unquoted = 0;
                b.pos += tok.length;
                break;
              }
              case 'varliteral':
                buf += this._escapeVariable(tok, 'literal');
                quote = ':';
                unquoted = 0;
                b.pos += tok.length;
                break;
              case 'varident':
                buf += this._escapeVariable(tok, 'ident');
                quote = ':';
                unquoted = 0;
                b.pos += tok.length;
                break;
              case 'vartest':
                buf += this._testVariable(tok);
                b.pos += tok.length;
                break;
              default: // colon1 / other
                buf += ':';
                unquoted++;
                b.pos++;
            }
          } else {
            unquoted++;
            buf += c;
            b.pos++;
          }
          break;
        case 'xslashquote':
          if (c === "'") {
            if (s[p + 1] === "'") {
              buf += "'";
              b.pos += 2;
            } else {
              st = 'xslasharg';
              b.pos++;
            }
          } else if (c === '\\' && p + 1 < s.length && s[p + 1] !== '\n') {
            const n = s[p + 1];
            const simple = { n: '\n', t: '\t', b: '\b', r: '\r', f: '\f' };
            let mm;
            if (simple[n] !== undefined) {
              buf += simple[n];
              b.pos += 2;
            } else if ((mm = /^[0-7]{1,3}/.exec(s.slice(p + 1, p + 4)))) {
              buf += String.fromCharCode(parseInt(mm[0], 8) & 0xff);
              b.pos += 1 + mm[0].length;
            } else if (n === 'x' && (mm = /^[0-9A-Fa-f]{1,2}/.exec(s.slice(p + 2, p + 4)))) {
              buf += String.fromCharCode(parseInt(mm[0], 16));
              b.pos += 2 + mm[0].length;
            } else {
              buf += n;
              b.pos += 2;
            }
          } else {
            buf += c;
            b.pos++;
          }
          break;
        case 'xslashbackquote':
          if (c === '`') {
            b.pos++;
            if (!this._suppressVars && this._isActive()) buf = this._evaluateBacktick(buf, btStart);
            st = 'xslasharg';
          } else if (c === ':') {
            const m = longest(BACKQUOTE_COLON_RULES, s, p);
            const tok = m ? s.slice(p, p + m.len) : ':';
            if (m && m.name === 'var') {
              const v = this._getVar(tok.slice(1));
              buf += v !== null ? v : tok;
              b.pos += tok.length;
            } else if (m && m.name === 'varshell') {
              buf += this._escapeVariable(tok, 'shell');
              b.pos += tok.length;
            } else {
              buf += ':';
              b.pos++;
            }
          } else {
            buf += c;
            b.pos++;
          }
          break;
        case 'xslashdquote':
          buf += c;
          b.pos++;
          if (c === '"') st = 'xslasharg';
          break;
        case 'xslashwholeline':
          if (isSpace(c)) {
            let e = p;
            while (e < s.length && isSpace(s[e])) e++;
            if (buf.length > 0) buf += s.slice(p, e);
            b.pos = e;
          } else {
            buf += c;
            b.pos++;
          }
          break;
        default:
          throw new Error('scan.js: bad slash state ' + st);
      }
    }
    this._state = INITIAL; // psql_scan_reselect_sql_lexer

    switch (st) {
      case 'xslashargstart':
        break;
      case 'xslasharg':
        if (semicolon) {
          while (unquoted-- > 0 && buf.length > 0 && buf[buf.length - 1] === ';') buf = buf.slice(0, -1);
        }
        if (mode === 'sqlid' || mode === 'sqlidhack') buf = dequoteDowncase(buf, mode !== 'sqlidhack');
        break;
      case 'xslashquote':
      case 'xslashbackquote':
      case 'xslashdquote':
        this._log('error', 'unterminated quoted string');
        return { value: null, quote };
      case 'xslashwholeline':
        if (semicolon) buf = buf.replace(/[; \t\n\v\f\r]+$/, '');
        break;
    }
    if (buf.length === 0 && quote === '') return { value: null, quote };
    // The result is a C string: an embedded NUL (e.g. from '\0') ends it.
    const nul = buf.indexOf('\0');
    if (nul >= 0) buf = buf.slice(0, nul);
    return { value: buf, quote };
  }

  _evaluateBacktick(buf, start) {
    const cmd = buf.slice(start);
    const head = buf.slice(0, start);
    if (!this._onBacktick) {
      this.lastBackticks.push(cmd);
      return head + '`' + cmd + '`';
    }
    const r = this._onBacktick(cmd);
    if (r === null || r === undefined) return head;
    let out = String(r);
    if (out.endsWith('\n')) out = out.slice(0, -1);
    return head + out;
  }

  // HandleSlashCmds() tail + psql_scan_slash_command_end()
  slashEnd({ error = false } = {}) {
    if (!this._inSlash) return [];
    this._inSlash = false;
    const ignored = [];
    if (!error) {
      // conditional_stack_push(IFSTATE_IGNORED): no variable or backtick evaluation
      this._suppressVars = true;
      try {
        for (;;) {
          const r = this._slashOption('normal', false);
          if (r.value === null) break;
          ignored.push(r.value);
        }
      } finally {
        this._suppressVars = false;
      }
    } else {
      while (this._slashOption('whole_line', false).value !== null);
    }
    // xslashend: eat a double backslash, but not anything else
    const b = this._avail();
    if (b && b.text[b.pos] === '\\' && b.text[b.pos + 1] === '\\') b.pos += 2;
    this._state = INITIAL;
    this._stmtLineno = 1;
    return ignored;
  }
}

export default PsqlScanner;
