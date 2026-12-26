'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, trackingNumbers } = require('./helpers');

async function setup() {
  const w = await makeWorld();
  const all = trackingNumbers(200);
  const reg = await w.core.registerParcels(w.admin, all);
  assert.equal(reg.registered, 200);
  const slices = { hisham: all.slice(0, 30), shamsou: all.slice(30, 70), ayoub: all.slice(70, 120), abdelilah: all.slice(120, 160) };
  for (const [u, list] of Object.entries(slices)) {
    const r = await w.core.assign(w.admin, w.dist[u].id, list, { autoRegister: false });
    assert.equal(r.assigned, list.length); assert.equal(r.errors, 0);
  }
  return { ...w, all, slices, warehouse: all.slice(160) };
}

test('full day scenario reconciles to 200 and inventory moves only on physical receipt', async () => {
  const { core, admin, dist, slices, all } = await setup();
  let d = await core.dashboard();
  assert.deepEqual([d.total, d.inWarehouse, d.assigned], [200, 40, 160]);

  // Hisham: 20 delivered, 2 cancelled (with notes), 3 returns declared, 5 untouched
  const h = dist.hisham.user, hs = slices.hisham;
  for (const t of hs.slice(0, 20)) await core.distributorAction(h, t, 'DELIVERED', null);
  for (const t of hs.slice(20, 22)) await core.distributorAction(h, t, 'CANCELLED', 'الزبون رفض الاستلام');
  for (const t of hs.slice(22, 25)) await core.distributorAction(h, t, 'RETURNED', 'تعذر التسليم');
  // Others: deliver most, a few returns
  const sh = dist.shamsou.user, ay = dist.ayoub.user, ab = dist.abdelilah.user;
  for (const t of slices.shamsou.slice(0, 30)) await core.distributorAction(sh, t, 'DELIVERED');
  for (const t of slices.shamsou.slice(30, 35)) await core.distributorAction(sh, t, 'RETURNED');
  for (const t of slices.ayoub.slice(0, 35)) await core.distributorAction(ay, t, 'DELIVERED');
  for (const t of slices.ayoub.slice(35, 42)) await core.distributorAction(ay, t, 'RETURNED');
  for (const t of slices.ayoub.slice(42, 45)) await core.distributorAction(ay, t, 'CANCELLED');
  for (const t of slices.abdelilah.slice(0, 28)) await core.distributorAction(ab, t, 'DELIVERED');
  for (const t of slices.abdelilah.slice(28, 34)) await core.distributorAction(ab, t, 'RETURNED');

  d = await core.dashboard();
  assert.equal(d.delivered, 20 + 30 + 35 + 28);
  assert.equal(d.returned, 0, 'declared returns must NOT count as warehouse receipt');
  assert.equal(d.returnPending, 3 + 5 + 7 + 6);
  assert.equal(d.cancelled, 2 + 3);
  assert.equal(d.inWarehouse, 40, 'warehouse inventory unchanged before physical receipt');
  assert.equal((await core.distributorSummary(h)).outstanding, 10, 'Hisham: 2 cancelled + 3 return pending + 5 untouched');

  // RECEIVER: Hisham's 3 declared returns + 2 cancelled; Shamsou's 5
  const items = [...hs.slice(20, 25), ...slices.shamsou.slice(30, 35)].map((t) => ({ tracking: t }));
  const res = await core.receiveCommit(admin, items);
  assert.equal(res.received, 10);
  assert.deepEqual(res.byDistributor, { 'هشام': 5, 'شمسو': 5 });
  d = await core.dashboard();
  assert.equal(d.returned, 10);
  assert.equal(d.returnPending, 3 + 5 + 7 + 6 - 3 - 5 + 0); // Hisham's 3 and Shamsou's 5 were pending
  assert.equal(d.cancelled, 3, "Hisham's 2 cancelled were physically received");
  // Duplicate receipt rejected
  const again = await core.receiveCommit(admin, [{ tracking: hs[22] }]);
  assert.equal(again.received, 0); assert.equal(again.results[0].result, 'ALREADY_RECEIVED');

  // Daily report reconciles
  const date = core.today();
  const rep = await core.computeReport(date);
  assert.equal(rep.totals.scope, 160);
  assert.equal(rep.global.total, 200);
  assert.equal(rep.reconciled, true);
  for (const r of rep.rows) assert.equal(r.scope, r.delivered + r.returned + r.outstanding + r.unaccounted, `row ${r.name}`);
  const hr = rep.rows.find((r) => r.name === 'هشام');
  assert.deepEqual([hr.scope, hr.delivered, hr.returned, hr.outstanding, hr.cancelled, hr.returnPending, hr.notUpdated], [30, 20, 5, 5, 0, 0, 5]);
  assert.equal(Object.values(rep.global.byStatus).reduce((a, b) => a + b, 0), 200);

  // Close: snapshot is stored and survives later changes; second close rejected
  const closed = await core.closeDay(admin, date);
  assert.equal(closed.closed, true);
  await core.distributorAction(h, hs[25], 'DELIVERED');
  const snap = await core.getReport(date);
  assert.equal(snap.closed, true);
  assert.equal(snap.totals.delivered, rep.totals.delivered, 'snapshot must not change after closing');
  await assert.rejects(() => core.closeDay(admin, date), /مُغلق/);
  await assert.rejects(() => core.db.query("UPDATE daily_closings SET snapshot_data='x'"), /immutable/);
  assert.ok(all.length === 200);
});

test('as-of reporting: past day is computed from the event log, not current state', async () => {
  const { core, admin, dist, slices, clock } = await setup();
  const day1 = core.today();
  for (const t of slices.hisham.slice(0, 10)) await core.distributorAction(dist.hisham.user, t, 'DELIVERED');
  clock.advance(36 * 3600 * 1000); // two days later
  const day2 = core.today();
  assert.notEqual(day1, day2);
  for (const t of slices.hisham.slice(10, 15)) await core.distributorAction(dist.hisham.user, t, 'DELIVERED');
  const r1 = (await core.computeReport(day1)).rows.find((r) => r.name === 'هشام');
  assert.equal(r1.delivered, 10); assert.equal(r1.scope, 30);
  const r2 = (await core.computeReport(day2)).rows.find((r) => r.name === 'هشام');
  assert.equal(r2.carriedIn, 20, 'delivered-yesterday parcels leave scope, 20 carried in');
  assert.equal(r2.delivered, 5);
  assert.equal((await core.computeReport(day2)).reconciled, true);
});

test('assignment duplicates and conflicts', async () => {
  const { core, admin, dist, slices, warehouse } = await setup();
  const h = dist.hisham.id, s = dist.shamsou.id;
  let r = await core.assign(admin, h, [warehouse[0], warehouse[0], warehouse[1]]);
  assert.deepEqual([r.assigned, r.duplicates], [2, 1]);
  r = await core.assign(admin, h, [warehouse[0]]);
  assert.equal(r.results[0].result, 'DUPLICATE');
  r = await core.assign(admin, s, [warehouse[0]]);
  assert.equal(r.results[0].result, 'ASSIGNED_ELSEWHERE'); assert.equal(r.errors, 1);
  assert.equal((await core.parcelDetail(warehouse[0])).responsible, 'هشام', 'ownership unchanged');
  // delivered parcel cannot be re-assigned
  await core.distributorAction(dist.hisham.user, slices.hisham[0], 'DELIVERED');
  assert.equal((await core.assign(admin, s, [slices.hisham[0]])).results[0].result, 'ALREADY_DELIVERED');
  // dry run writes nothing
  const before = (await core.dashboard()).inWarehouse;
  const dry = await core.assign(admin, s, [warehouse[5], warehouse[6]], { dryRun: true });
  assert.equal(dry.assigned, 2); assert.equal((await core.dashboard()).inWarehouse, before);
  // invalid input rejected, registered unknown auto-registers
  assert.equal((await core.assign(admin, s, ['ab'])).results[0].result, 'INVALID');
  // parcels must be taken into the warehouse before they can be assigned
  assert.equal((await core.assign(admin, s, ['NEW-0002'])).results[0].result, 'NOT_IN_WAREHOUSE');
  await core.registerParcels(admin, ['NEW-0002']);
  assert.equal((await core.assign(admin, s, ['NEW-0002'])).results[0].result, 'ASSIGNED');
  // inactive distributor cannot receive
  await core.updateDistributor(admin, dist.abdelilah.id, { active: false });
  await assert.rejects(() => core.assign(admin, dist.abdelilah.id, [warehouse[9]]), /غير مفعّل/);
});

test('tracking numbers preserved exactly (leading zeros, case, alphanumerics)', async () => {
  const { core, admin, dist } = await setup();
  await core.registerParcels(admin, ['000000000123', 'cp00ab9DZ', '\u200b 0042 ']);
  await core.assign(admin, dist.hisham.id, ['000000000123', 'cp00ab9DZ', '\u200b 0042 ']);
  const rows = (await core.distributorParcels(dist.hisham.user)).map((p) => p.tracking);
  assert.ok(rows.includes('000000000123')); assert.ok(rows.includes('cp00ab9DZ')); assert.ok(rows.includes('0042'));
  assert.equal((await core.parcelDetail('000000000123')).tracking, '000000000123');
  await assert.rejects(() => core.parcelDetail('123'), /غير معروف/, '123 is not 000000000123');
});

