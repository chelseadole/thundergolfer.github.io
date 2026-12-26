// Dev-only: serve the seeded chelsea_dole database over the Postgres wire protocol so a
// real psql 19 client can connect. Usage: node server.mjs [port]
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import fs from 'node:fs';
import { buildSnapshot, openVisitorSession } from '../../js/psql/boot.js';

const port = Number(process.argv[2] || 54329);
const seed = fs.readFileSync(new URL('../../psql/seed.sql', import.meta.url), 'utf8');
const t0 = performance.now();
const snapshot = await buildSnapshot(PGlite, seed);
const db = await openVisitorSession(PGlite, snapshot);
const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1' });
await server.start();
console.log(`ready on 127.0.0.1:${port} (boot ${(performance.now() - t0).toFixed(0)} ms, snapshot ${(snapshot.size / 1e6).toFixed(1)} MB)`);
