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
const file = path.join(dir, 'chemsou.db');
if (fs.existsSync(file)) { console.error(`Refusing to overwrite ${file}`); process.exit(1); }
const core = createCore(file);
core.createAdmin('admin', 'Admin-Pass-123', 'المدير');
const admin = core.userByToken(core.login('admin', 'Admin-Pass-123', 'demo').token);
const ids = {};
for (const [name, user] of [['هشام', 'hisham'], ['شمسو', 'shamsou'], ['أيوب', 'ayoub'], ['عبد الإله', 'abdelilah']]) {
  ids[user] = core.createDistributor(admin, { name, username: user, password: `${user}-pass-1234` }).id;
}
core.db.exec('UPDATE users SET must_change_password = 0');
const all = trackingNumbers(200);
core.registerParcels(admin, all);
[['hisham', 0, 30], ['shamsou', 30, 70], ['ayoub', 70, 120], ['abdelilah', 120, 160]].forEach(([u, a, b]) => core.assign(admin, ids[u], all.slice(a, b), { autoRegister: false }));
console.log(JSON.stringify(core.dashboard(), null, 1).slice(0, 300));
console.log(`Demo DB at ${file}. Logins: admin / Admin-Pass-123, hisham / hisham-pass-1234 ...`);
