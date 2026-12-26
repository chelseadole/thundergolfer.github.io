// Port of PostgreSQL 19 src/bin/psql/describe.c (plus processSQLNamePattern /
// patternToSQLRegex from src/fe_utils/string_utils.c, and the \sf / \sv lookup and
// printing logic from command.c).  The SQL built here must match what psql 19 sends,
// byte for byte, so that `-E` output and results are identical.
//
// Every exported function takes `ctx` first (see README.md):
//   ctx = { exec(sql) -> session result, popt, printTable, printQuery, out(str), err(str),
//           serverVersionNum: 190000, echoHidden: false|'on'|'noexec',
//           dbname?: string, quiet?: boolean, hideTableam?: boolean,
//           hideCompression?: boolean }
// and returns a Promise<boolean> (the C function's return value: false means the
// backslash command failed).

const RELKIND_RELATION = 'r';
const RELKIND_INDEX = 'i';
const RELKIND_SEQUENCE = 'S';
const RELKIND_TOASTVALUE = 't';
const RELKIND_VIEW = 'v';
const RELKIND_MATVIEW = 'm';
const RELKIND_COMPOSITE_TYPE = 'c';
const RELKIND_FOREIGN_TABLE = 'f';
const RELKIND_PARTITIONED_TABLE = 'p';
const RELKIND_PARTITIONED_INDEX = 'I';

// ---------------------------------------------------------------------------
// Infrastructure: query execution, result access, printing, logging
// ---------------------------------------------------------------------------

function sversion(ctx) {
  return ctx.serverVersionNum || 190000;
}

function logError(ctx, msg) {
  // pg_log_error() under PG_LOG_FLAG_TERSE (interactive psql): message only, to stderr
  ctx.err(msg + '\n');
}

// Format an ErrorResponse the way libpq's PQerrorMessage does at default
// verbosity (psql then prints it via pg_log_info, i.e. verbatim to stderr).
function formatServerError(e) {
  let s = `${e.severity || 'ERROR'}:  ${e.message}\n`;
  if (e.detail) s += `DETAIL:  ${e.detail}\n`;
  if (e.hint) s += `HINT:  ${e.hint}\n`;
  return s;
}

function addQueryComment(label) {
  return `/* ${label} */\n`;
}

class PGresult {
  constructor(r) {
    this.fields = r.fields || [];
    this.rows = r.rows || [];
    this._raw = r;
  }
  get ntuples() { return this.rows.length; }
  // PQgetvalue: NULL comes back as ""
  gv(i, j) { const v = this.rows[i][j]; return v === null || v === undefined ? '' : v; }
  isnull(i, j) { const v = this.rows[i][j]; return v === null || v === undefined; }
  fnumber(name) { return this.fields.findIndex((f) => f.name === name); }
}

// PSQLexec: echo hidden query if requested, run it, report errors.
async function PSQLexec(ctx, query) {
  if (ctx.echoHidden && ctx.echoHidden !== 'off') {
    ctx.out('/**** INTERNAL QUERY ****/\n' + query + '\n/************************/\n\n');
    if (ctx.echoHidden === 'noexec') return null;
  }
  const r = await ctx.exec(query);
  if (r && r.notices && r.notices.length) {
    for (const n of r.notices) {
      if (ctx.printNotice) ctx.printNotice(n);
      else ctx.err(formatServerError(n));
    }
  }
  if (!r || r.error) {
    if (r && r.error) {
      if (ctx.printError) ctx.printError(r.error, query);
      else ctx.err(formatServerError(r.error));
    }
    return null;
  }
  const t = (r.results || []).filter((x) => x.kind === 'tuples');
  if (t.length === 0) {
    // command result; describe queries always return tuples
    return new PGresult({ fields: [], rows: [] });
  }
  return new PGresult(t[t.length - 1]);
}

function printQueryRes(ctx, res, { title = null, footers = null, defaultFooter = true, popt = null } = {}) {
  const p = Object.assign({}, popt || ctx.popt);
  if (!defaultFooter) p.defaultFooter = false;
  const opts = { title };
  if (footers) opts.footers = footers;
  if (!defaultFooter) opts.defaultFooter = false;
  ctx.out(ctx.printQuery(res._raw, p, opts));
}

class TableContent {
  constructor(title) {
    this.title = title;
    this.headers = [];
    this.aligns = [];
    this.cells = [];
    this.footers = [];
    this.defaultFooter = false;
    this._row = null;
  }
  addHeader(h, align = 'l') { this.headers.push(h); this.aligns.push(align); }
  addCell(c) {
    if (!this._row || this._row.length === this.headers.length) {
      this._row = [];
      this.cells.push(this._row);
    }
    this._row.push(c);
  }
  addFooter(f) { this.footers.push(f); }
  setFooter(f) {
    if (this.footers.length) this.footers[this.footers.length - 1] = f;
    else this.footers.push(f);
  }
}

function printTableC(ctx, cont, poptOverride) {
  const p = Object.assign({}, ctx.popt, poptOverride || {});
  ctx.out(ctx.printTable({
    title: cont.title,
    headers: cont.headers,
    aligns: cont.aligns,
    cells: cont.cells,
    footers: cont.footers,
    defaultFooter: cont.defaultFooter,
  }, p));
}

// ---------------------------------------------------------------------------
// string_utils.c: fmtId, literals, processSQLNamePattern, patternToSQLRegex
// ---------------------------------------------------------------------------

// Reserved / col_name / type_func_name keywords (everything in kwlist.h that is
// not UNRESERVED_KEYWORD), PostgreSQL 19.
const QUOTE_KEYWORDS = new Set((
  'all analyse analyze and any array as asc asymmetric authorization between bigint binary bit ' +
  'boolean both case cast char character check coalesce collate collation column concurrently ' +
  'constraint create cross current_catalog current_date current_role current_schema current_time ' +
  'current_timestamp current_user dec decimal default deferrable desc distinct do else end except ' +
  'exists extract false fetch float for foreign freeze from full grant greatest group ' +
  'grouping having ilike in initially inner inout int integer intersect interval into is isnull ' +
  'join json json_array json_arrayagg json_exists json_object json_objectagg json_query ' +
  'json_scalar json_serialize json_table json_value lateral leading least left like limit ' +
  'localtime localtimestamp merge_action national natural nchar none normalize not notnull null ' +
  'nullif numeric offset on only or order out outer overlaps overlay placing position precision ' +
  'primary real references returning right row select session_user setof similar smallint some ' +
  'substring symmetric system_user table tablesample then time timestamp to trailing treat trim ' +
  'true union unique user using values varchar variadic verbose when where window with xmlattributes ' +
  'xmlconcat xmlelement xmlexists xmlforest xmlnamespaces xmlparse xmlpi xmlroot xmlserialize xmltable'
).split(' '));

export function fmtId(rawid) {
  let need = false;
  if (!/^[a-z_]/.test(rawid)) need = true;
  else if (!/^[a-z0-9_]*$/.test(rawid)) need = true;
  if (!need && QUOTE_KEYWORDS.has(rawid)) need = true;
  if (!need) return rawid;
  return '"' + rawid.replace(/"/g, '""') + '"';
}

// appendStringLiteralConn against a v19 server with standard_conforming_strings on
function literal(str) {
  return "'" + str.replace(/'/g, "''") + "'";
}

function isUpperAscii(ch) {
  return ch >= 'A' && ch <= 'Z';
}

// patternToSQLRegex.  nbufs: 1 (name only), 2 (schema.name), 3 (db.schema.name)
export function patternToSQLRegex(pattern, nbufs, forceEscape, wantLiteralDbname) {
  const bufs = ['^('];
  let cur = 0;
  const maxbuf = nbufs - 1;
  let leftLiteral = '';
  let left = !!wantLiteralDbname;
  let inquotes = false;
  let dotcnt = 0;
  // operate on code points so multibyte chars pass through whole
  const cps = Array.from(pattern);
  let i = 0;
  while (i < cps.length) {
    const ch = cps[i];
    if (ch === '"') {
      if (inquotes && cps[i + 1] === '"') {
        bufs[cur] += '"';
        if (left) leftLiteral += '"';
        i++;
      } else {
        inquotes = !inquotes;
      }
      i++;
    } else if (!inquotes && isUpperAscii(ch)) {
      bufs[cur] += ch.toLowerCase();
      if (left) leftLiteral += ch.toLowerCase();
      i++;
    } else if (!inquotes && ch === '*') {
      bufs[cur] += '.*';
      if (left) leftLiteral += '*';
      i++;
    } else if (!inquotes && ch === '?') {
      bufs[cur] += '.';
      if (left) leftLiteral += '?';
      i++;
    } else if (!inquotes && ch === '.') {
      left = false;
      dotcnt++;
      if (cur < maxbuf) {
        bufs[cur] += ')$';
        cur++;
        bufs[cur] = '^(';
        i++;
      } else {
        bufs[cur] += ch;
        i++;
      }
    } else if (ch === '$') {
      bufs[cur] += '\\$';
      if (left) leftLiteral += '$';
      i++;
    } else {
      if ((inquotes || forceEscape) && '|*+?()[]{}.^$\\'.includes(ch)) bufs[cur] += '\\';
      else if (ch === '[' && cps[i + 1] === ']') bufs[cur] += '\\';
      if (left) leftLiteral += ch;
      bufs[cur] += ch;
      i++;
    }
  }
  bufs[cur] += ')$';

  const out = { name: null, schema: null, dbname: null, dotcnt };
  let c = cur;
  out.name = bufs[c];
  c--;
  if (nbufs >= 2 && c >= 0) {
    out.schema = bufs[c];
    c--;
  }
  if (nbufs >= 3 && c >= 0) {
    out.dbname = wantLiteralDbname ? leftLiteral : bufs[c];
  }
  return out;
}

// processSQLNamePattern.  b is a {data} buffer.  Returns {added, dotcnt, dbname}.
export function processSQLNamePattern(b, pattern, haveWhere, forceEscape, schemavar,
  namevar, altnamevar, visibilityrule, wantDbname = true) {
  let added = false;
  const WHEREAND = () => {
    b.data += haveWhere ? '  AND ' : 'WHERE ';
    haveWhere = true;
    added = true;
  };
  if (pattern === null || pattern === undefined) {
    if (visibilityrule) {
      WHEREAND();
      b.data += `${visibilityrule}\n`;
    }
    return { added, dotcnt: 0, dbname: '' };
  }
  const nbufs = schemavar ? (wantDbname ? 3 : 2) : 1;
  const r = patternToSQLRegex(pattern, nbufs, forceEscape, true);
  const namebuf = r.name || '';
  const schemabuf = schemavar ? (r.schema || '') : '';
  const coll = ' COLLATE pg_catalog.default';

  if (namevar && namebuf.length > 2) {
    if (namebuf !== '^(.*)$') {
      WHEREAND();
      if (altnamevar) {
        b.data += `(${namevar} OPERATOR(pg_catalog.~) ` + literal(namebuf) + coll +
          `\n        OR ${altnamevar} OPERATOR(pg_catalog.~) ` + literal(namebuf) + coll + ')\n';
      } else {
        b.data += `${namevar} OPERATOR(pg_catalog.~) ` + literal(namebuf) + coll + '\n';
      }
    }
  }
  if (schemavar && schemabuf.length > 2) {
    if (schemabuf !== '^(.*)$') {
      WHEREAND();
      b.data += `${schemavar} OPERATOR(pg_catalog.~) ` + literal(schemabuf) + coll + '\n';
    }
  } else if (visibilityrule) {
    WHEREAND();
    b.data += `${visibilityrule}\n`;
  }
  return { added, dotcnt: r.dotcnt, dbname: r.dbname || '' };
}

function currentDb(ctx) {
  if (typeof ctx.dbname === 'function') return ctx.dbname();
  return ctx.dbname || 'chelsea_dole';
}

// describe.c validateSQLNamePattern.  Returns {ok, added}.
function validateSQLNamePattern(ctx, b, pattern, haveWhere, forceEscape, schemavar,
  namevar, altnamevar, visibilityrule, maxparts) {
  const r = processSQLNamePattern(b, pattern, haveWhere, forceEscape, schemavar, namevar,
    altnamevar, visibilityrule, true);
  if (r.dotcnt >= maxparts) {
    logError(ctx, `improper qualified name (too many dotted names): ${pattern}`);
    return { ok: false, added: r.added };
  }
  if (maxparts > 1 && r.dotcnt === maxparts - 1) {
    if (currentDb(ctx) !== r.dbname) {
      logError(ctx, `cross-database references are not implemented: ${pattern}`);
      return { ok: false, added: r.added };
    }
  }
  return { ok: true, added: r.added };
}

function printACLColumn(colname) {
  return 'CASE' +
    ` WHEN pg_catalog.array_length(${colname}, 1) = 0 THEN '(none)'` +
    ` ELSE pg_catalog.array_to_string(${colname}, E'\\n')` +
    ' END AS "Access privileges"';
}

const SYS_EXCL = "      AND n.nspname <> 'pg_catalog'\n" +
  "      AND n.nspname <> 'information_schema'\n";
const SYS_EXCL_WHERE = "WHERE n.nspname <> 'pg_catalog'\n" +
  "      AND n.nspname <> 'information_schema'\n";

function hasChar(s, c) {
  return s.indexOf(c) >= 0;
}

// ---------------------------------------------------------------------------
// \da
// ---------------------------------------------------------------------------
export async function describeAggregates(ctx, pattern, verbose, showSystem) {
  const b = { data: addQueryComment('Get matching aggregates') };
  b.data +=
    'SELECT n.nspname as "Schema",\n' +
    '  p.proname AS "Name",\n' +
    '  pg_catalog.format_type(p.prorettype, NULL) AS "Result data type",\n' +
    '  CASE WHEN p.pronargs = 0\n' +
    "    THEN CAST('*' AS pg_catalog.text)\n" +
    '    ELSE pg_catalog.pg_get_function_arguments(p.oid)\n' +
    '  END AS "Argument data types",\n';
  b.data +=
    "  pg_catalog.obj_description(p.oid, 'pg_proc') as \"Description\"\n" +
    'FROM pg_catalog.pg_proc p\n' +
    '     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace\n' +
    "WHERE p.prokind = 'a'\n";
  if (!showSystem && !pattern) b.data += SYS_EXCL;
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 'p.proname', null,
    'pg_catalog.pg_function_is_visible(p.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2, 4;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of aggregate functions' });
  return true;
}

// ---------------------------------------------------------------------------
// \dA
// ---------------------------------------------------------------------------
export async function describeAccessMethods(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching access methods') };
  b.data += 'SELECT amname AS "Name",\n' +
    "  CASE amtype WHEN 'i' THEN 'Index' WHEN 't' THEN 'Table' END AS \"Type\"";
  if (verbose) {
    b.data += ',\n  amhandler AS "Handler",\n' +
      "  pg_catalog.obj_description(oid, 'pg_am') AS \"Description\"";
  }
  b.data += '\nFROM pg_catalog.pg_am\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'amname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of access methods' });
  return true;
}

// ---------------------------------------------------------------------------
// \db
// ---------------------------------------------------------------------------
export async function describeTablespaces(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching tablespaces') };
  b.data += 'SELECT spcname AS "Name",\n' +
    '  pg_catalog.pg_get_userbyid(spcowner) AS "Owner",\n' +
    '  pg_catalog.pg_tablespace_location(oid) AS "Location"';
  if (verbose) {
    b.data += ',\n  ' + printACLColumn('spcacl');
    b.data += ',\n  spcoptions AS "Options"' +
      ',\n  pg_catalog.pg_size_pretty(pg_catalog.pg_tablespace_size(oid)) AS "Size"' +
      ",\n  pg_catalog.shobj_description(oid, 'pg_tablespace') AS \"Description\"";
  }
  b.data += '\nFROM pg_catalog.pg_tablespace\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'spcname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of tablespaces' });
  return true;
}

// ---------------------------------------------------------------------------
// \df
// ---------------------------------------------------------------------------
export async function describeFunctions(ctx, functypes, funcPattern, argPatterns, verbose, showSystem) {
  const dfOptions = 'anptwSx+';
  argPatterns = argPatterns || [];
  let showAggregate = hasChar(functypes, 'a');
  let showNormal = hasChar(functypes, 'n');
  let showProcedure = hasChar(functypes, 'p');
  let showTrigger = hasChar(functypes, 't');
  let showWindow = hasChar(functypes, 'w');

  for (const ch of functypes) {
    if (!dfOptions.includes(ch)) {
      logError(ctx, `\\df only takes [${dfOptions}] as options`);
      return true;
    }
  }
  if (!showAggregate && !showNormal && !showProcedure && !showTrigger && !showWindow) {
    showAggregate = showNormal = showTrigger = showWindow = true;
    showProcedure = true;
  }

  const b = { data: addQueryComment('Get matching functions') };
  b.data += 'SELECT n.nspname as "Schema",\n' +
    '  p.proname as "Name",\n';
  b.data += '  pg_catalog.pg_get_function_result(p.oid) as "Result data type",\n' +
    '  pg_catalog.pg_get_function_arguments(p.oid) as "Argument data types",\n' +
    ' CASE p.prokind\n' +
    "  WHEN 'a' THEN 'agg'\n" +
    "  WHEN 'w' THEN 'window'\n" +
    "  WHEN 'p' THEN 'proc'\n" +
    "  ELSE 'func'\n" +
    ' END as "Type"';
  if (verbose) {
    b.data += ',\n CASE\n' +
      "  WHEN p.provolatile = 'i' THEN 'immutable'\n" +
      "  WHEN p.provolatile = 's' THEN 'stable'\n" +
      "  WHEN p.provolatile = 'v' THEN 'volatile'\n" +
      ' END as "Volatility"';
    b.data += ',\n CASE\n' +
      "  WHEN p.proparallel = 'r' THEN 'restricted'\n" +
      "  WHEN p.proparallel = 's' THEN 'safe'\n" +
      "  WHEN p.proparallel = 'u' THEN 'unsafe'\n" +
      ' END as "Parallel"';
    b.data += ',\n pg_catalog.pg_get_userbyid(p.proowner) as "Owner"' +
      ",\n CASE WHEN prosecdef THEN 'definer' ELSE 'invoker' END AS \"Security\"" +
      ",\n CASE WHEN p.proleakproof THEN 'yes' ELSE 'no' END as \"Leakproof?\"";
    b.data += ',\n ' + printACLColumn('p.proacl');
    b.data += ',\n l.lanname as "Language"';
    b.data += ",\n CASE WHEN l.lanname IN ('internal', 'c') THEN p.prosrc END as \"Internal name\"";
    b.data += ",\n pg_catalog.obj_description(p.oid, 'pg_proc') as \"Description\"";
  }
  b.data += '\nFROM pg_catalog.pg_proc p' +
    '\n     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace\n';
  for (let i = 0; i < argPatterns.length; i++) {
    b.data += `     LEFT JOIN pg_catalog.pg_type t${i} ON t${i}.oid = p.proargtypes[${i}]\n` +
      `     LEFT JOIN pg_catalog.pg_namespace nt${i} ON nt${i}.oid = t${i}.typnamespace\n`;
  }
  if (verbose) b.data += '     LEFT JOIN pg_catalog.pg_language l ON l.oid = p.prolang\n';

  let haveWhere = false;
  const AND = () => {
    if (haveWhere) b.data += '      AND ';
    else { b.data += 'WHERE '; haveWhere = true; }
  };
  if (showNormal && showAggregate && showProcedure && showTrigger && showWindow) {
    /* nothing */
  } else if (showNormal) {
    if (!showAggregate) { AND(); b.data += "p.prokind <> 'a'\n"; }
    if (!showProcedure) { AND(); b.data += "p.prokind <> 'p'\n"; }
    if (!showTrigger) { AND(); b.data += "p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype\n"; }
    if (!showWindow) { AND(); b.data += "p.prokind <> 'w'\n"; }
  } else {
    let needsOr = false;
    b.data += 'WHERE (\n       ';
    haveWhere = true;
    if (showAggregate) { b.data += "p.prokind = 'a'\n"; needsOr = true; }
    if (showTrigger) {
      if (needsOr) b.data += '       OR ';
      b.data += "p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype\n";
      needsOr = true;
    }
    if (showProcedure) {
      if (needsOr) b.data += '       OR ';
      b.data += "p.prokind = 'p'\n";
      needsOr = true;
    }
    if (showWindow) {
      if (needsOr) b.data += '       OR ';
      b.data += "p.prokind = 'w'\n";
    }
    b.data += '      )\n';
  }

  if (!validateSQLNamePattern(ctx, b, funcPattern, haveWhere, false, 'n.nspname', 'p.proname', null,
    'pg_catalog.pg_function_is_visible(p.oid)', 3).ok) return false;

  for (let i = 0; i < argPatterns.length; i++) {
    if (argPatterns[i] !== '-') {
      if (!validateSQLNamePattern(ctx, b, mapTypenamePattern(argPatterns[i]), true, false,
        `nt${i}.nspname`, `t${i}.typname`, `pg_catalog.format_type(t${i}.oid, NULL)`,
        `pg_catalog.pg_type_is_visible(t${i}.oid)`, 3).ok) return false;
    } else {
      b.data += `  AND t${i}.typname IS NULL\n`;
    }
  }
  if (!showSystem && !funcPattern) b.data += SYS_EXCL;
  b.data += 'ORDER BY 1, 2, 4;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of functions' });
  return true;
}