test('distributor permissions: cannot touch or see other distributors parcels', async () => {
  const { core, dist, slices } = await setup();
  const h = dist.hisham.user;
  const foreign = slices.shamsou[0];
  await assert.rejects(() => core.distributorLookup(h, foreign), (e) => e.code === 'NOT_YOURS' && e.status === 403);
  await assert.rejects(() => core.distributorAction(h, foreign, 'DELIVERED'), (e) => e.code === 'NOT_YOURS');
  assert.equal((await core.parcelDetail(foreign)).status, 'ASSIGNED', 'no mutation happened');
  await assert.rejects(() => core.distributorLookup(h, 'ZZZ-UNKNOWN'), (e) => e.code === 'UNKNOWN_TRACKING');
  assert.ok(!(await core.distributorParcels(h)).some((p) => p.tracking === foreign));
  assert.ok(!(await core.distributorHistory(h)).some((e) => e.tracking === foreign));
  // warehouse parcel (never assigned) is also not visible
  await assert.rejects(() => core.distributorLookup(h, trackingNumbers(200)[190]), (e) => e.code === 'NOT_YOURS');
  // an admin user object cannot use the distributor API
  await assert.rejects(() => core.distributorSummary({ role: 'ADMIN', id: 1 }), (e) => e.status === 403);
  // forged distributorId on user object is irrelevant: only server-issued sessions create users (see http tests)
});

test('state machine: no duplicate delivery, cancel != delivered, return != receipt', async () => {
  const { core, dist, slices } = await setup();
  const h = dist.hisham.user; const [a, b, c] = slices.hisham;
  await core.distributorAction(h, a, 'DELIVERED');
  await assert.rejects(() => core.distributorAction(h, a, 'DELIVERED'), (e) => e.code === 'INVALID_STATE' && /مسبقاً/.test(e.message));
  await assert.rejects(() => core.distributorAction(h, a, 'CANCELLED'), (e) => e.code === 'INVALID_STATE');
  assert.equal((await core.distributorLookup(h, a)).status, 'DELIVERED');
  assert.equal((await core.distributorLookup(h, a)).allowedActions.length, 0);
  await core.distributorAction(h, b, 'CANCELLED', 'x');
  assert.equal((await core.parcelDetail(b)).custody, 'DISTRIBUTOR', 'cancelled stays in distributor custody');
  assert.equal((await core.dashboard()).delivered, 1);
  await core.distributorAction(h, b, 'RETURNED'); // cancelled -> return pending allowed
  await assert.rejects(() => core.distributorAction(h, b, 'DELIVERED'), (e) => e.code === 'INVALID_STATE');
  await core.distributorAction(h, c, 'RETURNED', 'n');
  assert.equal((await core.parcelDetail(c)).custody, 'DISTRIBUTOR');
  assert.equal((await core.dashboard()).returned, 0);
  // notes bounded & stored with timestamp and actor
  const ev = (await core.parcelDetail(c)).events.at(-1);
  assert.equal(ev.note, 'n'); assert.equal(ev.type, 'RETURN_DECLARED'); assert.ok(ev.at); assert.equal(ev.by, 'هشام');
});

test('idempotent operations (offline replay) and conflict handling', async () => {
  const { core, dist, slices } = await setup();
  const h = dist.hisham.user; const t = slices.hisham[0];
  const r1 = await core.distributorAction(h, t, 'DELIVERED', null, { opKey: 'op-1', clientTime: '2025-03-10T09:00:00Z' });
  const r2 = await core.distributorAction(h, t, 'DELIVERED', null, { opKey: 'op-1' });
  assert.equal(r1.replayed, false); assert.equal(r2.replayed, true);
  assert.equal((await core.parcelDetail(t)).events.filter((e) => e.type === 'DELIVERED').length, 1);
  assert.equal((await core.parcelDetail(t)).events.at(-1).clientTime, '2025-03-10T09:00:00Z');
  // a replayed key from another user is refused
  await assert.rejects(() => core.distributorAction(dist.shamsou.user, t, 'DELIVERED', null, { opKey: 'op-1' }), (e) => e.status === 403);
  // queued offline action that is stale is rejected by server validation (different op key, same parcel)
  await assert.rejects(() => core.distributorAction(h, t, 'DELIVERED', null, { opKey: 'op-2' }), (e) => e.code === 'INVALID_STATE');
});

test('RECEIVER rules: warnings, review for wrong distributor, no silent ownership change', async () => {
  const { core, admin, dist, slices } = await setup();
  const t = slices.shamsou[0];
  await core.distributorAction(dist.shamsou.user, t, 'RETURNED');
  const chk = await core.receiveCheck(admin, t, dist.hisham.id);
  assert.equal(chk.ok, true); assert.equal(chk.requiresConfirm, true); assert.match(chk.warnings[0], /شمسو/);
  assert.equal(chk.previousStatus, 'RETURN_PENDING'); assert.equal(chk.distributorName, 'شمسو');
  let r = await core.receiveCommit(admin, [{ tracking: t, expectedDistributorId: dist.hisham.id }]);
  assert.equal(r.received, 0); assert.equal(r.results[0].result, 'NEEDS_REVIEW');
  assert.equal((await core.parcelDetail(t)).status, 'RETURN_PENDING');
  r = await core.receiveCommit(admin, [{ tracking: t, expectedDistributorId: dist.hisham.id, confirmed: true, note: 'تالف' }]);
  assert.equal(r.received, 1);
  const det = await core.parcelDetail(t);
  assert.equal(det.status, 'RETURNED_TO_WAREHOUSE'); assert.equal(det.custody, 'WAREHOUSE');
  assert.equal(det.receipts[0].previousDistributor, 'شمسو'); assert.equal(det.receipts[0].receivedBy, 'المدير'); assert.equal(det.receipts[0].note, 'تالف');
  assert.ok(det.receivedAt);
  // delivered and unknown are blocked
  await core.distributorAction(dist.hisham.user, slices.hisham[0], 'DELIVERED');
  assert.equal((await core.receiveCheck(admin, slices.hisham[0])).code, 'ALREADY_DELIVERED');
  assert.equal((await core.receiveCheck(admin, 'NOPE-123')).code, 'UNKNOWN_TRACKING');
  // undeclared (still ASSIGNED) parcel is receivable with a warning
  const u = await core.receiveCheck(admin, slices.hisham[1]);
  assert.equal(u.ok, true); assert.equal(u.warnings.length, 0, 'no declaration needed: the admin scan confirms'); assert.equal(u.requiresConfirm, false);
  // duplicate within one session
  r = await core.receiveCommit(admin, [{ tracking: slices.hisham[1] }, { tracking: slices.hisham[1] }]);
  assert.deepEqual([r.received, r.rejected], [1, 1]);
  // returned parcel can be assigned again, to a different distributor, creating a new assignment
  const re = await core.assign(admin, dist.ayoub.id, [t]);
  assert.equal(re.assigned, 1); assert.equal((await core.parcelDetail(t)).responsible, 'أيوب');
  await assert.rejects(() => core.distributorLookup(dist.shamsou.user, t), (e) => e.code === 'NOT_YOURS');
});

test('UNACCOUNTED flow is explicit and never automatic', async () => {
  const { core, admin, dist, slices } = await setup();
  const t = slices.ayoub[0];
  assert.equal((await core.dashboard()).unaccounted, 0);
  const m = await core.markUnaccounted(admin, [t, 'NOPE-999'], 'لم يحضر');
  assert.deepEqual([m.marked, m.rejected], [1, 1]);
  assert.equal((await core.dashboard()).unaccounted, 1);
  assert.equal((await core.computeReport(core.today())).totals.unaccounted, 1);
  assert.equal((await core.computeReport(core.today())).reconciled, true);
  await assert.rejects(() => core.distributorAction(dist.ayoub.user, t, 'DELIVERED'), (e) => e.code === 'INVALID_STATE');
  assert.equal((await core.assign(admin, dist.hisham.id, [t])).results[0].result, 'NEEDS_RESOLVE');
  // found in receiver -> requires confirmation
  assert.equal((await core.receiveCheck(admin, t)).requiresConfirm, true);
  await core.resolveUnaccounted(admin, t, 'ASSIGNED', 'وُجد مع الموزع');
  assert.equal((await core.parcelDetail(t)).status, 'ASSIGNED');
});

test('database enforces integrity even if application code is bypassed', async () => {
  const { core, slices } = await setup();
  const db = core.db; const t = slices.hisham[0];
  await assert.rejects(() => db.query("UPDATE parcel_events SET note='x'"), /immutable/);
  await assert.rejects(() => db.query('DELETE FROM parcel_events'), /immutable/);
  await assert.rejects(() => db.query('TRUNCATE parcel_events CASCADE'), /immutable/);
  await assert.rejects(() => db.query('DELETE FROM assignments'), /immutable/);
  await assert.rejects(() => db.query('DELETE FROM audit_log'), /immutable/);
  await assert.rejects(() => db.query('DELETE FROM parcels'), /cannot be deleted/);
  await assert.rejects(() => db.query("UPDATE parcels SET tracking_number='X1X1' WHERE tracking_number=$1", [t]), /immutable/);
  // legal transition through raw SQL is allowed, an illegal one is not (DELIVERED is final)
  await db.query("UPDATE parcels SET current_status='DELIVERED', custody='CUSTOMER' WHERE tracking_number=$1", [t]);
  await assert.rejects(() => db.query("UPDATE parcels SET current_status='ASSIGNED', custody='DISTRIBUTOR' WHERE tracking_number=$1", [t]), /illegal status transition/);
  // status/custody consistency and uniqueness
  await assert.rejects(() => db.query("UPDATE parcels SET custody='WAREHOUSE' WHERE tracking_number=$1", [t]), (e) => e.code === '23514');
  await assert.rejects(() => db.query("INSERT INTO parcels(tracking_number,current_status,custody,created_at,updated_at) VALUES ($1,'IN_WAREHOUSE','WAREHOUSE','a','a')", [slices.hisham[1]]), (e) => e.code === '23505');
});

