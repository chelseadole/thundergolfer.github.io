/**
 * session.js — one psql "connection" to a PGlite backend, spoken over the
 * PostgreSQL wire protocol (simple Query), environment-agnostic (Node, Web
 * Worker, main thread). No DOM, no PGlite import: the caller passes PGlite in.
 *
 *   import { PGlite, protocol } from '<pglite>/dist/index.js';
 *   const s = await Session.open(PGlite, snapshot, { protocol, rowLimit: 10000 });
 *   // or: Session.open(pgliteModuleNamespace, snapshot, opts)  (protocol taken from it)
 *   s.params        // every ParameterStatus seen so far (startup + later), e.g. server_version
 *   s.serverVersion // params.server_version, e.g. '19.0'
 *   s.backendPid    // BackendKeyData process id (psql's %p)
 *   const r = await s.exec(sql, { rowLimit, copyData });
 *
 * r = {
 *   results: Result[],      // completed statements, in order
 *   error: ErrorFields|null,
 *   notices: NoticeFields[],
 *   notifications: { processId, channel, payload }[],   // NotificationResponse (LISTEN/NOTIFY)
 *   txStatus: 'I'|'T'|'E',
 *   params: { [name]: value },   // ParameterStatus seen during this exec only
 *   noticesDropped?: number,     // notices beyond noticeLimit (not kept)
 *   connectionLost?: true, fatal?: string   // the backend exited (e.g. FATAL, wasm trap);
 *                                           // this Session is dead, open a new one
 * }
 * Result = { kind: 'tuples', fields, rows, commandTag, truncated?: true, totalRows?: number }
 *        | { kind: 'command', commandTag }
 *        | { kind: 'empty' }
 *        | { kind: 'copyout', commandTag, binary, columnFormats, data: string, rowCount,
 *            truncated?: true, totalRows?: number }   // COPY ... TO STDOUT; data = CopyData
 *                                                      // text concatenated (rows keep '\n')
 *        | { kind: 'copyin', binary, columnFormats }   // COPY ... FROM STDIN started; see below
 * Field = { name, typeOid, typmod, tableOid, columnAttr }
 *
 * COPY FROM STDIN: PGlite's backend cannot wait for more client input between calls
 * (it would hit EOF and exit), so every Query is sent together with what follows it:
 * the optional `copyData` (CopyData + CopyDone) and then a CopyFail. The backend
 * ignores copy messages when no COPY is running. Without copyData the COPY fails with
 * the server's own error: 57014 "COPY from stdin failed: <copyFailMessage>"; a
 * 'copyin' result marks where the COPY started so the caller can explain why.
 *
 * Values are exactly the server's text output; nothing is parsed into JS types.
 * Rows past rowLimit (default 10000) are counted but not kept (truncated/totalRows).
 * Messages are parsed incrementally from execProtocolRawStream, so a large result is
 * never buffered whole.
 */

import { openVisitorSession, DB_NAME, VISITOR_ROLE } from './boot.js';

export const DEFAULT_ROW_LIMIT = 10000;
export const DEFAULT_NOTICE_LIMIT = 1000;
export const DEFAULT_COPY_FAIL_MESSAGE = 'no stdin in the browser';

const NOTICE_KEYS = ['severity', 'code', 'message', 'detail', 'hint', 'position', 'internalPosition',
  'internalQuery', 'where', 'schema', 'table', 'column', 'dataType', 'constraint', 'file', 'line', 'routine'];

function noticeFields(msg) {
  const o = {};
  for (const k of NOTICE_KEYS) o[k] = msg[k] === undefined ? undefined : msg[k];
  return o;
}

