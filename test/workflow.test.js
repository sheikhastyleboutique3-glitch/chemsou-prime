'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, trackingNumbers } = require('./helpers');

function setup() {
  const w = makeWorld();
  const all = trackingNumbers(200);
  const reg = w.core.registerParcels(w.admin, all);
  assert.equal(reg.registered, 200);
  const slices = { hisham: all.slice(0, 30), shamsou: all.slice(30, 70), ayoub: all.slice(70, 120), abdelilah: all.slice(120, 160) };
  for (const [u, list] of Object.entries(slices)) {
    const r = w.core.assign(w.admin, w.dist[u].id, list, { autoRegister: false });
    assert.equal(r.assigned, list.length); assert.equal(r.errors, 0);
  }
  return { ...w, all, slices, warehouse: all.slice(160) };
}

test('full day scenario reconciles to 200 and inventory moves only on physical receipt', () => {
  const { core, admin, dist, slices, all } = setup();
  let d = core.dashboard();
  assert.deepEqual([d.total, d.inWarehouse, d.assigned], [200, 40, 160]);

  // Hisham: 20 delivered, 2 cancelled (with notes), 3 returns declared, 5 untouched
  const h = dist.hisham.user, hs = slices.hisham;
  hs.slice(0, 20).forEach((t) => core.distributorAction(h, t, 'DELIVERED', null));
  hs.slice(20, 22).forEach((t) => core.distributorAction(h, t, 'CANCELLED', 'الزبون رفض الاستلام'));
  hs.slice(22, 25).forEach((t) => core.distributorAction(h, t, 'RETURNED', 'تعذر التسليم'));
  // Others: deliver most, a few returns
  const sh = dist.shamsou.user, ay = dist.ayoub.user, ab = dist.abdelilah.user;
  slices.shamsou.slice(0, 30).forEach((t) => core.distributorAction(sh, t, 'DELIVERED'));
  slices.shamsou.slice(30, 35).forEach((t) => core.distributorAction(sh, t, 'RETURNED'));
  slices.ayoub.slice(0, 35).forEach((t) => core.distributorAction(ay, t, 'DELIVERED'));
  slices.ayoub.slice(35, 42).forEach((t) => core.distributorAction(ay, t, 'RETURNED'));
  slices.ayoub.slice(42, 45).forEach((t) => core.distributorAction(ay, t, 'CANCELLED'));
  slices.abdelilah.slice(0, 28).forEach((t) => core.distributorAction(ab, t, 'DELIVERED'));
  slices.abdelilah.slice(28, 34).forEach((t) => core.distributorAction(ab, t, 'RETURNED'));

  d = core.dashboard();
  assert.equal(d.delivered, 20 + 30 + 35 + 28);
  assert.equal(d.returned, 0, 'declared returns must NOT count as warehouse receipt');
  assert.equal(d.returnPending, 3 + 5 + 7 + 6);
  assert.equal(d.cancelled, 2 + 3);
  assert.equal(d.inWarehouse, 40, 'warehouse inventory unchanged before physical receipt');
  assert.equal(core.distributorSummary(h).outstanding, 10, 'Hisham: 2 cancelled + 3 return pending + 5 untouched');

  // RECEIVER: Hisham's 3 declared returns + 2 cancelled; Shamsou's 5
  const items = [...hs.slice(20, 25), ...slices.shamsou.slice(30, 35)].map((t) => ({ tracking: t }));
  const res = core.receiveCommit(admin, items);
  assert.equal(res.received, 10);
  assert.deepEqual(res.byDistributor, { 'هشام': 5, 'شمسو': 5 });
  d = core.dashboard();
  assert.equal(d.returned, 10);
  assert.equal(d.returnPending, 3 + 5 + 7 + 6 - 3 - 5 + 0); // Hisham's 3 and Shamsou's 5 were pending
  assert.equal(d.cancelled, 3, "Hisham's 2 cancelled were physically received");
  // Duplicate receipt rejected
  const again = core.receiveCommit(admin, [{ tracking: hs[22] }]);
  assert.equal(again.received, 0); assert.equal(again.results[0].result, 'ALREADY_RECEIVED');

  // Daily report reconciles
  const date = core.today();
  const rep = core.computeReport(date);
  assert.equal(rep.totals.scope, 160);
  assert.equal(rep.global.total, 200);
  assert.equal(rep.reconciled, true);
  for (const r of rep.rows) assert.equal(r.scope, r.delivered + r.returned + r.outstanding + r.unaccounted, `row ${r.name}`);
  const hr = rep.rows.find((r) => r.name === 'هشام');
  assert.deepEqual([hr.scope, hr.delivered, hr.returned, hr.outstanding, hr.cancelled, hr.returnPending, hr.notUpdated], [30, 20, 5, 5, 0, 0, 5]);
  assert.equal(Object.values(rep.global.byStatus).reduce((a, b) => a + b, 0), 200);

  // Close: snapshot is stored and survives later changes; second close rejected
  const closed = core.closeDay(admin, date);
  assert.equal(closed.closed, true);
  core.distributorAction(h, hs[25], 'DELIVERED');
  const snap = core.getReport(date);
  assert.equal(snap.closed, true);
  assert.equal(snap.totals.delivered, rep.totals.delivered, 'snapshot must not change after closing');
  assert.throws(() => core.closeDay(admin, date), /مُغلق/);
  assert.throws(() => core.db.prepare("UPDATE daily_closings SET snapshot_data='x'").run(), /immutable/);
  assert.ok(all.length === 200);
});