test('atomicity: a failing batch leaves no partial assignment', async () => {
  const { core, admin, dist, warehouse } = await setup();
  const origTx = core.db.tx;
  let n = 0;
  const boom = (sql) => { if (/INSERT INTO parcel_events/.test(sql) && ++n === 3) throw new Error('boom'); };
  core.db.tx = (fn) => origTx((c) => fn({ ...c, query: (sql, p) => { boom(sql); return c.query(sql, p); }, one: (sql, p) => { boom(sql); return c.one(sql, p); } }));
  const before = await core.dashboard();
  await assert.rejects(() => core.assign(admin, dist.hisham.id, warehouse.slice(0, 5)), /boom/);
  core.db.tx = origTx;
  assert.equal((await core.dashboard()).assigned, before.assigned);
  assert.equal((await core.db.one('SELECT COUNT(*)::int c FROM assignments')).c, 160);
  assert.equal((await core.db.one("SELECT COUNT(*)::int c FROM parcels WHERE current_status='IN_WAREHOUSE'")).c, 40);
});

test('concurrency: two simultaneous actions on one parcel, only one wins', async () => {
  const { core, admin, dist, slices, warehouse } = await setup();
  const h = dist.hisham.user; const t = slices.hisham[0];
  const r = await Promise.allSettled([core.distributorAction(h, t, 'DELIVERED'), core.distributorAction(h, t, 'CANCELLED'), core.distributorAction(h, t, 'DELIVERED', null, { opKey: 'x1' }), core.distributorAction(h, t, 'DELIVERED', null, { opKey: 'x1' })]);
  const ok = r.filter((x) => x.status === 'fulfilled' && !x.value.replayed).length;
  assert.equal(ok, 1, 'exactly one state change');
  const evs = (await core.parcelDetail(t)).events.filter((e) => ['DELIVERED', 'CANCELLED'].includes(e.type));
  assert.equal(evs.length, 1);
  // two admins assigning the same warehouse parcel to different distributors at once
  const w = warehouse[0];
  const [a1, a2] = await Promise.all([core.assign(admin, dist.ayoub.id, [w]), core.assign(admin, dist.shamsou.id, [w])]);
  assert.equal(a1.assigned + a2.assigned, 1);
  assert.equal((await core.db.one('SELECT COUNT(*)::int c FROM assignments a JOIN parcels p ON p.id=a.parcel_id WHERE p.tracking_number=$1', [w])).c, 1);
});

test('timezone: day boundaries follow configured timezone', async () => {
  const { core, admin } = await setup();
  await core.setTimezone(admin, 'Asia/Riyadh');
  core.now = () => new Date('2025-03-10T21:30:00Z'); // 00:30 on the 11th in Riyadh (UTC+3)
  assert.equal(core.today(), '2025-03-11');
  await core.setTimezone(admin, 'Africa/Algiers'); // UTC+1
  assert.equal(core.today(), '2025-03-10');
  await assert.rejects(() => core.setTimezone(admin, 'Mars/Phobos'), /غير صالحة/);
});

test('CSV export contains BOM, totals and Arabic', async () => {
  const { core } = await setup();
  const csv = await core.reportCsv(core.today());
  assert.ok(csv.startsWith('\ufeff')); assert.match(csv, /هشام/); assert.match(csv, /المجموع,160/);
});

test('deactivated distributor loses access immediately', async () => {
  const { core, admin, dist } = await setup();
  const { token } = await core.login('hisham', 'hisham-pass-1234', 'x');
  assert.ok(await core.userByToken(token));
  await core.updateDistributor(admin, dist.hisham.id, { active: false });
  assert.equal(await core.userByToken(token), null);
  await assert.rejects(() => core.login('hisham', 'hisham-pass-1234', 'x'), (e) => e.code === 'BAD_LOGIN');
  await core.updateDistributor(admin, dist.hisham.id, { active: true });
  const reset = await core.resetDistributorPassword(admin, dist.hisham.id);
  await assert.rejects(() => core.login('hisham', 'hisham-pass-1234', 'x'));
  assert.ok((await core.login('hisham', reset.newPassword, 'x')).user.mustChangePassword);
});

test('work session: one open at a time, warehouse operations require it, distributors never blocked', async () => {
  const w = await makeWorld('Africa/Algiers', { openSession: false });
  const { core, admin, dist } = w;
  await assert.rejects(() => core.registerParcels(admin, ['S-0001']), (e) => e.code === 'NO_SESSION');
  const s1 = await core.openSession(admin);
  assert.equal(s1.number, 1); assert.equal(s1.open, true);
  await assert.rejects(() => core.openSession(admin), (e) => e.code === 'SESSION_OPEN');
  await core.registerParcels(admin, ['S-0001', 'S-0002', 'S-0003']);
  await core.assign(admin, dist.hisham.id, ['S-0001', 'S-0002']);
  const z1 = await core.closeSession(admin);
  assert.equal(z1.open, false); assert.equal(z1.z.reconciled, true);
  assert.deepEqual([z1.z.movements.registered, z1.z.movements.assigned, z1.z.closing.total, z1.z.closing.warehouse, z1.z.closing.withDistributors], [3, 2, 3, 1, 2]);
  // no session: admin warehouse operations blocked, distributor still works in the field
  for (const fn of [() => core.registerParcels(admin, ['S-0009']), () => core.assign(admin, dist.hisham.id, ['S-0003']), () => core.receiveCommit(admin, [{ tracking: 'S-0001' }]),
    () => core.unassign(admin, 'S-0002'), () => core.markUnaccounted(admin, ['S-0003'])]) await assert.rejects(fn, (e) => e.code === 'NO_SESSION');
  await core.distributorAction(dist.hisham.user, 'S-0001', 'DELIVERED');
  await core.distributorAction(dist.hisham.user, 'S-0002', 'RETURNED', 'x');
  // the next session's opening snapshot includes what happened between sessions; its Z report reconciles too
  const s2 = await core.openSession(admin);
  assert.equal(s2.number, 2);
  assert.equal(s2.z.opening.delivered, 1, 'delivery made while no session was open is in the opening stock');
  await core.receiveCommit(admin, [{ tracking: 'S-0002' }]);
  const z2 = (await core.closeSession(admin)).z;
  assert.equal(z2.reconciled, true);
  assert.equal(z2.movements.received, 1); assert.equal(z2.movements.delivered, 0);
  const h = z2.perDistributor.find((d) => d.name === 'هشام');
  assert.deepEqual([h.openingCustody, h.received, h.closingCustody], [1, 1, 0]);
  // a closed Z report cannot be changed or deleted, even with raw SQL
  await assert.rejects(() => core.db.query("UPDATE work_sessions SET z_report='{}' WHERE number=1"), /immutable/);
  await assert.rejects(() => core.db.query('DELETE FROM work_sessions'), /cannot be deleted/);
  assert.equal((await core.listSessions()).length, 2);
  const csv = await core.sessionCsv(z1.id);
  assert.match(csv, /^\ufeffZ-0001/); assert.match(csv, /هشام/); assert.match(csv, /المطابقة,OK/);
});

test('work session: open session shows a live provisional Z report; concurrent opens yield one session', async () => {
  const w = await makeWorld('Africa/Algiers', { openSession: false });
  const r = await Promise.allSettled([w.core.openSession(w.admin), w.core.openSession(w.admin)]);
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
  const cur = await w.core.currentSession();
  await w.core.registerParcels(w.admin, ['P-0001']);
  const live = await w.core.getSession(cur.id);
  assert.equal(live.provisional, true); assert.equal(live.z.movements.registered, 1); assert.equal(live.z.reconciled, true);
});

test('filtered search: status, distributor, warehouse, date range, text', async () => {
  const { core, dist, slices, clock } = await setup();
  for (const t of slices.hisham.slice(0, 5)) await core.distributorAction(dist.hisham.user, t, 'DELIVERED');
  let r = await core.queryParcels({ status: 'DELIVERED' });
  assert.equal(r.total, 5);
  r = await core.queryParcels({ status: 'ASSIGNED,DELIVERED', distributorId: dist.hisham.id });
  assert.equal(r.total, 30);
  r = await core.queryParcels({ distributorId: 0 });
  assert.equal(r.total, 40, 'warehouse = no distributor');
  r = await core.queryParcels({ q: 'CP0000' });
  assert.ok(r.total > 0 && r.parcels.every((p) => p.tracking.includes('CP0000')));
  r = await core.queryParcels({ status: 'ASSIGNED', limit: 10, offset: 0 });
  assert.equal(r.parcels.length, 10); assert.equal(r.total, 155);
  const today = core.today();
  assert.equal((await core.queryParcels({ from: today, to: today })).total, 200);
  clock.advance(3 * 24 * 3600 * 1000);
  const later = core.today();
  assert.equal((await core.queryParcels({ from: later })).total, 0);
  assert.equal((await core.queryParcels({ to: today, dateField: 'registered' })).total, 200);
});