function concatBytes(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function resolvePGlite(PGliteOrModule, options) {
  if (PGliteOrModule && typeof PGliteOrModule.create !== 'function' && PGliteOrModule.PGlite) {
    return { PGlite: PGliteOrModule.PGlite, protocol: options.protocol || PGliteOrModule.protocol };
  }
  return { PGlite: PGliteOrModule, protocol: options.protocol };
}

export class Session {
  /**
   * Open a visitor session on a snapshot (see boot.js), then run the protocol startup
   * exchange so the initial ParameterStatus set (server_version, is_superuser, ...) is known.
   * @param PGliteOrModule  PGlite class (then options.protocol is required) or the module namespace
   * @param {Blob} snapshot
   * @param {object} options  { protocol, rowLimit, noticeLimit, copyFailMessage, ...PGlite options }
   */
  static async open(PGliteOrModule, snapshot, options = {}) {
    const { protocol: _p, rowLimit, noticeLimit, copyFailMessage, ...pgOptions } = options;
    const { PGlite, protocol } = resolvePGlite(PGliteOrModule, options);
    if (!protocol || !protocol.Parser || !protocol.serialize) {
      throw new Error('Session.open: pass options.protocol (the "protocol" export of @electric-sql/pglite)');
    }
    const db = await openVisitorSession(PGlite, snapshot, pgOptions);
    const s = new Session(db, protocol, { rowLimit, noticeLimit, copyFailMessage });
    await s.startup();
    return s;
  }

  constructor(db, protocol, { rowLimit, noticeLimit, copyFailMessage } = {}) {
    this.db = db;
    this.protocol = protocol;
    this.rowLimit = rowLimit ?? DEFAULT_ROW_LIMIT;
    this.noticeLimit = noticeLimit ?? DEFAULT_NOTICE_LIMIT;
    this.copyFailMessage = copyFailMessage ?? DEFAULT_COPY_FAIL_MESSAGE;
    this.params = {};
    this.backendPid = undefined;
    this.txStatus = 'I';
    this.dead = false;
    this._encoder = new TextEncoder();
  }

  get serverVersion() { return this.params.server_version; }

  /** Startup packet: AuthenticationOk, ParameterStatus*, BackendKeyData, ReadyForQuery. */
  async startup() {
    const msg = this.protocol.serialize.startup({ user: VISITOR_ROLE, database: DB_NAME });
    const r = await this._run(msg);
    if (r.error) throw new Error(`startup failed: ${r.error.message}`);
    return r;
  }

  /**
   * Run one simple Query (sql may hold several statements).
   * @param {string} sql
   * @param {{rowLimit?: number, copyData?: string|Uint8Array}} [opts]
   */
  async exec(sql, opts = {}) {
    const ser = this.protocol.serialize;
    const parts = [ser.query(sql)];
    if (opts.copyData != null) {
      const bytes = typeof opts.copyData === 'string' ? this._encoder.encode(opts.copyData) : opts.copyData;
      if (bytes.length) parts.push(ser.copyData(bytes));
      parts.push(ser.copyDone());
    }
    parts.push(ser.copyFail(this.copyFailMessage));
    return this._run(concatBytes(parts), opts);
  }

  async _run(message, opts = {}) {
    const rowLimit = opts.rowLimit ?? this.rowLimit;
    const noticeLimit = this.noticeLimit;
    const out = { results: [], error: null, notices: [], notifications: [], txStatus: this.txStatus, params: {} };
    if (this.dead) {
      out.connectionLost = true;
      out.fatal = 'the backend has exited';
      return out;
    }
    let cur = null;      // in-progress tuples / copyout result
    let copyParts = null;
    let noticesDropped = 0;
    const dec = new TextDecoder();
    const parser = new this.protocol.Parser();

    const onMessage = (m) => {
      switch (m.name) {
        case 'rowDescription':
          cur = {
            kind: 'tuples',
            fields: m.fields.map((f) => ({
              name: f.name, typeOid: f.dataTypeID, typmod: f.dataTypeModifier,
              tableOid: f.tableID, columnAttr: f.columnID,
            })),
            rows: [],
            commandTag: undefined,
            _count: 0,
          };
          break;
        case 'dataRow':
          if (!cur || cur.kind !== 'tuples') break;
          if (cur._count < rowLimit) cur.rows.push(m.fields);
          cur._count++;
          break;
        case 'copyOutResponse':
          cur = { kind: 'copyout', commandTag: undefined, binary: m.binary, columnFormats: m.columnTypes,
            data: '', rowCount: 0, _count: 0 };
          copyParts = [];
          break;
        case 'copyData':
          if (!cur || cur.kind !== 'copyout') break;
          if (cur._count < rowLimit) copyParts.push(dec.decode(m.chunk, { stream: true }));
          cur._count++;
          break;
        case 'copyDone':
          break;
        case 'copyInResponse':
          out.results.push({ kind: 'copyin', binary: m.binary, columnFormats: m.columnTypes });
          break;
        case 'commandComplete':
          if (cur && cur.kind === 'tuples') {
            cur.commandTag = m.text;
            if (cur._count > cur.rows.length) { cur.truncated = true; cur.totalRows = cur._count; }
            delete cur._count;
            out.results.push(cur);
          } else if (cur && cur.kind === 'copyout') {
            cur.commandTag = m.text;
            copyParts.push(dec.decode());
            cur.data = copyParts.join('');
            cur.rowCount = Math.min(cur._count, rowLimit);
            if (cur._count > rowLimit) { cur.truncated = true; cur.totalRows = cur._count; }
            delete cur._count;
            out.results.push(cur);
            copyParts = null;
          } else {
            out.results.push({ kind: 'command', commandTag: m.text });
          }
          cur = null;
          break;
        case 'emptyQuery':
          out.results.push({ kind: 'empty' });
          cur = null;
          break;
        case 'error':
          // Rows of a statement that failed midway are discarded, as libpq does.
          out.error = noticeFields(m);
          cur = null;
          copyParts = null;
          break;
        case 'notice':
          // afterResults: how many results had completed when it arrived, so the
          // caller can interleave notices with results as psql prints them.
          if (out.notices.length < noticeLimit) out.notices.push({ ...noticeFields(m), afterResults: out.results.length });
          else noticesDropped++;
          break;
        case 'notification':
          out.notifications.push({ processId: m.processId, channel: m.channel, payload: m.payload });
          break;
        case 'parameterStatus':
          out.params[m.parameterName] = m.parameterValue;
          this.params[m.parameterName] = m.parameterValue;
          break;
        case 'backendKeyData':
          this.backendPid = m.processID;
          break;
        case 'readyForQuery':
          out.txStatus = m.status;
          this.txStatus = m.status;
          break;
        default:
          break; // authenticationOk etc.
      }
    };

    try {
      await this.db.runExclusive(() => this.db.execProtocolRawStream(message, {
        onRawData: (chunk) => parser.parse(chunk, onMessage),
      }));
    } catch (e) {
      // The backend exited (FATAL, pg_terminate_backend, wasm trap). Keep what arrived.
      this.dead = true;
      out.connectionLost = true;
      out.fatal = e && e.message ? e.message : String(e);
      this.txStatus = 'I';
      out.txStatus = 'I';
    }
    if (noticesDropped) out.noticesDropped = noticesDropped;
    return out;
  }

  /**
   * Parse + Describe an unnamed statement without executing it (psql's \gdesc,
   * DescribeQuery in common.c). Resolves { fields: Field[] | null, error }.
   * fields is null when the statement returns no rows (NoData).
   */
  async describe(sql) {
    const ser = this.protocol.serialize;
    const message = concatBytes([ser.parse({ text: sql }), ser.describe({ type: 'S', name: '' }), ser.sync()]);
    const out = { fields: null, error: null, txStatus: this.txStatus };
    const parser = new this.protocol.Parser();
    await this.db.runExclusive(() => this.db.execProtocolRawStream(message, {
      onRawData: (chunk) => parser.parse(chunk, (m) => {
        if (m.name === 'rowDescription') {
          out.fields = m.fields.map((f) => ({
            name: f.name, typeOid: f.dataTypeID, typmod: f.dataTypeModifier,
            tableOid: f.tableID, columnAttr: f.columnID,
          }));
        } else if (m.name === 'error') {
          out.error = noticeFields(m);
        } else if (m.name === 'readyForQuery') {
          out.txStatus = m.status;
          this.txStatus = m.status;
        }
      }),
    }));
    return out;
  }

  async close() {
    if (this.dead) return;
    try { await this.db.close(); } catch { /* already gone */ }
    this.dead = true;
  }
}