// ---------------------------------------------------------------------------
// \dT
// ---------------------------------------------------------------------------
export async function describeTypes(ctx, pattern, verbose, showSystem) {
  const b = { data: addQueryComment('Get matching types') };
  b.data += 'SELECT n.nspname as "Schema",\n' +
    '  pg_catalog.format_type(t.oid, NULL) AS "Name",\n';
  if (verbose) {
    b.data += '  t.typname AS "Internal name",\n' +
      '  CASE WHEN t.typrelid != 0\n' +
      "      THEN CAST('tuple' AS pg_catalog.text)\n" +
      '    WHEN t.typlen < 0\n' +
      "      THEN CAST('var' AS pg_catalog.text)\n" +
      '    ELSE CAST(t.typlen AS pg_catalog.text)\n' +
      '  END AS "Size",\n' +
      '  pg_catalog.array_to_string(\n' +
      '      ARRAY(\n' +
      '          SELECT e.enumlabel\n' +
      '          FROM pg_catalog.pg_enum e\n' +
      '          WHERE e.enumtypid = t.oid\n' +
      '          ORDER BY e.enumsortorder\n' +
      '      ),\n' +
      "      E'\\n'\n" +
      '  ) AS "Elements",\n' +
      '  pg_catalog.pg_get_userbyid(t.typowner) AS "Owner",\n';
    b.data += printACLColumn('t.typacl');
    b.data += ',\n  ';
  }
  b.data += "  pg_catalog.obj_description(t.oid, 'pg_type') as \"Description\"\n";
  b.data += 'FROM pg_catalog.pg_type t\n' +
    '     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace\n';
  b.data += 'WHERE (t.typrelid = 0 ';
  b.data += "OR (SELECT c.relkind = 'c' FROM pg_catalog.pg_class c WHERE c.oid = t.typrelid))\n";
  if (pattern === null || pattern === undefined || !pattern.includes('[]')) {
    b.data += '  AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_type el WHERE el.oid = t.typelem AND el.typarray = t.oid)\n';
  }
  if (!showSystem && !pattern) b.data += SYS_EXCL;
  if (!validateSQLNamePattern(ctx, b, mapTypenamePattern(pattern), true, false,
    'n.nspname', 't.typname', 'pg_catalog.format_type(t.oid, NULL)',
    'pg_catalog.pg_type_is_visible(t.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of data types' });
  return true;
}

const TYPENAME_MAP = [
  'decimal', 'numeric',
  'float', 'double precision',
  'int', 'integer',
  'bool[]', 'boolean[]',
  'decimal[]', 'numeric[]',
  'float[]', 'double precision[]',
  'float4[]', 'real[]',
  'float8[]', 'double precision[]',
  'int[]', 'integer[]',
  'int2[]', 'smallint[]',
  'int4[]', 'integer[]',
  'int8[]', 'bigint[]',
  'time[]', 'time without time zone[]',
  'timetz[]', 'time with time zone[]',
  'timestamp[]', 'timestamp without time zone[]',
  'timestamptz[]', 'timestamp with time zone[]',
  'varbit[]', 'bit varying[]',
  'varchar[]', 'character varying[]',
];

function asciiLower(s) {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function mapTypenamePattern(pattern) {
  if (pattern === null || pattern === undefined) return null;
  const lp = asciiLower(pattern);
  for (let i = 0; i < TYPENAME_MAP.length; i += 2) {
    if (lp === TYPENAME_MAP[i]) return TYPENAME_MAP[i + 1];
  }
  return pattern;
}

// ---------------------------------------------------------------------------
// \do
// ---------------------------------------------------------------------------
export async function describeOperators(ctx, operPattern, argPatterns, verbose, showSystem) {
  argPatterns = argPatterns || [];
  let nargs = argPatterns.length;
  const b = { data: addQueryComment('Get matching operators') };
  b.data += 'SELECT n.nspname as "Schema",\n' +
    '  o.oprname AS "Name",\n' +
    "  CASE WHEN o.oprkind='l' THEN NULL ELSE pg_catalog.format_type(o.oprleft, NULL) END AS \"Left arg type\",\n" +
    "  CASE WHEN o.oprkind='r' THEN NULL ELSE pg_catalog.format_type(o.oprright, NULL) END AS \"Right arg type\",\n" +
    '  pg_catalog.format_type(o.oprresult, NULL) AS "Result type",\n';
  if (verbose) {
    b.data += '  o.oprcode AS "Function",\n' +
      "  CASE WHEN p.proleakproof THEN 'yes' ELSE 'no' END AS \"Leakproof?\",\n";
  }
  b.data += "  coalesce(pg_catalog.obj_description(o.oid, 'pg_operator'),\n" +
    "           pg_catalog.obj_description(o.oprcode, 'pg_proc')) AS \"Description\"\n" +
    'FROM pg_catalog.pg_operator o\n' +
    '     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = o.oprnamespace\n';
  if (nargs >= 2) {
    nargs = 2;
    b.data += '     LEFT JOIN pg_catalog.pg_type t0 ON t0.oid = o.oprleft\n' +
      '     LEFT JOIN pg_catalog.pg_namespace nt0 ON nt0.oid = t0.typnamespace\n' +
      '     LEFT JOIN pg_catalog.pg_type t1 ON t1.oid = o.oprright\n' +
      '     LEFT JOIN pg_catalog.pg_namespace nt1 ON nt1.oid = t1.typnamespace\n';
  } else if (nargs === 1) {
    b.data += '     LEFT JOIN pg_catalog.pg_type t0 ON t0.oid = o.oprright\n' +
      '     LEFT JOIN pg_catalog.pg_namespace nt0 ON nt0.oid = t0.typnamespace\n';
  }
  if (verbose) b.data += '     LEFT JOIN pg_catalog.pg_proc p ON p.oid = o.oprcode\n';
  if (!showSystem && !operPattern) b.data += SYS_EXCL_WHERE;
  if (!validateSQLNamePattern(ctx, b, operPattern, !showSystem && !operPattern, true,
    'n.nspname', 'o.oprname', null, 'pg_catalog.pg_operator_is_visible(o.oid)', 3).ok) return false;
  if (nargs === 1) b.data += '  AND o.oprleft = 0\n';
  for (let i = 0; i < nargs; i++) {
    if (argPatterns[i] !== '-') {
      if (!validateSQLNamePattern(ctx, b, mapTypenamePattern(argPatterns[i]), true, false,
        `nt${i}.nspname`, `t${i}.typname`, `pg_catalog.format_type(t${i}.oid, NULL)`,
        `pg_catalog.pg_type_is_visible(t${i}.oid)`, 3).ok) return false;
    } else {
      b.data += `  AND t${i}.typname IS NULL\n`;
    }
  }
  b.data += 'ORDER BY 1, 2, 3, 4;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of operators' });
  return true;
}

// ---------------------------------------------------------------------------
// \l
// ---------------------------------------------------------------------------
export async function listAllDbs(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching databases') };
  b.data += 'SELECT\n' +
    '  d.datname as "Name",\n' +
    '  pg_catalog.pg_get_userbyid(d.datdba) as "Owner",\n' +
    '  pg_catalog.pg_encoding_to_char(d.encoding) as "Encoding",\n';
  b.data += "  CASE d.datlocprovider WHEN 'b' THEN 'builtin' WHEN 'c' THEN 'libc' WHEN 'i' THEN 'icu' END AS \"Locale Provider\",\n";
  b.data += '  d.datcollate as "Collate",\n' +
    '  d.datctype as "Ctype",\n';
  b.data += '  d.datlocale as "Locale",\n';
  b.data += '  d.daticurules as "ICU Rules",\n';
  b.data += '  ' + printACLColumn('d.datacl');
  if (verbose) {
    b.data += ",\n  CASE WHEN pg_catalog.has_database_privilege(d.datname, 'CONNECT')\n" +
      "       OR pg_catalog.pg_has_role('pg_read_all_stats', 'USAGE')\n" +
      '       THEN pg_catalog.pg_size_pretty(pg_catalog.pg_database_size(d.datname))\n' +
      "       ELSE 'No Access'\n" +
      '  END as "Size"' +
      ',\n  t.spcname as "Tablespace"' +
      ",\n  pg_catalog.shobj_description(d.oid, 'pg_database') as \"Description\"";
  }
  b.data += '\nFROM pg_catalog.pg_database d\n';
  if (verbose) b.data += '  JOIN pg_catalog.pg_tablespace t on d.dattablespace = t.oid\n';
  if (pattern) {
    if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'd.datname', null, null, 1).ok) return false;
  }
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of databases' });
  return true;
}

// ---------------------------------------------------------------------------
// \dp, \z
// ---------------------------------------------------------------------------
export async function permissionsList(ctx, pattern, showSystem) {
  const b = { data: addQueryComment('Get access privileges of matching relations') };
  b.data += 'SELECT n.nspname as "Schema",\n' +
    '  c.relname as "Name",\n' +
    "  CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view'" +
    " WHEN 'S' THEN 'sequence' WHEN 'f' THEN 'foreign table' WHEN 'p' THEN 'partitioned table'" +
    ' END as "Type",\n' +
    '  ';
  b.data += printACLColumn('c.relacl');
  b.data += ',\n  pg_catalog.array_to_string(ARRAY(\n' +
    "    SELECT attname || E':\\n  ' || pg_catalog.array_to_string(attacl, E'\\n  ')\n" +
    '    FROM pg_catalog.pg_attribute a\n' +
    '    WHERE attrelid = c.oid AND NOT attisdropped AND attacl IS NOT NULL\n' +
    "  ), E'\\n') AS \"Column privileges\"";
  b.data += ',\n  pg_catalog.array_to_string(ARRAY(\n' +
    '    SELECT polname\n' +
    '    || CASE WHEN NOT polpermissive THEN\n' +
    "       E' (RESTRICTIVE)'\n" +
    "       ELSE '' END\n" +
    "    || CASE WHEN polcmd != '*' THEN\n" +
    "           E' (' || polcmd::pg_catalog.text || E'):'\n" +
    "       ELSE E':'\n" +
    '       END\n' +
    '    || CASE WHEN polqual IS NOT NULL THEN\n' +
    "           E'\\n  (u): ' || pg_catalog.pg_get_expr(polqual, polrelid)\n" +
    "       ELSE E''\n" +
    '       END\n' +
    '    || CASE WHEN polwithcheck IS NOT NULL THEN\n' +
    "           E'\\n  (c): ' || pg_catalog.pg_get_expr(polwithcheck, polrelid)\n" +
    "       ELSE E''\n" +
    '       END' +
    "    || CASE WHEN polroles <> '{0}' THEN\n" +
    "           E'\\n  to: ' || pg_catalog.array_to_string(\n" +
    '               ARRAY(\n' +
    '                   SELECT rolname\n' +
    '                   FROM pg_catalog.pg_roles\n' +
    '                   WHERE oid = ANY (polroles)\n' +
    '                   ORDER BY 1\n' +
    "               ), E', ')\n" +
    "       ELSE E''\n" +
    '       END\n' +
    '    FROM pg_catalog.pg_policy pol\n' +
    "    WHERE polrelid = c.oid), E'\\n')\n" +
    '    AS "Policies"';
  b.data += '\nFROM pg_catalog.pg_class c\n' +
    '     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n' +
    "WHERE c.relkind IN ('r','v','m','S','f','p')\n";
  if (!showSystem && !pattern) b.data += SYS_EXCL;
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 'c.relname', null,
    'pg_catalog.pg_table_is_visible(c.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'Access privileges' });
  return true;
}

// ---------------------------------------------------------------------------
// \ddp
// ---------------------------------------------------------------------------
export async function listDefaultACLs(ctx, pattern) {
  const b = { data: addQueryComment('Get matching default ACLs') };
  b.data += 'SELECT pg_catalog.pg_get_userbyid(d.defaclrole) AS "Owner",\n' +
    '  n.nspname AS "Schema",\n' +
    "  CASE d.defaclobjtype     WHEN 'r' THEN 'table' WHEN 'S' THEN 'sequence' WHEN 'f' THEN 'function'" +
    "    WHEN 'T' THEN 'type' WHEN 'n' THEN 'schema' WHEN 'L' THEN 'large object' END AS \"Type\",\n" +
    '  ';
  b.data += printACLColumn('d.defaclacl');
  b.data += '\nFROM pg_catalog.pg_default_acl d\n' +
    '     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'n.nspname',
    'pg_catalog.pg_get_userbyid(d.defaclrole)', null, 3).ok) return false;
  b.data += 'ORDER BY 1, 2, 3;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'Default access privileges' });
  return true;
}

// ---------------------------------------------------------------------------
// \dd
// ---------------------------------------------------------------------------
export async function objectDescription(ctx, pattern, showSystem) {
  const noPat = !showSystem && !pattern;
  const b = { data: addQueryComment('Get matching object comments') };
  b.data += 'SELECT DISTINCT tt.nspname AS "Schema", tt.name AS "Name", tt.object AS "Object", d.description AS "Description"\n' +
    'FROM (\n';
  b.data += '  SELECT pgc.oid as oid, pgc.tableoid AS tableoid,\n' +
    '  n.nspname as nspname,\n' +
    "  CAST(pgc.conname AS pg_catalog.text) as name,  CAST('table constraint' AS pg_catalog.text) as object\n" +
    '  FROM pg_catalog.pg_constraint pgc\n' +
    '    JOIN pg_catalog.pg_class c ON c.oid = pgc.conrelid\n' +
    '    LEFT JOIN pg_catalog.pg_namespace n     ON n.oid = c.relnamespace\n';
  if (noPat) b.data += SYS_EXCL_WHERE;
  if (!validateSQLNamePattern(ctx, b, pattern, noPat, false, 'n.nspname', 'pgc.conname', null,
    'pg_catalog.pg_table_is_visible(c.oid)', 3).ok) return false;

  b.data += 'UNION ALL\n' +
    '  SELECT pgc.oid as oid, pgc.tableoid AS tableoid,\n' +
    '  n.nspname as nspname,\n' +
    "  CAST(pgc.conname AS pg_catalog.text) as name,  CAST('domain constraint' AS pg_catalog.text) as object\n" +
    '  FROM pg_catalog.pg_constraint pgc\n' +
    '    JOIN pg_catalog.pg_type t ON t.oid = pgc.contypid\n' +
    '    LEFT JOIN pg_catalog.pg_namespace n     ON n.oid = t.typnamespace\n';
  if (noPat) b.data += SYS_EXCL_WHERE;
  if (!validateSQLNamePattern(ctx, b, pattern, noPat, false, 'n.nspname', 'pgc.conname', null,
    'pg_catalog.pg_type_is_visible(t.oid)', 3).ok) return false;

  b.data += 'UNION ALL\n' +
    '  SELECT o.oid as oid, o.tableoid as tableoid,\n' +
    '  n.nspname as nspname,\n' +
    '  CAST(o.opcname AS pg_catalog.text) as name,\n' +
    "  CAST('operator class' AS pg_catalog.text) as object\n" +
    '  FROM pg_catalog.pg_opclass o\n' +
    '    JOIN pg_catalog.pg_am am ON o.opcmethod = am.oid\n' +
    '    JOIN pg_catalog.pg_namespace n ON n.oid = o.opcnamespace\n';
  if (noPat) b.data += SYS_EXCL;
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 'o.opcname', null,
    'pg_catalog.pg_opclass_is_visible(o.oid)', 3).ok) return false;

  b.data += 'UNION ALL\n' +
    '  SELECT opf.oid as oid, opf.tableoid as tableoid,\n' +
    '  n.nspname as nspname,\n' +
    '  CAST(opf.opfname AS pg_catalog.text) AS name,\n' +
    "  CAST('operator family' AS pg_catalog.text) as object\n" +
    '  FROM pg_catalog.pg_opfamily opf\n' +
    '    JOIN pg_catalog.pg_am am ON opf.opfmethod = am.oid\n' +
    '    JOIN pg_catalog.pg_namespace n ON opf.opfnamespace = n.oid\n';
  if (noPat) b.data += SYS_EXCL;
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 'opf.opfname', null,
    'pg_catalog.pg_opfamily_is_visible(opf.oid)', 3).ok) return false;

  b.data += 'UNION ALL\n' +
    '  SELECT r.oid as oid, r.tableoid as tableoid,\n' +
    '  n.nspname as nspname,\n' +
    "  CAST(r.rulename AS pg_catalog.text) as name,  CAST('rule' AS pg_catalog.text) as object\n" +
    '  FROM pg_catalog.pg_rewrite r\n' +
    '       JOIN pg_catalog.pg_class c ON c.oid = r.ev_class\n' +
    '       LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n' +
    "  WHERE r.rulename != '_RETURN'\n";
  if (noPat) b.data += SYS_EXCL;
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 'r.rulename', null,
    'pg_catalog.pg_table_is_visible(c.oid)', 3).ok) return false;

  b.data += 'UNION ALL\n' +
    '  SELECT t.oid as oid, t.tableoid as tableoid,\n' +
    '  n.nspname as nspname,\n' +
    "  CAST(t.tgname AS pg_catalog.text) as name,  CAST('trigger' AS pg_catalog.text) as object\n" +
    '  FROM pg_catalog.pg_trigger t\n' +
    '       JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid\n' +
    '       LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n';
  if (noPat) b.data += SYS_EXCL_WHERE;
  if (!validateSQLNamePattern(ctx, b, pattern, noPat, false, 'n.nspname', 't.tgname', null,
    'pg_catalog.pg_table_is_visible(c.oid)', 3).ok) return false;

  b.data += ') AS tt\n' +
    '  JOIN pg_catalog.pg_description d ON (tt.oid = d.objoid AND tt.tableoid = d.classoid AND d.objsubid = 0)\n';
  b.data += 'ORDER BY 1, 2, 3;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'Object descriptions' });
  return true;
}

// ---------------------------------------------------------------------------
// \d NAME
// ---------------------------------------------------------------------------
export async function describeTableDetails(ctx, pattern, verbose, showSystem) {
  const noPat = !showSystem && !pattern;
  const b = { data: addQueryComment('Get matching relations to describe') };
  b.data += 'SELECT c.oid,\n' +
    '  n.nspname,\n' +
    '  c.relname\n' +
    'FROM pg_catalog.pg_class c\n' +
    '     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n';
  if (noPat) b.data += SYS_EXCL_WHERE;
  if (!validateSQLNamePattern(ctx, b, pattern, noPat, false, 'n.nspname', 'c.relname', null,
    'pg_catalog.pg_table_is_visible(c.oid)', 3).ok) return false;
  b.data += 'ORDER BY 2, 3;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  if (res.ntuples === 0) {
    if (!ctx.quiet) {
      if (pattern) logError(ctx, `Did not find any relation named "${pattern}".`);
      else logError(ctx, 'Did not find any relations.');
    }
    return false;
  }
  for (let i = 0; i < res.ntuples; i++) {
    if (!(await describeOneTableDetails(ctx, res.gv(i, 1), res.gv(i, 2), res.gv(i, 0), verbose))) return false;
  }
  return true;
}

