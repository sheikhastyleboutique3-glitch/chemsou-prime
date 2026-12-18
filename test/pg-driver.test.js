'use strict';
// Runs the core through the real `pg` driver (the code path used with Neon in production),
// against PGlite exposed over the PostgreSQL wire protocol.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { makeWorld, trackingNumbers } = require('./helpers');

test('pg driver: schema, workflow and reconciliation over the wire protocol', async () => {
  const pgl = await PGlite.create();
  const server = new PGLiteSocketServer({ db: pgl, port: 0, host: '127.0.0.1', maxConnections: 10 });
  await server.start();
  const port = server.server?.address?.()?.port ?? server.port;
  const w = await makeWorld('Africa/Algiers', { url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres` });
  try {
    assert.equal(w.core.db.kind, 'pg');
    const all = trackingNumbers(40);
    assert.equal((await w.core.registerParcels(w.admin, all)).registered, 40);
    assert.equal((await w.core.assign(w.admin, w.dist.hisham.id, all.slice(0, 10))).assigned, 10);
    await w.core.distributorAction(w.dist.hisham.user, all[0], 'DELIVERED');
    await w.core.distributorAction(w.dist.hisham.user, all[1], 'RETURNED', 'تالف');
    await assert.rejects(() => w.core.distributorAction(w.dist.shamsou.user, all[2], 'DELIVERED'), (e) => e.code === 'NOT_YOURS');
    assert.equal((await w.core.receiveCommit(w.admin, [{ tracking: all[1] }])).received, 1);
    const rep = await w.core.computeReport(w.core.today());
    assert.equal(rep.reconciled, true); assert.equal(rep.global.total, 40);
    const d = await w.core.dashboard();
    assert.deepEqual([d.delivered, d.returned, d.assigned, d.inWarehouse], [1, 1, 8, 30]);
    assert.equal(typeof d.total, 'number', 'COUNT casts return numbers, not strings');
    // failed transaction is rolled back on the pooled connection, and the pool keeps working
    await assert.rejects(() => w.core.db.tx(async (c) => { await c.query("UPDATE parcels SET current_status='IN_WAREHOUSE', custody='WAREHOUSE', current_distributor_id=NULL WHERE tracking_number=$1", [all[0]]); }), /illegal status transition/);
    assert.equal((await w.core.parcelDetail(all[0])).status, 'DELIVERED');
    await assert.rejects(() => w.core.db.query('DELETE FROM parcel_events'), /immutable/);
  } finally { await w.core.close(); await server.stop(); await pgl.close(); }
});
