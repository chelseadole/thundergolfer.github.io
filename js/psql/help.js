// Port of PostgreSQL 19 src/bin/psql/help.c (usage, slashUsage, helpVariables,
// helpSQL, print_copyright) plus the "help" text printed by mainloop.c.
// All functions return the exact text psql writes to stdout.
//
// helpSQL() is driven by sql_help.json, generated from psql 19's sql_help.c/.h by
// tools/psql-oracle/tests/describe/gen_sql_help.mjs.

const DEFAULT_FIELD_SEP = '|';
const DEFAULT_CSV_FIELD_SEP = ',';
const DEFAULT_WATCH_INTERVAL = '2';
const PACKAGE_BUGREPORT = 'pgsql-bugs@lists.postgresql.org';
const PACKAGE_NAME = 'PostgreSQL';
const PACKAGE_URL = 'https://www.postgresql.org/';
const PG_MAJORVERSION = '19';

const ON = (v) => (v ? 'on' : 'off');

let SQL_HELP = null;

// Load sql_help.json (done automatically at module load; exported for callers that
// want to supply the data themselves, e.g. a bundler).
export async function loadSqlHelp(data) {
  if (data) {
    SQL_HELP = data;
    return SQL_HELP;
  }
  const url = new URL('./sql_help.json', import.meta.url);
  if (url.protocol === 'file:') {
    const fs = await import('node:fs');
    SQL_HELP = JSON.parse(fs.readFileSync(url, 'utf8'));
  } else {
    const r = await fetch(url);
    SQL_HELP = await r.json();
  }
  return SQL_HELP;
}

try {
  await loadSqlHelp();
} catch (e) {
  // leave SQL_HELP null; helpSQL() will try again via ensureLoaded semantics
}

// usage(): "\? options"
export function usage() {
  let buf = '';
  buf += "psql is the PostgreSQL interactive terminal.\n\n";
  buf += "Usage:\n";
  buf += "  psql [OPTION]... [DBNAME [USERNAME]]\n\n";
  buf += "General options:\n";
  buf += "  -c, --command=COMMAND    run only single command (SQL or internal) and exit\n";
  buf += "  -d, --dbname=DBNAME      database name to connect to\n";
  buf += "  -f, --file=FILENAME      execute commands from file, then exit\n";
  buf += "  -l, --list               list available databases, then exit\n";
  buf += "  -v, --set=, --variable=NAME=VALUE\n" +
      "                           set psql variable NAME to VALUE\n" +
      "                           (e.g., -v ON_ERROR_STOP=1)\n";
  buf += "  -V, --version            output version information, then exit\n";
  buf += "  -X, --no-psqlrc          do not read startup file (~/.psqlrc)\n";
  buf += "  -1 (\"one\"), --single-transaction\n" +
      "                           execute as a single transaction (if non-interactive)\n";
  buf += "  -?, --help[=options]     show this help, then exit\n";
  buf += "      --help=commands      list backslash commands, then exit\n";
  buf += "      --help=variables     list special variables, then exit\n";
  buf += "\nInput and output options:\n";
  buf += "  -a, --echo-all           echo all input from script\n";
  buf += "  -b, --echo-errors        echo failed commands\n";
  buf += "  -e, --echo-queries       echo commands sent to server\n";
  buf += "  -E, --echo-hidden        display queries that internal commands generate\n";
  buf += "  -L, --log-file=FILENAME  send session log to file\n";
  buf += "  -n, --no-readline        disable enhanced command line editing (readline)\n";
  buf += "  -o, --output=FILENAME    send query results to file (or |pipe)\n";
  buf += "  -q, --quiet              run quietly (no messages, only query output)\n";
  buf += "  -s, --single-step        single-step mode (confirm each query)\n";
  buf += "  -S, --single-line        single-line mode (end of line terminates SQL command)\n";
  buf += "\nOutput format options:\n";
  buf += "  -A, --no-align           unaligned table output mode\n";
  buf += "      --csv                CSV (Comma-Separated Values) table output mode\n";
  buf += "  -F, --field-separator=STRING\n" +
      `                           field separator for unaligned output (default: "${DEFAULT_FIELD_SEP}")\n`;
  buf += "  -H, --html               HTML table output mode\n";
  buf += "  -P, --pset=VAR[=ARG]     set printing option VAR to ARG (see \\pset command)\n";
  buf += "  -R, --record-separator=STRING\n" +
      "                           record separator for unaligned output (default: newline)\n";
  buf += "  -t, --tuples-only        print rows only\n";
  buf += "  -T, --table-attr=TEXT    set HTML table tag attributes (e.g., width, border)\n";
  buf += "  -x, --expanded           turn on expanded table output\n";
  buf += "  -z, --field-separator-zero\n" +
      "                           set field separator for unaligned output to zero byte\n";
  buf += "  -0, --record-separator-zero\n" +
      "                           set record separator for unaligned output to zero byte\n";
  buf += "\nConnection options:\n";
  buf += "  -h, --host=HOSTNAME      database server host or socket directory\n";
  buf += "  -p, --port=PORT          database server port\n";
  buf += "  -U, --username=USERNAME  database user name\n";
  buf += "  -w, --no-password        never prompt for password\n";
  buf += "  -W, --password           force password prompt (should happen automatically)\n";
  buf += "\nFor more information, type \"\\?\" (for internal commands) or \"\\help\" (for SQL\n" +
      "commands) from within psql, or consult the psql section in the PostgreSQL\n" +
      "documentation.\n\n";
  buf += `Report bugs to <${PACKAGE_BUGREPORT}>.\n`;
  buf += `${PACKAGE_NAME} home page: <${PACKAGE_URL}>\n`;
  return buf;
}

