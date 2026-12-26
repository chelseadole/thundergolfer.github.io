/**
 * worker.js — module Web Worker that hosts PGlite and one psql Session.
 * Started by PsqlWorkerClient (js/psql/worker-client.js); not meant to be used directly.
 *
 * main -> worker
 *   { type: 'init', seedText?, snapshot?, pgliteWasmModule, initdbWasmModule, fsBundle,
 *     rowLimit?, pgliteUrl? }
 *       First boot passes seedText (no snapshot): buildSnapshot + openVisitorSession, and the
 *       snapshot Blob is posted back so restarts skip the seed. Restarts pass snapshot.
 *       The wasm modules / fs bundle are compiled/fetched once by the main thread and
 *       reused by every worker. pgliteUrl overrides the pinned CDN URL (tests only).
 *   { type: 'exec', id, sql, opts? }          opts: { rowLimit?, copyData?, describe? }
 *                                             (describe: Parse/Describe only, for \\gdesc)
 * worker -> main
 *   { type: 'ready', snapshot?: Blob, serverVersion, params, backendPid, timings: { build?, open } }
 *   { type: 'init-error', message }
 *   { type: 'result', id, result }            result: see session.js
 */

import { buildSnapshot } from './boot.js';
import { Session } from './session.js';

export const PGLITE_URL = 'https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.3/dist/index.js';

let session = null;
let queue = Promise.resolve();

async function init(msg) {
  const pglite = await import(msg.pgliteUrl || PGLITE_URL);
  const pgOptions = {};
  if (msg.pgliteWasmModule) pgOptions.pgliteWasmModule = msg.pgliteWasmModule;
  if (msg.initdbWasmModule) pgOptions.initdbWasmModule = msg.initdbWasmModule;
  if (msg.fsBundle) pgOptions.fsBundle = msg.fsBundle;
  const timings = {};
  let snapshot = msg.snapshot;
  let built = null;
  if (!snapshot) {
    const t = performance.now();
    built = snapshot = await buildSnapshot(pglite.PGlite, msg.seedText, pgOptions);
    timings.build = performance.now() - t;
  }
  const t = performance.now();
  session = await Session.open(pglite, snapshot, { ...pgOptions, rowLimit: msg.rowLimit });
  timings.open = performance.now() - t;
  const ready = {
    type: 'ready', serverVersion: session.serverVersion, params: { ...session.params },
    backendPid: session.backendPid, timings,
  };
  if (built) ready.snapshot = built;
  self.postMessage(ready);
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    init(msg).catch((e) => self.postMessage({ type: 'init-error', message: e && e.message ? e.message : String(e) }));
  } else if (msg.type === 'exec') {
    queue = queue.then(async () => {
      let result;
      try {
        const opts = msg.opts || {};
        result = opts.describe ? await session.describe(msg.sql) : await session.exec(msg.sql, opts);
      } catch (e) {
        result = { results: [], error: null, notices: [], notifications: [], txStatus: 'I', params: {},
          connectionLost: true, fatal: e && e.message ? e.message : String(e) };
      }
      self.postMessage({ type: 'result', id: msg.id, result });
    });
  }
};