test('as-of reporting: past day is computed from the event log, not current state', () => {
  const { core, admin, dist, slices, clock } = setup();
  const day1 = core.today();
  slices.hisham.slice(0, 10).forEach((t) => core.distributorAction(dist.hisham.user, t, 'DELIVERED'));
  clock.advance(36 * 3600 * 1000); // two days later
  const day2 = core.today();
  assert.notEqual(day1, day2);
  slices.hisham.slice(10, 15).forEach((t) => core.distributorAction(dist.hisham.user, t, 'DELIVERED'));
  const r1 = core.computeReport(day1).rows.find((r) => r.name === 'هشام');
  assert.equal(r1.delivered, 10); assert.equal(r1.scope, 30);
  const r2 = core.computeReport(day2).rows.find((r) => r.name === 'هشام');
  assert.equal(r2.carriedIn, 20, 'delivered-yesterday parcels leave scope, 20 carried in');
  assert.equal(r2.delivered, 5);
  assert.equal(core.computeReport(day2).reconciled, true);
});

test('assignment duplicates and conflicts', () => {
  const { core, admin, dist, slices, warehouse } = setup();
  const h = dist.hisham.id, s = dist.shamsou.id;
  let r = core.assign(admin, h, [warehouse[0], warehouse[0], warehouse[1]]);
  assert.deepEqual([r.assigned, r.duplicates], [2, 1]);
  r = core.assign(admin, h, [warehouse[0]]);
  assert.equal(r.results[0].result, 'DUPLICATE');
  r = core.assign(admin, s, [warehouse[0]]);
  assert.equal(r.results[0].result, 'ASSIGNED_ELSEWHERE'); assert.equal(r.errors, 1);
  assert.equal(core.parcelDetail(warehouse[0]).responsible, 'هشام', 'ownership unchanged');
  // delivered parcel cannot be re-assigned
  core.distributorAction(dist.hisham.user, slices.hisham[0], 'DELIVERED');
  assert.equal(core.assign(admin, s, [slices.hisham[0]]).results[0].result, 'ALREADY_DELIVERED');
  // dry run writes nothing
  const before = core.dashboard().inWarehouse;
  const dry = core.assign(admin, s, [warehouse[5], warehouse[6]], { dryRun: true });
  assert.equal(dry.assigned, 2); assert.equal(core.dashboard().inWarehouse, before);
  // invalid input rejected, registered unknown auto-registers
  assert.equal(core.assign(admin, s, ['ab']).results[0].result, 'INVALID');
  assert.equal(core.assign(admin, s, ['NEW-0001']).results[0].newlyRegistered, true);
  assert.equal(core.assign(admin, s, ['NEW-0002'], { autoRegister: false }).results[0].result, 'UNKNOWN');
  // inactive distributor cannot receive
  core.updateDistributor(admin, dist.abdelilah.id, { active: false });
  assert.throws(() => core.assign(admin, dist.abdelilah.id, [warehouse[9]]), /غير مفعّل/);
});

