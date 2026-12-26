/**
 * boot.js — build the chelsea_dole database inside PGlite.
 *
 * Shared by the browser worker (js/psql/worker.js) and the Node test oracle
 * (tools/psql-oracle). It does not import PGlite itself; the caller passes the
 * PGlite class so each environment can load it its own way.
 *
 * PGlite always runs as a single-user backend whose session user is the
 * bootstrap superuser "postgres". `username` only sets the current role, so a
 * visitor can RESET ROLE back to superuser. That only affects their own copy
 * of the database in their own browser tab.
 */

export const DB_NAME = 'chelsea_dole';
export const OWNER_ROLE = 'chelsea';
export const VISITOR_ROLE = 'visitor';

/**
 * Create roles and the database, load the seed, and return a data-directory
 * snapshot that later instances start from.
 *
 * @param {typeof import('@electric-sql/pglite').PGlite} PGlite
 * @param {string} seedSql  contents of psql/seed.sql
 * @param {object} [options]  extra PGlite options (e.g. precompiled wasm modules)
 * @returns {Promise<Blob>} uncompressed data directory dump
 */
export async function buildSnapshot(PGlite, seedSql, options = {}) {
  let db = await PGlite.create({ ...options });
  // CREATE DATABASE cannot run inside a multi-statement (implicit transaction) block.
  await db.query(`CREATE ROLE ${OWNER_ROLE} NOLOGIN`);
  await db.query(`CREATE ROLE ${VISITOR_ROLE} LOGIN`);
  await db.query(`CREATE DATABASE ${DB_NAME} OWNER ${OWNER_ROLE}`);
  let dump = await db.dumpDataDir('none');
  await db.close();

  db = await PGlite.create({ ...options, loadDataDir: dump, database: DB_NAME });
  await db.query('DROP DATABASE postgres');
  await db.query(`REVOKE TEMPORARY ON DATABASE ${DB_NAME} FROM PUBLIC`);
  await db.exec(`SET ROLE ${OWNER_ROLE}`);
  await db.exec(seedSql);
  await db.exec('RESET ROLE');
  dump = await db.dumpDataDir('none');
  await db.close();
  return dump;
}

/**
 * Open a visitor session on a snapshot from buildSnapshot().
 * @returns {Promise<import('@electric-sql/pglite').PGlite>}
 */
export async function openVisitorSession(PGlite, snapshot, options = {}) {
  return PGlite.create({ ...options, loadDataDir: snapshot, database: DB_NAME, username: VISITOR_ROLE });
}