async function describeOneTableDetails(ctx, schemaname, relationname, oid, verbose) {
  const sv = sversion(ctx);
  let buf = addQueryComment('Get general information about one relation');
  buf += 'SELECT c.relchecks, c.relkind, c.relhasindex, c.relhasrules, ' +
    'c.relhastriggers, c.relrowsecurity, c.relforcerowsecurity, ' +
    'false AS relhasoids, c.relispartition, ' +
    (verbose
      ? "pg_catalog.array_to_string(c.reloptions || array(select 'toast.' || x from pg_catalog.unnest(tc.reloptions) x), ', ')\n"
      : "''") +
    ', c.reltablespace, ' +
    "CASE WHEN c.reloftype = 0 THEN '' ELSE c.reloftype::pg_catalog.regtype::pg_catalog.text END, " +
    'c.relpersistence, c.relreplident, am.amname\n' +
    'FROM pg_catalog.pg_class c\n ' +
    'LEFT JOIN pg_catalog.pg_class tc ON (c.reltoastrelid = tc.oid)\n' +
    'LEFT JOIN pg_catalog.pg_am am ON (c.relam = am.oid)\n' +
    `WHERE c.oid = '${oid}';`;
  let res = await PSQLexec(ctx, buf);
  if (!res) return false;
  if (res.ntuples === 0) {
    if (!ctx.quiet) logError(ctx, `Did not find any relation with OID ${oid}.`);
    return false;
  }
  const ti = {
    checks: parseInt(res.gv(0, 0), 10) || 0,
    relkind: res.gv(0, 1).charAt(0),
    hasindex: res.gv(0, 2) === 't',
    hasrules: res.gv(0, 3) === 't',
    hastriggers: res.gv(0, 4) === 't',
    rowsecurity: res.gv(0, 5) === 't',
    forcerowsecurity: res.gv(0, 6) === 't',
    hasoids: res.gv(0, 7) === 't',
    ispartition: res.gv(0, 8) === 't',
    reloptions: res.gv(0, 9),
    tablespace: parseInt(res.gv(0, 10), 10) || 0,
    reloftype: res.gv(0, 11) !== '' ? res.gv(0, 11) : null,
    relpersistence: res.gv(0, 12).charAt(0),
    relreplident: res.gv(0, 13).charAt(0),
    relam: res.isnull(0, 14) ? null : res.gv(0, 14),
  };

  // Sequences
  if (ti.relkind === RELKIND_SEQUENCE) {
    const footers = [];
    buf = addQueryComment('Get sequence information');
    buf += 'SELECT pg_catalog.format_type(seqtypid, NULL) AS "Type",\n' +
      '       seqstart AS "Start",\n' +
      '       seqmin AS "Minimum",\n' +
      '       seqmax AS "Maximum",\n' +
      '       seqincrement AS "Increment",\n' +
      "       CASE WHEN seqcycle THEN 'yes' ELSE 'no' END AS \"Cycles?\",\n" +
      '       seqcache AS "Cache"\n';
    buf += 'FROM pg_catalog.pg_sequence\n' +
      `WHERE seqrelid = '${oid}';`;
    const seqres = await PSQLexec(ctx, buf);
    if (!seqres) return false;

    buf = addQueryComment('Get the column that owns this sequence');
    buf += "SELECT pg_catalog.quote_ident(nspname) || '.' ||" +
      "\n   pg_catalog.quote_ident(relname) || '.' ||" +
      '\n   pg_catalog.quote_ident(attname),' +
      '\n   d.deptype' +
      '\nFROM pg_catalog.pg_class c' +
      '\nINNER JOIN pg_catalog.pg_depend d ON c.oid=d.refobjid' +
      '\nINNER JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace' +
      '\nINNER JOIN pg_catalog.pg_attribute a ON (' +
      '\n a.attrelid=c.oid AND' +
      '\n a.attnum=d.refobjsubid)' +
      "\nWHERE d.classid='pg_catalog.pg_class'::pg_catalog.regclass" +
      "\n AND d.refclassid='pg_catalog.pg_class'::pg_catalog.regclass" +
      `\n AND d.objid='${oid}'` +
      "\n AND d.deptype IN ('a', 'i')";
    let result = await PSQLexec(ctx, buf);
    if (!result) return false;
    if (result.ntuples === 1) {
      const dt = result.gv(0, 1).charAt(0);
      if (dt === 'a') footers.push(`Owned by: ${result.gv(0, 0)}`);
      else if (dt === 'i') footers.push(`Sequence for identity column: ${result.gv(0, 0)}`);
    }
    if (sv >= 190000) {
      buf = addQueryComment('Get publications containing this sequence');
      buf += 'SELECT pubname FROM pg_catalog.pg_publication p' +
        '\nWHERE p.puballsequences' +
        `\n AND pg_catalog.pg_relation_is_publishable('${oid}')` +
        '\nORDER BY 1';
      result = await PSQLexec(ctx, buf);
      if (result && result.ntuples > 0) {
        let t = 'Included in publications:';
        for (let i = 0; i < result.ntuples; i++) t += `\n    "${result.gv(i, 0)}"`;
        footers.push(t);
      }
    }
    const title = ti.relpersistence === 'u'
      ? `Unlogged sequence "${schemaname}.${relationname}"`
      : `Sequence "${schemaname}.${relationname}"`;
    printQueryRes(ctx, seqres, { title, footers, defaultFooter: false });
    return true;
  }

  const showColumnDetails = [RELKIND_RELATION, RELKIND_VIEW, RELKIND_MATVIEW, RELKIND_FOREIGN_TABLE,
    RELKIND_COMPOSITE_TYPE, RELKIND_PARTITIONED_TABLE].includes(ti.relkind);
  const rk = ti.relkind;

  let cols = 0;
  let attnameCol = -1, atttypeCol = -1, attrdefCol = -1, attnotnullCol = -1, attcollCol = -1,
    attidentityCol = -1, attgeneratedCol = -1, isindexkeyCol = -1, indexdefCol = -1,
    fdwoptsCol = -1, attstorageCol = -1, attcompressionCol = -1, attstattargetCol = -1,
    attdescrCol = -1;
  buf = addQueryComment('Get per-column information for one relation');
  buf += 'SELECT a.attname';
  attnameCol = cols++;
  buf += ',\n  pg_catalog.format_type(a.atttypid, a.atttypmod)';
  atttypeCol = cols++;
  if (showColumnDetails) {
    buf += ',\n  (SELECT pg_catalog.pg_get_expr(d.adbin, d.adrelid, true)' +
      '\n   FROM pg_catalog.pg_attrdef d' +
      '\n   WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum AND a.atthasdef)' +
      ',\n  a.attnotnull';
    attrdefCol = cols++;
    attnotnullCol = cols++;
    buf += ',\n  (SELECT c.collname FROM pg_catalog.pg_collation c, pg_catalog.pg_type t\n' +
      '   WHERE c.oid = a.attcollation AND t.oid = a.atttypid AND a.attcollation <> t.typcollation) AS attcollation';
    attcollCol = cols++;
    buf += ',\n  a.attidentity';
    attidentityCol = cols++;
    buf += ',\n  a.attgenerated';
    attgeneratedCol = cols++;
  }
  if (rk === RELKIND_INDEX || rk === RELKIND_PARTITIONED_INDEX) {
    buf += `,\n  CASE WHEN a.attnum <= (SELECT i.indnkeyatts FROM pg_catalog.pg_index i WHERE i.indexrelid = '${oid}') THEN 'yes' ELSE 'no' END AS is_key`;
    isindexkeyCol = cols++;
    buf += ',\n  pg_catalog.pg_get_indexdef(a.attrelid, a.attnum, TRUE) AS indexdef';
    indexdefCol = cols++;
  }
  if (rk === RELKIND_FOREIGN_TABLE) {
    buf += ",\n  CASE WHEN attfdwoptions IS NULL THEN '' ELSE " +
      "  '(' || pg_catalog.array_to_string(ARRAY(SELECT pg_catalog.quote_ident(option_name) || ' ' || pg_catalog.quote_literal(option_value)  FROM " +
      "  pg_catalog.pg_options_to_table(attfdwoptions)), ', ') || ')' END AS attfdwoptions";
    fdwoptsCol = cols++;
  }
  if (verbose) {
    buf += ',\n  a.attstorage';
    attstorageCol = cols++;
    if (!ctx.hideCompression && (rk === RELKIND_RELATION || rk === RELKIND_PARTITIONED_TABLE || rk === RELKIND_MATVIEW)) {
      buf += ',\n  a.attcompression AS attcompression';
      attcompressionCol = cols++;
    }
    if ([RELKIND_RELATION, RELKIND_INDEX, RELKIND_PARTITIONED_INDEX, RELKIND_MATVIEW,
      RELKIND_FOREIGN_TABLE, RELKIND_PARTITIONED_TABLE].includes(rk)) {
      buf += ',\n  CASE WHEN a.attstattarget=-1 THEN NULL ELSE a.attstattarget END AS attstattarget';
      attstattargetCol = cols++;
    }
    if ([RELKIND_RELATION, RELKIND_VIEW, RELKIND_MATVIEW, RELKIND_FOREIGN_TABLE,
      RELKIND_COMPOSITE_TYPE, RELKIND_PARTITIONED_TABLE].includes(rk)) {
      buf += ',\n  pg_catalog.col_description(a.attrelid, a.attnum)';
      attdescrCol = cols++;
    }
  }
  buf += '\nFROM pg_catalog.pg_attribute a';
  buf += `\nWHERE a.attrelid = '${oid}' AND a.attnum > 0 AND NOT a.attisdropped`;
  buf += '\nORDER BY a.attnum;';
  res = await PSQLexec(ctx, buf);
  if (!res) return false;
  const numrows = res.ntuples;

  const sr = `"${schemaname}.${relationname}"`;
  let title;
  switch (rk) {
    case RELKIND_RELATION:
      title = ti.relpersistence === 'u' ? `Unlogged table ${sr}` : `Table ${sr}`; break;
    case RELKIND_VIEW: title = `View ${sr}`; break;
    case RELKIND_MATVIEW: title = `Materialized view ${sr}`; break;
    case RELKIND_INDEX:
      title = ti.relpersistence === 'u' ? `Unlogged index ${sr}` : `Index ${sr}`; break;
    case RELKIND_PARTITIONED_INDEX:
      title = ti.relpersistence === 'u' ? `Unlogged partitioned index ${sr}` : `Partitioned index ${sr}`; break;
    case RELKIND_TOASTVALUE: title = `TOAST table ${sr}`; break;
    case RELKIND_COMPOSITE_TYPE: title = `Composite type ${sr}`; break;
    case RELKIND_FOREIGN_TABLE: title = `Foreign table ${sr}`; break;
    case RELKIND_PARTITIONED_TABLE:
      title = ti.relpersistence === 'u' ? `Unlogged partitioned table ${sr}` : `Partitioned table ${sr}`; break;
    default: title = `?${rk}? ${sr}`;
  }

  const cont = new TableContent(title);
  cont.addHeader('Column');
  cont.addHeader('Type');
  if (showColumnDetails) {
    cont.addHeader('Collation');
    cont.addHeader('Nullable');
    cont.addHeader('Default');
  }
  if (isindexkeyCol >= 0) cont.addHeader('Key?');
  if (indexdefCol >= 0) cont.addHeader('Definition');
  if (fdwoptsCol >= 0) cont.addHeader('FDW options');
  if (attstorageCol >= 0) cont.addHeader('Storage');
  if (attcompressionCol >= 0) cont.addHeader('Compression');
  if (attstattargetCol >= 0) cont.addHeader('Stats target');
  if (attdescrCol >= 0) cont.addHeader('Description');

  for (let i = 0; i < numrows; i++) {
    cont.addCell(res.gv(i, attnameCol));
    cont.addCell(res.gv(i, atttypeCol));
    if (showColumnDetails) {
      cont.addCell(res.gv(i, attcollCol));
      cont.addCell(res.gv(i, attnotnullCol) === 't' ? 'not null' : '');
      const identity = res.gv(i, attidentityCol).charAt(0);
      const generated = res.gv(i, attgeneratedCol).charAt(0);
      let d;
      if (identity === 'a') d = 'generated always as identity';
      else if (identity === 'd') d = 'generated by default as identity';
      else if (generated === 's') d = `generated always as (${res.gv(i, attrdefCol)}) stored`;
      else if (generated === 'v') d = `generated always as (${res.gv(i, attrdefCol)})`;
      else d = res.gv(i, attrdefCol);
      cont.addCell(d);
    }
    if (isindexkeyCol >= 0) cont.addCell(res.gv(i, isindexkeyCol));
    if (indexdefCol >= 0) cont.addCell(res.gv(i, indexdefCol));
    if (fdwoptsCol >= 0) cont.addCell(res.gv(i, fdwoptsCol));
    if (attstorageCol >= 0) {
      const s = res.gv(i, attstorageCol).charAt(0);
      cont.addCell(s === 'p' ? 'plain' : s === 'm' ? 'main' : s === 'x' ? 'extended' : s === 'e' ? 'external' : '???');
    }
    if (attcompressionCol >= 0) {
      const c = res.gv(i, attcompressionCol).charAt(0);
      cont.addCell(c === 'p' ? 'pglz' : c === 'l' ? 'lz4' : c === '' ? '' : '???');
    }
    if (attstattargetCol >= 0) cont.addCell(res.gv(i, attstattargetCol));
    if (attdescrCol >= 0) cont.addCell(res.gv(i, attdescrCol));
  }

  // Footers
  if (ti.ispartition) {
    buf = addQueryComment('Get partitioning information for this partition');
    buf += 'SELECT inhparent::pg_catalog.regclass,\n' +
      '  pg_catalog.pg_get_expr(c.relpartbound, c.oid),\n  ';
    buf += 'inhdetachpending';
    if (verbose) buf += ',\n  pg_catalog.pg_get_partition_constraintdef(c.oid)';
    buf += '\nFROM pg_catalog.pg_class c JOIN pg_catalog.pg_inherits i ON c.oid = inhrelid' +
      `\nWHERE c.oid = '${oid}';`;
    const result = await PSQLexec(ctx, buf);
    if (!result) return false;
    if (result.ntuples > 0) {
      cont.addFooter(`Partition of: ${result.gv(0, 0)} ${result.gv(0, 1)}${result.gv(0, 2) === 't' ? ' DETACH PENDING' : ''}`);
      if (verbose) {
        const pcd = result.isnull(0, 3) ? null : result.gv(0, 3);
        if (pcd === null || pcd === '') cont.addFooter('No partition constraint');
        else cont.addFooter(`Partition constraint: ${pcd}`);
      }
    }
  }

  if (rk === RELKIND_PARTITIONED_TABLE) {
    buf = addQueryComment('Get partitioning information for this table');
    buf += `SELECT pg_catalog.pg_get_partkeydef('${oid}'::pg_catalog.oid);`;
    const result = await PSQLexec(ctx, buf);
    if (!result) return false;
    if (result.ntuples === 1) cont.addFooter(`Partition key: ${result.gv(0, 0)}`);
  }

  if (rk === RELKIND_TOASTVALUE) {
    buf = addQueryComment('Get the table that owns this TOAST table');
    buf += 'SELECT n.nspname, c.relname\n' +
      'FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n' +
      `WHERE reltoastrelid = '${oid}';`;
    const result = await PSQLexec(ctx, buf);
    if (!result) return false;
    if (result.ntuples === 1) cont.addFooter(`Owning table: "${result.gv(0, 0)}.${result.gv(0, 1)}"`);
  }

  if (rk === RELKIND_INDEX || rk === RELKIND_PARTITIONED_INDEX) {
    buf = addQueryComment('Get index details');
    buf += 'SELECT i.indisunique, i.indisprimary, i.indisclustered, i.indisvalid,\n' +
      '  (NOT i.indimmediate) AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint ' +
      'WHERE conrelid = i.indrelid AND conindid = i.indexrelid AND ' +
      "contype IN ('p','u','x') AND condeferrable) AS condeferrable,\n" +
      '  (NOT i.indimmediate) AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint ' +
      'WHERE conrelid = i.indrelid AND conindid = i.indexrelid AND ' +
      "contype IN ('p','u','x') AND condeferred) AS condeferred,\n";
    buf += 'i.indisreplident,\n';
    buf += 'i.indnullsnotdistinct,\n';
    buf += '  a.amname, c2.relname, pg_catalog.pg_get_expr(i.indpred, i.indrelid, true)\n' +
      'FROM pg_catalog.pg_index i, pg_catalog.pg_class c, pg_catalog.pg_class c2, pg_catalog.pg_am a\n' +
      `WHERE i.indexrelid = c.oid AND c.oid = '${oid}' AND c.relam = a.oid\n` +
      'AND i.indrelid = c2.oid;';
    const result = await PSQLexec(ctx, buf);
    if (!result) return false;
    if (result.ntuples !== 1) return false;
    const g = (j) => result.gv(0, j);
    let t;
    if (g(1) === 't') t = 'primary key, ';
    else if (g(0) === 't') t = g(7) === 't' ? 'unique nulls not distinct, ' : 'unique, ';
    else t = '';
    t += `${g(8)}, for table "${schemaname}.${g(9)}"`;
    if (g(10).length) t += `, predicate (${g(10)})`;
    if (g(2) === 't') t += ', clustered';
    if (g(3) !== 't') t += ', invalid';
    if (g(4) === 't') t += ', deferrable';
    if (g(5) === 't') t += ', initially deferred';
    if (g(6) === 't') t += ', replica identity';
    cont.addFooter(t);
    if (rk === RELKIND_INDEX) {
      if (!(await addTablespaceFooter(ctx, cont, rk, ti.tablespace, true))) { /* ignore */ }
    }
  } else if ([RELKIND_RELATION, RELKIND_MATVIEW, RELKIND_FOREIGN_TABLE, RELKIND_PARTITIONED_TABLE,
    RELKIND_PARTITIONED_INDEX, RELKIND_TOASTVALUE].includes(rk)) {
    let result;
    let tuples = 0;
    if (ti.hasindex) {
      buf = addQueryComment('Get indexes for this table');
      buf += 'SELECT c2.relname, i.indisprimary, i.indisunique, i.indisclustered, i.indisvalid, ' +
        'pg_catalog.pg_get_indexdef(i.indexrelid, 0, true),\n  ' +
        'pg_catalog.pg_get_constraintdef(con.oid, true), contype, condeferrable, condeferred';
      buf += ', i.indisreplident';
      buf += ', c2.reltablespace';
      buf += ', con.conperiod';
      buf += '\nFROM pg_catalog.pg_class c, pg_catalog.pg_class c2, pg_catalog.pg_index i\n' +
        "  LEFT JOIN pg_catalog.pg_constraint con ON (conrelid = i.indrelid AND conindid = i.indexrelid AND contype IN ('p','u','x'))\n" +
        `WHERE c.oid = '${oid}' AND c.oid = i.indrelid AND i.indexrelid = c2.oid\n` +
        'ORDER BY i.indisprimary DESC, c2.relname;';
      result = await PSQLexec(ctx, buf);
      if (!result) return false;
      tuples = result.ntuples;
      if (tuples > 0) {
        cont.addFooter('Indexes:');
        for (let i = 0; i < tuples; i++) {
          const g = (j) => result.gv(i, j);
          let f = `    "${g(0)}"`;
          if (g(7) === 'x' || g(12) === 't') {
            f += ` ${g(6)}`;
          } else {
            if (g(1) === 't') f += ' PRIMARY KEY,';
            else if (g(2) === 't') f += g(7) === 'u' ? ' UNIQUE CONSTRAINT,' : ' UNIQUE,';
            let indexdef = g(5);
            const pos = indexdef.indexOf(' USING ');
            if (pos >= 0) indexdef = indexdef.slice(pos + 7);
            f += ` ${indexdef}`;
            if (g(8) === 't') f += ' DEFERRABLE';
            if (g(9) === 't') f += ' INITIALLY DEFERRED';
          }
          if (g(3) === 't') f += ' CLUSTER';
          if (g(4) !== 't') f += ' INVALID';
          if (g(10) === 't') f += ' REPLICA IDENTITY';
          cont.addFooter(f);
          await addTablespaceFooter(ctx, cont, RELKIND_INDEX, parseInt(g(11), 10) || 0, false);
        }
      }
    }

    if (ti.checks) {
      buf = addQueryComment('Get check constraints for this table');
      buf += 'SELECT r.conname, pg_catalog.pg_get_constraintdef(r.oid, true)\n' +
        'FROM pg_catalog.pg_constraint r\n' +
        `WHERE r.conrelid = '${oid}' AND r.contype = 'c'\n` +
        'ORDER BY 1;';
      result = await PSQLexec(ctx, buf);
      if (!result) return false;
      tuples = result.ntuples;
      if (tuples > 0) {
        cont.addFooter('Check constraints:');
        for (let i = 0; i < tuples; i++) cont.addFooter(`    "${result.gv(i, 0)}" ${result.gv(i, 1)}`);
      }
    }

    buf = addQueryComment('Get foreign key constraints for this table');
    if (ti.ispartition || rk === RELKIND_PARTITIONED_TABLE) {
      buf += `SELECT conrelid = '${oid}'::pg_catalog.regclass AS sametable,\n` +
        '       conname,\n' +
        '       pg_catalog.pg_get_constraintdef(oid, true) AS condef,\n' +
        '       conrelid::pg_catalog.regclass AS ontable\n' +
        '  FROM pg_catalog.pg_constraint,\n' +
        `       pg_catalog.pg_partition_ancestors('${oid}')\n` +
        " WHERE conrelid = relid AND contype = 'f' AND conparentid = 0\n" +
        'ORDER BY sametable DESC, conname;';
    } else {
      buf += 'SELECT true as sametable, conname,\n' +
        '  pg_catalog.pg_get_constraintdef(r.oid, true) as condef,\n' +
        '  conrelid::pg_catalog.regclass AS ontable\n' +
        'FROM pg_catalog.pg_constraint r\n' +
        `WHERE r.conrelid = '${oid}' AND r.contype = 'f'\n`;
      buf += '     AND conparentid = 0\n';
      buf += 'ORDER BY conname';
    }
    result = await PSQLexec(ctx, buf);
    if (!result) return false;
    tuples = result.ntuples;
    if (tuples > 0) {
      const iS = result.fnumber('sametable'), iN = result.fnumber('conname'),
        iD = result.fnumber('condef'), iT = result.fnumber('ontable');
      cont.addFooter('Foreign-key constraints:');
      for (let i = 0; i < tuples; i++) {
        if (result.gv(i, iS) === 'f') {
          cont.addFooter(`    TABLE "${result.gv(i, iT)}" CONSTRAINT "${result.gv(i, iN)}" ${result.gv(i, iD)}`);
        } else {
          cont.addFooter(`    "${result.gv(i, iN)}" ${result.gv(i, iD)}`);
        }
      }
    }

    buf = addQueryComment('Get foreign keys referencing this table');
    buf += 'SELECT conname, conrelid::pg_catalog.regclass AS ontable,\n' +
      '       pg_catalog.pg_get_constraintdef(oid, true) AS condef\n' +
      '  FROM pg_catalog.pg_constraint c\n' +
      ` WHERE confrelid IN (SELECT pg_catalog.pg_partition_ancestors('${oid}')\n` +
      `                     UNION ALL VALUES ('${oid}'::pg_catalog.regclass))\n` +
      "       AND contype = 'f' AND conparentid = 0\n" +
      'ORDER BY conname;';
    result = await PSQLexec(ctx, buf);
    if (!result) return false;
    tuples = result.ntuples;
    if (tuples > 0) {
      const iN = result.fnumber('conname'), iT = result.fnumber('ontable'), iD = result.fnumber('condef');
      cont.addFooter('Referenced by:');
      for (let i = 0; i < tuples; i++) {
        cont.addFooter(`    TABLE "${result.gv(i, iT)}" CONSTRAINT "${result.gv(i, iN)}" ${result.gv(i, iD)}`);
      }
    }

    // row-level policies
    buf = addQueryComment('Get row-level policies for this table');
    buf += 'SELECT pol.polname,';
    buf += ' pol.polpermissive,\n';
    buf += "  CASE WHEN pol.polroles = '{0}' THEN NULL ELSE pg_catalog.array_to_string(array(select rolname from pg_catalog.pg_roles where oid = any (pol.polroles) order by 1),',') END,\n" +
      '  pg_catalog.pg_get_expr(pol.polqual, pol.polrelid),\n' +
      '  pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid),\n' +
      '  CASE pol.polcmd\n' +
      "    WHEN 'r' THEN 'SELECT'\n" +
      "    WHEN 'a' THEN 'INSERT'\n" +
      "    WHEN 'w' THEN 'UPDATE'\n" +
      "    WHEN 'd' THEN 'DELETE'\n" +
      '    END AS cmd\n' +
      'FROM pg_catalog.pg_policy pol\n' +
      `WHERE pol.polrelid = '${oid}' ORDER BY 1;`;
    result = await PSQLexec(ctx, buf);
    if (!result) return false;
    tuples = result.ntuples;
    if (ti.rowsecurity && !ti.forcerowsecurity && tuples > 0) cont.addFooter('Policies:');
    if (ti.rowsecurity && ti.forcerowsecurity && tuples > 0) cont.addFooter('Policies (forced row security enabled):');
    if (ti.rowsecurity && !ti.forcerowsecurity && tuples === 0) cont.addFooter('Policies (row security enabled): (none)');
    if (ti.rowsecurity && ti.forcerowsecurity && tuples === 0) cont.addFooter('Policies (forced row security enabled): (none)');
    if (!ti.rowsecurity && tuples > 0) cont.addFooter('Policies (row security disabled):');
    for (let i = 0; i < tuples; i++) {
      let f = `    POLICY "${result.gv(i, 0)}"`;
      if (result.gv(i, 1).charAt(0) === 'f') f += ' AS RESTRICTIVE';
      if (!result.isnull(i, 5)) f += ` FOR ${result.gv(i, 5)}`;
      if (!result.isnull(i, 2)) f += `\n      TO ${result.gv(i, 2)}`;
      if (!result.isnull(i, 3)) f += `\n      USING (${result.gv(i, 3)})`;
      if (!result.isnull(i, 4)) f += `\n      WITH CHECK (${result.gv(i, 4)})`;
      cont.addFooter(f);
    }

    // extended statistics
    buf = addQueryComment('Get extended statistics for this table');
    buf += 'SELECT oid, ' +
      'stxrelid::pg_catalog.regclass, ' +
      'stxnamespace::pg_catalog.regnamespace::pg_catalog.text AS nsp, ' +
      'stxname,\n' +
      'pg_catalog.pg_get_statisticsobjdef_columns(oid) AS columns,\n' +
      "  'd' = any(stxkind) AS ndist_enabled,\n" +
      "  'f' = any(stxkind) AS deps_enabled,\n" +
      "  'm' = any(stxkind) AS mcv_enabled,\n" +
      'stxstattarget\n' +
      'FROM pg_catalog.pg_statistic_ext\n' +
      `WHERE stxrelid = '${oid}'\n` +
      'ORDER BY nsp, stxname;';
    result = await PSQLexec(ctx, buf);
    if (!result) return false;
    tuples = result.ntuples;
    if (tuples > 0) {
      cont.addFooter('Statistics objects:');
      for (let i = 0; i < tuples; i++) {
        let gotone = false;
        const hasNd = result.gv(i, 5) === 't';
        const hasDep = result.gv(i, 6) === 't';
        const hasMcv = result.gv(i, 7) === 't';
        let f = '    ';
        f += `"${result.gv(i, 2)}.${result.gv(i, 3)}"`;
        const hasAll = hasNd && hasDep && hasMcv;
        const hasSome = hasNd || hasDep || hasMcv;
        if (hasSome && !hasAll) {
          f += ' (';
          if (hasNd) { f += 'ndistinct'; gotone = true; }
          if (hasDep) { f += `${gotone ? ', ' : ''}dependencies`; gotone = true; }
          if (hasMcv) f += `${gotone ? ', ' : ''}mcv`;
          f += ')';
        }
        f += ` ON ${result.gv(i, 4)} FROM ${result.gv(i, 1)}`;
        if (!result.isnull(i, 8) && result.gv(i, 8) !== '-1') f += `; STATISTICS ${result.gv(i, 8)}`;
        cont.addFooter(f);
      }
    }

    // rules
    if (ti.hasrules && rk !== RELKIND_MATVIEW) {
      buf = addQueryComment('Get rules for this relation');
      buf += "SELECT r.rulename, trim(trailing ';' from pg_catalog.pg_get_ruledef(r.oid, true)), " +
        'ev_enabled\n' +
        'FROM pg_catalog.pg_rewrite r\n' +
        `WHERE r.ev_class = '${oid}' ORDER BY 1;`;
      result = await PSQLexec(ctx, buf);
      if (!result) return false;
      tuples = result.ntuples;
      if (tuples > 0) {
        const cats = ['O', 'D', 'A', 'R'];
        const heads = ['Rules:', 'Disabled rules:', 'Rules firing always:', 'Rules firing on replica only:'];
        for (let category = 0; category < 4; category++) {
          let have = false;
          for (let i = 0; i < tuples; i++) {
            if (result.gv(i, 2).charAt(0) !== cats[category]) continue;
            if (!have) { cont.addFooter(heads[category]); have = true; }
            cont.addFooter(`    ${result.gv(i, 1).slice(12)}`);
          }
        }
      }
    }

    // publications
    buf = addQueryComment('Get publications that publish this table');
    buf += 'SELECT pubname\n' +
      '     , NULL\n' +
      '     , NULL\n' +
      'FROM pg_catalog.pg_publication p\n' +
      '     JOIN pg_catalog.pg_publication_namespace pn ON p.oid = pn.pnpubid\n' +
      '     JOIN pg_catalog.pg_class pc ON pc.relnamespace = pn.pnnspid\n' +
      `WHERE pc.oid ='${oid}' and pg_catalog.pg_relation_is_publishable('${oid}')\n` +
      'UNION\n' +
      'SELECT pubname\n' +
      '     , pg_catalog.pg_get_expr(pr.prqual, c.oid)\n' +
      '     , (CASE WHEN pr.prattrs IS NOT NULL THEN\n' +
      "         (SELECT pg_catalog.string_agg(attname, ', ')\n" +
      '           FROM pg_catalog.generate_series(0, pg_catalog.array_upper(pr.prattrs::pg_catalog.int2[], 1)) s,\n' +
      '                pg_catalog.pg_attribute\n' +
      '          WHERE attrelid = pr.prrelid AND attnum = prattrs[s])\n' +
      '        ELSE NULL END) ' +
      'FROM pg_catalog.pg_publication p\n' +
      '     JOIN pg_catalog.pg_publication_rel pr ON p.oid = pr.prpubid\n' +
      '     JOIN pg_catalog.pg_class c ON c.oid = pr.prrelid\n' +
      `WHERE pr.prrelid = '${oid}'\n`;
    buf += ' AND NOT pr.prexcept\n' +
      'UNION\n' +
      'SELECT pubname\n' +
      '     , NULL\n' +
      '     , NULL\n' +
      'FROM pg_catalog.pg_publication p\n' +
      `WHERE p.puballtables AND pg_catalog.pg_relation_is_publishable('${oid}')\n` +
      '     AND NOT EXISTS (\n' +
      '     SELECT 1\n' +
      '     FROM pg_catalog.pg_publication_rel pr\n' +
      '     WHERE pr.prpubid = p.oid AND\n' +
      `     (pr.prrelid = '${oid}' OR pr.prrelid = pg_catalog.pg_partition_root('${oid}')))\n` +
      'ORDER BY 1;';
    result = await PSQLexec(ctx, buf);
    if (!result) return false;
    tuples = result.ntuples;
    if (tuples > 0) cont.addFooter('Included in publications:');
    for (let i = 0; i < tuples; i++) {
      let f = `    "${result.gv(i, 0)}"`;
      if (!result.isnull(i, 2)) f += ` (${result.gv(i, 2)})`;
      if (!result.isnull(i, 1)) f += ` WHERE ${result.gv(i, 1)}`;
      cont.addFooter(f);
    }

    buf = addQueryComment('Get publications that exclude this table');
    buf += 'SELECT pubname\n' +
      'FROM pg_catalog.pg_publication p\n' +
      'JOIN pg_catalog.pg_publication_rel pr ON p.oid = pr.prpubid\n' +
      `WHERE (pr.prrelid = '${oid}' OR pr.prrelid = pg_catalog.pg_partition_root('${oid}'))\n` +
      'AND pr.prexcept\n' +
      'ORDER BY 1;';
    result = await PSQLexec(ctx, buf);
    if (!result) return false;
    tuples = result.ntuples;
    if (tuples > 0) cont.addFooter('Excluded from publications:');
    for (let i = 0; i < tuples; i++) cont.addFooter(`    "${result.gv(i, 0)}"`);

    if (verbose) {
      buf = addQueryComment('Get not-null constraints for this table');
      buf += 'SELECT c.conname, a.attname, c.connoinherit,\n' +
        '  c.conislocal, c.coninhcount <> 0,\n' +
        '  c.convalidated\n' +
        'FROM pg_catalog.pg_constraint c JOIN\n' +
        '  pg_catalog.pg_attribute a ON\n' +
        '    (a.attrelid = c.conrelid AND a.attnum = c.conkey[1])\n' +
        "WHERE c.contype = 'n' AND\n" +
        `  c.conrelid = '${oid}'::pg_catalog.regclass\n` +
        'ORDER BY a.attnum';
      result = await PSQLexec(ctx, buf);
      if (!result) return false;
      tuples = result.ntuples;
      if (tuples > 0) cont.addFooter('Not-null constraints:');
      for (let i = 0; i < tuples; i++) {
        const islocal = result.gv(i, 3).charAt(0) === 't';
        const inherited = result.gv(i, 4).charAt(0) === 't';
        const validated = result.gv(i, 5).charAt(0) === 't';
        const extra = result.gv(i, 2).charAt(0) === 't' ? ' NO INHERIT'
          : islocal && inherited ? ' (local, inherited)'
            : inherited ? ' (inherited)' : '';
        cont.addFooter(`    "${result.gv(i, 0)}" NOT NULL "${result.gv(i, 1)}"${extra}${!validated ? ' NOT VALID' : ''}`);
      }
    }
  }

  let viewDef = null;
  if ((rk === RELKIND_VIEW || rk === RELKIND_MATVIEW) && verbose) {
    buf = addQueryComment("Get view's definition");
    buf += `SELECT pg_catalog.pg_get_viewdef('${oid}'::pg_catalog.oid, true);`;
    const result = await PSQLexec(ctx, buf);
    if (!result) return false;
    if (result.ntuples > 0) viewDef = result.gv(0, 0);
  }
  if (viewDef !== null) {
    cont.addFooter('View definition:');
    cont.addFooter(viewDef);
    if (ti.hasrules) {
      buf = addQueryComment('Get rules for this view');
      buf += "SELECT r.rulename, trim(trailing ';' from pg_catalog.pg_get_ruledef(r.oid, true))\n" +
        'FROM pg_catalog.pg_rewrite r\n' +
        `WHERE r.ev_class = '${oid}' AND r.rulename != '_RETURN' ORDER BY 1;`;
      const result = await PSQLexec(ctx, buf);
      if (!result) return false;
      if (result.ntuples > 0) {
        cont.addFooter('Rules:');
        for (let i = 0; i < result.ntuples; i++) cont.addFooter(` ${result.gv(i, 1).slice(12)}`);
      }
    }
  }

  if (ti.hastriggers) {
    buf = addQueryComment('Get triggers for this relation');
    buf += 'SELECT t.tgname, pg_catalog.pg_get_triggerdef(t.oid, true), t.tgenabled, t.tgisinternal,\n';
    buf += '  CASE WHEN t.tgparentid != 0 THEN\n' +
      '    (SELECT u.tgrelid::pg_catalog.regclass\n' +
      '     FROM pg_catalog.pg_trigger AS u,\n' +
      '          pg_catalog.pg_partition_ancestors(t.tgrelid) WITH ORDINALITY AS a(relid, depth)\n' +
      '     WHERE u.tgname = t.tgname AND u.tgrelid = a.relid\n' +
      '           AND u.tgparentid = 0\n' +
      '     ORDER BY a.depth LIMIT 1)\n' +
      '  END AS parent\n';
    buf += 'FROM pg_catalog.pg_trigger t\n' +
      `WHERE t.tgrelid = '${oid}' AND `;
    buf += "(NOT t.tgisinternal OR (t.tgisinternal AND t.tgenabled = 'D'))";
    buf += '\nORDER BY 1;';
    const result = await PSQLexec(ctx, buf);
    if (!result) return false;
    const tuples = result.ntuples;
    if (tuples > 0) {
      const heads = ['Triggers:', 'Disabled user triggers:', 'Disabled internal triggers:',
        'Triggers firing always:', 'Triggers firing on replica only:'];
      for (let category = 0; category <= 4; category++) {
        let have = false;
        for (let i = 0; i < tuples; i++) {
          const en = result.gv(i, 2).charAt(0);
          const internal = result.gv(i, 3).charAt(0);
          let list = false;
          switch (category) {
            case 0: list = en === 'O' || en === 't'; break;
            case 1: list = (en === 'D' || en === 'f') && internal === 'f'; break;
            case 2: list = (en === 'D' || en === 'f') && internal === 't'; break;
            case 3: list = en === 'A'; break;
            case 4: list = en === 'R'; break;
          }
          if (!list) continue;
          if (!have) { cont.addFooter(heads[category]); have = true; }
          let tgdef = result.gv(i, 1);
          const pos = tgdef.indexOf(' TRIGGER ');
          if (pos >= 0) tgdef = tgdef.slice(pos + 9);
          let f = `    ${tgdef}`;
          if (!result.isnull(i, 4)) f += `, ON TABLE ${result.gv(i, 4)}`;
          cont.addFooter(f);
        }
      }
    }
  }

  if ([RELKIND_RELATION, RELKIND_MATVIEW, RELKIND_FOREIGN_TABLE, RELKIND_PARTITIONED_TABLE,
    RELKIND_PARTITIONED_INDEX, RELKIND_TOASTVALUE].includes(rk)) {
    const isPartitioned = rk === RELKIND_PARTITIONED_TABLE || rk === RELKIND_PARTITIONED_INDEX;
    let result;
    if (rk === RELKIND_FOREIGN_TABLE) {
      buf = addQueryComment('Get foreign server for this table');
      buf += 'SELECT s.srvname,\n' +
        '  pg_catalog.array_to_string(ARRAY(\n' +
        "    SELECT pg_catalog.quote_ident(option_name) || ' ' || pg_catalog.quote_literal(option_value)\n" +
        "    FROM pg_catalog.pg_options_to_table(ftoptions)),  ', ')\n" +
        'FROM pg_catalog.pg_foreign_table f,\n' +
        '     pg_catalog.pg_foreign_server s\n' +
        `WHERE f.ftrelid = '${oid}' AND s.oid = f.ftserver;`;
      result = await PSQLexec(ctx, buf);
      if (!result) return false;
      if (result.ntuples !== 1) return false;
      cont.addFooter(`Server: ${result.gv(0, 0)}`);
      const fto = result.gv(0, 1);
      if (fto !== '') cont.addFooter(`FDW options: (${fto})`);
    }

    buf = addQueryComment('Get inheritance parent tables');
    buf += 'SELECT c.oid::pg_catalog.regclass\n' +
      'FROM pg_catalog.pg_class c, pg_catalog.pg_inherits i\n' +
      `WHERE c.oid = i.inhparent AND i.inhrelid = '${oid}'\n` +
      "  AND c.relkind != 'p' AND c.relkind != 'I'\n" +
      'ORDER BY inhseqno;';
    result = await PSQLexec(ctx, buf);
    if (!result) return false;
    if (result.ntuples > 0) cont.addFooter('Inherits:');
    for (let i = 0; i < result.ntuples; i++) cont.addFooter(`    ${result.gv(i, 0)}`);

    buf = addQueryComment('Get child tables');
    buf += 'SELECT c.oid::pg_catalog.regclass, c.relkind, inhdetachpending, pg_catalog.pg_get_expr(c.relpartbound, c.oid)\n' +
      'FROM pg_catalog.pg_class c, pg_catalog.pg_inherits i\n' +
      `WHERE c.oid = i.inhrelid AND i.inhparent = '${oid}'\n` +
      "ORDER BY pg_catalog.pg_get_expr(c.relpartbound, c.oid) = 'DEFAULT', c.oid::pg_catalog.regclass::pg_catalog.text;";
    result = await PSQLexec(ctx, buf);
    if (!result) return false;
    const tuples = result.ntuples;
    if (isPartitioned && tuples === 0) {
      cont.addFooter(`Number of partitions: ${tuples}`);
    } else if (!verbose) {
      if (tuples > 0) {
        if (isPartitioned) cont.addFooter(`Number of partitions: ${tuples} (Use \\d+ to list them.)`);
        else cont.addFooter(`Number of child tables: ${tuples} (Use \\d+ to list them.)`);
      }
    } else {
      const ct = isPartitioned ? 'Partitions' : 'Child tables';
      if (tuples > 0) cont.addFooter(`${ct}:`);
      for (let i = 0; i < tuples; i++) {
        const ck = result.gv(i, 1).charAt(0);
        let f = `    ${result.gv(i, 0)}`;
        if (!result.isnull(i, 3)) f += ` ${result.gv(i, 3)}`;
        if (ck === RELKIND_PARTITIONED_TABLE || ck === RELKIND_PARTITIONED_INDEX) f += ', PARTITIONED';
        else if (ck === RELKIND_FOREIGN_TABLE) f += ', FOREIGN';
        if (result.gv(i, 2) === 't') f += ' (DETACH PENDING)';
        cont.addFooter(f);
      }
    }

    if (ti.reloftype) cont.addFooter(`Typed table of type: ${ti.reloftype}`);

    if (verbose && (rk === RELKIND_RELATION || rk === RELKIND_MATVIEW) &&
      ti.relreplident !== 'i' &&
      ((schemaname !== 'pg_catalog' && ti.relreplident !== 'd') ||
        (schemaname === 'pg_catalog' && ti.relreplident !== 'n'))) {
      cont.addFooter(`Replica Identity: ${ti.relreplident === 'f' ? 'FULL' : ti.relreplident === 'n' ? 'NOTHING' : '???'}`);
    }
    if (verbose && rk !== RELKIND_MATVIEW && ti.hasoids) cont.addFooter('Has OIDs: yes');

    await addTablespaceFooter(ctx, cont, rk, ti.tablespace, true);

    if (verbose && ti.relam !== null && !ctx.hideTableam) cont.addFooter(`Access method: ${ti.relam}`);
  }

  if (verbose && ti.reloptions && ti.reloptions !== '') cont.addFooter(`Options: ${ti.reloptions}`);

  printTableC(ctx, cont, { expanded: 'off' });
  return true;
}