test('tracking numbers preserved exactly (leading zeros, case, alphanumerics)', () => {
  const { core, admin, dist } = setup();
  core.assign(admin, dist.hisham.id, ['000000000123', 'cp00ab9DZ', '\u200b 0042 ']);
  const rows = core.distributorParcels(dist.hisham.user).map((p) => p.tracking);
  assert.ok(rows.includes('000000000123')); assert.ok(rows.includes('cp00ab9DZ')); assert.ok(rows.includes('0042'));
  assert.equal(core.parcelDetail('000000000123').tracking, '000000000123');
  assert.throws(() => core.parcelDetail('123'), /غير معروف/, '123 is not 000000000123');
});

test('distributor permissions: cannot touch or see other distributors parcels', () => {
  const { core, dist, slices } = setup();
  const h = dist.hisham.user;
  const foreign = slices.shamsou[0];
  assert.throws(() => core.distributorLookup(h, foreign), (e) => e.code === 'NOT_YOURS' && e.status === 403);
  assert.throws(() => core.distributorAction(h, foreign, 'DELIVERED'), (e) => e.code === 'NOT_YOURS');
  assert.equal(core.parcelDetail(foreign).status, 'ASSIGNED', 'no mutation happened');
  assert.throws(() => core.distributorLookup(h, 'ZZZ-UNKNOWN'), (e) => e.code === 'UNKNOWN_TRACKING');
  assert.ok(!core.distributorParcels(h).some((p) => p.tracking === foreign));
  assert.ok(!core.distributorHistory(h).some((e) => e.tracking === foreign));
  // warehouse parcel (never assigned) is also not visible
  assert.throws(() => core.distributorLookup(h, trackingNumbers(200)[190]), (e) => e.code === 'NOT_YOURS');
  // an admin user object cannot use the distributor API
  assert.throws(() => core.distributorSummary({ role: 'ADMIN', id: 1 }), (e) => e.status === 403);
  // forged distributorId on user object is irrelevant: only server-issued sessions create users (see http tests)
});

test('state machine: no duplicate delivery, cancel != delivered, return != receipt', () => {
  const { core, dist, slices } = setup();
  const h = dist.hisham.user; const [a, b, c] = slices.hisham;
  core.distributorAction(h, a, 'DELIVERED');
  assert.throws(() => core.distributorAction(h, a, 'DELIVERED'), (e) => e.code === 'INVALID_STATE' && /مسبقاً/.test(e.message));
  assert.throws(() => core.distributorAction(h, a, 'CANCELLED'), (e) => e.code === 'INVALID_STATE');
  assert.equal(core.distributorLookup(h, a).status, 'DELIVERED');
  assert.equal(core.distributorLookup(h, a).allowedActions.length, 0);
  core.distributorAction(h, b, 'CANCELLED', 'x');
  assert.equal(core.parcelDetail(b).custody, 'DISTRIBUTOR', 'cancelled stays in distributor custody');
  assert.equal(core.dashboard().delivered, 1);
  core.distributorAction(h, b, 'RETURNED'); // cancelled -> return pending allowed
  assert.throws(() => core.distributorAction(h, b, 'DELIVERED'), (e) => e.code === 'INVALID_STATE');
  core.distributorAction(h, c, 'RETURNED', 'n');
  assert.equal(core.parcelDetail(c).custody, 'DISTRIBUTOR');
  assert.equal(core.dashboard().returned, 0);
  // notes bounded & stored with timestamp and actor
  const ev = core.parcelDetail(c).events.at(-1);
  assert.equal(ev.note, 'n'); assert.equal(ev.type, 'RETURN_DECLARED'); assert.ok(ev.at); assert.equal(ev.by, 'هشام');
});