const PW = 'Admin-Pass-123';
test('delete an operation: parcel goes back, counters and reports follow, history keeps it struck out', async () => {
  const { core, admin, dist, slices } = await setup();
  const h = dist.hisham.user; const t = slices.hisham[0];
  await core.distributorAction(h, t, 'DELIVERED', 'تم');
  const delivered = (await core.parcelDetail(t)).deletableId;
  assert.equal((await core.dashboard()).delivered, 1);
  await core.voidEvent(admin, delivered, 'سُجّل بالخطأ', PW);
  const d = await core.parcelDetail(t);
  assert.deepEqual([d.status, d.responsible, d.deliveredAt], ['ASSIGNED', 'هشام', null]);
  assert.equal(d.history.find((e) => e.id === delivered).voidReason, 'سُجّل بالخطأ');
  assert.ok(!d.events.some((e) => e.type === 'DELIVERED'), 'live history no longer has it');
  assert.equal((await core.dashboard()).delivered, 0);
  assert.equal((await core.computeReport(core.today())).totals.delivered, 0);
  assert.ok(!(await core.distributorHistory(h)).some((e) => e.type === 'DELIVERED'));
  assert.deepEqual((await core.distributorLookup(h, t)).allowedActions, ['DELIVERED', 'CANCELLED', 'RETURNED'], 'distributor can act again');
  // restore brings it back
  await core.restoreEvent(admin, delivered, 'كان صحيحاً', PW);
  assert.equal((await core.parcelDetail(t)).status, 'DELIVERED');
  // only the latest operation can be deleted
  const assignedEv = (await core.parcelDetail(t)).events.find((e) => e.type === 'ASSIGNED').id;
  await assert.rejects(() => core.voidEvent(admin, assignedEv, 'x1', PW), (e) => e.code === 'NOT_LAST');
  // restore is refused when the parcel moved on
  await core.voidEvent(admin, delivered, 'خطأ', PW);
  await core.distributorAction(h, t, 'CANCELLED');
  await assert.rejects(() => core.restoreEvent(admin, delivered, 'x1', PW), (e) => e.code === 'CANNOT_RESTORE');
  assert.equal((await core.computeReport(core.today())).reconciled, true);
  await assert.rejects(() => core.db.query('UPDATE event_voids SET reason=$1', ['hack']), /cannot be edited/);
});

test('edit an operation: delivered by mistake becomes return, done by the admin for the distributor', async () => {
  const { core, admin, dist, slices } = await setup();
  const h = dist.hisham.user; const t = slices.hisham[1];
  await core.distributorAction(h, t, 'DELIVERED');
  const id = (await core.parcelDetail(t)).editableId;
  await core.correctEvent(admin, id, 'RETURNED', 'الزبون رفض', 'خطأ في الضغط', PW);
  const d = await core.parcelDetail(t);
  assert.equal(d.status, 'RETURN_PENDING');
  const last = d.events.at(-1);
  assert.deepEqual([last.type, last.by, last.distributor, last.note], ['RETURN_DECLARED', 'المدير', 'هشام', 'الزبون رفض']);
  assert.ok((await core.distributorHistory(h)).some((e) => e.tracking === t && e.type === 'RETURN_DECLARED'), 'distributor sees the corrected operation');
  // a correction that is not allowed from the restored state is refused and nothing changes
  const id2 = (await core.parcelDetail(t)).editableId;
  await core.distributorAction(h, slices.hisham[2], 'CANCELLED');
  const cancelId = (await core.parcelDetail(slices.hisham[2])).editableId;
  await core.correctEvent(admin, cancelId, 'DELIVERED', null, 'سلّمه فعلاً', PW);
  assert.equal((await core.parcelDetail(slices.hisham[2])).status, 'DELIVERED');
  const assignedOnly = (await core.parcelDetail(slices.hisham[3])).deletableId;
  await assert.rejects(() => core.correctEvent(admin, assignedOnly, 'DELIVERED', null, 'x1', PW), (e) => e.code === 'NOT_EDITABLE');
  assert.ok(id2);
});

test('delete back to nothing: parcel removed from the system, can be taken in again; receipts follow deletions', async () => {
  const { core, admin, dist, warehouse, slices } = await setup();
  const w = warehouse[0];
  await core.assign(admin, dist.ayoub.id, [w]);
  await core.voidEvent(admin, (await core.parcelDetail(w)).deletableId, 'أُسند بالخطأ', PW);
  assert.equal((await core.parcelDetail(w)).status, 'IN_WAREHOUSE');
  await core.voidEvent(admin, (await core.parcelDetail(w)).deletableId, 'ليس طردنا', PW);
  const d = await core.parcelDetail(w);
  assert.equal(d.removed, true);
  assert.equal((await core.dashboard()).total, 199);
  assert.equal((await core.searchParcels(w)).length, 0);
  assert.equal((await core.assign(admin, dist.ayoub.id, [w])).results[0].result, 'NOT_IN_WAREHOUSE');
  assert.equal((await core.computeReport(core.today())).global.total, 199);
  assert.equal((await core.registerParcels(admin, [w])).registered, 1, 'taken in again');
  assert.equal((await core.dashboard()).total, 200);
  // receipt deletion: parcel goes back to the distributor's custody, receipt hidden
  const t = slices.shamsou[0];
  await core.distributorAction(dist.shamsou.user, t, 'RETURNED');
  await core.receiveCommit(admin, [{ tracking: t }]);
  await core.voidEvent(admin, (await core.parcelDetail(t)).deletableId, 'لم يصل فعلاً', PW);
  const r = await core.parcelDetail(t);
  assert.deepEqual([r.status, r.responsible, r.receipts.length], ['RETURN_PENDING', 'شمسو', 0]);
});

test('Z report follows deletions, a closed session is marked modified; sessions: delete only empty, hide/unhide', async () => {
  const { core, admin, dist, slices } = await setup();
  const t = slices.hisham[0];
  await core.distributorAction(dist.hisham.user, t, 'DELIVERED');
  const closed = await core.closeSession(admin);
  assert.equal(closed.z.movements.delivered, 1); assert.equal(closed.modified, false);
  await core.openSession(admin);
  await core.voidEvent(admin, (await core.parcelDetail(t)).deletableId, 'خطأ', PW);
  const again = await core.getSession(closed.id);
  assert.equal(again.modified, true); assert.equal(again.z.movements.delivered, 0); assert.equal(again.original.movements.delivered, 1);
  assert.equal(again.z.reconciled, true);
  await assert.rejects(() => core.deleteSession(admin, closed.id, PW), (e) => e.code === 'NOT_EMPTY');
  await core.hideSession(admin, closed.id, true, 'قديمة', PW);
  assert.equal((await core.listSessions()).some((s) => s.id === closed.id), false);
  assert.equal((await core.listSessions({ includeHidden: true })).find((s) => s.id === closed.id).hiddenReason, 'قديمة');
  await core.hideSession(admin, closed.id, false, null, PW);
  assert.equal((await core.listSessions()).some((s) => s.id === closed.id), true);
  // an empty session (opened by mistake) can be deleted permanently
  await core.closeSession(admin);
  const empty = await core.openSession(admin);
  await core.deleteSession(admin, empty.id, PW);
  assert.equal(await core.currentSession(), null);
  await assert.rejects(() => core.db.query('DELETE FROM work_sessions'), /cannot be deleted/);
});

test('session counters start from zero, with parcels carried over', async () => {
  const { core, admin, dist, slices } = await setup();
  let s = (await core.dashboard()).session;
  assert.equal(s.assigned, 160);
  await core.closeSession(admin); await core.openSession(admin);
  s = (await core.dashboard()).session;
  assert.deepEqual([s.registered, s.assigned, s.delivered, s.carriedOver], [0, 0, 0, 160]);
  await core.distributorAction(dist.hisham.user, slices.hisham[0], 'DELIVERED');
  s = (await core.dashboard()).session;
  assert.deepEqual([s.delivered, s.carriedOver], [1, 159]);
  assert.equal((await core.dashboard()).delivered, 1);
});