async function addTablespaceFooter(ctx, cont, relkind, tablespace, newline) {
  if ([RELKIND_RELATION, RELKIND_MATVIEW, RELKIND_INDEX, RELKIND_PARTITIONED_TABLE,
    RELKIND_PARTITIONED_INDEX, RELKIND_TOASTVALUE].includes(relkind)) {
    if (tablespace !== 0) {
      let buf = addQueryComment('Get tablespace information for this relation');
      buf += `SELECT spcname FROM pg_catalog.pg_tablespace\nWHERE oid = '${tablespace >>> 0}';`;
      const result = await PSQLexec(ctx, buf);
      if (!result) return false;
      if (result.ntuples > 0) {
        if (newline) cont.addFooter(`Tablespace: "${result.gv(0, 0)}"`);
        else cont.setFooter(`${cont.footers[cont.footers.length - 1]}, tablespace "${result.gv(0, 0)}"`);
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// \du, \dg
// ---------------------------------------------------------------------------
export async function describeRoles(ctx, pattern, verbose, showSystem) {
  const b = { data: addQueryComment('Get matching roles') };
  b.data += 'SELECT r.rolname, r.rolsuper, r.rolinherit,\n' +
    '  r.rolcreaterole, r.rolcreatedb, r.rolcanlogin,\n' +
    '  r.rolconnlimit, r.rolvaliduntil';
  if (verbose) b.data += "\n, pg_catalog.shobj_description(r.oid, 'pg_authid') AS description";
  b.data += '\n, r.rolreplication';
  b.data += '\n, r.rolbypassrls';
  b.data += '\nFROM pg_catalog.pg_roles r\n';
  if (!showSystem && !pattern) b.data += "WHERE r.rolname !~ '^pg_'\n";
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'r.rolname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  const cont = new TableContent('List of roles');
  cont.addHeader('Role name');
  cont.addHeader('Attributes');
  if (verbose) cont.addHeader('Description');
  for (let i = 0; i < res.ntuples; i++) {
    cont.addCell(res.gv(i, 0));
    let a = '';
    const add = (s) => { if (a.length > 0) a += ', '; a += s; };
    if (res.gv(i, 1) === 't') add('Superuser');
    if (res.gv(i, 2) !== 't') add('No inheritance');
    if (res.gv(i, 3) === 't') add('Create role');
    if (res.gv(i, 4) === 't') add('Create DB');
    if (res.gv(i, 5) !== 't') add('Cannot login');
    if (res.gv(i, verbose ? 9 : 8) === 't') add('Replication');
    if (res.gv(i, verbose ? 10 : 9) === 't') add('Bypass RLS');
    const conns = parseInt(res.gv(i, 6), 10) || 0;
    if (conns >= 0) {
      if (a.length > 0) a += '\n';
      if (conns === 0) a += 'No connections';
      else a += conns === 1 ? `${conns} connection` : `${conns} connections`;
    }
    if (res.gv(i, 7) !== '') {
      if (a.length > 0) a += '\n';
      a += 'Password valid until ';
      a += res.gv(i, 7);
    }
    cont.addCell(a);
    if (verbose) cont.addCell(res.gv(i, 8));
  }
  printTableC(ctx, cont);
  return true;
}

// ---------------------------------------------------------------------------
// \drds
// ---------------------------------------------------------------------------
export async function listDbRoleSettings(ctx, pattern, pattern2) {
  const b = { data: addQueryComment('Get per-database and per-role settings') };
  b.data += 'SELECT rolname AS "Role", datname AS "Database",\n' +
    "pg_catalog.array_to_string(setconfig, E'\\n') AS \"Settings\"\n" +
    'FROM pg_catalog.pg_db_role_setting s\n' +
    'LEFT JOIN pg_catalog.pg_database d ON d.oid = setdatabase\n' +
    'LEFT JOIN pg_catalog.pg_roles r ON r.oid = setrole\n';
  const v1 = validateSQLNamePattern(ctx, b, pattern, false, false, null, 'r.rolname', null, null, 1);
  if (!v1.ok) return false;
  if (!validateSQLNamePattern(ctx, b, pattern2, v1.added, false, null, 'd.datname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  if (res.ntuples === 0 && !ctx.quiet) {
    if (pattern && pattern2) logError(ctx, `Did not find any settings for role "${pattern}" and database "${pattern2}".`);
    else if (pattern) logError(ctx, `Did not find any settings for role "${pattern}".`);
    else logError(ctx, 'Did not find any settings.');
  } else {
    printQueryRes(ctx, res, { title: 'List of settings' });
  }
  return true;
}

// ---------------------------------------------------------------------------
// \drg
// ---------------------------------------------------------------------------
export async function describeRoleGrants(ctx, pattern, showSystem) {
  const b = { data: addQueryComment('Get matching role grants') };
  b.data += 'SELECT m.rolname AS "Role name", r.rolname AS "Member of",\n' +
    "  pg_catalog.concat_ws(', ',\n";
  b.data += "    CASE WHEN pam.admin_option THEN 'ADMIN' END,\n" +
    "    CASE WHEN pam.inherit_option THEN 'INHERIT' END,\n" +
    "    CASE WHEN pam.set_option THEN 'SET' END\n";
  b.data += '  ) AS "Options",\n' +
    '  g.rolname AS "Grantor"\n';
  b.data += 'FROM pg_catalog.pg_roles m\n' +
    '     JOIN pg_catalog.pg_auth_members pam ON (pam.member = m.oid)\n' +
    '     LEFT JOIN pg_catalog.pg_roles r ON (pam.roleid = r.oid)\n' +
    '     LEFT JOIN pg_catalog.pg_roles g ON (pam.grantor = g.oid)\n';
  if (!showSystem && !pattern) b.data += "WHERE m.rolname !~ '^pg_'\n";
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'm.rolname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1, 2, 4;\n';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of role grants' });
  return true;
}

// ---------------------------------------------------------------------------
// \d, \dt, \di, \dv, \dm, \ds, \dE
// ---------------------------------------------------------------------------
export async function listTables(ctx, tabtypes, pattern, verbose, showSystem) {
  let showTables = hasChar(tabtypes, 't');
  const showIndexes = hasChar(tabtypes, 'i');
  let showViews = hasChar(tabtypes, 'v');
  let showMatViews = hasChar(tabtypes, 'm');
  let showSeq = hasChar(tabtypes, 's');
  let showForeign = hasChar(tabtypes, 'E');
  const ntypes = showTables + showIndexes + showViews + showMatViews + showSeq + showForeign;
  if (ntypes === 0) showTables = showViews = showMatViews = showSeq = showForeign = true;

  const b = { data: addQueryComment('Get matching relations') };
  b.data += 'SELECT n.nspname as "Schema",\n' +
    '  c.relname as "Name",\n' +
    "  CASE c.relkind WHEN 'r' THEN 'table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view'" +
    " WHEN 'i' THEN 'index' WHEN 'S' THEN 'sequence' WHEN 't' THEN 'TOAST table'" +
    " WHEN 'f' THEN 'foreign table' WHEN 'p' THEN 'partitioned table' WHEN 'I' THEN 'partitioned index'" +
    ' END as "Type",\n' +
    '  pg_catalog.pg_get_userbyid(c.relowner) as "Owner"';
  if (showIndexes) b.data += ',\n  c2.relname as "Table"';
  const useAm = !ctx.hideTableam && (showTables || showMatViews || showIndexes);
  if (verbose) {
    b.data += ",\n  CASE c.relpersistence WHEN 'p' THEN 'permanent' WHEN 't' THEN 'temporary' WHEN 'u' THEN 'unlogged' END as \"Persistence\"";
    if (useAm) b.data += ',\n  am.amname as "Access method"';
    b.data += ',\n  pg_catalog.pg_size_pretty(pg_catalog.pg_table_size(c.oid)) as "Size"' +
      ",\n  pg_catalog.obj_description(c.oid, 'pg_class') as \"Description\"";
  }
  b.data += '\nFROM pg_catalog.pg_class c' +
    '\n     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace';
  if (useAm) b.data += '\n     LEFT JOIN pg_catalog.pg_am am ON am.oid = c.relam';
  if (showIndexes) {
    b.data += '\n     LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid' +
      '\n     LEFT JOIN pg_catalog.pg_class c2 ON i.indrelid = c2.oid';
  }
  b.data += '\nWHERE c.relkind IN (';
  if (showTables) {
    b.data += "'r','p',";
    if (showSystem || pattern) b.data += "'t',";
  }
  if (showViews) b.data += "'v',";
  if (showMatViews) b.data += "'m',";
  if (showIndexes) b.data += "'i','I',";
  if (showSeq) b.data += "'S',";
  if (showSystem || pattern) b.data += "'s',";
  if (showForeign) b.data += "'f',";
  b.data += "''";
  b.data += ')\n';
  if (!showSystem && !pattern) {
    b.data += "      AND n.nspname <> 'pg_catalog'\n" +
      "      AND n.nspname !~ '^pg_toast'\n" +
      "      AND n.nspname <> 'information_schema'\n";
  }
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 'c.relname', null,
    'pg_catalog.pg_table_is_visible(c.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1,2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;

  if (res.ntuples === 0 && !ctx.quiet) {
    if (pattern) {
      if (ntypes !== 1) logError(ctx, `Did not find any relations named "${pattern}".`);
      else if (showTables) logError(ctx, `Did not find any tables named "${pattern}".`);
      else if (showIndexes) logError(ctx, `Did not find any indexes named "${pattern}".`);
      else if (showViews) logError(ctx, `Did not find any views named "${pattern}".`);
      else if (showMatViews) logError(ctx, `Did not find any materialized views named "${pattern}".`);
      else if (showSeq) logError(ctx, `Did not find any sequences named "${pattern}".`);
      else if (showForeign) logError(ctx, `Did not find any foreign tables named "${pattern}".`);
    } else {
      if (ntypes !== 1) logError(ctx, 'Did not find any relations.');
      else if (showTables) logError(ctx, 'Did not find any tables.');
      else if (showIndexes) logError(ctx, 'Did not find any indexes.');
      else if (showViews) logError(ctx, 'Did not find any views.');
      else if (showMatViews) logError(ctx, 'Did not find any materialized views.');
      else if (showSeq) logError(ctx, 'Did not find any sequences.');
      else if (showForeign) logError(ctx, 'Did not find any foreign tables.');
    }
  } else {
    const title = (ntypes !== 1) ? 'List of relations'
      : showTables ? 'List of tables'
        : showIndexes ? 'List of indexes'
          : showViews ? 'List of views'
            : showMatViews ? 'List of materialized views'
              : showSeq ? 'List of sequences'
                : showForeign ? 'List of foreign tables' : 'List of ???';
    printQueryRes(ctx, res, { title });
  }
  return true;
}

// ---------------------------------------------------------------------------
// \dP
// ---------------------------------------------------------------------------
export async function listPartitionedTables(ctx, reltypes, pattern, verbose) {
  let showTables = hasChar(reltypes, 't');
  let showIndexes = hasChar(reltypes, 'i');
  const showNested = hasChar(reltypes, 'n');
  let mixed = false;
  if (!showTables && !showIndexes) showTables = showIndexes = true;
  let tabletitle;
  if (showIndexes && !showTables) tabletitle = 'List of partitioned indexes';
  else if (showTables && !showIndexes) tabletitle = 'List of partitioned tables';
  else { tabletitle = 'List of partitioned relations'; mixed = true; }

  const b = { data: addQueryComment('Get matching partitioned relations') };
  b.data += 'SELECT n.nspname as "Schema",\n' +
    '  c.relname as "Name",\n' +
    '  pg_catalog.pg_get_userbyid(c.relowner) as "Owner"';
  if (mixed) {
    b.data += ",\n  CASE c.relkind WHEN 'p' THEN 'partitioned table' WHEN 'I' THEN 'partitioned index' END as \"Type\"";
  }
  if (showNested || pattern) b.data += ',\n  inh.inhparent::pg_catalog.regclass as "Parent name"';
  if (showIndexes) b.data += ',\n c2.oid::pg_catalog.regclass as "Table"';
  if (verbose) {
    b.data += ',\n  am.amname as "Access method"';
    if (showNested) {
      b.data += ',\n  s.dps as "Leaf partition size"';
      b.data += ',\n  s.tps as "Total size"';
    } else {
      b.data += ',\n  s.tps as "Total size"';
    }
    b.data += ",\n  pg_catalog.obj_description(c.oid, 'pg_class') as \"Description\"";
  }
  b.data += '\nFROM pg_catalog.pg_class c' +
    '\n     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace';
  if (showIndexes) {
    b.data += '\n     LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid' +
      '\n     LEFT JOIN pg_catalog.pg_class c2 ON i.indrelid = c2.oid';
  }
  if (showNested || pattern) b.data += '\n     LEFT JOIN pg_catalog.pg_inherits inh ON c.oid = inh.inhrelid';
  if (verbose) {
    b.data += '\n     LEFT JOIN pg_catalog.pg_am am ON c.relam = am.oid';
    b.data += ',\n     LATERAL (SELECT pg_catalog.pg_size_pretty(sum(' +
      '\n                 CASE WHEN ppt.isleaf AND ppt.level = 1' +
      '\n                      THEN pg_catalog.pg_table_size(ppt.relid) ELSE 0 END)) AS dps' +
      ',\n                     pg_catalog.pg_size_pretty(sum(pg_catalog.pg_table_size(ppt.relid))) AS tps' +
      '\n              FROM pg_catalog.pg_partition_tree(c.oid) ppt) s';
  }
  b.data += '\nWHERE c.relkind IN (';
  if (showTables) b.data += "'p',";
  if (showIndexes) b.data += "'I',";
  b.data += "''";
  b.data += ')\n';
  b.data += !showNested && !pattern ? ' AND NOT c.relispartition\n' : '';
  if (!pattern) {
    b.data += "      AND n.nspname <> 'pg_catalog'\n" +
      "      AND n.nspname !~ '^pg_toast'\n" +
      "      AND n.nspname <> 'information_schema'\n";
  }
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 'c.relname', null,
    'pg_catalog.pg_table_is_visible(c.oid)', 3).ok) return false;
  b.data += `ORDER BY "Schema", ${mixed ? '"Type" DESC, ' : ''}${showNested || pattern ? '"Parent name" NULLS FIRST, ' : ''}"Name";`;
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: tabletitle });
  return true;
}

// ---------------------------------------------------------------------------
// \dL
// ---------------------------------------------------------------------------
export async function listLanguages(ctx, pattern, verbose, showSystem) {
  const b = { data: addQueryComment('Get matching procedural languages') };
  b.data += 'SELECT l.lanname AS "Name",\n' +
    '       pg_catalog.pg_get_userbyid(l.lanowner) as "Owner",\n' +
    '       l.lanpltrusted AS "Trusted"';
  if (verbose) {
    b.data += ',\n       NOT l.lanispl AS "Internal language",\n' +
      '       l.lanplcallfoid::pg_catalog.regprocedure AS "Call handler",\n' +
      '       l.lanvalidator::pg_catalog.regprocedure AS "Validator",\n       ' +
      'l.laninline::pg_catalog.regprocedure AS "Inline handler",\n       ';
    b.data += printACLColumn('l.lanacl');
  }
  b.data += ',\n       d.description AS "Description"' +
    '\nFROM pg_catalog.pg_language l\n' +
    'LEFT JOIN pg_catalog.pg_description d\n' +
    '  ON d.classoid = l.tableoid AND d.objoid = l.oid\n' +
    '  AND d.objsubid = 0\n';
  if (pattern) {
    if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'l.lanname', null, null, 2).ok) return false;
  }
  if (!showSystem && !pattern) b.data += 'WHERE l.lanplcallfoid != 0\n';
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of languages' });
  return true;
}