// slashUsage(): "\?" and "\? commands"
//   popt: current print options (format, tuplesOnly, expanded)
//   opts: { currdb: string|null, timing: boolean, readline: boolean }
//   (the psql 19 oracle binary is built without readline, so "\s" is omitted
//   unless opts.readline is true)
export function slashUsage(popt = {}, opts = {}) {
  const currdb = opts.currdb === undefined ? 'chelsea_dole' : opts.currdb;
  let buf = '';
  buf += "General\n";
  buf += "  \\copyright             show PostgreSQL usage and distribution terms\n";
  buf += "  \\crosstabview [COLUMNS] execute query and display result in crosstab\n";
  buf += "  \\errverbose            show most recent error message at maximum verbosity\n";
  buf += "  \\g [(OPTIONS)] [FILE]  execute query (and send result to file or |pipe);\n" +
      "                         \\g with no arguments is equivalent to a semicolon\n";
  buf += "  \\gdesc                 describe result of query, without executing it\n";
  buf += "  \\gexec                 execute query, then execute each value in its result\n";
  buf += "  \\gset [PREFIX]         execute query and store result in psql variables\n";
  buf += "  \\gx [(OPTIONS)] [FILE] as \\g, but forces expanded output mode\n";
  buf += "  \\q                     quit psql\n";
  buf += "  \\restrict RESTRICT_KEY\n" +
      "                         enter restricted mode with provided key\n";
  buf += "  \\unrestrict RESTRICT_KEY\n" +
      "                         exit restricted mode if key matches\n";
  buf += "  \\watch [[i=]SEC] [c=N] [m=MIN]\n" +
      "                         execute query every SEC seconds, up to N times,\n" +
      "                         stop if less than MIN rows are returned\n";
  buf += "\n";
  buf += "Help\n";
  buf += "  \\? [commands]          show help on backslash commands\n";
  buf += "  \\? options             show help on psql command-line options\n";
  buf += "  \\? variables           show help on special variables\n";
  buf += "  \\h [NAME]              help on syntax of SQL commands, * for all commands\n";
  buf += "\n";
  buf += "Query Buffer\n";
  buf += "  \\e [FILE] [LINE]       edit the query buffer (or file) with external editor\n";
  buf += "  \\ef [FUNCNAME [LINE]]  edit function definition with external editor\n";
  buf += "  \\ev [VIEWNAME [LINE]]  edit view definition with external editor\n";
  buf += "  \\p                     show the contents of the query buffer\n";
  buf += "  \\r                     reset (clear) the query buffer\n";
  if (opts.readline) buf += "  \\s [FILE]              display history or save it to file\n";
  buf += "  \\w FILE                write query buffer to file\n";
  buf += "\n";
  buf += "Input/Output\n";
  buf += "  \\copy ...              perform SQL COPY with data stream to the client host\n";
  buf += "  \\echo [-n] [STRING]    write string to standard output (-n for no newline)\n";
  buf += "  \\i FILE                execute commands from file\n";
  buf += "  \\ir FILE               as \\i, but relative to location of current script\n";
  buf += "  \\o [FILE]              send all query results to file or |pipe\n";
  buf += "  \\qecho [-n] [STRING]   write string to \\o output stream (-n for no newline)\n";
  buf += "  \\warn [-n] [STRING]    write string to standard error (-n for no newline)\n";
  buf += "\n";
  buf += "Conditional\n";
  buf += "  \\if EXPR               begin conditional block\n";
  buf += "  \\elif EXPR             alternative within current conditional block\n";
  buf += "  \\else                  final alternative within current conditional block\n";
  buf += "  \\endif                 end conditional block\n";
  buf += "\n";
  buf += "Informational\n";
  buf += "  (options: S = show system objects, x = expanded mode, + = additional detail)\n";
  buf += "  \\d[Sx+]                list tables, views, and sequences\n";
  buf += "  \\d[Sx+]  NAME          describe table, view, sequence, or index\n";
  buf += "                         (x applies only to sequences)\n";
  buf += "  \\da[Sx]  [PATTERN]     list aggregates\n";
  buf += "  \\dA[x+]  [PATTERN]     list access methods\n";
  buf += "  \\dAc[x+] [AMPTRN [TYPEPTRN]]  list operator classes\n";
  buf += "  \\dAf[x+] [AMPTRN [TYPEPTRN]]  list operator families\n";
  buf += "  \\dAo[x+] [AMPTRN [OPFPTRN]]   list operators of operator families\n";
  buf += "  \\dAp[x+] [AMPTRN [OPFPTRN]]   list support functions of operator families\n";
  buf += "  \\db[x+]  [PATTERN]     list tablespaces\n";
  buf += "  \\dc[Sx+] [PATTERN]     list conversions\n";
  buf += "  \\dconfig[x+] [PATTERN] list configuration parameters\n";
  buf += "  \\dC[x+]  [PATTERN]     list casts\n";
  buf += "  \\dd[Sx]  [PATTERN]     show object descriptions not displayed elsewhere\n";
  buf += "  \\dD[Sx+] [PATTERN]     list domains\n";
  buf += "  \\ddp[x]  [PATTERN]     list default privileges\n";
  buf += "  \\dE[Sx+] [PATTERN]     list foreign tables\n";
  buf += "  \\des[x+] [PATTERN]     list foreign servers\n";
  buf += "  \\det[x+] [PATTERN]     list foreign tables\n";
  buf += "  \\deu[x+] [PATTERN]     list user mappings\n";
  buf += "  \\dew[x+] [PATTERN]     list foreign-data wrappers\n";
  buf += "  \\df[anptw][Sx+] [FUNCPTRN [TYPEPTRN ...]]\n" +
      "                         list [only agg/normal/procedure/trigger/window] functions\n";
  buf += "  \\dF[x+]  [PATTERN]     list text search configurations\n";
  buf += "  \\dFd[x+] [PATTERN]     list text search dictionaries\n";
  buf += "  \\dFp[x+] [PATTERN]     list text search parsers\n";
  buf += "  \\dFt[x+] [PATTERN]     list text search templates\n";
  buf += "  \\dg[Sx+] [PATTERN]     list roles\n";
  buf += "  \\di[Sx+] [PATTERN]     list indexes\n";
  buf += "  \\dl[x+]                list large objects, same as \\lo_list\n";
  buf += "  \\dL[Sx+] [PATTERN]     list procedural languages\n";
  buf += "  \\dm[Sx+] [PATTERN]     list materialized views\n";
  buf += "  \\dn[Sx+] [PATTERN]     list schemas\n";
  buf += "  \\do[Sx+] [OPPTRN [TYPEPTRN [TYPEPTRN]]]\n" +
      "                         list operators\n";
  buf += "  \\dO[Sx+] [PATTERN]     list collations\n";
  buf += "  \\dp[Sx]  [PATTERN]     list table, view, and sequence access privileges\n";
  buf += "  \\dP[itnx+] [PATTERN]   list [only index/table] partitioned relations [n=nested]\n";
  buf += "  \\drds[x] [ROLEPTRN [DBPTRN]]\n" +
      "                         list per-database role settings\n";
  buf += "  \\drg[Sx] [PATTERN]     list role grants\n";
  buf += "  \\dRp[x+] [PATTERN]     list replication publications\n";
  buf += "  \\dRs[x+] [PATTERN]     list replication subscriptions\n";
  buf += "  \\ds[Sx+] [PATTERN]     list sequences\n";
  buf += "  \\dt[Sx+] [PATTERN]     list tables\n";
  buf += "  \\dT[Sx+] [PATTERN]     list data types\n";
  buf += "  \\du[Sx+] [PATTERN]     list roles\n";
  buf += "  \\dv[Sx+] [PATTERN]     list views\n";
  buf += "  \\dx[x+]  [PATTERN]     list extensions\n";
  buf += "  \\dX[x+]  [PATTERN]     list extended statistics\n";
  buf += "  \\dy[x+]  [PATTERN]     list event triggers\n";
  buf += "  \\l[x+]   [PATTERN]     list databases\n";
  buf += "  \\sf[+]   FUNCNAME      show a function's definition\n";
  buf += "  \\sv[+]   VIEWNAME      show a view's definition\n";
  buf += "  \\z[Sx]   [PATTERN]     same as \\dp\n";
  buf += "\n";
  buf += "Large Objects\n";
  buf += "  \\lo_export LOBOID FILE write large object to file\n";
  buf += "  \\lo_import FILE [COMMENT]\n" +
      "                         read large object from file\n";
  buf += "  \\lo_list[x+]           list large objects\n";
  buf += "  \\lo_unlink LOBOID      delete a large object\n";
  buf += "\n";
  buf += "Formatting\n";
  buf += "  \\a                     toggle between unaligned and aligned output mode\n";
  buf += "  \\C [STRING]            set table title, or unset if none\n";
  buf += "  \\f [STRING]            show or set field separator for unaligned query output\n";
  buf += `  \\H                     toggle HTML output mode (currently ${ON(popt.format === 'html')})\n`;
  buf += "  \\pset [NAME [VALUE]]   set table output option\n" +
      "                         see \"\\? variables\" for valid options\n";
  buf += `  \\t [on|off]            show only rows (currently ${ON(popt.tuplesOnly)})\n`;
  buf += "  \\T [STRING]            set HTML <table> tag attributes, or unset if none\n";
  buf += `  \\x [on|off|auto]       toggle expanded output (currently ${popt.expanded === 'auto' ? 'auto' : ON(popt.expanded === 'on' || popt.expanded === true)})\n`;
  buf += "\n";
  buf += "Connection\n";
  if (currdb) {
      buf += "  \\c[onnect] {[DBNAME|- USER|- HOST|- PORT|-] | conninfo}\n" +
        `                         connect to new database (currently "${currdb}")\n`;
    } else {
      buf += "  \\c[onnect] {[DBNAME|- USER|- HOST|- PORT|-] | conninfo}\n" +
        "                         connect to new database (currently no connection)\n";
    }
  buf += "  \\conninfo              display information about current connection\n";
  buf += "  \\encoding [ENCODING]   show or set client encoding\n";
  buf += "  \\password [USERNAME]   securely change the password for a user\n";
  buf += "\n";
  buf += "Operating System\n";
  buf += "  \\cd [DIR]              change the current working directory\n";
  buf += "  \\getenv PSQLVAR ENVVAR fetch environment variable\n";
  buf += "  \\setenv NAME [VALUE]   set or unset environment variable\n";
  buf += `  \\timing [on|off]       toggle timing of commands (currently ${ON(opts.timing)})\n`;
  buf += "  \\! [COMMAND]           execute command in shell or start interactive shell\n";
  buf += "\n";
  buf += "Variables\n";
  buf += "  \\prompt [TEXT] NAME    prompt user to set internal variable\n";
  buf += "  \\set [NAME [VALUE]]    set internal variable, or list all if no parameters\n";
  buf += "  \\unset NAME            unset (delete) internal variable\n";
  buf += "\n";
  buf += "Extended Query Protocol\n";
  buf += "  \\bind [PARAM]...       set query parameters\n";
  buf += "  \\bind_named STMT_NAME [PARAM]...\n" +
      "                         set query parameters for an existing prepared statement\n";
  buf += "  \\close_prepared STMT_NAME\n" +
      "                         close an existing prepared statement\n";
  buf += "  \\endpipeline           exit pipeline mode\n";
  buf += "  \\flush                 flush output data to the server\n";
  buf += "  \\flushrequest          send request to the server to flush its output buffer\n";
  buf += "  \\getresults [NUM_RES]  read NUM_RES pending results, or all if no argument\n";
  buf += "  \\parse STMT_NAME       create a prepared statement\n";
  buf += "  \\sendpipeline          send an extended query to an ongoing pipeline\n";
  buf += "  \\startpipeline         enter pipeline mode\n";
  buf += "  \\syncpipeline          add a synchronisation point to an ongoing pipeline\n";
  return buf;
}