test('delete a distributor: refused while holding parcels, name and username reusable afterwards', async () => {
  const { core, admin, dist, slices } = await setup();
  await assert.rejects(() => core.deleteDistributor(admin, dist.abdelilah.id, PW), (e) => e.code === 'HAS_PARCELS' && e.extra.parcels === 40);
  for (const t of slices.abdelilah) await core.distributorAction(dist.abdelilah.user, t, 'DELIVERED');
  await core.deleteDistributor(admin, dist.abdelilah.id, PW);
  assert.ok(!(await core.listDistributors()).some((d) => d.id === dist.abdelilah.id));
  await assert.rejects(() => core.login('abdelilah', 'abdelilah-pass-1234', 'x'), (e) => e.code === 'BAD_LOGIN');
  assert.match((await core.parcelDetail(slices.abdelilah[0])).lastDistributor, /عبد الإله \(محذوف/);
  const again = await core.createDistributor(admin, { name: 'عبد الإله', username: 'abdelilah', password: 'new-pass-1234' });
  assert.ok(again.id);
  await assert.rejects(() => core.assign(admin, dist.abdelilah.id, ['x']), (e) => e.status === 404);
  // edit username
  await core.updateDistributor(admin, dist.hisham.id, { username: 'hisham2' });
  assert.ok((await core.login('hisham2', 'hisham-pass-1234', 'y')).token);
  await assert.rejects(() => core.updateDistributor(admin, dist.ayoub.id, { username: 'hisham2' }), (e) => e.code === 'DUPLICATE');
});

test('session counters open their parcel lists (same numbers as the counters)', async () => {
  const { core, admin, dist, slices } = await setup();
  const s1 = (await core.dashboard()).session;
  assert.equal((await core.sessionParcels(s1.id, 'ASSIGNED')).total, s1.assigned);
  assert.equal((await core.sessionParcels(s1.id, 'REGISTERED')).total, 200);
  await core.closeSession(admin); const s2 = await core.openSession(admin);
  for (const t of slices.hisham.slice(0, 3)) await core.distributorAction(dist.hisham.user, t, 'DELIVERED', 'تم');
  await core.distributorAction(dist.hisham.user, slices.hisham[3], 'RETURNED');
  await core.receiveCommit(admin, [{ tracking: slices.hisham[3] }]);
  const c = (await core.dashboard()).session;
  const del = await core.sessionParcels(s2.id, 'DELIVERED');
  assert.deepEqual([del.total, c.delivered], [3, 3]);
  assert.deepEqual([del.parcels[0].distributor, del.parcels[0].by, del.parcels[0].note], ['هشام', 'هشام', 'تم']);
  assert.equal((await core.sessionParcels(s2.id, 'RECEIVED_AT_WAREHOUSE')).total, c.received);
  assert.equal((await core.sessionParcels(s2.id, 'CARRIED')).total, 160, 'carried over = in custody when the session opened');
  assert.equal((await core.sessionParcels(s2.id, 'CARRIED_NOW')).total, c.carriedOver, 'home line = carried in and still held');
  // deleted operations disappear from the list too
  await core.voidEvent(admin, (await core.parcelDetail(slices.hisham[0])).deletableId, 'خطأ', 'Admin-Pass-123');
  assert.equal((await core.sessionParcels(s2.id, 'DELIVERED')).total, 2);
  await assert.rejects(() => core.sessionParcels(s2.id, 'DROP TABLE'), (e) => e.code === 'BAD_INPUT');
});

test('distributor home numbers open exactly the parcels they count', async () => {
  const { core, dist, slices } = await setup();
  const h = dist.hisham.user;
  for (const t of slices.hisham.slice(0, 4)) await core.distributorAction(h, t, 'DELIVERED');
  await core.distributorAction(h, slices.hisham[4], 'CANCELLED');
  await core.distributorAction(h, slices.hisham[5], 'RETURNED');
  const s = await core.distributorSummary(h);
  for (const k of ['assigned', 'delivered', 'cancelled', 'returnPending', 'outstanding']) assert.equal((await core.distributorSummaryParcels(h, k)).total, s[k], k);
  assert.ok((await core.distributorSummaryParcels(h, 'delivered')).parcels.every((p) => p.status === 'DELIVERED'));
  assert.ok(!(await core.distributorSummaryParcels(h, 'assigned')).parcels.some((p) => slices.shamsou.includes(p.tracking)), 'only his own');
  await assert.rejects(() => core.distributorSummaryParcels(h, 'x'), (e) => e.code === 'BAD_INPUT');
  await assert.rejects(() => core.distributorSummaryParcels({ role: 'ADMIN', id: 1 }, 'assigned'), (e) => e.status === 403);
});

test('quick login (device token): enroll needs the password, token is hashed, revoked by password change/reset/deactivation', async () => {
  const { core, admin, dist } = await setup();
  const h = dist.hisham.user; const dev = 'phone-1234-abcd';
  await assert.rejects(() => core.enrollDevice(h, 'wrong-pass-123', dev, 'Samsung'), (e) => e.code === 'BAD_PASSWORD' && e.status === 403);
  await assert.rejects(() => core.enrollDevice(h, 'hisham-pass-1234', 'x', 'Samsung'), (e) => e.code === 'BAD_INPUT');
  const { token } = await core.enrollDevice(h, 'hisham-pass-1234', dev, 'Samsung');
  assert.ok(token.length >= 40);
  const stored = (await core.db.one('SELECT token_hash FROM device_tokens')).token_hash;
  assert.notEqual(stored, token); assert.match(stored, /^[0-9a-f]{64}$/);
  const r = await core.deviceLogin(token, dev, '9.9.9.9');
  assert.equal((await core.userByToken(r.token)).username, 'hisham'); assert.equal(r.user.role, 'DISTRIBUTOR');
  await assert.rejects(() => core.deviceLogin(token, 'another-phone-1', '9.9.9.9'), (e) => e.code === 'BAD_DEVICE', 'a token is bound to its phone');
  // re-enrolling the same phone replaces the old token
  const second = await core.enrollDevice(h, 'hisham-pass-1234', dev, 'Samsung');
  await assert.rejects(() => core.deviceLogin(token, dev, '9.9.9.9'), (e) => e.code === 'BAD_DEVICE');
  assert.ok((await core.deviceLogin(second.token, dev, '9.9.9.9')).token);
  assert.equal((await core.deviceStatus(h, dev)).enrolled, true);
  // the phone can give its token up (after 3 wrong attempts) without a session
  assert.equal((await core.forgetDevice(second.token, dev)).removed, true);
  await assert.rejects(() => core.deviceLogin(second.token, dev, '9.9.9.9'), (e) => e.code === 'BAD_DEVICE');
  // password change revokes
  const t3 = (await core.enrollDevice(h, 'hisham-pass-1234', dev)).token;
  await core.changePassword(h, 'hisham-pass-1234', 'brand-new-pass-1', '1.1.1.1');
  await assert.rejects(() => core.deviceLogin(t3, dev, '9.9.9.9'), (e) => e.code === 'BAD_DEVICE');
  // admin reset revokes; deactivation blocks
  const s = dist.shamsou.user; const t4 = (await core.enrollDevice(s, 'shamsou-pass-1234', dev)).token;
  await core.resetDistributorPassword(admin, dist.shamsou.id);
  await assert.rejects(() => core.deviceLogin(t4, dev, '9.9.9.9'), (e) => e.code === 'BAD_DEVICE');
  const a = dist.ayoub.user; const t5 = (await core.enrollDevice(a, 'ayoub-pass-1234', dev)).token;
  await core.updateDistributor(admin, dist.ayoub.id, { active: false });
  await assert.rejects(() => core.deviceLogin(t5, dev, '9.9.9.9'), (e) => e.code === 'BAD_DEVICE');
  assert.equal((await core.db.one('SELECT COUNT(*)::int n FROM device_tokens WHERE user_id=$1', [a.id])).n, 0);
  // admin can use it too, and an expired token (91 days) is refused
  const ad = await core.enrollDevice(admin, 'Admin-Pass-123', 'admin-phone-1');
  assert.equal((await core.deviceLogin(ad.token, 'admin-phone-1', '9.9.9.9')).user.role, 'ADMIN');
  core.now = ((n) => () => new Date(n() .getTime() + 91 * 24 * 3600 * 1000))(core.now);
  await assert.rejects(() => core.deviceLogin(ad.token, 'admin-phone-1', '9.9.9.9'), (e) => e.code === 'BAD_DEVICE');
});

test('quick login: guessing tokens is rate limited per address', async () => {
  const { core } = await setup();
  for (let i = 0; i < 5; i++) await assert.rejects(() => core.deviceLogin('x'.repeat(43), 'phone-1234-abcd', '5.5.5.5'), (e) => e.code === 'BAD_DEVICE');
  await assert.rejects(() => core.deviceLogin('x'.repeat(43), 'phone-1234-abcd', '5.5.5.5'), (e) => e.code === 'LOCKED');
  await assert.rejects(() => core.deviceLogin('x'.repeat(43), 'phone-1234-abcd', '6.6.6.6'), (e) => e.code === 'BAD_DEVICE', 'other addresses unaffected');
});

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
function listen(core) { const ev = []; core.bus.on('change', (e) => ev.push(e)); return ev; }

test('chat: distributors only reach their own thread, admin reaches all, unread and read, immutable', async () => {
  const { core, admin, dist } = await makeWorld('Africa/Algiers');
  const ev = listen(core); const h = dist.hisham.user; const s = dist.shamsou.user;
  const m1 = await core.chatSend(h, null, '  السلام عليكم  ');
  assert.equal(m1.body, 'السلام عليكم'); assert.equal(m1.fromRole, 'DISTRIBUTOR');
  await assert.rejects(() => core.chatSend(h, dist.shamsou.id, 'x1'), (e) => e.status === 403);
  await assert.rejects(() => core.chatMessages(h, dist.shamsou.id), (e) => e.status === 403);
  await assert.rejects(() => core.chatRead(h, dist.shamsou.id), (e) => e.status === 403);
  assert.equal((await core.chatMessages(s)).messages.length, 0, "Shamsou does not see Hisham's messages");
  await assert.rejects(() => core.chatSend(h, null, '   '), (e) => e.code === 'BAD_INPUT');
  await assert.rejects(() => core.chatSend(h, null, 'x'.repeat(2001)), (e) => e.code === 'BAD_INPUT');
  const a1 = await core.chatSend(admin, dist.hisham.id, 'وعليكم السلام');
  await tick();
  // unread: admin has 1 (from Hisham), Hisham has 1 (from admin)
  assert.equal((await core.chatUnread(admin)).total, 1); assert.equal((await core.chatUnread(h)).total, 1); assert.equal((await core.chatUnread(s)).total, 0);
  const th = await core.chatThreads(admin);
  assert.equal(th.find((t) => t.distributorId === dist.hisham.id).unread, 1);
  assert.equal(th[0].distributorId, dist.hisham.id, 'thread with the latest message first');
  assert.equal((await core.chatThreads(h)).length, 1);
  // realtime events carry only what the receiver needs, with the thread id used for per-user filtering
  const chatEv = ev.filter((e) => e.type === 'chat');
  assert.deepEqual(chatEv.map((e) => [e.distributorId, e.fromRole, e.text]), [[dist.hisham.id, 'DISTRIBUTOR', 'السلام عليكم'], [dist.hisham.id, 'ADMIN', 'وعليكم السلام']]);
  assert.equal((await core.chatRead(admin, dist.hisham.id)).marked, 1);
  assert.equal((await core.chatUnread(admin)).total, 0); assert.equal((await core.chatUnread(h)).total, 1, "admin reading does not clear the distributor's own unread");
  assert.equal((await core.chatRead(h)).marked, 1);
  const page = await core.chatMessages(admin, dist.hisham.id, { limit: 1 });
  assert.deepEqual([page.messages.length, page.hasMore, page.messages[0].id], [1, true, a1.id]);
  assert.equal((await core.chatMessages(admin, dist.hisham.id, { after: m1.id })).messages.length, 1);
  await assert.rejects(() => core.db.query("UPDATE messages SET body='x1' WHERE id=$1", [m1.id]), /cannot be edited/);
  await assert.rejects(() => core.db.query('DELETE FROM messages'), /cannot be deleted/);
  // deleted / inactive distributors
  await core.updateDistributor(admin, dist.ayoub.id, { active: false });
  await assert.rejects(() => core.chatSend(admin, dist.ayoub.id, 'مرحبا'), (e) => e.code === 'INACTIVE');
  await assert.rejects(() => core.chatMessages(admin, 9999), (e) => e.status === 404);
});

test('chat: rate limit', async () => {
  const { core, dist } = await makeWorld('Africa/Algiers');
  for (let i = 0; i < 30; i++) await core.chatSend(dist.hisham.user, null, `m${i}`);
  await assert.rejects(() => core.chatSend(dist.hisham.user, null, 'one too many'), (e) => e.status === 429);
});

test('calls: ring, answer, signalling only between the two parties, end is logged in the thread', async () => {
  const { core, admin, dist } = await makeWorld('Africa/Algiers');
  const ev = listen(core); const h = dist.hisham.user; const s = dist.shamsou.user;
  const started = await core.callStart(admin, dist.hisham.id, true);
  assert.equal(started.busy, false); await tick();
  const inc = ev.find((e) => e.type === 'call' && e.event === 'incoming');
  assert.deepEqual([inc.toUsers, inc.video, inc.fromRole, inc.fromName], [[h.id], true, 'ADMIN', 'المدير']);
  await assert.rejects(() => core.callAnswer(s, started.callId, true), (e) => e.status === 403, 'only the called user may answer');
  await assert.rejects(() => core.callSignal(admin, started.callId, { type: 'offer', data: {} }), (e) => e.status === 403, 'no signalling before it is answered');
  await core.callAnswer(h, started.callId, true); await tick();
  assert.ok(ev.some((e) => e.event === 'accepted' && e.toUsers[0] === admin.id));
  await core.callSignal(admin, started.callId, { type: 'offer', data: { sdp: 'v=0' } });
  await core.callSignal(h, started.callId, { type: 'answer', data: { sdp: 'v=0' } });
  await core.callSignal(h, started.callId, { type: 'ice', data: { candidate: 'a' } }); await tick();
  const sig = ev.filter((e) => e.event === 'signal');
  assert.deepEqual(sig.map((e) => [e.toUsers[0], e.signal.type]), [[h.id, 'offer'], [admin.id, 'answer'], [admin.id, 'ice']], 'each signal goes only to the other party');
  await assert.rejects(() => core.callSignal(s, started.callId, { type: 'ice', data: {} }), (e) => e.status === 403, 'a third user cannot inject signals');
  await assert.rejects(() => core.callSignal(h, started.callId, { type: 'evil', data: {} }), (e) => e.code === 'BAD_INPUT');
  await assert.rejects(() => core.callSignal(h, started.callId, { type: 'ice', data: 'x'.repeat(30000) }), (e) => e.code === 'BAD_INPUT');
  await assert.rejects(() => core.callStart(h, null, false), (e) => e.code === 'ALREADY_IN_CALL');
  await assert.rejects(() => core.callStart(admin, dist.shamsou.id, false), (e) => e.code === 'ALREADY_IN_CALL');
  await core.callEnd(h, started.callId); await tick();
  assert.equal(core.callsActive(), 0);
  assert.ok(ev.some((e) => e.event === 'ended' && e.result === 'answered' && e.toUsers.includes(admin.id) && e.toUsers.includes(h.id)));
  const log = (await core.chatMessages(admin, dist.hisham.id)).messages.at(-1);
  assert.deepEqual([log.kind, log.meta.video, log.meta.result, /مكالمة فيديو \(\d+:\d\d\)/.test(log.body)], ['call', true, 'answered', true]);
  await core.callEnd(h, started.callId); // ending twice is harmless
  // after the call both can call again
  assert.equal((await core.callStart(h, null, false)).busy, false);
});

test('calls: decline, cancel, missed, busy, distributor calling rings every admin and the first answer wins', async () => {
  const { core, admin, dist } = await makeWorld('Africa/Algiers', { callRingMs: 250 });
  await core.createAdmin('admin2', 'Admin-Two-123', 'مدير ثان');
  const admin2 = await core.userByToken((await core.login('admin2', 'Admin-Two-123', '3.3.3.3')).token);
  const ev = listen(core); const h = dist.hisham.user; const s = dist.shamsou.user;
  const lastCall = async (did) => (await core.chatMessages(admin, did)).messages.filter((m) => m.kind === 'call').at(-1);
  // declined
  let c = await core.callStart(admin, dist.hisham.id, false); await core.callAnswer(h, c.callId, false); await tick();
  assert.equal((await lastCall(dist.hisham.id)).meta.result, 'declined'); assert.equal(core.callsActive(), 0);
  // cancelled by the caller before an answer = missed for the callee
  c = await core.callStart(admin, dist.hisham.id, false); await core.callEnd(admin, c.callId); await tick();
  assert.equal((await lastCall(dist.hisham.id)).meta.result, 'missed');
  // nobody answers: missed after the ring time
  c = await core.callStart(admin, dist.hisham.id, false); await tick(450);
  assert.equal(core.callsActive(), 0); assert.equal((await lastCall(dist.hisham.id)).meta.result, 'missed');
  assert.ok(ev.some((e) => e.event === 'ended' && e.callId === c.callId && e.result === 'missed'));
  // busy callee: Hisham is in a call with the admin, a second admin cannot reach him
  const first = await core.callStart(admin, dist.hisham.id, false); await core.callAnswer(h, first.callId, true);
  const second = await core.callStart(admin2, dist.hisham.id, false);
  assert.equal(second.busy, true); assert.equal(core.callsActive(), 1);
  assert.equal((await lastCall(dist.hisham.id)).meta.result, 'busy');
  await core.callEnd(admin, first.callId);
  // distributor calls: both admins ring, admin2 answers, admin is told it was answered elsewhere
  ev.length = 0; c = await core.callStart(s, null, false); await tick();
  const rung = ev.find((e) => e.event === 'incoming').toUsers.sort();
  assert.deepEqual(rung, [admin.id, admin2.id].sort());
  await core.callAnswer(admin2, c.callId, true); await tick();
  assert.ok(ev.some((e) => e.event === 'answered_elsewhere' && e.toUsers.includes(admin.id)));
  await assert.rejects(() => core.callAnswer(admin, c.callId, true), (e) => e.status === 403, 'the second admin is too late');
  assert.ok(ev.some((e) => e.event === 'accepted' && e.toUsers[0] === s.id));
  await core.callEnd(s, c.callId);
  // a declining admin does not end a call another admin may still answer
  c = await core.callStart(s, null, true); await core.callAnswer(admin, c.callId, false); assert.equal(core.callsActive(), 1);
  await core.callAnswer(admin2, c.callId, false); await tick(); assert.equal(core.callsActive(), 0);
  assert.equal((await lastCall(dist.shamsou.id)).meta.result, 'declined');
  // an inactive distributor cannot be called
  await core.updateDistributor(admin, dist.ayoub.id, { active: false });
  await assert.rejects(() => core.callStart(admin, dist.ayoub.id, false), (e) => e.code === 'INACTIVE');
});

test('rtc config: STUN by default; Cloudflare / Metered / static TURN when configured; failures fall back to STUN', async () => {
  const mk = (env, fetchImpl) => makeWorld('Africa/Algiers', { env, fetch: fetchImpl });
  let w = await mk({}); let r = await w.core.iceServers();
  assert.equal(r.turn, false); assert.match(r.iceServers[0].urls[0], /^stun:/);
  let seen; w = await mk({ CF_TURN_KEY_ID: 'kid', CF_TURN_API_TOKEN: 'secret-token' }, async (url, o) => { seen = { url, auth: o.headers.Authorization, body: o.body }; return { ok: true, json: async () => ({ iceServers: [{ urls: ['stun:x'] }, { urls: ['turn:t'], username: 'u', credential: 'c' }] }) }; });
  r = await w.core.iceServers();
  assert.equal(r.turn, true); assert.equal(r.iceServers.length, 2);
  assert.deepEqual([seen.url, seen.auth, JSON.parse(seen.body).ttl], ['https://rtc.live.cloudflare.com/v1/turn/keys/kid/credentials/generate-ice-servers', 'Bearer secret-token', 86400]);
  await w.core.iceServers(); // cached: no second lookup
  w = await mk({ METERED_APP: 'myapp', METERED_API_KEY: 'k1' }, async (url) => { seen = url; return { ok: true, json: async () => [{ urls: 'turn:m', username: 'u', credential: 'c' }] }; });
  r = await w.core.iceServers(); assert.equal(r.turn, true); assert.equal(seen, 'https://myapp.metered.live/api/v1/turn/credentials?apiKey=k1');
  w = await mk({ TURN_URLS: 'turn:a:3478, turns:a:5349', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' });
  r = await w.core.iceServers(); assert.deepEqual(r.iceServers[1].urls, ['turn:a:3478', 'turns:a:5349']);
  w = await mk({ CF_TURN_KEY_ID: 'kid', CF_TURN_API_TOKEN: 't' }, async () => { throw new Error('offline'); });
  r = await w.core.iceServers(); assert.equal(r.turn, false); assert.match(r.iceServers[0].urls[0], /^stun:/);
});

test('push (Firebase): tokens, per-event choices, call ringing channel, missed/chat, pending call, dead tokens removed, off without credentials', async () => {
  const crypto = require('node:crypto');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = { client_email: 'svc@proj.iam.gserviceaccount.com', project_id: 'proj-1', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  const sent = []; let authBody = null; const dead = new Set();
  const fetchImpl = async (url, o) => {
    if (url === 'https://oauth2.googleapis.com/token') { authBody = o.body; return { ok: true, json: async () => ({ access_token: 'AT', expires_in: 3600 }) }; }
    const m = JSON.parse(o.body).message; if (dead.has(m.token)) return { ok: false, status: 404, text: async () => 'UNREGISTERED' };
    sent.push({ url, auth: o.headers.Authorization, m }); return { ok: true, status: 200 };
  };
  const w = await makeWorld('Africa/Algiers', { env: { FCM_SERVICE_ACCOUNT: JSON.stringify(account) }, fetch: fetchImpl });
  const { core, admin, dist } = w; const T = (c) => `token-${c}`.padEnd(30, 'x');
  const settle = () => new Promise((r) => setTimeout(r, 150));
  await assert.rejects(() => core.pushRegister(admin, 'short', {}), /غير صالح/);
  await core.pushRegister(admin, T('admin'), { chat: true, calls: true, delivered: false });
  await core.pushRegister(dist.hisham.user, T('hisham'), {});
  await core.pushRegister(dist.shamsou.user, T('shamsou'), {});
  // the JWT sent to Google is really signed by the service account key
  await core.chatSend(dist.hisham.user, null, 'مرحبا'); await settle();
  const [h, c, sg] = decodeURIComponent(authBody.split('assertion=')[1]).split('.');
  assert.ok(crypto.createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sg, 'base64url')));
  assert.deepEqual(sent.map((x) => x.m.token), [T('admin')]); // only the admin side; not hisham himself, not another distributor
  assert.equal(sent[0].auth, 'Bearer AT'); assert.equal(sent[0].m.notification.title, 'هشام'); assert.equal(sent[0].m.notification.body, 'مرحبا');
  assert.equal(sent[0].m.data.url, `#/chat/${dist.hisham.id}`); assert.equal(sent[0].m.android.priority, 'HIGH');
  // reply goes to hisham only
  sent.length = 0; await core.chatSend(admin, dist.hisham.id, 'أهلاً'); await settle();
  assert.deepEqual(sent.map((x) => x.m.token), [T('hisham')]); assert.equal(sent[0].m.data.url, '#/chat');
  // an event the user switched off is not pushed; the others still are
  sent.length = 0; core.bus.emit('change', { type: 'parcel', action: 'DELIVERED', distributorId: dist.hisham.id, distributorName: 'هشام', tracking: '000000000001' }); await settle();
  assert.equal(sent.length, 0);
  core.bus.emit('change', { type: 'assigned', distributorId: dist.hisham.id, count: 3 }); await settle();
  assert.deepEqual(sent.map((x) => [x.m.token, x.m.notification.body]), [[T('hisham'), 'أُسند إليك 3 طرد']]);
  // incoming call: ring channel, short life, only the callee
  sent.length = 0; const r = await core.callStart(admin, dist.hisham.id, true); await settle();
  assert.equal(sent.length, 1); assert.equal(sent[0].m.token, T('hisham'));
  assert.equal(sent[0].m.android.notification.channel_id, 'cp-calls'); assert.equal(sent[0].m.android.ttl, '40s'); assert.match(sent[0].m.notification.title, /مكالمة فيديو من المدير/);
  // the phone that was closed asks "is something ringing for me?"
  assert.equal((await core.callPending(dist.hisham.user)).call.callId, r.callId);
  assert.equal((await core.callPending(dist.shamsou.user)).call, null);
  // missed call -> push to the callee
  sent.length = 0; await core.callEnd(admin, r.callId); await settle();
  assert.equal((await core.callPending(dist.hisham.user)).call, null);
  assert.ok(sent.some((x) => x.m.token === T('hisham') && x.m.notification.title === 'مكالمة فائتة' && x.m.android.notification.tag === `call|${r.callId}` && x.m.android.notification.channel_id === 'cp-workflow')); // replaces the ringing notification in the tray
  // a token Google reports as unregistered is deleted
  dead.add(T('shamsou')); await core.chatSend(admin, dist.shamsou.id, 'x'); await settle();
  assert.equal((await core.db.query('SELECT 1 FROM push_tokens WHERE token=$1', [T('shamsou')])).length, 0);
  // logout side: unregister only removes the caller's own token
  await core.pushUnregister(dist.shamsou.user, T('hisham')); assert.equal((await core.db.query('SELECT 1 FROM push_tokens WHERE token=$1', [T('hisham')])).length, 1);
  await core.pushUnregister(dist.hisham.user, T('hisham')); assert.equal((await core.db.query('SELECT 1 FROM push_tokens WHERE token=$1', [T('hisham')])).length, 0);
  // without credentials nothing is sent and nothing breaks
  const w2 = await makeWorld('Africa/Algiers', { env: {}, fetch: async () => { throw new Error('must not be called'); } });
  await w2.core.pushRegister(w2.admin, T('a2'), {}); await w2.core.chatSend(w2.dist.hisham.user, null, 'hi'); await settle();
  assert.equal(w2.core.pushEnabled(), false);
});

test('capital / small letters: same parcel whichever case is scanned; stored spelling kept; no case duplicates', async () => {
  const { core, admin, dist } = await makeWorld();
  await core.registerParcels(admin, ['CP00AB9DZ']);
  // registering again in small letters is a duplicate, not a second parcel
  let r = await core.registerParcels(admin, ['cp00ab9dz']);
  assert.equal(r.registered, 0); assert.equal(r.duplicates, 1);
  r = await core.registerParcels(admin, ['XY1abc', 'xy1ABC']); assert.equal(r.registered, 1); assert.equal(r.duplicates, 1);
  assert.equal((await core.db.one("SELECT COUNT(*)::int n FROM parcels WHERE upper(tracking_number)='CP00AB9DZ'")).n, 1);
  // assign / look up / act in any case
  r = await core.assign(admin, dist.hisham.id, ['cp00Ab9dz']); assert.equal(r.assigned, 1);
  assert.equal((await core.parcelDetail('cp00ab9dz')).tracking, 'CP00AB9DZ', 'the printed spelling is what is shown');
  const d = await core.distributorLookup(dist.hisham.user, 'Cp00aB9dZ'); assert.equal(d.status, 'ASSIGNED');
  await core.distributorAction(dist.hisham.user, 'cp00ab9dz', 'DELIVERED', null, { opKey: 'k-case-1' });
  assert.equal((await core.parcelDetail('CP00AB9DZ')).status, 'DELIVERED');
  // the database itself refuses a second spelling
  await assert.rejects(() => core.db.query("INSERT INTO parcels(tracking_number,current_status,custody,created_at,updated_at) VALUES ('cp00ab9dz','IN_WAREHOUSE','WAREHOUSE','x','x')"));
});

test('chat attachments: photo / voice / file checked by their bytes, size and quota limits, only the thread can read them', async () => {
  const w = await makeWorld('Africa/Algiers', { env: { CHAT_FILES_MAX_MB: '1' } });
  const { core, admin, dist } = w; const H = dist.hisham.user, S = dist.shamsou.user;
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(200, 1)]);
  const webm = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.alloc(300, 2)]);
  const pdf = Buffer.from('%PDF-1.4\n' + 'x'.repeat(100));
  const m1 = await core.chatSendFile(H, null, { kind: 'image', name: 'photo.png', caption: 'الطرد تالف' }, png);
  assert.equal(m1.kind, 'image'); assert.equal(m1.body, 'الطرد تالف'); assert.equal(m1.meta.mime, 'image/png'); assert.equal(m1.meta.size, png.length);
  const m2 = await core.chatSendFile(admin, dist.hisham.id, { kind: 'voice', duration: 75 }, webm);
  assert.equal(m2.kind, 'voice'); assert.equal(m2.body, 'رسالة صوتية (1:15)'); assert.equal(m2.meta.duration, 75);
  const m3 = await core.chatSendFile(H, null, { kind: 'file', name: '../../etc/فاتورة.pdf' }, pdf);
  assert.equal(m3.kind, 'file'); assert.equal(m3.meta.mime, 'application/pdf'); assert.ok(!m3.meta.name.includes('/'));
  // a photo / voice as a "file" keeps working; a file pretending to be a photo does not
  await assert.rejects(() => core.chatSendFile(H, null, { kind: 'image', name: 'x.png' }, pdf), /ليس صورة/);
  await assert.rejects(() => core.chatSendFile(H, null, { kind: 'voice' }, png), /ليس تسجيلاً/);
  await assert.rejects(() => core.chatSendFile(H, null, { kind: 'file', name: 'a.exe' }, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(50, 0)])), /غير مدعوم/);
  await assert.rejects(() => core.chatSendFile(H, null, { kind: 'file', name: 'x.html' }, Buffer.from([0, 1, 2, 3])), /غير مدعوم/);
  await assert.rejects(() => core.chatSendFile(H, null, { kind: 'image' }, Buffer.alloc(0)), /فارغ/);
  await assert.rejects(() => core.chatSendFile(H, null, { kind: 'image' }, Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(3 * 1024 * 1024)])), /كبير جداً/);
  // quota (1 MB in this test)
  const big = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(700 * 1024, 65)]);
  await core.chatSendFile(H, null, { kind: 'file', name: 'a.pdf' }, big);
  await assert.rejects(() => core.chatSendFile(H, null, { kind: 'file', name: 'b.pdf' }, big), /امتلأت/);
  // reading: the thread's distributor and the admin yes, another distributor no
  const f = await core.chatFile(H, m1.meta.fileId); assert.ok(f.data.equals(png)); assert.equal(f.mime, 'image/png');
  assert.ok((await core.chatFile(admin, m2.meta.fileId)).data.equals(webm));
  await assert.rejects(() => core.chatFile(S, m1.meta.fileId), /غير موجود/);
  await assert.rejects(() => core.chatSendFile(S, dist.hisham.id, { kind: 'image' }, png), /غير مصرّح/);
  // they appear in the thread, in order, and cannot be edited
  const { messages } = await core.chatMessages(admin, dist.hisham.id);
  assert.deepEqual(messages.map((m) => m.kind), ['image', 'voice', 'file', 'file']);
  await assert.rejects(() => core.db.query("UPDATE messages SET body='x' WHERE id=$1", [m1.id]));
});