// ---------------------------------------------------------------------------
// \dD
// ---------------------------------------------------------------------------
export async function listDomains(ctx, pattern, verbose, showSystem) {
  const b = { data: addQueryComment('Get matching domains') };
  b.data += 'SELECT n.nspname as "Schema",\n' +
    '       t.typname as "Name",\n' +
    '       pg_catalog.format_type(t.typbasetype, t.typtypmod) as "Type",\n' +
    '       (SELECT c.collname FROM pg_catalog.pg_collation c, pg_catalog.pg_type bt\n' +
    '        WHERE c.oid = t.typcollation AND bt.oid = t.typbasetype AND t.typcollation <> bt.typcollation) as "Collation",\n' +
    "       CASE WHEN t.typnotnull THEN 'not null' END as \"Nullable\",\n" +
    '       t.typdefault as "Default",\n' +
    '       pg_catalog.array_to_string(ARRAY(\n' +
    "         SELECT pg_catalog.pg_get_constraintdef(r.oid, true) FROM pg_catalog.pg_constraint r WHERE t.oid = r.contypid AND r.contype = 'c' ORDER BY r.conname\n" +
    "       ), ' ') as \"Check\"";
  if (verbose) {
    b.data += ',\n  ' + printACLColumn('t.typacl');
    b.data += ',\n       d.description as "Description"';
  }
  b.data += '\nFROM pg_catalog.pg_type t\n' +
    '     LEFT JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace\n';
  if (verbose) {
    b.data += '     LEFT JOIN pg_catalog.pg_description d ON d.classoid = t.tableoid AND d.objoid = t.oid AND d.objsubid = 0\n';
  }
  b.data += "WHERE t.typtype = 'd'\n";
  if (!showSystem && !pattern) b.data += SYS_EXCL;
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 't.typname', null,
    'pg_catalog.pg_type_is_visible(t.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of domains' });
  return true;
}

