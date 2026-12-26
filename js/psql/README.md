# psql terminal: module contracts

The home-page terminal is a port of the psql 19 client running against PGlite
(PostgreSQL 19.0, WASM). Every module is a plain ES module with no build step and
no DOM access except `terminal.js` and `worker.js`, so the core runs in Node for
testing (`tools/psql-oracle`).

Reference sources (psql 19.0): `~/Library/Caches/psql-oracle/postgresql-19.0/src/bin/psql/`
(`mainloop.c`, `command.c`, `describe.c`, `help.c`, `psqlscanslash.l`, `common.c`,
`prompt.c`, `variables.c`, generated `sql_help.c`), `src/fe_utils/print.c`,
`src/fe_utils/psqlscan.l`, `src/fe_utils/string_utils.c` (`processSQLNamePattern`).
Real client: `~/Library/Caches/psql-oracle/pg19/bin/psql`. Real server for comparisons:
`node tools/psql-oracle/server.mjs <port>` then
`PGSSLMODE=disable PGGSSENCMODE=disable psql -X -h 127.0.0.1 -p <port> -U visitor -d chelsea_dole`.
Use `psql -E` to see describe.c's exact queries. Use your own port per process.

Output strings must match psql 19 byte for byte. Where the browser cannot do what psql
does (files, shell, pager), say so in one line; do not invent psql-looking errors.

## boot.js
`buildSnapshot(PGlite, seedSql, options) -> Promise<Blob>`;
`openVisitorSession(PGlite, snapshot, options) -> Promise<PGlite>`.

## session.js  (owner: worker/session agent)
```js
const s = await Session.open(PGlite, snapshot, options);
const r = await s.exec(sql);   // simple Query protocol; sql may hold several statements
// r = {
//   results: Result[],          // one per statement that produced a result, in order
//   error: ErrorFields | null,  // ErrorResponse, if any (statements after it did not run)
//   notices: NoticeFields[],    // NoticeResponse/WARNING etc. in arrival order
//   txStatus: 'I' | 'T' | 'E',  // from ReadyForQuery
//   params: { [name]: value },  // ParameterStatus messages seen (e.g. is_superuser)
// }
// Result = { kind: 'tuples', fields: Field[], rows: (string|null)[][], commandTag, truncated?: true, totalRows?: number }
//        | { kind: 'command', commandTag }          // e.g. "INSERT 0 1", "SET", "BEGIN"
//        | { kind: 'empty' }                        // EmptyQueryResponse
// Field  = { name, typeOid, typmod, tableOid, columnAttr }
// ErrorFields/NoticeFields = { severity, code, message, detail, hint, position, internalPosition,
//                              internalQuery, where, schema, table, column, dataType, constraint,
//                              file, line, routine }   (strings or undefined)
```
Values are the server's text output, never reinterpreted. `worker.js` exposes the same
`exec` over postMessage, plus `cancel()` (terminate the worker, restart from the
snapshot, resolve the pending exec with SQLSTATE 57014
`canceling statement due to user request` and `cancelled: true`).

## scan.js  (owner: scanner agent)
Port of `psqlscan.l` + `psqlscanslash.l` + the line handling in `mainloop.c`.
```js
const sc = new PsqlScanner({ getVariable: (name) => string | undefined });
sc.feed(line);            // one input line, no trailing newline
for (;;) {
  const ev = sc.next();
  // { type: 'send', sql }            complete statement(s) (terminated by ';'; '\;' joins)
  // { type: 'backslash', command }   e.g. 'dt+', 'x', 'g'; the handler then reads args:
  //     sc.slashArg(mode) -> string|null   mode: 'normal'|'sqlid'|'whole_line'|'filepipe'
  //     sc.slashEnd() -> string[]          remaining (ignored) args; scanning resumes after them
  // { type: 'need_more' }            line consumed; buffer may hold an incomplete statement
  if (ev.type === 'need_more') break;
}
sc.queryBuffer             // current (incomplete) query text
sc.promptStatus            // '' (empty buffer) | '-' | "'" | '"' | '$' | '(' | '*'  (PROMPT2 %R)
sc.resetBuffer()
```
Variable interpolation (`:name`, `:'name'`, `:"name"`) follows psql (not inside quotes,
not when the variable is unset).

## print.js  (owner: print agent)
Port of `fe_utils/print.c`.
```js
printQuery(result, popt, { title, footers } = {}) -> string   // result: session tuples Result
printTable(content, popt) -> string
// content = { title, headers: string[], aligns: ('l'|'r'|'c')[], cells: (string|null)[][],
//             footers: string[], defaultFooter: boolean }
// popt = { format: 'aligned'|'unaligned'|'wrapped'|'csv'|'html'|'asciidoc'|'latex'|'latex-longtable'|'troff-ms',
//          border: 0|1|2, expanded: 'off'|'on'|'auto', nullPrint: '', tuplesOnly: false, footer: true,
//          title: null, fieldSep: '|', fieldSepZero: false, recordSep: '\n', recordSepZero: false,
//          csvFieldSep: ',', linestyle: 'ascii'|'old-ascii'|'unicode', unicodeBorderLinestyle,
//          unicodeColumnLinestyle, unicodeHeaderLinestyle, numericLocale: false, columns: 80,
//          xheaderWidth: 'full'|'column'|'page'|number, tableAttr: null }
```
The returned string is exactly what psql writes to stdout (including the blank line it
prints after a table). Alignment for query results follows psql's
`column_type_alignment()`. Display width uses psql's `pg_wcswidth` rules.

## describe.js, help.js  (owner: describe agent)
```js
// ctx = { exec(sql) -> session result, popt, printTable, printQuery, out(str), err(str),
//         serverVersionNum: 190000, echoHidden: false|'on'|'noexec' }
await describeTableDetails(ctx, pattern, verbose, showSystem)   // \d NAME
await listTables(ctx, tabtypes, pattern, verbose, showSystem)   // \d, \dt, \dv, \di, \ds, \dm, \dE
// ...one exported function per describe.c entry point used by command.c
slashUsage(popt), helpVariables(popt), printHelpText()   // \?, \? variables, "help"
helpSQL(topic, columns) -> string                       // \h, from sql_help.json
```

## psql.js, terminal.js  (owner: integration)
`psql.js` is the main loop: feeds lines to the scanner, sends SQL through the session,
prints results/errors/notices like `common.c`, runs backslash commands (`command.c`),
tracks variables, `\pset`, `\if` state, and builds prompts (`prompt.c`). `terminal.js` is
the browser UI.
