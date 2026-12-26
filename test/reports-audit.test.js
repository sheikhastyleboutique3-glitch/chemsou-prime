'use strict';
// Randomized audit of every report against an INDEPENDENT recomputation. A seeded random mix of operations (assign, deliver,
// cancel, return, receive, unassign, unaccounted, delete / restore / correct, session open / close, several days) is run;
// then the dashboard, the Z report of every session, the daily report of every day and the distributor home numbers are
// compared with numbers rebuilt here, from the raw operation log and the parcels table, with different code.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld } = require('./helpers');
const tzu = require('../server/tz');

function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const BUCKETS = ['IN_WAREHOUSE', 'ASSIGNED', 'DELIVERED', 'CANCELLED', 'RETURN_PENDING', 'RETURNED_TO_WAREHOUSE', 'UNACCOUNTED'];
const CUSTODY = ['ASSIGNED', 'CANCELLED', 'RETURN_PENDING'];
const TZ = 'Africa/Algiers';

async function run(seed, nParcels = 48, nOps = 420) {
  const rnd = rng(seed); const pick = (a) => a[Math.floor(rnd() * a.length)];
  const w = await makeWorld(TZ, { openSession: false }); const { core, admin, dist, clock } = w;
  const dists = Object.values(dist);
  const all = Array.from({ length: nParcels }, (_, i) => `AU${seed}-${String(i + 1).padStart(4, '0')}`);
  const ownerOf = async (t) => { const id = (await core.db.one('SELECT current_distributor_id d FROM parcels WHERE tracking_number=$1', [t])).d; return dists.find((x) => x.user.distributorId === id); };
  const snaps = []; // parcels table at the moment each session was closed (independent truth for the Z report)
  const tableNow = async () => Object.fromEntries((await core.db.query('SELECT tracking_number t, current_status s, current_distributor_id d FROM parcels WHERE NOT removed')).map((r) => [r.t, { s: r.s, d: r.d }]));
  await core.openSession(admin);
  let registered = 0; const sessions = [];
  for (let i = 0; i < nOps; i++) {
    clock.advance(Math.floor(rnd() * 5400 * 1000) + 1000); // 1 s .. 90 min; spans several local days
    const r = rnd();
    try {
      if (r < 0.04) { const s = await core.closeSession(admin); snaps.push({ id: s.id, table: await tableNow(), at: s.closedAt }); if (rnd() < 0.7) await core.openSession(admin); continue; }
      if (!(await core.db.one('SELECT 1 FROM work_sessions WHERE closed_at IS NULL'))) { await core.openSession(admin); continue; }
      // register a few
      if (registered < all.length && (rnd() < 0.25 || registered < 12)) { const k = Math.min(all.length - registered, 1 + Math.floor(rnd() * 4)); await core.registerParcels(admin, all.slice(registered, registered + k)); registered += k; continue; }
      const t = pick(all.slice(0, registered)); const d = await core.parcelDetail(t).catch(() => null); if (!d) continue;
      const st = d.status; const u = pick(dists);
      const roll = rnd();
      if (roll < 0.07 && d.deletableId) { await core.voidEvent(admin, d.deletableId, 'x'); continue; }
      if (roll < 0.10 && d.restorableId) { await core.restoreEvent(admin, d.restorableId, 'x'); continue; }
      if (roll < 0.12 && d.deletableId) { const last = d.history.find((e) => e.id === d.deletableId); if (['DELIVERED', 'CANCELLED', 'RETURN_DECLARED'].includes(last.type)) await core.correctEvent(admin, d.deletableId, pick(['DELIVERED', 'CANCELLED', 'RETURNED']), null, 'x'); continue; }
      if (st === 'IN_WAREHOUSE' || st === 'RETURNED_TO_WAREHOUSE') { await core.assign(admin, u.id, [t]); continue; }
      if (st === 'ASSIGNED') {
        const who = await ownerOf(t);
        const q = rnd();
        if (q < 0.30) await core.distributorAction(who.user, t, 'DELIVERED');
        else if (q < 0.45) await core.distributorAction(who.user, t, 'CANCELLED');
        else if (q < 0.55) await core.distributorAction(who.user, t, 'RETURNED');
        else if (q < 0.70) await core.unassign(admin, t);
        else if (q < 0.78) await core.markUnaccounted(admin, [t], 'n');
        else await core.receiveCommit(admin, [{ tracking: t, confirmed: true }]);
        continue;
      }
      if (st === 'CANCELLED') { const who = await ownerOf(t); const q = rnd(); if (q < 0.5) await core.distributorAction(who.user, t, 'RETURNED'); else if (q < 0.9) await core.receiveCommit(admin, [{ tracking: t, confirmed: true }]); else await core.markUnaccounted(admin, [t], 'n'); continue; }
      if (st === 'RETURN_PENDING') { if (rnd() < 0.85) await core.receiveCommit(admin, [{ tracking: t, confirmed: true }]); else await core.markUnaccounted(admin, [t], 'n'); continue; }
      if (st === 'UNACCOUNTED') { await core.resolveUnaccounted(admin, t, pick(['ASSIGNED', 'IN_WAREHOUSE', 'RETURNED_TO_WAREHOUSE'])); continue; }
    } catch (e) { if (!e.code && !e.status) throw e; /* a refused operation is fine, it changes nothing */ }
  }
  if (!(await core.db.one('SELECT 1 FROM work_sessions WHERE closed_at IS NULL'))) await core.openSession(admin);
  return { ...w, snaps, all, registered, tableNow };
}

