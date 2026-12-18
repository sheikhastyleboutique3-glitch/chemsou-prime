'use strict';
// Database adapter. Production: PostgreSQL (e.g. Neon) via `pg` when DATABASE_URL is set.
// Local / tests: PGlite (real PostgreSQL compiled to WASM), in memory or in a data directory.
// Both expose the same tiny interface: query(sql, params) -> rows, and tx(fn) with a dedicated connection.

function wrapRunner(run) {
  return {
    query: async (sql, params = []) => (await run(sql, params)).rows,
    one: async (sql, params = []) => (await run(sql, params)).rows[0],
  };
}

async function createDb({ url, dataDir } = {}) {
  if (url) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: url, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 20000 });
    // Serverless Postgres (Neon) closes idle connections; without this handler the process would crash.
    pool.on('error', (e) => console.error('pg idle client error:', e.message));
    const base = wrapRunner((s, p) => pool.query(s, p));
    return {
      kind: 'pg', ...base,
      exec: (sql) => pool.query(sql),
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const r = await fn(wrapRunner((s, p) => client.query(s, p)));
          await client.query('COMMIT');
          return r;
        } catch (e) {
          try { await client.query('ROLLBACK'); } catch { /* connection may be gone */ }
          throw e;
        } finally { client.release(); }
      },
      close: () => pool.end(),
    };
  }
  const { PGlite } = require('@electric-sql/pglite');
  const db = dataDir ? new PGlite(dataDir) : new PGlite();
  await db.waitReady;
  const base = wrapRunner((s, p) => db.query(s, p));
  return {
    kind: 'pglite', ...base,
    exec: (sql) => db.exec(sql),
    tx: (fn) => db.transaction((t) => fn(wrapRunner((s, p) => t.query(s, p)))), // PGlite serialises transactions
    close: () => db.close(),
  };
}

module.exports = { createDb };
