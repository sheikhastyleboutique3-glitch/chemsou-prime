'use strict';
const { createCore } = require('../server/core');

async function makeWorld(tz = 'Africa/Algiers', extra = {}) {
  let t = new Date('2025-03-10T08:00:00.000Z').getTime();
  const clock = { advance: (ms = 1000) => { t += ms; }, set: (iso) => { t = new Date(iso).getTime(); } };
  const { openSession, ...coreOpts } = extra; // coreOpts: timezone, callRingMs, env, fetch ...
  const core = await createCore({ trackingFormat: 'any', timezone: tz, now: () => { t += 1; return new Date(t); }, ...coreOpts });
  await core.createAdmin('admin', 'Admin-Pass-123', 'المدير');
  const admin = await core.userByToken((await core.login('admin', 'Admin-Pass-123', '1.1.1.1')).token);
  const dist = {};
  for (const [name, user] of [['هشام', 'hisham'], ['شمسو', 'shamsou'], ['أيوب', 'ayoub'], ['عبد الإله', 'abdelilah']]) {
    const d = await core.createDistributor(admin, { name, username: user, password: `${user}-pass-1234` });
    const u = await core.userByToken((await core.login(user, `${user}-pass-1234`, '2.2.2.2')).token);
    dist[user] = { id: d.id, user: u, name };
  }
  if (extra.openSession !== false) await core.openSession(admin);
  return { core, admin, dist, clock };
}

// 200 unique tracking numbers: mix of leading-zero numerics and alphanumerics (must be preserved exactly).
function trackingNumbers(n = 200) {
  const out = [];
  for (let i = 1; i <= n; i++) out.push(i % 3 === 0 ? `CP${String(i).padStart(8, '0')}DZ` : String(i).padStart(12, '0'));
  return out;
}

module.exports = { makeWorld, trackingNumbers };