test('admin confirmations: delete / restore / hide need no password and no reason (default reason, audit log kept)', async () => {
  const w = await makeWorld(); const { core, admin, dist } = w;
  await core.registerParcels(admin, ['NP000001']); await core.assign(admin, dist.hisham.id, ['NP000001']);
  await core.distributorAction(dist.hisham.user, 'NP000001', 'DELIVERED');
  const ev = (await core.parcelDetail('NP000001')).deletableId;
  await core.voidEvent(admin, ev, '', undefined);
  const d = await core.parcelDetail('NP000001'); assert.equal(d.status, 'ASSIGNED');
  assert.equal(d.history.find((e) => e.id === ev).voidReason, 'بقرار المدير');
  await core.restoreEvent(admin, ev, null, undefined); assert.equal((await core.parcelDetail('NP000001')).status, 'DELIVERED');
  const audit = (await core.db.query("SELECT action FROM audit_log WHERE action IN ('OPERATION_DELETED','OPERATION_RESTORED') ORDER BY id")).map((r) => r.action);
  assert.deepEqual(audit, ['OPERATION_DELETED', 'OPERATION_RESTORED']);
  // still admin only, also inside the core (not just the HTTP route)
  await assert.rejects(() => core.voidEvent(dist.hisham.user, ev, '', undefined), (e) => e.status === 403);
  await assert.rejects(() => core.deleteDistributor(dist.hisham.user, dist.ayoub.id), (e) => e.status === 403);
});

