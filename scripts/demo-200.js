'use strict';
// DEMO / TEST DATA ONLY. Creates a fresh database with an admin, the 4 distributors and 200 parcels
// (30 / 40 / 50 / 40 assigned, 40 left in the warehouse). Never run against production data.
//   DATA_DIR=/tmp/demo node scripts/demo-200.js
const fs = require('node:fs');
const path = require('node:path');
const { createCore } = require('../server/core');
const { trackingNumbers } = require('../test/helpers');

const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data-demo');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'pg');
if (fs.existsSync(file)) { console.error(`Refusing to overwrite ${file}`); process.exit(1); }
(async () => {
const core = await createCore({ dataDir: file, trackingFormat: 'any' }); // demo data uses plain numbers
await core.createAdmin('admin', 'Admin-Pass-123', 'المدير');
const admin = await core.userByToken((await core.login('admin', 'Admin-Pass-123', 'demo')).token);
const ids = {};
for (const [name, user] of [['هشام', 'hisham'], ['شمسو', 'shamsou'], ['أيوب', 'ayoub'], ['عبد الإله', 'abdelilah']]) {
  ids[user] = (await core.createDistributor(admin, { name, username: user, password: `${user}-pass-1234` })).id;
}
await core.db.query('UPDATE users SET must_change_password = FALSE');
await core.openSession(admin);
const all = trackingNumbers(200);
await core.registerParcels(admin, all);
for (const [u, a, b] of [['hisham', 0, 30], ['shamsou', 30, 70], ['ayoub', 70, 120], ['abdelilah', 120, 160]]) await core.assign(admin, ids[u], all.slice(a, b), { autoRegister: false });
const dash = await core.dashboard(); delete dash.perDistributor; console.log(JSON.stringify(dash));
console.log(`Demo DB at ${file}. Logins: admin / Admin-Pass-123, hisham / hisham-pass-1234 ...`);
await core.close();
})();