// ---------------------------------------------------------------------------
// \dc
// ---------------------------------------------------------------------------
export async function listConversions(ctx, pattern, verbose, showSystem) {
  const b = { data: addQueryComment('Get matching conversions') };
  b.data += 'SELECT n.nspname AS "Schema",\n' +
    '       c.conname AS "Name",\n' +
    '       pg_catalog.pg_encoding_to_char(c.conforencoding) AS "Source",\n' +
    '       pg_catalog.pg_encoding_to_char(c.contoencoding) AS "Destination",\n' +
    "       CASE WHEN c.condefault THEN 'yes'\n" +
    "       ELSE 'no' END AS \"Default?\"";
  if (verbose) b.data += ',\n       d.description AS "Description"';
  b.data += '\nFROM pg_catalog.pg_conversion c\n' +
    '     JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace\n';
  if (verbose) {
    b.data += 'LEFT JOIN pg_catalog.pg_description d ON d.classoid = c.tableoid\n' +
      '          AND d.objoid = c.oid AND d.objsubid = 0\n';
  }
  b.data += 'WHERE true\n';
  if (!showSystem && !pattern) {
    b.data += "  AND n.nspname <> 'pg_catalog'\n" +
      "  AND n.nspname <> 'information_schema'\n";
  }
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 'c.conname', null,
    'pg_catalog.pg_conversion_is_visible(c.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of conversions' });
  return true;
}

// ---------------------------------------------------------------------------
// \dconfig
// ---------------------------------------------------------------------------
export async function describeConfigurationParameters(ctx, pattern, verbose, showSystem) {
  const b = { data: addQueryComment('Get matching configuration parameters') };
  b.data += 'SELECT s.name AS "Parameter", pg_catalog.current_setting(s.name) AS "Value"';
  if (verbose) {
    b.data += ', s.vartype AS "Type", s.context AS "Context", ';
    b.data += printACLColumn('p.paracl');
  }
  b.data += '\nFROM pg_catalog.pg_settings s\n';
  if (verbose) {
    b.data += '  LEFT JOIN pg_catalog.pg_parameter_acl p\n' +
      '  ON pg_catalog.lower(s.name) = p.parname\n';
  }
  if (pattern) {
    processSQLNamePattern(b, pattern, false, false, null, 'pg_catalog.lower(s.name)', null, null, false);
  } else {
    b.data += "WHERE s.source <> 'default' AND\n" +
      '      s.setting IS DISTINCT FROM s.boot_val\n';
  }
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, {
    title: pattern ? 'List of configuration parameters' : 'List of non-default configuration parameters',
  });
  return true;
}

// ---------------------------------------------------------------------------
// \dy
// ---------------------------------------------------------------------------
export async function listEventTriggers(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching event triggers') };
  b.data += 'SELECT evtname as "Name", evtevent as "Event", pg_catalog.pg_get_userbyid(e.evtowner) as "Owner",\n' +
    " case evtenabled when 'O' then 'enabled'  when 'R' then 'replica'  when 'A' then 'always'  when 'D' then 'disabled' end as \"Enabled\",\n" +
    ' e.evtfoid::pg_catalog.regproc as "Function", ' +
    "pg_catalog.array_to_string(array(select x from pg_catalog.unnest(evttags) as t(x)), ', ') as \"Tags\"";
  if (verbose) b.data += ",\npg_catalog.obj_description(e.oid, 'pg_event_trigger') as \"Description\"";
  b.data += '\nFROM pg_catalog.pg_event_trigger e ';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'evtname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of event triggers' });
  return true;
}

// ---------------------------------------------------------------------------
// \dX
// ---------------------------------------------------------------------------
export async function listExtendedStats(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching extended statistics') };
  b.data += 'SELECT \n' +
    'es.stxnamespace::pg_catalog.regnamespace::pg_catalog.text AS "Schema", \n' +
    'es.stxname AS "Name", \n';
  b.data += "pg_catalog.format('%s FROM %s', \n" +
    '  pg_catalog.pg_get_statisticsobjdef_columns(es.oid), \n' +
    '  es.stxrelid::pg_catalog.regclass) AS "Definition"';
  b.data += ",\nCASE WHEN 'd' = any(es.stxkind) THEN 'defined' \n" +
    'END AS "Ndistinct", \n' +
    "CASE WHEN 'f' = any(es.stxkind) THEN 'defined' \n" +
    'END AS "Dependencies"';
  b.data += ",\nCASE WHEN 'm' = any(es.stxkind) THEN 'defined' \n" +
    'END AS "MCV" ';
  if (verbose) b.data += ", \npg_catalog.obj_description(oid, 'pg_statistic_ext') AS \"Description\"\n";
  b.data += ' \nFROM pg_catalog.pg_statistic_ext es \n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false,
    'es.stxnamespace::pg_catalog.regnamespace::pg_catalog.text', 'es.stxname', null,
    'pg_catalog.pg_statistics_obj_is_visible(es.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of extended statistics' });
  return true;
}

// ---------------------------------------------------------------------------
// \dC
// ---------------------------------------------------------------------------
export async function listCasts(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching casts') };
  b.data += 'SELECT pg_catalog.format_type(castsource, NULL) AS "Source type",\n' +
    '       pg_catalog.format_type(casttarget, NULL) AS "Target type",\n';
  b.data += "       CASE WHEN c.castmethod = 'b' THEN '(binary coercible)'\n" +
    "            WHEN c.castmethod = 'i' THEN '(with inout)'\n" +
    '            ELSE p.proname\n' +
    '       END AS "Function",\n';
  b.data += "       CASE WHEN c.castcontext = 'e' THEN 'no'\n" +
    "            WHEN c.castcontext = 'a' THEN 'in assignment'\n" +
    "            ELSE 'yes'\n" +
    '       END AS "Implicit?"';
  if (verbose) {
    b.data += ",\n       CASE WHEN p.proleakproof THEN 'yes'\n" +
      "            ELSE 'no'\n" +
      '       END AS "Leakproof?",\n' +
      '       d.description AS "Description"';
  }
  b.data += '\nFROM pg_catalog.pg_cast c LEFT JOIN pg_catalog.pg_proc p\n' +
    '     ON c.castfunc = p.oid\n' +
    '     LEFT JOIN pg_catalog.pg_type ts\n' +
    '     ON c.castsource = ts.oid\n' +
    '     LEFT JOIN pg_catalog.pg_namespace ns\n' +
    '     ON ns.oid = ts.typnamespace\n' +
    '     LEFT JOIN pg_catalog.pg_type tt\n' +
    '     ON c.casttarget = tt.oid\n' +
    '     LEFT JOIN pg_catalog.pg_namespace nt\n' +
    '     ON nt.oid = tt.typnamespace\n';
  if (verbose) {
    b.data += '     LEFT JOIN pg_catalog.pg_description d\n' +
      '     ON d.classoid = c.tableoid AND d.objoid = c.oid AND d.objsubid = 0\n';
  }
  b.data += 'WHERE ( (true';
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'ns.nspname', 'ts.typname',
    'pg_catalog.format_type(ts.oid, NULL)', 'pg_catalog.pg_type_is_visible(ts.oid)', 3).ok) return false;
  b.data += ') OR (true';
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'nt.nspname', 'tt.typname',
    'pg_catalog.format_type(tt.oid, NULL)', 'pg_catalog.pg_type_is_visible(tt.oid)', 3).ok) return false;
  b.data += ') )\nORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of casts' });
  return true;
}

// ---------------------------------------------------------------------------
// \dO
// ---------------------------------------------------------------------------
export async function listCollations(ctx, pattern, verbose, showSystem) {
  const b = { data: addQueryComment('Get matching collations') };
  b.data += 'SELECT\n' +
    '  n.nspname AS "Schema",\n' +
    '  c.collname AS "Name",\n';
  b.data += "  CASE c.collprovider WHEN 'd' THEN 'default' WHEN 'b' THEN 'builtin' WHEN 'c' THEN 'libc' WHEN 'i' THEN 'icu' END AS \"Provider\",\n";
  b.data += '  c.collcollate AS "Collate",\n' +
    '  c.collctype AS "Ctype",\n';
  b.data += '  c.colllocale AS "Locale",\n';
  b.data += '  c.collicurules AS "ICU Rules",\n';
  b.data += "  CASE WHEN c.collisdeterministic THEN 'yes' ELSE 'no' END AS \"Deterministic?\"";
  if (verbose) b.data += ",\n  pg_catalog.obj_description(c.oid, 'pg_collation') AS \"Description\"";
  b.data += '\nFROM pg_catalog.pg_collation c, pg_catalog.pg_namespace n\n' +
    'WHERE n.oid = c.collnamespace\n';
  if (!showSystem && !pattern) b.data += SYS_EXCL;
  b.data += '      AND c.collencoding IN (-1, pg_catalog.pg_char_to_encoding(pg_catalog.getdatabaseencoding()))\n';
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 'c.collname', null,
    'pg_catalog.pg_collation_is_visible(c.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of collations' });
  return true;
}

// ---------------------------------------------------------------------------
// \dn
// ---------------------------------------------------------------------------
export async function listSchemas(ctx, pattern, verbose, showSystem) {
  const b = { data: addQueryComment('Get matching schemas') };
  b.data += 'SELECT n.nspname AS "Name",\n' +
    '  pg_catalog.pg_get_userbyid(n.nspowner) AS "Owner"';
  if (verbose) {
    b.data += ',\n  ' + printACLColumn('n.nspacl');
    b.data += ",\n  pg_catalog.obj_description(n.oid, 'pg_namespace') AS \"Description\"";
  }
  b.data += '\nFROM pg_catalog.pg_namespace n\n';
  if (!showSystem && !pattern) b.data += "WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'\n";
  if (!validateSQLNamePattern(ctx, b, pattern, !showSystem && !pattern, false, null, 'n.nspname', null, null, 2).ok) return false;
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  let footers = null;
  if (pattern) {
    let q = addQueryComment('Get publications that publish this schema');
    q += 'SELECT pubname \n' +
      'FROM pg_catalog.pg_publication p\n' +
      '     JOIN pg_catalog.pg_publication_namespace pn ON p.oid = pn.pnpubid\n' +
      '     JOIN pg_catalog.pg_namespace n ON n.oid = pn.pnnspid \n' +
      `WHERE n.nspname = '${pattern}'\n` +
      'ORDER BY 1';
    const result = await PSQLexec(ctx, q);
    if (!result) return false;
    if (result.ntuples > 0) {
      footers = ['Included in publications:'];
      for (let i = 0; i < result.ntuples; i++) footers.push(`    "${result.gv(i, 0)}"`);
    }
  }
  printQueryRes(ctx, res, footers ? { title: 'List of schemas', footers } : { title: 'List of schemas' });
  return true;
}

// ---------------------------------------------------------------------------
// \dFp
// ---------------------------------------------------------------------------
export async function listTSParsers(ctx, pattern, verbose) {
  if (verbose) return listTSParsersVerbose(ctx, pattern);
  const b = { data: addQueryComment('Get matching text search parsers') };
  b.data += 'SELECT\n' +
    '  n.nspname as "Schema",\n' +
    '  p.prsname as "Name",\n' +
    "  pg_catalog.obj_description(p.oid, 'pg_ts_parser') as \"Description\"\n" +
    'FROM pg_catalog.pg_ts_parser p\n' +
    'LEFT JOIN pg_catalog.pg_namespace n ON n.oid = p.prsnamespace\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, 'n.nspname', 'p.prsname', null,
    'pg_catalog.pg_ts_parser_is_visible(p.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of text search parsers' });
  return true;
}

async function listTSParsersVerbose(ctx, pattern) {
  const b = { data: addQueryComment('Get matching text search parsers') };
  b.data += 'SELECT p.oid,\n' +
    '  n.nspname,\n' +
    '  p.prsname\n' +
    'FROM pg_catalog.pg_ts_parser p\n' +
    'LEFT JOIN pg_catalog.pg_namespace n ON n.oid = p.prsnamespace\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, 'n.nspname', 'p.prsname', null,
    'pg_catalog.pg_ts_parser_is_visible(p.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  if (res.ntuples === 0) {
    if (!ctx.quiet) {
      if (pattern) logError(ctx, `Did not find any text search parser named "${pattern}".`);
      else logError(ctx, 'Did not find any text search parsers.');
    }
    return false;
  }
  for (let i = 0; i < res.ntuples; i++) {
    if (!(await describeOneTSParser(ctx, res.gv(i, 0), res.isnull(i, 1) ? null : res.gv(i, 1), res.gv(i, 2)))) return false;
  }
  return true;
}

async function describeOneTSParser(ctx, oid, nspname, prsname) {
  let buf = addQueryComment('Get text search parser details');
  buf += `SELECT 'Start parse' AS "Method",\n` +
    '   p.prsstart::pg_catalog.regproc AS "Function",\n' +
    "   pg_catalog.obj_description(p.prsstart, 'pg_proc') as \"Description\"\n" +
    ' FROM pg_catalog.pg_ts_parser p\n' +
    ` WHERE p.oid = '${oid}'\n` +
    'UNION ALL\n' +
    "SELECT 'Get next token',\n" +
    '   p.prstoken::pg_catalog.regproc,\n' +
    "   pg_catalog.obj_description(p.prstoken, 'pg_proc')\n" +
    ' FROM pg_catalog.pg_ts_parser p\n' +
    ` WHERE p.oid = '${oid}'\n` +
    'UNION ALL\n' +
    "SELECT 'End parse',\n" +
    '   p.prsend::pg_catalog.regproc,\n' +
    "   pg_catalog.obj_description(p.prsend, 'pg_proc')\n" +
    ' FROM pg_catalog.pg_ts_parser p\n' +
    ` WHERE p.oid = '${oid}'\n` +
    'UNION ALL\n' +
    "SELECT 'Get headline',\n" +
    '   p.prsheadline::pg_catalog.regproc,\n' +
    "   pg_catalog.obj_description(p.prsheadline, 'pg_proc')\n" +
    ' FROM pg_catalog.pg_ts_parser p\n' +
    ` WHERE p.oid = '${oid}'\n` +
    'UNION ALL\n' +
    "SELECT 'Get token types',\n" +
    '   p.prslextype::pg_catalog.regproc,\n' +
    "   pg_catalog.obj_description(p.prslextype, 'pg_proc')\n" +
    ' FROM pg_catalog.pg_ts_parser p\n' +
    ` WHERE p.oid = '${oid}';`;
  let res = await PSQLexec(ctx, buf);
  if (!res) return false;
  let title = nspname ? `Text search parser "${nspname}.${prsname}"` : `Text search parser "${prsname}"`;
  printQueryRes(ctx, res, { title, defaultFooter: false });

  buf = addQueryComment('Get text search parser token types');
  buf += 'SELECT t.alias as "Token name",\n' +
    '  t.description as "Description"\n' +
    `FROM pg_catalog.ts_token_type( '${oid}'::pg_catalog.oid ) as t\n` +
    'ORDER BY 1;';
  res = await PSQLexec(ctx, buf);
  if (!res) return false;
  title = nspname ? `Token types for parser "${nspname}.${prsname}"` : `Token types for parser "${prsname}"`;
  printQueryRes(ctx, res, { title });
  return true;
}

// ---------------------------------------------------------------------------
// \dFd
// ---------------------------------------------------------------------------
export async function listTSDictionaries(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching text search dictionaries') };
  b.data += 'SELECT\n' +
    '  n.nspname as "Schema",\n' +
    '  d.dictname as "Name",\n';
  if (verbose) {
    b.data += "  ( SELECT COALESCE(nt.nspname, '(null)')::pg_catalog.text || '.' || t.tmplname FROM\n" +
      '    pg_catalog.pg_ts_template t\n' +
      '    LEFT JOIN pg_catalog.pg_namespace nt ON nt.oid = t.tmplnamespace\n' +
      '    WHERE d.dicttemplate = t.oid ) AS  "Template",\n' +
      '  d.dictinitoption as "Init options",\n';
  }
  b.data += "  pg_catalog.obj_description(d.oid, 'pg_ts_dict') as \"Description\"\n";
  b.data += 'FROM pg_catalog.pg_ts_dict d\n' +
    'LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.dictnamespace\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, 'n.nspname', 'd.dictname', null,
    'pg_catalog.pg_ts_dict_is_visible(d.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of text search dictionaries' });
  return true;
}

// ---------------------------------------------------------------------------
// \dFt
// ---------------------------------------------------------------------------
export async function listTSTemplates(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching text search templates') };
  if (verbose) {
    b.data += 'SELECT\n' +
      '  n.nspname AS "Schema",\n' +
      '  t.tmplname AS "Name",\n' +
      '  t.tmplinit::pg_catalog.regproc AS "Init",\n' +
      '  t.tmpllexize::pg_catalog.regproc AS "Lexize",\n' +
      "  pg_catalog.obj_description(t.oid, 'pg_ts_template') AS \"Description\"\n";
  } else {
    b.data += 'SELECT\n' +
      '  n.nspname AS "Schema",\n' +
      '  t.tmplname AS "Name",\n' +
      "  pg_catalog.obj_description(t.oid, 'pg_ts_template') AS \"Description\"\n";
  }
  b.data += 'FROM pg_catalog.pg_ts_template t\n' +
    'LEFT JOIN pg_catalog.pg_namespace n ON n.oid = t.tmplnamespace\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, 'n.nspname', 't.tmplname', null,
    'pg_catalog.pg_ts_template_is_visible(t.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of text search templates' });
  return true;
}

// ---------------------------------------------------------------------------
// \dF
// ---------------------------------------------------------------------------
export async function listTSConfigs(ctx, pattern, verbose) {
  if (verbose) return listTSConfigsVerbose(ctx, pattern);
  const b = { data: addQueryComment('Get matching text search configurations') };
  b.data += 'SELECT\n' +
    '   n.nspname as "Schema",\n' +
    '   c.cfgname as "Name",\n' +
    "   pg_catalog.obj_description(c.oid, 'pg_ts_config') as \"Description\"\n" +
    'FROM pg_catalog.pg_ts_config c\n' +
    'LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.cfgnamespace\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, 'n.nspname', 'c.cfgname', null,
    'pg_catalog.pg_ts_config_is_visible(c.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of text search configurations' });
  return true;
}

async function listTSConfigsVerbose(ctx, pattern) {
  const b = { data: addQueryComment('Get matching text search configurations') };
  b.data += 'SELECT c.oid, c.cfgname,\n' +
    '   n.nspname,\n' +
    '   p.prsname,\n' +
    '   np.nspname as pnspname\n' +
    'FROM pg_catalog.pg_ts_config c\n' +
    '   LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.cfgnamespace,\n' +
    ' pg_catalog.pg_ts_parser p\n' +
    '   LEFT JOIN pg_catalog.pg_namespace np ON np.oid = p.prsnamespace\n' +
    'WHERE  p.oid = c.cfgparser\n';
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, 'n.nspname', 'c.cfgname', null,
    'pg_catalog.pg_ts_config_is_visible(c.oid)', 3).ok) return false;
  b.data += 'ORDER BY 3, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  if (res.ntuples === 0) {
    if (!ctx.quiet) {
      if (pattern) logError(ctx, `Did not find any text search configuration named "${pattern}".`);
      else logError(ctx, 'Did not find any text search configurations.');
    }
    return false;
  }
  for (let i = 0; i < res.ntuples; i++) {
    if (!(await describeOneTSConfig(ctx, res.gv(i, 0), res.isnull(i, 2) ? null : res.gv(i, 2), res.gv(i, 1),
      res.isnull(i, 4) ? null : res.gv(i, 4), res.gv(i, 3)))) return false;
  }
  return true;
}