test('idempotent operations (offline replay) and conflict handling', () => {
  const { core, dist, slices } = setup();
  const h = dist.hisham.user; const t = slices.hisham[0];
  const r1 = core.distributorAction(h, t, 'DELIVERED', null, { opKey: 'op-1', clientTime: '2025-03-10T09:00:00Z' });
  const r2 = core.distributorAction(h, t, 'DELIVERED', null, { opKey: 'op-1' });
  assert.equal(r1.replayed, false); assert.equal(r2.replayed, true);
  assert.equal(core.parcelDetail(t).events.filter((e) => e.type === 'DELIVERED').length, 1);
  assert.equal(core.parcelDetail(t).events.at(-1).clientTime, '2025-03-10T09:00:00Z');
  // a replayed key from another user is refused
  assert.throws(() => core.distributorAction(dist.shamsou.user, t, 'DELIVERED', null, { opKey: 'op-1' }), (e) => e.status === 403);
  // queued offline action that is stale is rejected by server validation (different op key, same parcel)
  assert.throws(() => core.distributorAction(h, t, 'DELIVERED', null, { opKey: 'op-2' }), (e) => e.code === 'INVALID_STATE');
});

test('RECEIVER rules: warnings, review for wrong distributor, no silent ownership change', () => {
  const { core, admin, dist, slices } = setup();
  const t = slices.shamsou[0];
  core.distributorAction(dist.shamsou.user, t, 'RETURNED');
  const chk = core.receiveCheck(admin, t, dist.hisham.id);
  assert.equal(chk.ok, true); assert.equal(chk.requiresConfirm, true); assert.match(chk.warnings[0], /شمسو/);
  assert.equal(chk.previousStatus, 'RETURN_PENDING'); assert.equal(chk.distributorName, 'شمسو');
  let r = core.receiveCommit(admin, [{ tracking: t, expectedDistributorId: dist.hisham.id }]);
  assert.equal(r.received, 0); assert.equal(r.results[0].result, 'NEEDS_REVIEW');
  assert.equal(core.parcelDetail(t).status, 'RETURN_PENDING');
  r = core.receiveCommit(admin, [{ tracking: t, expectedDistributorId: dist.hisham.id, confirmed: true, note: 'تالف' }]);
  assert.equal(r.received, 1);
  const det = core.parcelDetail(t);
  assert.equal(det.status, 'RETURNED_TO_WAREHOUSE'); assert.equal(det.custody, 'WAREHOUSE');
  assert.equal(det.receipts[0].previousDistributor, 'شمسو'); assert.equal(det.receipts[0].receivedBy, 'المدير'); assert.equal(det.receipts[0].note, 'تالف');
  assert.ok(det.receivedAt);
  // delivered and unknown are blocked
  core.distributorAction(dist.hisham.user, slices.hisham[0], 'DELIVERED');
  assert.equal(core.receiveCheck(admin, slices.hisham[0]).code, 'ALREADY_DELIVERED');
  assert.equal(core.receiveCheck(admin, 'NOPE-123').code, 'UNKNOWN_TRACKING');
  // undeclared (still ASSIGNED) parcel is receivable with a warning
  const u = core.receiveCheck(admin, slices.hisham[1]);
  assert.equal(u.ok, true); assert.equal(u.warnings.length, 1);
  // duplicate within one session
  r = core.receiveCommit(admin, [{ tracking: slices.hisham[1] }, { tracking: slices.hisham[1] }]);
  assert.deepEqual([r.received, r.rejected], [1, 1]);
  // returned parcel can be assigned again, to a different distributor, creating a new assignment
  const re = core.assign(admin, dist.ayoub.id, [t]);
  assert.equal(re.assigned, 1); assert.equal(core.parcelDetail(t).responsible, 'أيوب');
  assert.throws(() => core.distributorLookup(dist.shamsou.user, t), (e) => e.code === 'NOT_YOURS');
});

test('UNACCOUNTED flow is explicit and never automatic', () => {
  const { core, admin, dist, slices } = setup();
  const t = slices.ayoub[0];
  assert.equal(core.dashboard().unaccounted, 0);
  const m = core.markUnaccounted(admin, [t, 'NOPE-999'], 'لم يحضر');
  assert.deepEqual([m.marked, m.rejected], [1, 1]);
  assert.equal(core.dashboard().unaccounted, 1);
  assert.equal(core.computeReport(core.today()).totals.unaccounted, 1);
  assert.equal(core.computeReport(core.today()).reconciled, true);
  assert.throws(() => core.distributorAction(dist.ayoub.user, t, 'DELIVERED'), (e) => e.code === 'INVALID_STATE');
  assert.equal(core.assign(admin, dist.hisham.id, [t]).results[0].result, 'NEEDS_RESOLVE');
  // found in receiver -> requires confirmation
  assert.equal(core.receiveCheck(admin, t).requiresConfirm, true);
  core.resolveUnaccounted(admin, t, 'ASSIGNED', 'وُجد مع الموزع');
  assert.equal(core.parcelDetail(t).status, 'ASSIGNED');
});