// helpVariables(): "\? variables"
export function helpVariables() {
  let buf = '';
  buf += "List of specially treated variables\n\n";
  buf += "psql variables:\n";
  buf += "Usage:\n";
  buf += "  psql --set=NAME=VALUE\n  or \\set NAME VALUE inside psql\n\n";
  buf += "  AUTOCOMMIT\n" +
      "    if set, successful SQL commands are automatically committed\n";
  buf += "  COMP_KEYWORD_CASE\n" +
      "    determines the case used to complete SQL key words\n" +
      "    [lower, upper, preserve-lower, preserve-upper]\n";
  buf += "  DBNAME\n" +
      "    the currently connected database name\n";
  buf += "  ECHO\n" +
      "    controls what input is written to standard output\n" +
      "    [all, errors, none, queries]\n";
  buf += "  ECHO_HIDDEN\n" +
      "    if set, display internal queries executed by backslash commands;\n" +
      "    if set to \"noexec\", just show them without execution\n";
  buf += "  ENCODING\n" +
      "    current client character set encoding\n";
  buf += "  ERROR\n" +
      "    \"true\" if last query failed, else \"false\"\n";
  buf += "  FETCH_COUNT\n" +
      "    the number of result rows to fetch and display at a time (0 = unlimited)\n";
  buf += "  HIDE_TABLEAM\n" +
      "    if set, table access methods are not displayed\n";
  buf += "  HIDE_TOAST_COMPRESSION\n" +
      "    if set, compression methods are not displayed\n";
  buf += "  HISTCONTROL\n" +
      "    controls command history [ignorespace, ignoredups, ignoreboth]\n";
  buf += "  HISTFILE\n" +
      "    file name used to store the command history\n";
  buf += "  HISTSIZE\n" +
      "    maximum number of commands to store in the command history\n";
  buf += "  HOST\n" +
      "    the currently connected database server host\n";
  buf += "  IGNOREEOF\n" +
      "    number of EOFs needed to terminate an interactive session\n";
  buf += "  LASTOID\n" +
      "    value of the last affected OID\n";
  buf += "  LAST_ERROR_MESSAGE\n" +
      "  LAST_ERROR_SQLSTATE\n" +
      "    message and SQLSTATE of last error, or empty string and \"00000\" if none\n";
  buf += "  ON_ERROR_ROLLBACK\n" +
      "    if set, an error doesn't stop a transaction (uses implicit savepoints)\n";
  buf += "  ON_ERROR_STOP\n" +
      "    stop batch execution after error\n";
  buf += "  PORT\n" +
      "    server port of the current connection\n";
  buf += "  PROMPT1\n" +
      "    specifies the standard psql prompt\n";
  buf += "  PROMPT2\n" +
      "    specifies the prompt used when a statement continues from a previous line\n";
  buf += "  PROMPT3\n" +
      "    specifies the prompt used during COPY ... FROM STDIN\n";
  buf += "  QUIET\n" +
      "    run quietly (same as -q option)\n";
  buf += "  ROW_COUNT\n" +
      "    number of rows returned or affected by last query, or 0\n";
  buf += "  SERVER_VERSION_NAME\n" +
      "  SERVER_VERSION_NUM\n" +
      "    server's version (in short string or numeric format)\n";
  buf += "  SHELL_ERROR\n" +
      "    \"true\" if the last shell command failed, \"false\" if it succeeded\n";
  buf += "  SHELL_EXIT_CODE\n" +
      "    exit status of the last shell command\n";
  buf += "  SHOW_ALL_RESULTS\n" +
      "    show all results of a combined query (\\;) instead of only the last\n";
  buf += "  SHOW_CONTEXT\n" +
      "    controls display of message context fields [never, errors, always]\n";
  buf += "  SINGLELINE\n" +
      "    if set, end of line terminates SQL commands (same as -S option)\n";
  buf += "  SINGLESTEP\n" +
      "    single-step mode (same as -s option)\n";
  buf += "  SQLSTATE\n" +
      "    SQLSTATE of last query, or \"00000\" if no error\n";
  buf += "  USER\n" +
      "    the currently connected database user\n";
  buf += "  VERBOSITY\n" +
      "    controls verbosity of error reports [default, verbose, terse, sqlstate]\n";
  buf += "  VERSION\n" +
      "  VERSION_NAME\n" +
      "  VERSION_NUM\n" +
      "    psql's version (in verbose string, short string, or numeric format)\n";
  buf += "  WATCH_INTERVAL\n" +
      `    number of seconds \\watch waits between executions (default ${DEFAULT_WATCH_INTERVAL})\n`;
  buf += "\nDisplay settings:\n";
  buf += "Usage:\n";
  buf += "  psql --pset=NAME[=VALUE]\n  or \\pset NAME [VALUE] inside psql\n\n";
  buf += "  border\n" +
      "    border style (number)\n";
  buf += "  columns\n" +
      "    target width for the wrapped format\n";
  buf += "  csv_fieldsep\n" +
      `    field separator for CSV output format (default "${DEFAULT_CSV_FIELD_SEP}")\n`;
  buf += "  display_false\n" +
      "    set the string to be printed in place of a Boolean \"false\"\n";
  buf += "  display_true\n" +
      "    set the string to be printed in place of a Boolean \"true\"\n";
  buf += "  expanded (or x)\n" +
      "    expanded output [on, off, auto]\n";
  buf += "  fieldsep\n" +
      `    field separator for unaligned output (default "${DEFAULT_FIELD_SEP}")\n`;
  buf += "  fieldsep_zero\n" +
      "    set field separator for unaligned output to a zero byte\n";
  buf += "  footer\n" +
      "    enable or disable display of the table footer [on, off]\n";
  buf += "  format\n" +
      "    set output format [unaligned, aligned, wrapped, html, asciidoc, ...]\n";
  buf += "  linestyle\n" +
      "    set the border line drawing style [ascii, old-ascii, unicode]\n";
  buf += "  null\n" +
      "    set the string to be printed in place of a null value\n";
  buf += "  numericlocale\n" +
      "    enable display of a locale-specific character to separate groups of digits\n";
  buf += "  pager\n" +
      "    control when an external pager is used [yes, no, always]\n";
  buf += "  recordsep\n" +
      "    record (line) separator for unaligned output\n";
  buf += "  recordsep_zero\n" +
      "    set record separator for unaligned output to a zero byte\n";
  buf += "  tableattr (or T)\n" +
      "    specify attributes for table tag in html format, or proportional\n" +
      "    column widths for left-aligned data types in latex-longtable format\n";
  buf += "  title\n" +
      "    set the table title for subsequently printed tables\n";
  buf += "  tuples_only\n" +
      "    if set, only actual table data is shown\n";
  buf += "  unicode_border_linestyle\n" +
      "  unicode_column_linestyle\n" +
      "  unicode_header_linestyle\n" +
      "    set the style of Unicode line drawing [single, double]\n";
  buf += "  xheader_width\n" +
      "    set the maximum width of the header for expanded output\n" +
      "    [full, column, page, integer value]\n";
  buf += "\nEnvironment variables:\n";
  buf += "Usage:\n";
  buf += "  NAME=VALUE [NAME=VALUE] psql ...\n  or \\setenv NAME [VALUE] inside psql\n\n";
  buf += "  COLUMNS\n" +
      "    number of columns for wrapped format\n";
  buf += "  PGAPPNAME\n" +
      "    same as the application_name connection parameter\n";
  buf += "  PGDATABASE\n" +
      "    same as the dbname connection parameter\n";
  buf += "  PGHOST\n" +
      "    same as the host connection parameter\n";
  buf += "  PGPASSFILE\n" +
      "    password file name\n";
  buf += "  PGPASSWORD\n" +
      "    connection password (not recommended)\n";
  buf += "  PGPORT\n" +
      "    same as the port connection parameter\n";
  buf += "  PGUSER\n" +
      "    same as the user connection parameter\n";
  buf += "  PSQL_EDITOR, EDITOR, VISUAL\n" +
      "    editor used by the \\e, \\ef, and \\ev commands\n";
  buf += "  PSQL_EDITOR_LINENUMBER_ARG\n" +
      "    how to specify a line number when invoking the editor\n";
  buf += "  PSQL_HISTORY\n" +
      "    alternative location for the command history file\n";
  buf += "  PSQL_PAGER, PAGER\n" +
      "    name of external pager program\n";
  buf += "  PSQL_WATCH_PAGER\n" +
      "    name of external pager program used for \\watch\n";
  buf += "  PSQLRC\n" +
      "    alternative location for the user's .psqlrc file\n";
  buf += "  SHELL\n" +
      "    shell used by the \\! command\n";
  buf += "  TMPDIR\n" +
      "    directory for temporary files\n";
  return buf;
}