test('tracking format: new parcels must be yal-XX00XX (any letter case); existing parcels in other formats keep working', async () => {
  // plain numbers exist from before the rule (created with the check off), then the rule is switched on for the same data
  const old = await makeWorld('Africa/Algiers', { trackingFormat: 'any' });
  await old.core.registerParcels(old.admin, ['000000000123']);
  const w = await makeWorld('Africa/Algiers', { trackingFormat: 'strict' }); const { core, admin, dist } = w;
  const good = ['yal-LR78WA', 'YAL-lr78wa', 'Yal-aa11aa'];
  const r = await core.registerParcels(admin, [good[0], 'yal-LR78W', 'yal-LR7WA8', 'yal-1R78WA', 'LR78WA', 'yal_LR78WA', 'yal-LR78WAA', ' yal-lr78wb ', '000000000123', '123456', 'CP00000030DZ', 'yal-LR78WA ']);
  assert.equal(r.registered, 2, JSON.stringify(r.results)); // yal-LR78WA and yal-lr78wb (spaces around are trimmed)
  const rej = r.results.filter((x) => x.result === 'INVALID').map((x) => x.tracking);
  assert.deepEqual(rej, ['yal-LR78W', 'yal-LR7WA8', 'yal-1R78WA', 'LR78WA', 'yal_LR78WA', 'yal-LR78WAA', '000000000123', '123456', 'CP00000030DZ']);
  assert.ok(r.results.filter((x) => x.result === 'INVALID').every((x) => /yal-XX00XX/.test(x.message) || /غير صالح/.test(x.message)));
  // another letter case of a parcel that exists is the same parcel (duplicate), not a new one
  const r2 = await core.registerParcels(admin, [good[1], good[2]]); assert.equal(r2.duplicates, 1); assert.equal(r2.registered, 1);
  // direct assign (auto-register) obeys the rule too; assigning an in-warehouse parcel does not need a new check
  const a = await core.assign(admin, dist.hisham.id, ['yal-LR78WA', 'zz-bad-1', 'yal-QQ11QQ'], { autoRegister: true });
  assert.deepEqual(a.results.map((x) => x.result), ['ASSIGNED', 'INVALID', 'ASSIGNED']); assert.match(a.results[1].message, /yal-XX00XX/);
  // unknown / old format codes are still looked up normally (no crash, no "invalid format" blocking old data)
  await assert.rejects(() => core.parcelDetail('000000000123'), /غير معروف/);
  // a parcel that already exists in an old format can still be taken in again after deletion (only NEW numbers are checked)
  const ex = await w.core.db.query("INSERT INTO parcels(tracking_number,current_status,custody,created_at,updated_at,removed) VALUES ('OLD-777','IN_WAREHOUSE','WAREHOUSE','x','x',TRUE) RETURNING id");
  const back = await core.registerParcels(admin, ['OLD-777']); assert.equal(back.registered, 1);
});