test('database enforces integrity even if application code is bypassed', () => {
  const { core, slices } = setup();
  const db = core.db; const t = slices.hisham[0];
  assert.throws(() => db.prepare("UPDATE parcel_events SET note='x'").run(), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM parcel_events').run(), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM assignments').run(), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM audit_log').run(), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM parcels').run(), /cannot be deleted/);
  assert.throws(() => db.prepare("UPDATE parcels SET tracking_number='X1X1' WHERE tracking_number=?").run(t), /immutable/);
  // illegal transition: ASSIGNED -> RETURN... fine, but DELIVERED -> ASSIGNED is not
  core.db.prepare("UPDATE parcels SET current_status='DELIVERED', custody='CUSTOMER' WHERE tracking_number=?").run(t);
  assert.throws(() => db.prepare("UPDATE parcels SET current_status='ASSIGNED', custody='DISTRIBUTOR' WHERE tracking_number=?").run(t), /illegal status transition/);
  // status/custody consistency
  assert.throws(() => db.prepare("UPDATE parcels SET custody='WAREHOUSE' WHERE tracking_number=?").run(t), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO parcels(tracking_number,current_status,custody,created_at,updated_at) VALUES (?, 'IN_WAREHOUSE','WAREHOUSE','a','a')").run(slices.hisham[1]), /UNIQUE/);
});

test('atomicity: a failing batch leaves no partial assignment', () => {
  const { core, admin, dist, warehouse } = setup();
  const orig = core.db.prepare.bind(core.db);
  let n = 0;
  core.db.prepare = (sql) => {
    const st = orig(sql);
    if (/INSERT INTO parcel_events/.test(sql)) { const run = st.run.bind(st); st.run = (...a) => { if (++n === 3) throw new Error('boom'); return run(...a); }; }
    return st;
  };
  const before = core.dashboard();
  assert.throws(() => core.assign(admin, dist.hisham.id, warehouse.slice(0, 5)), /boom/);
  core.db.prepare = orig;
  assert.deepEqual(core.dashboard().assigned, before.assigned);
  assert.equal(core.db.prepare('SELECT COUNT(*) c FROM assignments').get().c, 160);
});

test('timezone: day boundaries follow configured timezone', () => {
  const { core, admin } = setup();
  core.setTimezone(admin, 'Asia/Riyadh');
  core.now = () => new Date('2025-03-10T21:30:00Z'); // 00:30 on the 11th in Riyadh (UTC+3)
  assert.equal(core.today(), '2025-03-11');
  core.setTimezone(admin, 'Africa/Algiers'); // UTC+1
  assert.equal(core.today(), '2025-03-10');
  assert.throws(() => core.setTimezone(admin, 'Mars/Phobos'), /غير صالحة/);
});

test('CSV export contains BOM, totals and Arabic', () => {
  const { core } = setup();
  const csv = core.reportCsv(core.today());
  assert.ok(csv.startsWith('\ufeff')); assert.match(csv, /هشام/); assert.match(csv, /المجموع,160/);
});

test('deactivated distributor loses access immediately', () => {
  const { core, admin, dist } = setup();
  const { token } = core.login('hisham', 'hisham-pass-1234', 'x');
  assert.ok(core.userByToken(token));
  core.updateDistributor(admin, dist.hisham.id, { active: false });
  assert.equal(core.userByToken(token), null);
  assert.throws(() => core.login('hisham', 'hisham-pass-1234', 'x'), (e) => e.code === 'BAD_LOGIN');
  core.updateDistributor(admin, dist.hisham.id, { active: true });
  const reset = core.resetDistributorPassword(admin, dist.hisham.id);
  assert.throws(() => core.login('hisham', 'hisham-pass-1234', 'x'));
  assert.ok(core.login('hisham', reset.newPassword, 'x').user.mustChangePassword);
});