// mainloop.c: what psql prints for "help" typed at an interactive prompt.
// bufferEmpty: whether the query buffer is empty.
export function printHelpText(bufferEmpty = true) {
  if (!bufferEmpty) return 'Use \\? for help or press control-C to clear the input buffer.\n';
  return 'You are using psql, the command-line interface to PostgreSQL.\n' +
    'Type:  \\copyright for distribution terms\n' +
    '       \\h for help with SQL commands\n' +
    '       \\? for help with psql commands\n' +
    '       \\g or terminate with semicolon to execute query\n' +
    '       \\q to quit\n';
}

// help.c print_copyright(): "\\copyright"
export function printCopyright() {
  return 'PostgreSQL Database Management System\n' +
    '(also known as Postgres, formerly known as Postgres95)\n\n' +
    'Portions Copyright (c) 1996-2026, PostgreSQL Global Development Group\n\n' +
    'Portions Copyright (c) 1994, The Regents of the University of California\n\n' +
    'Permission to use, copy, modify, and distribute this software and its\n' +
    'documentation for any purpose, without fee, and without a written agreement\n' +
    'is hereby granted, provided that the above copyright notice and this\n' +
    'paragraph and the following two paragraphs appear in all copies.\n\n' +
    'IN NO EVENT SHALL THE UNIVERSITY OF CALIFORNIA BE LIABLE TO ANY PARTY FOR\n' +
    'DIRECT, INDIRECT, SPECIAL, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, INCLUDING\n' +
    'LOST PROFITS, ARISING OUT OF THE USE OF THIS SOFTWARE AND ITS\n' +
    'DOCUMENTATION, EVEN IF THE UNIVERSITY OF CALIFORNIA HAS BEEN ADVISED OF THE\n' +
    'POSSIBILITY OF SUCH DAMAGE.\n\n' +
    'THE UNIVERSITY OF CALIFORNIA SPECIFICALLY DISCLAIMS ANY WARRANTIES,\n' +
    'INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY\n' +
    'AND FITNESS FOR A PARTICULAR PURPOSE.  THE SOFTWARE PROVIDED HEREUNDER IS\n' +
    'ON AN "AS IS" BASIS, AND THE UNIVERSITY OF CALIFORNIA HAS NO OBLIGATIONS TO\n' +
    'PROVIDE MAINTENANCE, SUPPORT, UPDATES, ENHANCEMENTS, OR MODIFICATIONS.\n\n';
}