async function describeOneTSConfig(ctx, oid, nspname, cfgname, pnspname, prsname) {
  let buf = addQueryComment('Get text search configuration details');
  buf += 'SELECT\n' +
    '  ( SELECT t.alias FROM\n' +
    '    pg_catalog.ts_token_type(c.cfgparser) AS t\n' +
    '    WHERE t.tokid = m.maptokentype ) AS "Token",\n' +
    '  pg_catalog.btrim(\n' +
    '    ARRAY( SELECT mm.mapdict::pg_catalog.regdictionary\n' +
    '           FROM pg_catalog.pg_ts_config_map AS mm\n' +
    '           WHERE mm.mapcfg = m.mapcfg AND mm.maptokentype = m.maptokentype\n' +
    '           ORDER BY mapcfg, maptokentype, mapseqno\n' +
    '    ) :: pg_catalog.text,\n' +
    "  '{}') AS \"Dictionaries\"\n" +
    'FROM pg_catalog.pg_ts_config AS c, pg_catalog.pg_ts_config_map AS m\n' +
    `WHERE c.oid = '${oid}' AND m.mapcfg = c.oid\n` +
    'GROUP BY m.mapcfg, m.maptokentype, c.cfgparser\n' +
    'ORDER BY 1;';
  const res = await PSQLexec(ctx, buf);
  if (!res) return false;
  let title = nspname ? `Text search configuration "${nspname}.${cfgname}"` : `Text search configuration "${cfgname}"`;
  title += pnspname ? `\nParser: "${pnspname}.${prsname}"` : `\nParser: "${prsname}"`;
  printQueryRes(ctx, res, { title, defaultFooter: false });
  return true;
}

// ---------------------------------------------------------------------------
// \dew \des \deu \det
// ---------------------------------------------------------------------------
function optionsColumn(col) {
  return `CASE WHEN ${col} IS NULL THEN '' ELSE ` +
    "  '(' || pg_catalog.array_to_string(ARRAY(SELECT " +
    "  pg_catalog.quote_ident(option_name) ||  ' ' || " +
    '  pg_catalog.quote_literal(option_value)  FROM ' +
    `  pg_catalog.pg_options_to_table(${col})),  ', ') || ')' ` +
    '  END AS "FDW options"';
}

export async function listForeignDataWrappers(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching foreign-data wrappers') };
  b.data += 'SELECT fdw.fdwname AS "Name",\n' +
    '  pg_catalog.pg_get_userbyid(fdw.fdwowner) AS "Owner",\n' +
    '  fdw.fdwhandler::pg_catalog.regproc AS "Handler",\n' +
    '  fdw.fdwvalidator::pg_catalog.regproc AS "Validator"';
  if (verbose) {
    b.data += ',\n  ' + printACLColumn('fdwacl');
    b.data += ',\n ' + optionsColumn('fdwoptions') + ',\n  d.description AS "Description" ';
  }
  b.data += '\nFROM pg_catalog.pg_foreign_data_wrapper fdw\n';
  if (verbose) {
    b.data += 'LEFT JOIN pg_catalog.pg_description d\n' +
      '       ON d.classoid = fdw.tableoid AND d.objoid = fdw.oid AND d.objsubid = 0\n';
  }
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'fdwname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of foreign-data wrappers' });
  return true;
}

export async function listForeignServers(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching foreign servers') };
  b.data += 'SELECT s.srvname AS "Name",\n' +
    '  pg_catalog.pg_get_userbyid(s.srvowner) AS "Owner",\n' +
    '  f.fdwname AS "Foreign-data wrapper"';
  if (verbose) {
    b.data += ',\n  ' + printACLColumn('s.srvacl');
    b.data += ',\n' +
      '  s.srvtype AS "Type",\n' +
      '  s.srvversion AS "Version",\n' +
      '  ' + optionsColumn('srvoptions') + ',\n' +
      '  d.description AS "Description"';
  }
  b.data += '\nFROM pg_catalog.pg_foreign_server s\n' +
    '     JOIN pg_catalog.pg_foreign_data_wrapper f ON f.oid=s.srvfdw\n';
  if (verbose) {
    b.data += 'LEFT JOIN pg_catalog.pg_description d\n       ' +
      'ON d.classoid = s.tableoid AND d.objoid = s.oid AND d.objsubid = 0\n';
  }
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 's.srvname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of foreign servers' });
  return true;
}

export async function listUserMappings(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching user mappings') };
  b.data += 'SELECT um.srvname AS "Server",\n' +
    '  um.usename AS "User name"';
  if (verbose) b.data += ',\n ' + optionsColumn('umoptions');
  b.data += '\nFROM pg_catalog.pg_user_mappings um\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'um.srvname', 'um.usename', null, 1).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of user mappings' });
  return true;
}

export async function listForeignTables(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching foreign tables') };
  b.data += 'SELECT n.nspname AS "Schema",\n' +
    '  c.relname AS "Table",\n' +
    '  s.srvname AS "Server"';
  if (verbose) b.data += ',\n ' + optionsColumn('ftoptions') + ',\n  d.description AS "Description"';
  b.data += '\nFROM pg_catalog.pg_foreign_table ft\n' +
    '  INNER JOIN pg_catalog.pg_class c ON c.oid = ft.ftrelid\n' +
    '  INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n' +
    '  INNER JOIN pg_catalog.pg_foreign_server s ON s.oid = ft.ftserver\n';
  if (verbose) {
    b.data += '   LEFT JOIN pg_catalog.pg_description d\n' +
      '          ON d.classoid = c.tableoid AND d.objoid = c.oid AND d.objsubid = 0\n';
  }
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, 'n.nspname', 'c.relname', null,
    'pg_catalog.pg_table_is_visible(c.oid)', 3).ok) return false;
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of foreign tables' });
  return true;
}

// ---------------------------------------------------------------------------
// \dx, \dx+
// ---------------------------------------------------------------------------
export async function listExtensions(ctx, pattern) {
  const b = { data: addQueryComment('Get matching installed extensions') };
  b.data += 'SELECT e.extname AS "Name", e.extversion AS "Version", ae.default_version AS "Default version",' +
    'n.nspname AS "Schema", d.description AS "Description"\n' +
    'FROM pg_catalog.pg_extension e ' +
    'LEFT JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace ' +
    'LEFT JOIN pg_catalog.pg_description d ON d.objoid = e.oid ' +
    "AND d.classoid = 'pg_catalog.pg_extension'::pg_catalog.regclass " +
    'LEFT JOIN pg_catalog.pg_available_extensions() ae(name, default_version, comment) ON ae.name = e.extname\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'e.extname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of installed extensions' });
  return true;
}

export async function listExtensionContents(ctx, pattern) {
  const b = { data: addQueryComment('Get matching installed extensions') };
  b.data += 'SELECT e.extname, e.oid\n' +
    'FROM pg_catalog.pg_extension e\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'e.extname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  if (res.ntuples === 0) {
    if (!ctx.quiet) {
      if (pattern) logError(ctx, `Did not find any extension named "${pattern}".`);
      else logError(ctx, 'Did not find any extensions.');
    }
    return false;
  }
  for (let i = 0; i < res.ntuples; i++) {
    if (!(await listOneExtensionContents(ctx, res.gv(i, 0), res.gv(i, 1)))) return false;
  }
  return true;
}

async function listOneExtensionContents(ctx, extname, oid) {
  let buf = addQueryComment("Get installed extension's contents");
  buf += 'SELECT pg_catalog.pg_describe_object(classid, objid, 0) AS "Object description"\n' +
    'FROM pg_catalog.pg_depend\n' +
    `WHERE refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass AND refobjid = '${oid}' AND deptype = 'e'\n` +
    'ORDER BY 1;';
  const res = await PSQLexec(ctx, buf);
  if (!res) return false;
  printQueryRes(ctx, res, { title: `Objects in extension "${extname}"` });
  return true;
}

// ---------------------------------------------------------------------------
// \dRp, \dRp+, \dRs
// ---------------------------------------------------------------------------
export async function listPublications(ctx, pattern) {
  const b = { data: addQueryComment('Get matching publications') };
  b.data += 'SELECT pubname AS "Name",\n' +
    '  pg_catalog.pg_get_userbyid(pubowner) AS "Owner",\n' +
    '  puballtables AS "All tables"';
  b.data += ',\n  puballsequences AS "All sequences"';
  b.data += ',\n  pubinsert AS "Inserts",\n' +
    '  pubupdate AS "Updates",\n' +
    '  pubdelete AS "Deletes"';
  b.data += ',\n  pubtruncate AS "Truncates"';
  b.data += ",\n (CASE pubgencols\n" +
    "    WHEN 'n' THEN 'none'\n" +
    "    WHEN 's' THEN 'stored'\n" +
    '   END) AS "Generated columns"';
  b.data += ',\n  pubviaroot AS "Via root"';
  b.data += '\nFROM pg_catalog.pg_publication\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'pubname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of publications' });
  return true;
}

async function addFooterToPublicationDesc(ctx, query, footermsg, asSchema, cont) {
  const res = await PSQLexec(ctx, query);
  if (!res) return false;
  if (res.ntuples > 0) cont.addFooter(footermsg);
  for (let i = 0; i < res.ntuples; i++) {
    let f;
    if (asSchema) {
      f = `    "${res.gv(i, 0)}"`;
    } else {
      f = `    "${res.gv(i, 0)}.${res.gv(i, 1)}"`;
      if (!res.isnull(i, 3)) f += ` (${res.gv(i, 3)})`;
      if (!res.isnull(i, 2)) f += ` WHERE ${res.gv(i, 2)}`;
    }
    cont.addFooter(f);
  }
  return true;
}

export async function describePublications(ctx, pattern) {
  const b = { data: addQueryComment('Get details about matching publications') };
  b.data += 'SELECT oid, pubname,\n' +
    '  pg_catalog.pg_get_userbyid(pubowner) AS owner,\n' +
    '  puballtables';
  b.data += ', puballsequences';
  b.data += ', pubinsert, pubupdate, pubdelete';
  b.data += ', pubtruncate';
  b.data += ", (CASE pubgencols\n" +
    "    WHEN 'n' THEN 'none'\n" +
    "    WHEN 's' THEN 'stored'\n" +
    '   END) AS "Generated columns"\n';
  b.data += ', pubviaroot';
  b.data += ", pg_catalog.obj_description(oid, 'pg_publication')";
  b.data += '\nFROM pg_catalog.pg_publication\n';
  if (!validateSQLNamePattern(ctx, b, pattern, false, false, null, 'pubname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  if (res.ntuples === 0) {
    if (!ctx.quiet) {
      if (pattern) logError(ctx, `Did not find any publication named "${pattern}".`);
      else logError(ctx, 'Did not find any publications.');
    }
    return false;
  }
  for (let i = 0; i < res.ntuples; i++) {
    const pubid = res.gv(i, 0);
    const pubname = res.gv(i, 1);
    const puballtables = res.gv(i, 3) === 't';
    const cont = new TableContent(`Publication ${pubname}`);
    cont.defaultFooter = true;
    for (const h of ['Owner', 'All tables', 'All sequences', 'Inserts', 'Updates', 'Deletes',
      'Truncates', 'Generated columns', 'Via root', 'Description']) cont.addHeader(h);
    for (const j of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) cont.addCell(res.gv(i, j));
    if (!puballtables) {
      let q = addQueryComment('Get tables published by this publication');
      q += 'SELECT n.nspname, c.relname';
      q += ', pg_catalog.pg_get_expr(pr.prqual, c.oid)';
      q += ', (CASE WHEN pr.prattrs IS NOT NULL THEN\n' +
        '     pg_catalog.array_to_string(' +
        '      ARRAY(SELECT attname\n' +
        '              FROM\n' +
        '                pg_catalog.generate_series(0, pg_catalog.array_upper(pr.prattrs::pg_catalog.int2[], 1)) s,\n' +
        '                pg_catalog.pg_attribute\n' +
        "        WHERE attrelid = c.oid AND attnum = prattrs[s]), ', ')\n" +
        '       ELSE NULL END)';
      q += '\nFROM pg_catalog.pg_class c,\n' +
        '     pg_catalog.pg_namespace n,\n' +
        '     pg_catalog.pg_publication_rel pr\n' +
        'WHERE c.relnamespace = n.oid\n' +
        '  AND c.oid = pr.prrelid\n' +
        `  AND pr.prpubid = '${pubid}'\n`;
      q += '  AND NOT pr.prexcept\n';
      q += 'ORDER BY 1,2';
      if (!(await addFooterToPublicationDesc(ctx, q, 'Tables:', false, cont))) return false;
      q = addQueryComment('Get schemas published by this publication');
      q += 'SELECT n.nspname\n' +
        'FROM pg_catalog.pg_namespace n\n' +
        '     JOIN pg_catalog.pg_publication_namespace pn ON n.oid = pn.pnnspid\n' +
        `WHERE pn.pnpubid = '${pubid}'\n` +
        'ORDER BY 1';
      if (!(await addFooterToPublicationDesc(ctx, q, 'Tables from schemas:', true, cont))) return false;
    } else {
      let q = addQueryComment('Get tables excluded by this publication');
      q += "SELECT n.nspname || '.' || c.relname\n" +
        'FROM pg_catalog.pg_class c\n' +
        '     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n' +
        '     JOIN pg_catalog.pg_publication_rel pr ON c.oid = pr.prrelid\n' +
        `WHERE pr.prpubid = '${pubid}' AND pr.prexcept\n` +
        'ORDER BY 1';
      if (!(await addFooterToPublicationDesc(ctx, q, 'Except tables:', true, cont))) return false;
    }
    printTableC(ctx, cont);
  }
  return true;
}

export async function describeSubscriptions(ctx, pattern, verbose) {
  const b = { data: addQueryComment('Get matching subscriptions') };
  b.data += 'SELECT subname AS "Name"\n' +
    ',  pg_catalog.pg_get_userbyid(subowner) AS "Owner"\n' +
    ',  subenabled AS "Enabled"\n' +
    ',  subpublications AS "Publication"\n';
  if (verbose) {
    b.data += ', subbinary AS "Binary"\n';
    b.data += ', (CASE substream\n' +
      "    WHEN 'f' THEN 'off'\n" +
      "    WHEN 't' THEN 'on'\n" +
      "    WHEN 'p' THEN 'parallel'\n" +
      '   END) AS "Streaming"\n';
    b.data += ', subtwophasestate AS "Two-phase commit"\n' +
      ', subdisableonerr AS "Disable on error"\n';
    b.data += ', suborigin AS "Origin"\n' +
      ', subpasswordrequired AS "Password required"\n' +
      ', subrunasowner AS "Run as owner?"\n';
    b.data += ', subfailover AS "Failover"\n';
    b.data += ', (select srvname from pg_catalog.pg_foreign_server where oid=subserver) AS "Server"\n';
    b.data += ', subretaindeadtuples AS "Retain dead tuples"\n';
    b.data += ', submaxretention AS "Max retention duration"\n';
    b.data += ', subretentionactive AS "Retention active"\n';
    b.data += ',  subsynccommit AS "Synchronous commit"\n' +
      ',  subconninfo AS "Conninfo"\n';
    b.data += ', subwalrcvtimeout AS "Receiver timeout"\n';
    b.data += ', subskiplsn AS "Skip LSN"\n';
    b.data += ",  pg_catalog.obj_description(oid, 'pg_subscription') AS \"Description\"\n";
  }
  b.data += 'FROM pg_catalog.pg_subscription\n' +
    'WHERE subdbid = (SELECT oid\n' +
    '                 FROM pg_catalog.pg_database\n' +
    '                 WHERE datname = pg_catalog.current_database())';
  if (!validateSQLNamePattern(ctx, b, pattern, true, false, null, 'subname', null, null, 1).ok) return false;
  b.data += 'ORDER BY 1;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of subscriptions' });
  return true;
}

// ---------------------------------------------------------------------------
// \dAc \dAf \dAo \dAp
// ---------------------------------------------------------------------------
export async function listOperatorClasses(ctx, amPattern, typePattern, verbose) {
  const b = { data: addQueryComment('Get matching operator classes') };
  let haveWhere = false;
  b.data += 'SELECT\n' +
    '  am.amname AS "AM",\n' +
    '  pg_catalog.format_type(c.opcintype, NULL) AS "Input type",\n' +
    '  CASE\n' +
    '    WHEN c.opckeytype <> 0 AND c.opckeytype <> c.opcintype\n' +
    '    THEN pg_catalog.format_type(c.opckeytype, NULL)\n' +
    '    ELSE NULL\n' +
    '  END AS "Storage type",\n' +
    '  CASE\n' +
    '    WHEN pg_catalog.pg_opclass_is_visible(c.oid)\n' +
    "    THEN pg_catalog.format('%I', c.opcname)\n" +
    "    ELSE pg_catalog.format('%I.%I', n.nspname, c.opcname)\n" +
    '  END AS "Operator class",\n' +
    '  (CASE WHEN c.opcdefault\n' +
    "    THEN 'yes'\n" +
    "    ELSE 'no'\n" +
    '  END) AS "Default?"';
  if (verbose) {
    b.data += ',\n  CASE\n' +
      '    WHEN pg_catalog.pg_opfamily_is_visible(of.oid)\n' +
      "    THEN pg_catalog.format('%I', of.opfname)\n" +
      "    ELSE pg_catalog.format('%I.%I', ofn.nspname, of.opfname)\n" +
      '  END AS "Operator family",\n' +
      ' pg_catalog.pg_get_userbyid(c.opcowner) AS "Owner"\n';
  }
  b.data += '\nFROM pg_catalog.pg_opclass c\n' +
    '  LEFT JOIN pg_catalog.pg_am am on am.oid = c.opcmethod\n' +
    '  LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.opcnamespace\n' +
    '  LEFT JOIN pg_catalog.pg_type t ON t.oid = c.opcintype\n' +
    '  LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace\n';
  if (verbose) {
    b.data += '  LEFT JOIN pg_catalog.pg_opfamily of ON of.oid = c.opcfamily\n' +
      '  LEFT JOIN pg_catalog.pg_namespace ofn ON ofn.oid = of.opfnamespace\n';
  }
  if (amPattern) {
    const v = validateSQLNamePattern(ctx, b, amPattern, false, false, null, 'am.amname', null, null, 1);
    haveWhere = v.added;
    if (!v.ok) return false;
  }
  if (typePattern) {
    if (!validateSQLNamePattern(ctx, b, typePattern, haveWhere, false, 'tn.nspname', 't.typname',
      'pg_catalog.format_type(t.oid, NULL)', 'pg_catalog.pg_type_is_visible(t.oid)', 3).ok) return false;
  }
  b.data += 'ORDER BY 1, 2, 4;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of operator classes' });
  return true;
}

export async function listOperatorFamilies(ctx, amPattern, typePattern, verbose) {
  const b = { data: addQueryComment('Get matching operator families') };
  let haveWhere = false;
  b.data += 'SELECT\n' +
    '  am.amname AS "AM",\n' +
    '  CASE\n' +
    '    WHEN pg_catalog.pg_opfamily_is_visible(f.oid)\n' +
    "    THEN pg_catalog.format('%I', f.opfname)\n" +
    "    ELSE pg_catalog.format('%I.%I', n.nspname, f.opfname)\n" +
    '  END AS "Operator family",\n' +
    '  (SELECT\n' +
    "     pg_catalog.string_agg(pg_catalog.format_type(oc.opcintype, NULL), ', ')\n" +
    '   FROM pg_catalog.pg_opclass oc\n' +
    '   WHERE oc.opcfamily = f.oid) "Applicable types"';
  if (verbose) b.data += ',\n  pg_catalog.pg_get_userbyid(f.opfowner) AS "Owner"\n';
  b.data += '\nFROM pg_catalog.pg_opfamily f\n' +
    '  LEFT JOIN pg_catalog.pg_am am on am.oid = f.opfmethod\n' +
    '  LEFT JOIN pg_catalog.pg_namespace n ON n.oid = f.opfnamespace\n';
  if (amPattern) {
    const v = validateSQLNamePattern(ctx, b, amPattern, false, false, null, 'am.amname', null, null, 1);
    haveWhere = v.added;
    if (!v.ok) return false;
  }
  if (typePattern) {
    b.data += `  ${haveWhere ? 'AND' : 'WHERE'} EXISTS (\n` +
      '    SELECT 1\n' +
      '    FROM pg_catalog.pg_type t\n' +
      '    JOIN pg_catalog.pg_opclass oc ON oc.opcintype = t.oid\n' +
      '    LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace\n' +
      '    WHERE oc.opcfamily = f.oid\n';
    if (!validateSQLNamePattern(ctx, b, typePattern, true, false, 'tn.nspname', 't.typname',
      'pg_catalog.format_type(t.oid, NULL)', 'pg_catalog.pg_type_is_visible(t.oid)', 3).ok) return false;
    b.data += '  )\n';
  }
  b.data += 'ORDER BY 1, 2;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of operator families' });
  return true;
}