// ---- independent oracle: replay the live operation log ----
async function liveEvents(core) {
  return core.db.query(`SELECT e.id, e.parcel_id pid, p.tracking_number tn, e.event_type t, e.previous_status f, e.new_status n, e.distributor_id d, e.assignment_id aid, e.timestamp ts
    FROM parcel_events e JOIN parcels p ON p.id=e.parcel_id WHERE NOT EXISTS (SELECT 1 FROM event_voids v WHERE v.event_id=e.id) ORDER BY e.id`);
}
function stateAt(evs, iso, inclusive) {
  const m = new Map();
  for (const e of evs) if (inclusive ? e.ts <= iso : e.ts < iso) m.set(e.pid, { s: e.n, d: e.d });
  return m;
}
const countBy = (m, f = () => true) => { const o = {}; for (const [, v] of m) if (f(v)) o[v.s] = (o[v.s] || 0) + 1; return o; };

for (const seed of [11, 202, 3033, 40404]) {
  test(`reports audit (seed ${seed}): dashboard, Z reports, daily reports and distributor numbers match an independent recount`, async () => {
    const W = await run(seed); const { core, admin, dist } = W;
    const evs = await liveEvents(core);
    if (process.env.AUDIT_STATS) { const all = await core.db.query('SELECT event_type t, COUNT(*)::int n FROM parcel_events GROUP BY 1'); console.log('STATS seed', seed, JSON.stringify(Object.fromEntries(all.map((r) => [r.t, r.n]))), 'voided', (await core.db.one('SELECT COUNT(*)::int n FROM event_voids')).n, 'sessions', (await core.db.one('SELECT COUNT(*)::int n FROM work_sessions')).n, 'days', new Set(evs.map((e) => e.ts.slice(0, 10))).size); }
    const nowIso = core.now().toISOString();
    const table = await W.tableNow();

    // ---- 1. parcels table == replay of the live operation log (state is derived consistently) ----
    const replay = stateAt(evs, '9999', true); const byTn = {};
    for (const e of evs) byTn[e.tn] = replay.get(e.pid);
    for (const [t, v] of Object.entries(table)) { if (!byTn[t]) { assert.fail(`${t} exists in the table without live operations`); } assert.equal(byTn[t].s, v.s, `state of ${t}`); }
    for (const t of Object.keys(byTn)) assert.ok(table[t], `${t} has live operations but is not in the table (or is removed)`);

    // ---- 2. dashboard ----
    const dash = await core.dashboard(); const tc = {}; for (const v of Object.values(table)) tc[v.s] = (tc[v.s] || 0) + 1;
    assert.equal(dash.total, Object.keys(table).length);
    assert.deepEqual([dash.inWarehouse, dash.assigned, dash.delivered, dash.cancelled, dash.returnPending, dash.returned, dash.unaccounted], ['IN_WAREHOUSE', 'ASSIGNED', 'DELIVERED', 'CANCELLED', 'RETURN_PENDING', 'RETURNED_TO_WAREHOUSE', 'UNACCOUNTED'].map((k) => tc[k] || 0));
    assert.equal(dash.physicalWarehouse, (tc.IN_WAREHOUSE || 0) + (tc.RETURNED_TO_WAREHOUSE || 0));
    assert.equal(dash.withDistributors, CUSTODY.reduce((a, k) => a + (tc[k] || 0), 0));
    assert.equal(dash.total, Object.values(tc).reduce((a, b) => a + b, 0), 'every parcel is in exactly one status');
    for (const d of dash.perDistributor) {
      const mine = Object.values(table).filter((v) => v.d === d.id);
      assert.equal(d.custody, mine.filter((v) => CUSTODY.includes(v.s)).length, `custody of ${d.name}`);
      assert.equal(d.unaccounted, mine.filter((v) => v.s === 'UNACCOUNTED').length, `unaccounted of ${d.name}`);
    }
    assert.equal(dash.perDistributor.reduce((a, d) => a + d.custody + d.unaccounted, 0), dash.withDistributors + dash.unaccounted - Object.values(table).filter((v) => v.s === 'UNACCOUNTED' && !v.d).length, 'sum of distributor custody');

    // ---- 3. Z report of every session ----
    const sessions = await core.db.query('SELECT * FROM work_sessions ORDER BY id');
    for (const s of sessions) {
      const end = s.closed_at || nowIso; const full = await core.getSession(s.id); const z = full.z;
      const open = stateAt(evs, s.opened_at, false), close = stateAt(evs, end, true);
      assert.deepEqual(Object.fromEntries(Object.entries(countBy(open)).filter(([, v]) => v)), Object.fromEntries(BUCKETS.map((b) => [b, z.flow[b].opening]).filter(([, v]) => v)), `Z${s.number} opening`);
      assert.deepEqual(Object.fromEntries(Object.entries(countBy(close)).filter(([, v]) => v)), Object.fromEntries(BUCKETS.map((b) => [b, z.flow[b].closing]).filter(([, v]) => v)), `Z${s.number} closing`);
      const inWin = evs.filter((e) => e.ts >= s.opened_at && e.ts <= end); const cnt = (t) => inWin.filter((e) => e.t === t).length;
      assert.deepEqual(z.movements, { registered: cnt('REGISTERED'), assigned: cnt('ASSIGNED'), unassigned: cnt('UNASSIGNED'), delivered: cnt('DELIVERED'), cancelled: cnt('CANCELLED'), returnsDeclared: cnt('RETURN_DECLARED'), received: cnt('RECEIVED_AT_WAREHOUSE'), markedUnaccounted: cnt('MARKED_UNACCOUNTED'), resolved: cnt('UNACCOUNTED_RESOLVED') }, `Z${s.number} movements`);
      for (const b of BUCKETS) {
        const inn = inWin.filter((e) => e.n === b).length, out = inWin.filter((e) => e.f === b).length;
        assert.equal(z.flow[b].in, inn, `Z${s.number} ${b} in`); assert.equal(z.flow[b].out, out, `Z${s.number} ${b} out`);
        assert.equal(z.flow[b].opening + inn - out, z.flow[b].closing, `Z${s.number} ${b} flow`);
      }
      assert.equal(z.reconciled, true, `Z${s.number} reconciled`);
      assert.equal(z.opening.total, open.size); assert.equal(z.closing.total, close.size);
      assert.equal(z.closing.withDistributors, [...close.values()].filter((v) => CUSTODY.includes(v.s)).length);
      assert.equal(z.closing.warehouse, [...close.values()].filter((v) => ['IN_WAREHOUSE', 'RETURNED_TO_WAREHOUSE'].includes(v.s)).length);
      assert.equal(z.carriedOver, [...open.values()].filter((v) => CUSTODY.includes(v.s)).length);
      // per distributor
      for (const p of z.perDistributor) {
        const ev = inWin.filter((e) => e.d === p.id); const c = (t) => ev.filter((e) => e.t === t).length;
        assert.deepEqual([p.assigned, p.unassigned, p.delivered, p.cancelled, p.returnsDeclared, p.received], [c('ASSIGNED'), c('UNASSIGNED'), c('DELIVERED'), c('CANCELLED'), c('RETURN_DECLARED'), c('RECEIVED_AT_WAREHOUSE')], `Z${s.number} ${p.name} movements`);
        assert.equal(p.openingCustody, [...open.values()].filter((v) => v.d === p.id && CUSTODY.includes(v.s)).length, `Z${s.number} ${p.name} opening custody`);
        assert.equal(p.closingCustody, [...close.values()].filter((v) => v.d === p.id && CUSTODY.includes(v.s)).length, `Z${s.number} ${p.name} closing custody`);
      }
      assert.equal(z.outstanding.length, [...close.values()].filter((v) => [...CUSTODY, 'UNACCOUNTED'].includes(v.s)).length, `Z${s.number} outstanding list`);
      // the closing numbers of a closed session equal the parcels table the moment it was closed (when nothing was corrected later)
      const snap = W.snaps.find((x) => x.id === s.id);
      if (snap && !full.modified) {
        const c2 = {}; for (const v of Object.values(snap.table)) c2[v.s] = (c2[v.s] || 0) + 1;
        assert.deepEqual(Object.fromEntries(Object.entries(c2).filter(([, v]) => v)), Object.fromEntries(BUCKETS.map((b) => [b, z.flow[b].closing]).filter(([, v]) => v)), `Z${s.number} closing equals the parcels table at close time`);
      }
      // drill-down lists show exactly the counted parcels
      for (const [type, cntKey] of [['DELIVERED', 'delivered'], ['ASSIGNED', 'assigned'], ['RECEIVED_AT_WAREHOUSE', 'received'], ['CANCELLED', 'cancelled'], ['RETURN_DECLARED', 'returnsDeclared'], ['UNASSIGNED', 'unassigned'], ['REGISTERED', 'registered']]) {
        const rows = (await core.sessionParcels(s.id, type)).parcels; assert.equal(rows.length, z.movements[cntKey], `Z${s.number} list ${type}`);
      }
    }
    // the open session counters on the dashboard equal its Z movements
    const open = sessions.find((s) => !s.closed_at); const oz = (await core.getSession(open.id)).z;
    assert.deepEqual([dash.session.registered, dash.session.assigned, dash.session.delivered, dash.session.cancelled, dash.session.returnsDeclared, dash.session.received],
      [oz.movements.registered, oz.movements.assigned, oz.movements.delivered, oz.movements.cancelled, oz.movements.returnsDeclared, oz.movements.received], 'home counters = open session Z');
    // home screen "carried over" = parcels assigned before this session that are STILL with a distributor now (not the opening figure of the Z report)
    const stillCarried = (await core.db.query(`SELECT COUNT(*)::int n FROM parcels p JOIN assignments a ON a.id=p.current_assignment_id WHERE NOT p.removed AND p.current_status IN ('ASSIGNED','CANCELLED','RETURN_PENDING') AND a.assigned_at < $1`, [open.opened_at]))[0].n;
    assert.equal(dash.session.carriedOver, stillCarried, 'home carried over');
    assert.ok(dash.session.carriedOver <= oz.carriedOver + oz.movements.assigned, 'carried over cannot exceed what was held at opening plus assigned since');

    // ---- 4. daily report of every day that has operations (and today) ----
    const days = [...new Set(evs.map((e) => tzu.localDate(TZ, new Date(e.ts).getTime())))]; const today = core.today(); if (!days.includes(today)) days.push(today);
    for (const date of days) {
      const rep = await core.computeReport(date); const { start, end } = tzu.localDayRange(TZ, date);
      // independent: the state of every parcel at the end of the day, and which parcels were delivered / returned / etc. DURING the day
      const endState = stateAt(evs, end, false);
      assert.deepEqual(Object.fromEntries(Object.entries(countBy(endState)).filter(([, v]) => v)), Object.fromEntries(Object.entries(rep.global.byStatus).filter(([, v]) => v)), `${date} global status counts`);
      assert.equal(rep.global.total, endState.size);
      const dayEv = evs.filter((e) => e.ts >= start && e.ts < end);
      // delivered today: parcels whose assignment ended DELIVERED during this day and nothing later on the same day changed that
      const lastByAssign = new Map(); for (const e of evs) if (e.ts < end && e.aid) lastByAssign.set(e.aid, e);
      const live = [...lastByAssign.values()].filter((e) => e.n !== 'IN_WAREHOUSE' && !((e.n === 'DELIVERED' || e.n === 'RETURNED_TO_WAREHOUSE') && e.ts < start));
      const c = (st) => live.filter((e) => e.n === st).length;
      assert.deepEqual([rep.totals.scope, rep.totals.delivered, rep.totals.cancelled, rep.totals.returnPending, rep.totals.returned, rep.totals.notUpdated, rep.totals.unaccounted],
        [live.length, c('DELIVERED'), c('CANCELLED'), c('RETURN_PENDING'), c('RETURNED_TO_WAREHOUSE'), c('ASSIGNED'), c('UNACCOUNTED')], `${date} totals`);
      assert.equal(rep.totals.outstanding, c('ASSIGNED') + c('CANCELLED') + c('RETURN_PENDING'));
      // two independent paths must agree for EVERY day: per-assignment (report rows) vs per-parcel (state at the end of the day)
      assert.equal(rep.totals.outstanding, [...endState.values()].filter((v) => CUSTODY.includes(v.s)).length, `${date}: assignments in custody = parcels in custody`);
      assert.equal(rep.totals.carriedIn + rep.totals.assignedToday, rep.totals.scope);
      assert.equal(rep.reconciled, true, `${date} reconciled flag`);
      // sum of distributor rows == totals
      for (const k of ['scope', 'delivered', 'cancelled', 'returnPending', 'returned', 'notUpdated', 'outstanding', 'unaccounted', 'carriedIn', 'assignedToday']) assert.equal(rep.rows.reduce((a, r) => a + r[k], 0), rep.totals[k], `${date} rows sum ${k}`);
      // every assignment appears under the distributor who actually got it, once
      const delivToday = dayEv.filter((e) => e.t === 'DELIVERED' && lastByAssign.get(e.aid)?.n === 'DELIVERED').length;
      assert.equal(rep.totals.delivered, delivToday + live.filter((e) => e.n === 'DELIVERED' && e.ts < start).length, `${date} delivered`);
      // the lists behind the numbers
      assert.equal(rep.lists.delivered.length, rep.totals.delivered); assert.equal(rep.lists.outstanding.length, rep.totals.outstanding);
      assert.equal(rep.lists.returned.length, rep.totals.returned); assert.equal(rep.lists.unaccounted.length, rep.totals.unaccounted);
      // CSV totals row matches
      const csv = (await core.reportCsv(date)).split('\r\n'); const tot = csv.find((l) => l.startsWith('المجموع,')).split(',').map(Number);
      assert.deepEqual(tot.slice(1), [rep.totals.assignedToday, rep.totals.carriedIn, rep.totals.scope, rep.totals.delivered, rep.totals.cancelled, rep.totals.returnPending, rep.totals.returned, rep.totals.notUpdated, rep.totals.outstanding, rep.totals.unaccounted], `${date} csv totals`);
    }
    // the latest day, looked at from "now": what is outstanding in the report equals what the distributors physically hold
    const tdy = await core.computeReport(today);
    assert.equal(tdy.totals.outstanding, dash.withDistributors, 'today outstanding = parcels with distributors');
    assert.equal(tdy.totals.unaccounted, Object.values(table).filter((v) => v.s === 'UNACCOUNTED' && v.d).length, 'today unaccounted');

    // ---- 5. what each distributor sees on his home screen ----
    for (const d of Object.values(dist)) {
      const sum = await core.distributorSummary(d.user);
      const mine = Object.values(table).filter((v) => v.d === d.user.distributorId);
      assert.equal(sum.outstanding, mine.filter((v) => CUSTODY.includes(v.s)).length, `${d.name} outstanding`);
      assert.equal(sum.assigned, sum.delivered + sum.returned + sum.outstanding + sum.unaccounted, `${d.name} home numbers add up`);
      for (const kind of ['assigned', 'delivered', 'cancelled', 'returnPending', 'returned', 'notUpdated', 'unaccounted', 'outstanding']) {
        assert.equal((await core.distributorSummaryParcels(d.user, kind)).parcels.length, sum[kind], `${d.name} list ${kind} = number`);
      }
    }
  });
}