function asciiLower(s) {
  return s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

// pg_strncasecmp(a, b, n) === 0 (ASCII-only case folding, compares bytes)
function strncaseeq(a, b, n) {
  const ea = new TextEncoder().encode(a).slice(0, n);
  const eb = new TextEncoder().encode(b).slice(0, n);
  const fold = (x) => (x >= 65 && x <= 90 ? x + 32 : x);
  for (let i = 0; i < n; i++) {
    const ca = i < ea.length ? fold(ea[i]) : 0;
    const cb = i < eb.length ? fold(eb[i]) : 0;
    if (ca !== cb) return false;
    if (ca === 0) return true;
  }
  return true;
}

function byteLen(s) {
  return new TextEncoder().encode(s).length;
}

// helpSQL(): "\\h [topic]".  topic: the whole-line argument with trailing
// whitespace removed (command.c does that), or null/'' for the list.
// columns: terminal width (psql uses the tty width, 80 if unknown).
export function helpSQL(topic, columns = 80) {
  if (!SQL_HELP) throw new Error('sql_help.json not loaded (call loadSqlHelp() first)');
  const items = SQL_HELP.items;
  const QL_MAX_CMD_LEN = SQL_HELP.maxCmdLen;
  const QL_HELP_COUNT = items.length;
  let out = '';
  if (!topic || topic.length === 0) {
    const screenWidth = columns || 80;
    let ncolumns = Math.floor((screenWidth - 3) / (QL_MAX_CMD_LEN + 1));
    ncolumns = Math.max(ncolumns, 1);
    const nrows = Math.floor((QL_HELP_COUNT + (ncolumns - 1)) / ncolumns);
    out += 'Available help:\n';
    for (let i = 0; i < nrows; i++) {
      out += '  ';
      let j;
      for (j = 0; j < ncolumns - 1; j++) {
        const it = items[i + j * nrows];
        const cmd = it ? it.cmd : '';
        out += cmd.padEnd(QL_MAX_CMD_LEN + 1);
      }
      if (i + j * nrows < QL_HELP_COUNT) out += items[i + j * nrows].cmd;
      out += '\n';
    }
    return out;
  }

  let len = byteLen(topic);
  const tb = new TextEncoder().encode(topic);
  let found = false;
  for (let pass = 1; pass <= 3; pass++) {
    if (pass > 1) {
      let wordlen = 1;
      let j = 1;
      while (j < len && tb[j++] !== 0x20) wordlen++;
      if (pass === 2 && j < len) {
        wordlen++;
        while (j < len && tb[j++] !== 0x20) wordlen++;
      }
      if (wordlen >= len) continue;
      len = wordlen;
    }
    let nl = 0;
    for (let i = 0; i < items.length; i++) {
      if (strncaseeq(topic, items[i].cmd, len) || topic === '*') {
        nl += 7 + items[i].nlCount;
        if (asciiLower(topic) === asciiLower(items[i].cmd)) break;
      }
    }
    if (nl === 0) continue;
    found = true;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (strncaseeq(topic, it.cmd, len) || topic === '*') {
        const url = `https://www.postgresql.org/docs/${PG_MAJORVERSION}/${it.docbookId}.html`;
        out += `Command:     ${it.cmd}\n` +
          `Description: ${it.help}\n` +
          `Syntax:\n${it.syntax}\n\n` +
          `URL: ${url}\n\n`;
        if (asciiLower(topic) === asciiLower(it.cmd)) break;
      }
    }
    break;
  }
  if (!found) {
    out += `No help available for "${topic}".\n` +
      'Try \\h with no arguments to see available help.\n';
  }
  return out;
}