export async function listOpFamilyOperators(ctx, amPattern, familyPattern, verbose) {
  const b = { data: addQueryComment('Get operators of matching operator families') };
  let haveWhere = false;
  b.data += 'SELECT\n' +
    '  am.amname AS "AM",\n' +
    '  CASE\n' +
    '    WHEN pg_catalog.pg_opfamily_is_visible(of.oid)\n' +
    "    THEN pg_catalog.format('%I', of.opfname)\n" +
    "    ELSE pg_catalog.format('%I.%I', nsf.nspname, of.opfname)\n" +
    '  END AS "Operator family",\n' +
    '  o.amopopr::pg_catalog.regoperator AS "Operator"\n,' +
    '  o.amopstrategy AS "Strategy",\n' +
    '  CASE o.amoppurpose\n' +
    "    WHEN 'o' THEN 'ordering'\n" +
    "    WHEN 's' THEN 'search'\n" +
    '  END AS "Purpose"\n';
  if (verbose) {
    b.data += ', ofs.opfname AS "Sort opfamily",\n' +
      '  CASE\n' +
      "    WHEN p.proleakproof THEN 'yes'\n" +
      "    ELSE 'no'\n" +
      '  END AS "Leakproof?"\n';
  }
  b.data += 'FROM pg_catalog.pg_amop o\n' +
    '  LEFT JOIN pg_catalog.pg_opfamily of ON of.oid = o.amopfamily\n' +
    '  LEFT JOIN pg_catalog.pg_am am ON am.oid = of.opfmethod AND am.oid = o.amopmethod\n' +
    '  LEFT JOIN pg_catalog.pg_namespace nsf ON of.opfnamespace = nsf.oid\n';
  if (verbose) {
    b.data += '  LEFT JOIN pg_catalog.pg_opfamily ofs ON ofs.oid = o.amopsortfamily\n' +
      '  LEFT JOIN pg_catalog.pg_operator op ON op.oid = o.amopopr\n' +
      '  LEFT JOIN pg_catalog.pg_proc p ON p.oid = op.oprcode\n';
  }
  if (amPattern) {
    const v = validateSQLNamePattern(ctx, b, amPattern, false, false, null, 'am.amname', null, null, 1);
    haveWhere = v.added;
    if (!v.ok) return false;
  }
  if (familyPattern) {
    if (!validateSQLNamePattern(ctx, b, familyPattern, haveWhere, false, 'nsf.nspname', 'of.opfname', null, null, 3).ok) return false;
  }
  b.data += 'ORDER BY 1, 2,\n' +
    '  o.amoplefttype = o.amoprighttype DESC,\n' +
    '  pg_catalog.format_type(o.amoplefttype, NULL),\n' +
    '  pg_catalog.format_type(o.amoprighttype, NULL),\n' +
    '  o.amopstrategy;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of operators of operator families' });
  return true;
}

export async function listOpFamilyFunctions(ctx, amPattern, familyPattern, verbose) {
  const b = { data: addQueryComment('Get support functions of matching operator families') };
  let haveWhere = false;
  b.data += 'SELECT\n' +
    '  am.amname AS "AM",\n' +
    '  CASE\n' +
    '    WHEN pg_catalog.pg_opfamily_is_visible(of.oid)\n' +
    "    THEN pg_catalog.format('%I', of.opfname)\n" +
    "    ELSE pg_catalog.format('%I.%I', ns.nspname, of.opfname)\n" +
    '  END AS "Operator family",\n' +
    '  pg_catalog.format_type(ap.amproclefttype, NULL) AS "Registered left type",\n' +
    '  pg_catalog.format_type(ap.amprocrighttype, NULL) AS "Registered right type",\n' +
    '  ap.amprocnum AS "Number"\n';
  if (!verbose) b.data += ', p.proname AS "Function"\n';
  else b.data += ', ap.amproc::pg_catalog.regprocedure AS "Function"\n';
  b.data += 'FROM pg_catalog.pg_amproc ap\n' +
    '  LEFT JOIN pg_catalog.pg_opfamily of ON of.oid = ap.amprocfamily\n' +
    '  LEFT JOIN pg_catalog.pg_am am ON am.oid = of.opfmethod\n' +
    '  LEFT JOIN pg_catalog.pg_namespace ns ON of.opfnamespace = ns.oid\n' +
    '  LEFT JOIN pg_catalog.pg_proc p ON ap.amproc = p.oid\n';
  if (amPattern) {
    const v = validateSQLNamePattern(ctx, b, amPattern, false, false, null, 'am.amname', null, null, 1);
    haveWhere = v.added;
    if (!v.ok) return false;
  }
  if (familyPattern) {
    if (!validateSQLNamePattern(ctx, b, familyPattern, haveWhere, false, 'ns.nspname', 'of.opfname', null, null, 3).ok) return false;
  }
  b.data += 'ORDER BY 1, 2,\n' +
    '  ap.amproclefttype = ap.amprocrighttype DESC,\n' +
    '  3, 4, 5;';
  const res = await PSQLexec(ctx, b.data);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'List of support functions of operator families' });
  return true;
}

// ---------------------------------------------------------------------------
// \dl, \lo_list
// ---------------------------------------------------------------------------
export async function listLargeObjects(ctx, verbose) {
  let buf = addQueryComment('Get large objects');
  buf += 'SELECT oid as "ID",\n' +
    '  pg_catalog.pg_get_userbyid(lomowner) as "Owner",\n  ';
  if (verbose) {
    buf += printACLColumn('lomacl');
    buf += ',\n  ';
  }
  buf += "pg_catalog.obj_description(oid, 'pg_largeobject') as \"Description\"\n" +
    'FROM pg_catalog.pg_largeobject_metadata\n' +
    'ORDER BY oid';
  const res = await PSQLexec(ctx, buf);
  if (!res) return false;
  printQueryRes(ctx, res, { title: 'Large objects' });
  return true;
}

// ---------------------------------------------------------------------------
// \sf[+] and \sv[+]  (command.c: exec_command_sf_sv, lookup_object_oid,
// get_create_object_cmd, print_with_linenumbers)
// ---------------------------------------------------------------------------

function echoHidden(ctx, query) {
  if (ctx.echoHidden && ctx.echoHidden !== 'off') {
    ctx.out('/**** INTERNAL QUERY ****/\n' + query + '\n/************************/\n\n');
    if (ctx.echoHidden === 'noexec') return false;
  }
  return true;
}

// minimal_error_message: just the primary error
function minimalErrorMessage(ctx, r) {
  const e = r && r.error;
  const sev = e && e.severity ? e.severity : 'ERROR';
  const msg = e && e.message !== undefined ? e.message : '(not available)';
  logError(ctx, `${sev}:  ${msg}`);
}

function singleTuples(r) {
  if (!r || r.error) return null;
  const t = (r.results || []).filter((x) => x.kind === 'tuples');
  if (t.length !== 1 && t.length === 0) return null;
  const res = new PGresult(t[t.length - 1]);
  return res.ntuples === 1 ? res : null;
}

function parsePGArray(atext) {
  if (atext.length < 2 || atext[0] !== '{' || atext[atext.length - 1] !== '}') return null;
  const items = [];
  let i = 1;
  while (atext[i] !== '}') {
    if (i >= atext.length) return null;
    let cur = '';
    while (atext[i] !== '}' && atext[i] !== ',') {
      if (i >= atext.length) return null;
      if (atext[i] !== '"') cur += atext[i++];
      else {
        i++;
        while (atext[i] !== '"') {
          if (i >= atext.length) return null;
          if (atext[i] === '\\') {
            i++;
            if (i >= atext.length) return null;
          }
          cur += atext[i++];
        }
        i++;
      }
    }
    items.push(cur);
    if (atext[i] === ',') i++;
  }
  if (i + 1 !== atext.length) return null;
  return items;
}

function appendReloptionsArray(reloptions, prefix) {
  const options = parsePGArray(reloptions);
  if (!options) return null;
  let out = '';
  options.forEach((option, i) => {
    const sep = option.indexOf('=');
    const name = sep >= 0 ? option.slice(0, sep) : option;
    const value = sep >= 0 ? option.slice(sep + 1) : '';
    if (i > 0) out += ', ';
    out += `${prefix}${fmtId(name)}=`;
    if (fmtId(value) === value) out += value;
    else out += literal(value);
  });
  return out;
}

async function lookupObjectOid(ctx, isFunc, desc) {
  let q;
  if (isFunc) {
    q = addQueryComment("Get function's OID");
    q += 'SELECT ' + literal(desc) + `::pg_catalog.${desc.includes('(') ? 'regprocedure' : 'regproc'}::pg_catalog.oid`;
  } else {
    q = addQueryComment("Get view's OID");
    q += 'SELECT ' + literal(desc) + '::pg_catalog.regclass::pg_catalog.oid';
  }
  if (!echoHidden(ctx, q)) return null;
  const r = await ctx.exec(q);
  const res = singleTuples(r);
  if (!res) {
    minimalErrorMessage(ctx, r);
    return null;
  }
  return res.gv(0, 0);
}

async function getCreateObjectCmd(ctx, isFunc, oid) {
  let q;
  if (isFunc) {
    q = addQueryComment("Get function's definition");
    q += `SELECT pg_catalog.pg_get_functiondef(${oid})`;
  } else {
    q = addQueryComment("Get view's definition and details");
    q += 'SELECT nspname, relname, relkind, ' +
      'pg_catalog.pg_get_viewdef(c.oid, true), ' +
      "pg_catalog.array_remove(pg_catalog.array_remove(c.reloptions,'check_option=local'),'check_option=cascaded') AS reloptions, " +
      "CASE WHEN 'check_option=local' = ANY (c.reloptions) THEN 'LOCAL'::text " +
      "WHEN 'check_option=cascaded' = ANY (c.reloptions) THEN 'CASCADED'::text ELSE NULL END AS checkoption " +
      'FROM pg_catalog.pg_class c ' +
      'LEFT JOIN pg_catalog.pg_namespace n ' +
      `ON c.relnamespace = n.oid WHERE c.oid = ${oid}`;
  }
  if (!echoHidden(ctx, q)) return null;
  const r = await ctx.exec(q);
  const res = singleTuples(r);
  if (!res) {
    minimalErrorMessage(ctx, r);
    return null;
  }
  let buf = '';
  let ok = true;
  if (isFunc) {
    buf += res.gv(0, 0);
  } else {
    const nspname = res.gv(0, 0), relname = res.gv(0, 1), relkind = res.gv(0, 2),
      viewdef = res.gv(0, 3), reloptions = res.gv(0, 4), checkoption = res.gv(0, 5);
    if (relkind.charAt(0) === RELKIND_VIEW) buf += 'CREATE OR REPLACE VIEW ';
    else {
      logError(ctx, `"${nspname}.${relname}" is not a view`);
      ok = false;
    }
    buf += `${fmtId(nspname)}.`;
    buf += fmtId(relname);
    if (reloptions && reloptions.length > 2) {
      buf += '\n WITH (';
      const ro = appendReloptionsArray(reloptions, '');
      if (ro === null) {
        logError(ctx, 'could not parse reloptions array');
        ok = false;
      } else buf += ro;
      buf += ')';
    }
    buf += ` AS\n${viewdef}`;
    if (buf.endsWith(';')) buf = buf.slice(0, -1);
    if (checkoption && checkoption !== '') buf += `\n WITH ${checkoption} CHECK OPTION`;
  }
  if (buf.length > 0 && !buf.endsWith('\n')) buf += '\n';
  return ok ? buf : null;
}

function printWithLinenumbers(text, isFunc) {
  let inHeader = isFunc;
  let lineno = 0;
  let out = '';
  let pos = 0;
  while (pos < text.length) {
    const rest = text.slice(pos);
    if (inHeader && (rest.startsWith('AS ') || rest.startsWith('BEGIN ') || rest.startsWith('RETURN '))) inHeader = false;
    if (!inHeader) lineno++;
    const eol = text.indexOf('\n', pos);
    const line = eol >= 0 ? text.slice(pos, eol) : text.slice(pos);
    if (inHeader) out += `        ${line}\n`;
    else out += `${String(lineno).padEnd(7)} ${line}\n`;
    if (eol < 0) break;
    pos = eol + 1;
  }
  return out;
}

// \sf, \sf+, \sv, \sv+.  cmd is the command name ('sf', 'sf+', 'sv', 'sv+'), objDesc
// the whole-line argument (or null).  Returns true on success.
export async function showFunctionOrView(ctx, cmd, objDesc, isFunc) {
  if (isFunc === undefined) isFunc = cmd.startsWith('sf');
  const showLinenumbers = cmd.includes('+');
  if (objDesc === null || objDesc === undefined) {
    logError(ctx, isFunc ? 'function name is required' : 'view name is required');
    return false;
  }
  const oid = await lookupObjectOid(ctx, isFunc, objDesc);
  if (oid === null) return false;
  const buf = await getCreateObjectCmd(ctx, isFunc, oid);
  if (buf === null) return false;
  ctx.out(showLinenumbers ? printWithLinenumbers(buf, isFunc) : buf);
  return true;
}

export const execSf = (ctx, cmd, desc) => showFunctionOrView(ctx, cmd, desc, true);
export const execSv = (ctx, cmd, desc) => showFunctionOrView(ctx, cmd, desc, false);

// ---------------------------------------------------------------------------
// command.c dispatch helpers (exec_command_d / exec_command_dfo / exec_command_list /
// exec_command_z), so callers can route \d* exactly like psql.
//   cmd:     the backslash command name without the backslash, e.g. 'dt+', 'dfS', 'd'
//   nextArg: () => next OT_NORMAL argument (string) or null
// Returns 'ok' | 'error' | 'unknown' (PSQL_CMD_UNKNOWN: caller prints the
// "invalid command" message).
// ---------------------------------------------------------------------------
function withExpanded(ctx, on) {
  if (!on) return ctx;
  return Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
    popt: Object.assign({}, ctx.popt, { expanded: 'on' }),
  });
}

export async function execCommandD(ctx, cmd, nextArg) {
  const pattern = nextArg();
  const v = cmd.includes('+');
  const s = cmd.includes('S');
  const c = withExpanded(ctx, cmd.length > 1 && cmd.slice(2).includes('x'));
  let success = true;
  let unknown = false;
  const c1 = cmd.charAt(1);
  const c2 = cmd.charAt(2);
  const dfo = async () => {
    const args = [];
    if (pattern) {
      for (;;) {
        const ap = nextArg();
        if (ap === null || ap === undefined) break;
        args.push(ap);
        if (args.length >= 100) break;
      }
    }
    if (c1 === 'f') return describeFunctions(c, cmd.slice(2), pattern, args, v, s);
    return describeOperators(c, pattern, args, v, s);
  };
  switch (c1) {
    case '':
    case '+':
    case 'S':
      if (pattern) success = await describeTableDetails(c, pattern, v, s);
      else success = await listTables(c, 'tvmsE', null, v, s);
      break;
    case 'A': {
      let pattern2 = null;
      if (pattern && c2 !== '' && c2 !== '+' && c2 !== 'x') pattern2 = nextArg();
      switch (c2) {
        case '': case '+': case 'x': success = await describeAccessMethods(c, pattern, v); break;
        case 'c': success = await listOperatorClasses(c, pattern, pattern2, v); break;
        case 'f': success = await listOperatorFamilies(c, pattern, pattern2, v); break;
        case 'o': success = await listOpFamilyOperators(c, pattern, pattern2, v); break;
        case 'p': success = await listOpFamilyFunctions(c, pattern, pattern2, v); break;
        default: unknown = true;
      }
      break;
    }
    case 'a': success = await describeAggregates(c, pattern, v, s); break;
    case 'b': success = await describeTablespaces(c, pattern, v); break;
    case 'c':
      if (cmd.startsWith('dconfig')) success = await describeConfigurationParameters(c, pattern, v, s);
      else success = await listConversions(c, pattern, v, s);
      break;
    case 'C': success = await listCasts(c, pattern, v); break;
    case 'd':
      if (cmd.startsWith('ddp')) success = await listDefaultACLs(c, pattern);
      else success = await objectDescription(c, pattern, s);
      break;
    case 'D': success = await listDomains(c, pattern, v, s); break;
    case 'f':
      if ('+Sanptwx'.includes(c2) || c2 === '') success = await dfo();
      else unknown = true;
      break;
    case 'g': success = await describeRoles(c, pattern, v, s); break;
    case 'l': success = await listLargeObjects(c, v); break;
    case 'L': success = await listLanguages(c, pattern, v, s); break;
    case 'n': success = await listSchemas(c, pattern, v, s); break;
    case 'o': success = await dfo(); break;
    case 'O': success = await listCollations(c, pattern, v, s); break;
    case 'p': success = await permissionsList(c, pattern, s); break;
    case 'P':
      if (c2 === '' || '+tinx'.includes(c2)) success = await listPartitionedTables(c, cmd.slice(2), pattern, v);
      else unknown = true;
      break;
    case 'T': success = await describeTypes(c, pattern, v, s); break;
    case 't': case 'v': case 'm': case 'i': case 's': case 'E':
      success = await listTables(c, cmd.slice(1), pattern, v, s);
      break;
    case 'r':
      if (c2 === 'd' && cmd.charAt(3) === 's') {
        const pattern2 = pattern ? nextArg() : null;
        success = await listDbRoleSettings(c, pattern, pattern2);
      } else if (c2 === 'g') success = await describeRoleGrants(c, pattern, s);
      else unknown = true;
      break;
    case 'R':
      if (c2 === 'p') success = v ? await describePublications(c, pattern) : await listPublications(c, pattern);
      else if (c2 === 's') success = await describeSubscriptions(c, pattern, v);
      else unknown = true;
      break;
    case 'u': success = await describeRoles(c, pattern, v, s); break;
    case 'F':
      switch (c2) {
        case '': case '+': case 'x': success = await listTSConfigs(c, pattern, v); break;
        case 'p': success = await listTSParsers(c, pattern, v); break;
        case 'd': success = await listTSDictionaries(c, pattern, v); break;
        case 't': success = await listTSTemplates(c, pattern, v); break;
        default: unknown = true;
      }
      break;
    case 'e':
      switch (c2) {
        case 's': success = await listForeignServers(c, pattern, v); break;
        case 'u': success = await listUserMappings(c, pattern, v); break;
        case 'w': success = await listForeignDataWrappers(c, pattern, v); break;
        case 't': success = await listForeignTables(c, pattern, v); break;
        default: unknown = true;
      }
      break;
    case 'x': success = v ? await listExtensionContents(c, pattern) : await listExtensions(c, pattern); break;
    case 'X': success = await listExtendedStats(c, pattern, v); break;
    case 'y': success = await listEventTriggers(c, pattern, v); break;
    default: unknown = true;
  }
  if (unknown) return 'unknown';
  return success ? 'ok' : 'error';
}

// \l, \list (with + and x)
export async function execCommandList(ctx, cmd, pattern) {
  const ok = await listAllDbs(withExpanded(ctx, cmd.includes('x')), pattern, cmd.includes('+'));
  return ok ? 'ok' : 'error';
}

// \z (with S and x)
export async function execCommandZ(ctx, cmd, pattern) {
  const ok = await permissionsList(withExpanded(ctx, cmd.includes('x')), pattern, cmd.includes('S'));
  return ok ? 'ok' : 'error';
}