test('bulk actions: unassign / unaccounted / receive / resolve / delete-last-operation on many parcels, per-parcel results, same rules as one by one', async () => {
  const { core, admin, dist } = await makeWorld(); const H = dist.hisham.user;
  const t = Array.from({ length: 12 }, (_, i) => `BK${String(i + 1).padStart(4, '0')}`);
  await core.registerParcels(admin, t); await core.assign(admin, dist.hisham.id, t.slice(0, 10));
  await core.distributorAction(H, t[8], 'DELIVERED'); await core.distributorAction(H, t[9], 'CANCELLED');
  // unassign 6 at once; the delivered one, the cancelled one, an unknown and a duplicate are refused / skipped with reasons
  let r = await core.bulkAction(admin, 'unassign', [t[0], t[1], t[2], t[3], t[4], t[5], t[8], t[9], 'NOPE0001', t[0].toLowerCase()]);
  assert.equal(r.requested, 9); assert.equal(r.done, 6); assert.equal(r.failed, 3);
  assert.deepEqual(r.results.filter((x) => !x.ok).map((x) => x.tracking).sort(), ['BK0009', 'BK0010', 'NOPE0001']);
  for (const x of t.slice(0, 6)) assert.equal((await core.parcelDetail(x)).status, 'IN_WAREHOUSE');
  assert.equal((await core.parcelDetail(t[8])).status, 'DELIVERED', 'a refused parcel is untouched');
  assert.equal((await core.parcelDetail(t[6])).status, 'ASSIGNED');
  // one audit line per parcel + one summary line
  assert.equal((await core.db.query("SELECT 1 FROM audit_log WHERE action='UNASSIGN'")).length, 6); assert.equal((await core.db.query("SELECT 1 FROM audit_log WHERE action='BULK_ACTION'")).length, 1);
  // unaccounted then resolve
  r = await core.bulkAction(admin, 'unaccounted', [t[6], t[7], t[9]], { note: 'جرد' }); assert.equal(r.done, 3);
  r = await core.bulkAction(admin, 'resolve', [t[6], t[7]], { to: 'WAREHOUSE' }); assert.equal(r.done, 2);
  assert.equal((await core.parcelDetail(t[6])).status, 'IN_WAREHOUSE');
  await assert.rejects(() => core.bulkAction(admin, 'resolve', [t[9]], { to: 'DELIVERED' }), /وجهة/);
  // receive the unaccounted cancelled parcel (found) in bulk
  r = await core.bulkAction(admin, 'receive', [t[9], t[0]]); assert.equal(r.done, 1); assert.equal(r.results.find((x) => !x.ok).tracking, t[0]);
  assert.equal((await core.parcelDetail(t[9])).status, 'RETURNED_TO_WAREHOUSE');
  // delete the latest operation of many parcels; expectType protects against deleting something else
  r = await core.bulkAction(admin, 'void', [t[8], t[1]], { expectType: 'DELIVERED' }); assert.deepEqual([r.done, r.failed], [1, 1]);
  assert.equal((await core.parcelDetail(t[8])).status, 'ASSIGNED');
  r = await core.bulkAction(admin, 'void', [t[10], t[11]], { expectType: 'REGISTERED' }); assert.equal(r.done, 2, JSON.stringify(r.results));
  assert.equal((await core.db.one('SELECT COUNT(*)::int n FROM parcels WHERE NOT removed AND tracking_number = ANY($1)', [[t[10], t[11]]])).n, 0);
  // limits and permissions
  await assert.rejects(() => core.bulkAction(admin, 'unassign', Array.from({ length: 101 }, (_, i) => `X${i}-AAA`)), /الحد الأقصى/);
  await assert.rejects(() => core.bulkAction(admin, 'unassign', []), /لم تحدد/);
  await assert.rejects(() => core.bulkAction(admin, 'drop-table', ['a']), /غير معروف/);
  await assert.rejects(() => core.bulkAction(H, 'unassign', [t[6]]), (e) => e.status === 403);
});
