/**
 * worker-client.js — main-thread handle on the PGlite worker (js/psql/worker.js).
 *
 *   const client = new PsqlWorkerClient({ rowLimit: 10000 });
 *   const info = await client.start({ seedUrl: '/psql/seed.sql' });   // or { seedText }
 *   // info = { serverVersion, params, backendPid, bootMs, timings }
 *   const r = await client.exec(sql, { copyData });   // same result as Session.exec (session.js)
 *   await client.cancel();      // true if an exec was pending
 *   client.params, client.serverVersion, client.backendPid, client.busy, client.snapshot
 *   client.addEventListener('restart', (e) => e.detail)  // { reason: 'cancel'|'connection-lost',
 *                                                        //   ok, bootMs, params, message? }
 *   client.close();
 *
 * cancel(): terminates the worker (the only way to stop a running statement in a
 * single-process WASM backend), boots a new one from the cached snapshot and compiled
 * modules, then resolves every pending exec with
 *   { results: [], error: { severity: 'ERROR', code: '57014',
 *     message: 'canceling statement due to user request' }, notices: [], notifications: [],
 *     txStatus: 'I', params: <full ParameterStatus set of the new session>, cancelled: true }
 * Session state (SET values, open transactions, RESET ROLE) is lost.
 *
 * If the backend exits on its own (result.connectionLost), the client also restarts the
 * worker before resolving that exec; the result then carries reset: 'succeeded'|'failed'
 * and params of the new session.
 *
 * The only external resource is PGlite 0.6.3 on jsDelivr (pinned; see PGLITE_BASE).
 */

export const PGLITE_BASE = 'https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.3/dist/';

const CANCEL_ERROR = Object.freeze({
  severity: 'ERROR', code: '57014', message: 'canceling statement due to user request',
});

async function compileWasm(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${url}: ${res.status}`);
  if (WebAssembly.compileStreaming && (res.headers.get('content-type') || '').includes('application/wasm')) {
    return WebAssembly.compileStreaming(res);
  }
  return WebAssembly.compile(await res.arrayBuffer());
}

async function fetchBlob(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetch ${url}: ${res.status}`);
  return res.blob();
}

export class PsqlWorkerClient extends EventTarget {
  /**
   * @param {object} [o]
   * @param {string|URL} [o.workerUrl]   default: ./worker.js next to this file
   * @param {string} [o.pgliteBase]      default: PGLITE_BASE (override only for tests)
   * @param {number} [o.rowLimit]        default: session.js DEFAULT_ROW_LIMIT (10000)
   */
  constructor({ workerUrl, pgliteBase, rowLimit } = {}) {
    super();
    this.workerUrl = workerUrl || new URL('./worker.js', import.meta.url);
    this.pgliteBase = pgliteBase || PGLITE_BASE;
    this.rowLimit = rowLimit;
    this.snapshot = null;
    this.params = {};
    this.serverVersion = undefined;
    this.backendPid = undefined;
    this._assets = null;      // Promise<{ pgliteWasmModule, initdbWasmModule, fsBundle }>
    this._worker = null;
    this._ready = null;       // Promise resolving when the current worker is ready
    this._pending = new Map(); // id -> { resolve, reject }
    this._nextId = 1;
    this._seedText = null;
    this._restarting = null;
    this._closed = false;
  }

  get busy() { return this._pending.size > 0; }

  /** Compile the wasm modules and fetch the fs bundle once; every worker reuses them. */
  loadAssets() {
    if (!this._assets) {
      const b = this.pgliteBase;
      this._assets = Promise.all([
        compileWasm(b + 'pglite.wasm'), compileWasm(b + 'initdb.wasm'), fetchBlob(b + 'pglite.data'),
      ]).then(([pgliteWasmModule, initdbWasmModule, fsBundle]) => ({ pgliteWasmModule, initdbWasmModule, fsBundle }));
      this._assets.catch(() => { this._assets = null; });
    }
    return this._assets;
  }

  /**
   * Boot the first worker. Pass seedText or seedUrl (first boot) or snapshot (a Blob
   * from an earlier client.snapshot).
   */
  async start({ seedText, seedUrl, snapshot } = {}) {
    if (snapshot) this.snapshot = snapshot;
    const assets = this.loadAssets();
    if (!this.snapshot) {
      this._seedText = seedText != null ? seedText
        : await fetch(seedUrl).then((r) => { if (!r.ok) throw new Error(`fetch ${seedUrl}: ${r.status}`); return r.text(); });
    }
    return this._boot(await assets);
  }

  _boot(assets) {
    const t0 = performance.now();
    const w = new Worker(this.workerUrl, { type: 'module' });
    this._worker = w;
    this._ready = new Promise((resolve, reject) => {
      this._settleReady = resolve;
      const fail = (message) => {
        if (this._worker !== w) return;
        // A crash after boot: fail whatever was pending and restart.
        if (readyDone) { this._onCrash(message); return; }
        reject(new Error(message));
      };
      let readyDone = false;
      w.onmessage = (ev) => {
        if (this._worker !== w) return;
        const m = ev.data;
        if (m.type === 'ready') {
          readyDone = true;
          if (m.snapshot) { this.snapshot = m.snapshot; this._seedText = null; }
          this.params = { ...m.params };
          this.serverVersion = m.serverVersion;
          this.backendPid = m.backendPid;
          resolve({ serverVersion: m.serverVersion, params: { ...m.params }, backendPid: m.backendPid,
            bootMs: performance.now() - t0, timings: m.timings });
        } else if (m.type === 'init-error') {
          fail(m.message);
        } else if (m.type === 'result') {
          this._onResult(m.id, m.result);
        }
      };
      w.onerror = (ev) => { ev.preventDefault(); fail(ev.message || 'worker error'); };
      w.onmessageerror = () => fail('worker message could not be deserialized');
    });
    const init = { type: 'init', ...assets, rowLimit: this.rowLimit };
    if (this.pgliteBase !== PGLITE_BASE) init.pgliteUrl = this.pgliteBase + 'index.js';
    if (this.snapshot) init.snapshot = this.snapshot; else init.seedText = this._seedText;
    w.postMessage(init);
    return this._ready;
  }

  /** Run SQL in the worker. Resolves with a session.js result (never rejects for SQL errors). */
  async exec(sql, opts = {}) {
    if (this._closed) throw new Error('PsqlWorkerClient is closed');
    const id = this._nextId++;
    const p = new Promise((resolve, reject) => this._pending.set(id, { resolve, reject }));
    const send = async () => {
      for (;;) {
        if (this._restarting) await this._restarting;
        await this._ready;
        if (!this._pending.has(id)) return; // cancelled while waiting
        if (this._worker && !this._restarting) break;
      }
      this._worker.postMessage({ type: 'exec', id, sql, opts });
    };
    send().catch((e) => { const q = this._pending.get(id); if (q) { this._pending.delete(id); q.reject(e); } });
    return p;
  }

  /** Parse/Describe without executing (psql \gdesc). Resolves { fields | null, error }. */
  describe(sql) {
    return this.exec(sql, { describe: true });
  }

  async _onResult(id, result) {
    const q = this._pending.get(id);
    if (!q) return;
    if (result.connectionLost) {
      this._pending.delete(id);
      const info = await this._restart('connection-lost');
      result.reset = info.ok ? 'succeeded' : 'failed';
      result.params = { ...this.params };
      q.resolve(result);
      return;
    }
    this._pending.delete(id);
    q.resolve(result);
  }

  _onCrash(message) {
    const pending = [...this._pending.values()];
    this._pending.clear();
    this._restart('connection-lost', message).then((info) => {
      for (const q of pending) {
        q.resolve({ results: [], error: null, notices: [], notifications: [], txStatus: 'I',
          params: { ...this.params }, connectionLost: true, fatal: message, reset: info.ok ? 'succeeded' : 'failed' });
      }
    });
  }

  /**
   * Cancel the running statement: terminate the worker, restart from the snapshot, and
   * resolve pending execs with SQLSTATE 57014 (see top of file). Resolves to true if an
   * exec was pending, false if there was nothing to cancel.
   */
  async cancel() {
    if (!this._pending.size) return false;
    const pending = [...this._pending.values()];
    this._pending.clear();
    await this._restart('cancel');
    for (const q of pending) {
      q.resolve({ results: [], error: { ...CANCEL_ERROR }, notices: [], notifications: [], txStatus: 'I',
        params: { ...this.params }, cancelled: true });
    }
    return true;
  }

  async _restart(reason, message) {
    if (this._restarting) return this._restarting;
    const t0 = performance.now();
    if (this._worker) { this._worker.terminate(); this._worker = null; }
    // If the old worker had not finished booting, whoever awaits its ready (start())
    // follows the new worker instead.
    const settleOld = this._settleReady;
    this._restarting = (async () => {
      try {
        const next = this._boot(await this.loadAssets());
        if (settleOld) settleOld(next);
        const info = await next;
        return { reason, ok: true, bootMs: performance.now() - t0, params: info.params, message };
      } catch (e) {
        return { reason, ok: false, bootMs: performance.now() - t0, message: e.message };
      }
    })();
    const info = await this._restarting;
    this._restarting = null;
    this.dispatchEvent(new CustomEvent('restart', { detail: info }));
    return info;
  }

  close() {
    this._closed = true;
    if (this._worker) this._worker.terminate();
    this._worker = null;
    for (const q of this._pending.values()) q.reject(new Error('PsqlWorkerClient closed'));
    this._pending.clear();
  }
}
